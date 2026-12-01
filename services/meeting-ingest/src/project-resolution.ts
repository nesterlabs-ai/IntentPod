import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { BindingStore, ProjectBinding } from './project-binding.js'
import { seriesKeyFor } from './project-binding.js'

export interface ProjectEvidence {
  source: string
  evidenceId: string
  detail?: string
}

export interface ProjectRegistryEntry {
  projectId: string
  identifier: string
  name: string
  teamspaceId?: string
  parentDocumentId?: string
  aliases: string[]
  clientDomains: string[]
  status: 'proposed' | 'confirmed'
  provenance: ProjectEvidence
}

/**
 * The read surface every consumer actually needs. Taking this rather than a
 * `ProjectRegistry` lets a resolver be handed a live view that picks up projects
 * added after start-up, instead of a snapshot frozen at construction.
 */
export interface ProjectRegistryReader {
  get(projectId: string): ProjectRegistryEntry | undefined
  all(): ProjectRegistryEntry[]
}

/**
 * A registry reference whose contents can be swapped wholesale. Resolution always
 * reads the newest complete snapshot; a refresh never exposes a half-applied one.
 */
export class LiveProjectRegistry implements ProjectRegistryReader {
  constructor(private current: ProjectRegistry) {}

  get(projectId: string): ProjectRegistryEntry | undefined { return this.current.get(projectId) }
  all(): ProjectRegistryEntry[] { return this.current.all() }
  replace(next: ProjectRegistry): void { this.current = next }
}

export class ProjectRegistry {
  private constructor(private readonly entries: Map<string, ProjectRegistryEntry>) {}

  static fromEntries(entries: ProjectRegistryEntry[]): ProjectRegistry {
    return new ProjectRegistry(new Map(entries.map((entry) => [entry.projectId, structuredClone(entry)])))
  }

  get(projectId: string): ProjectRegistryEntry | undefined {
    const entry = this.entries.get(projectId)
    return entry ? structuredClone(entry) : undefined
  }

  all(): ProjectRegistryEntry[] {
    return [...this.entries.values()].map((entry) => structuredClone(entry))
  }

  mergeProposals(proposals: ProjectRegistryEntry[]): ProjectRegistry {
    const merged = new Map(this.entries)
    for (const proposal of proposals) {
      const current = merged.get(proposal.projectId)
      if (current?.status === 'confirmed') continue
      merged.set(proposal.projectId, structuredClone(proposal))
    }
    return new ProjectRegistry(merged)
  }
}

export class FileProjectRegistryCache {
  constructor(private readonly path: string) {}

  async save(registry: ProjectRegistry): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.tmp-${process.pid}-${randomUUID()}`
    try {
      await writeFile(temporary, `${JSON.stringify(registry.all(), null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.path)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  async load(): Promise<ProjectRegistry> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!Array.isArray(parsed) || !parsed.every(isRegistryEntry)) throw new Error('invalid_project_registry_cache')
      return ProjectRegistry.fromEntries(parsed)
    } catch (error) {
      if (error instanceof Error && error.message === 'invalid_project_registry_cache') throw error
      throw new Error('invalid_project_registry_cache', { cause: error })
    }
  }
}

export class ProjectRegistrySynchronizer {
  constructor(
    private readonly source: { load(): Promise<ProjectRegistry> },
    private readonly cache: FileProjectRegistryCache
  ) {}

  async synchronize(proposals: ProjectRegistryEntry[] = []): Promise<ProjectRegistry> {
    const authoritative = await this.source.load()
    const merged = authoritative.mergeProposals(proposals)
    await this.cache.save(merged)
    return merged
  }
}

interface RegistryClient {
  findAll(objectClass: string, query: Record<string, unknown>, options?: Record<string, unknown>): Promise<Array<{ _id: string; [key: string]: unknown }>>
  close(): Promise<void>
}

interface RegistryReadOptions {
  maxPages?: number
  pageSize?: number
  readAttempts?: number
  readTimeoutMs?: number
  retryDelayMs?: number
}

export class HulyProjectRegistrySource {
  constructor(
    private readonly connect: () => Promise<RegistryClient>,
    private readonly options: RegistryReadOptions = {}
  ) {}

  async load(): Promise<ProjectRegistry> {
    const client = await this.connect()
    const maxPages = this.options.maxPages ?? 100
    const pageSize = this.options.pageSize ?? 100
    const read = <T>(operation: () => Promise<T>): Promise<T> => boundedRegistryRead(
      operation,
      this.options.readAttempts ?? 3,
      this.options.readTimeoutMs ?? 10_000,
      this.options.retryDelayMs ?? 250
    )
    try {
      const projects = await enumerateRegistryClass(client, read, 'tracker:class:Project', { archived: false }, maxPages, pageSize)
      const teamspaces = await enumerateRegistryClass(client, read, 'document:class:Teamspace', { archived: false }, maxPages, pageSize)
      return ProjectRegistry.fromEntries(registryEntriesFromTracker(projects, teamspaces))
    } catch (error) {
      if (error instanceof Error && [
        'active_huly_projects_not_found', 'invalid_huly_project', 'invalid_huly_teamspace',
        'project_registry_page_limit_reached', 'huly_read_timeout'
      ].includes(error.message)) throw error
      throw new Error('invalid_huly_project_registry', { cause: error })
    } finally {
      await client.close()
    }
  }
}

async function enumerateRegistryClass(
  client: RegistryClient,
  read: <T>(operation: () => Promise<T>) => Promise<T>,
  objectClass: string,
  baseQuery: Record<string, unknown>,
  maxPages: number,
  pageSize: number
): Promise<Array<{ _id: string; [key: string]: unknown }>> {
  const all: Array<{ _id: string; [key: string]: unknown }> = []
  let cursor: string | undefined
  for (let pageNumber = 0; ; pageNumber += 1) {
    if (pageNumber >= maxPages) throw new Error('project_registry_page_limit_reached')
    const query = cursor === undefined ? baseQuery : { ...baseQuery, _id: { $gt: cursor } }
    const page = await read(() => client.findAll(objectClass, query, { limit: pageSize, sort: { _id: 1 } }))
    all.push(...page)
    const last = page.at(-1)?._id
    if (page.length < pageSize || !last) break
    cursor = last
  }
  return all
}

function registryEntriesFromTracker(
  rawProjects: Array<{ _id: string; [key: string]: unknown }>,
  rawTeamspaces: Array<{ _id: string; [key: string]: unknown }>
): ProjectRegistryEntry[] {
  const activeProjects = rawProjects.filter(({ archived }) => archived === false)
  if (activeProjects.length === 0) throw new Error('active_huly_projects_not_found')
  const projectIds = new Set<string>()
  const identifiers = new Set<string>()
  const names = new Set<string>()
  const projects = activeProjects.map((project) => {
    if (!project._id.trim() || typeof project.identifier !== 'string' || !project.identifier.trim()
      || typeof project.name !== 'string' || !project.name.trim()) throw new Error('invalid_huly_project')
    const identifier = project.identifier.trim()
    const name = project.name.trim()
    const normalizedIdentifier = normalize(identifier)
    const normalizedName = normalize(name)
    if (!normalizedIdentifier || !normalizedName || projectIds.has(project._id)
      || identifiers.has(normalizedIdentifier) || names.has(normalizedName)) throw new Error('invalid_huly_project')
    projectIds.add(project._id)
    identifiers.add(normalizedIdentifier)
    names.add(normalizedName)
    return { projectId: project._id, identifier, name, normalizedName }
  })
  const teamspacesByName = new Map<string, Array<{ _id: string; [key: string]: unknown }>>()
  for (const teamspace of rawTeamspaces.filter(({ archived }) => archived === false)) {
    if (!teamspace._id.trim() || typeof teamspace.name !== 'string' || !teamspace.name.trim()) throw new Error('invalid_huly_teamspace')
    const normalizedName = normalize(teamspace.name)
    teamspacesByName.set(normalizedName, [...(teamspacesByName.get(normalizedName) ?? []), teamspace])
  }
  return projects.map((project) => {
    const matches = teamspacesByName.get(project.normalizedName) ?? []
    // A project with no unique Teamspace is still a real project, and refusing to
    // start over it turns an ordinary workspace edit — adding a project, renaming a
    // Teamspace — into an outage at the next restart, long after the edit was made.
    // Leaving it unrouted keeps the safety property that actually matters: the
    // writer files to the global Meetings teamspace under needs-link rather than
    // guessing between candidates, so a meeting can never land in the wrong
    // project's teamspace.
    const teamspaceId = matches.length === 1 ? matches[0]!._id : undefined
    return {
      projectId: project.projectId,
      identifier: project.identifier,
      name: project.name,
      ...(teamspaceId === undefined ? {} : { teamspaceId, parentDocumentId: 'document:ids:NoParent' }),
      aliases: [project.name],
      clientDomains: [],
      status: 'confirmed',
      provenance: { source: 'huly-tracker', evidenceId: `tracker-project:${project.projectId}` }
    }
  })
}

async function boundedRegistryRead<T>(operation: () => Promise<T>, attempts: number, timeoutMs: number, delayMs: number): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('huly_read_timeout')), timeoutMs) })
      ])
    } catch (error) {
      lastError = error
      if (attempt < attempts && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  throw lastError
}

export interface ResolutionInput {
  id: string
  recurringEventId?: string
  icalUid?: string
  title: string
  attendees: Array<{ email: string; accepted?: boolean }>
  agenda?: string
  transcript?: string
}

export type SemanticMatch = (input: ResolutionInput, projects: ProjectRegistryEntry[]) => Promise<{
  projectId: string
  score: number
  rationale: string
  evidenceId: string
} | undefined>

export type ResolutionResult =
  | { state: 'matched'; layer: 1 | 2 | 3 | 4 | 5; project: ProjectRegistryEntry; needsConfirmation: boolean; rationale: string; evidence: ProjectEvidence[] }
  | { state: 'not-project'; layer: 1; needsConfirmation: false; rationale: string; evidence: ProjectEvidence[] }
  | { state: 'confirmation-required'; layer: 6; reason: 'ambiguous' | 'unresolved'; candidates: ProjectRegistryEntry[]; needsConfirmation: true; evidence: ProjectEvidence[] }

export class ProjectResolver {
  constructor(
    private readonly registry: ProjectRegistryReader,
    private readonly bindings: BindingStore,
    private readonly semanticMatch?: SemanticMatch
  ) {}

  async resolve(input: ResolutionInput): Promise<ResolutionResult> {
    const projects = this.registry.all()
    const seriesKey = seriesKeyFor(input)
    const binding = await this.bindings.get(seriesKey)
    if (binding?.confirmedBy) {
      if (binding.projectId === null) return { state: 'not-project', layer: 1, needsConfirmation: false, rationale: 'confirmed non-project work', evidence: [{ source: 'binding', evidenceId: seriesKey }] }
      const project = this.registry.get(binding.projectId)
      if (project) return this.matched(1, project, false, 'confirmed series binding', [{ source: 'binding', evidenceId: seriesKey }])
    }

    const keyMatch = /^\s*\[([^\]]+)\]/.exec(input.title)
    if (keyMatch) {
      const candidates = projects.filter((project) => normalize(project.identifier) === normalize(keyMatch[1] ?? ''))
      if (candidates.length === 1) return this.matched(2, candidates[0]!, true, 'project key in title', [{ source: 'calendar-title', evidenceId: `event:${input.id}` }])
      if (candidates.length > 1) return this.confirmation('ambiguous', candidates, candidates.map((project) => project.provenance))
    }

    const domains = new Set(input.attendees.map(({ email }) => email.split('@')[1]?.toLowerCase()).filter((value): value is string => Boolean(value)))
    const domainCandidates = projects.filter((project) => project.clientDomains.some((domain) => domains.has(domain.toLowerCase())))
    if (domainCandidates.length === 1) return this.matched(3, domainCandidates[0]!, true, 'external attendee domain', [{ source: 'calendar-attendee-domain', evidenceId: `event:${input.id}` }])
    if (domainCandidates.length > 1) return this.confirmation('ambiguous', domainCandidates, domainCandidates.map((project) => project.provenance))

    const title = normalize(input.title)
    const aliasCandidates = projects.filter((project) => project.aliases.some((alias) => containsPhrase(title, normalize(alias))))
    if (aliasCandidates.length === 1) return this.matched(4, aliasCandidates[0]!, true, 'unique registry alias', [{ source: 'calendar-title', evidenceId: `event:${input.id}` }])
    if (aliasCandidates.length > 1) return this.confirmation('ambiguous', aliasCandidates, aliasCandidates.map((project) => project.provenance))

    if (this.semanticMatch) {
      try {
        const semantic = await this.semanticMatch(input, projects)
        const project = semantic ? this.registry.get(semantic.projectId) : undefined
        if (semantic && project) return this.matched(5, project, true, semantic.rationale, [{ source: 'semantic', evidenceId: semantic.evidenceId, detail: `score:${semantic.score}` }])
      } catch {
        // Semantic resolution is advisory; failure falls through to human confirmation.
      }
    }
    return this.confirmation('unresolved', [], [{ source: 'meeting', evidenceId: `event:${input.id}` }])
  }

  private matched(layer: 1 | 2 | 3 | 4 | 5, project: ProjectRegistryEntry, needsConfirmation: boolean, rationale: string, evidence: ProjectEvidence[]): ResolutionResult {
    return { state: 'matched', layer, project, needsConfirmation, rationale, evidence }
  }

  private confirmation(reason: 'ambiguous' | 'unresolved', candidates: ProjectRegistryEntry[], evidence: ProjectEvidence[]): ResolutionResult {
    return { state: 'confirmation-required', layer: 6, reason, candidates, needsConfirmation: true, evidence }
  }
}

export function bindingFromResolution(result: Extract<ResolutionResult, { state: 'matched' }>): ProjectBinding {
  return {
    projectId: result.project.projectId,
    projectIdentifier: result.project.identifier,
    projectName: result.project.name,
    source: result.layer === 1 ? 'series' : result.layer === 2 ? 'title-key' : result.layer === 3 ? 'client-domain' : result.layer === 4 ? 'alias' : 'semantic'
  }
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

function containsPhrase(text: string, phrase: string): boolean {
  return phrase.length > 0 && (` ${text} `).includes(` ${phrase} `)
}

function isRegistryEntry(value: unknown): value is ProjectRegistryEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const entry = value as Partial<ProjectRegistryEntry>
  return typeof entry.projectId === 'string'
    && typeof entry.identifier === 'string'
    && typeof entry.name === 'string'
    && (entry.teamspaceId === undefined || typeof entry.teamspaceId === 'string')
    && (entry.parentDocumentId === undefined || typeof entry.parentDocumentId === 'string')
    && Array.isArray(entry.aliases) && entry.aliases.every((alias) => typeof alias === 'string')
    && Array.isArray(entry.clientDomains) && entry.clientDomains.every((domain) => typeof domain === 'string')
    && (entry.status === 'proposed' || entry.status === 'confirmed')
    && typeof entry.provenance === 'object' && entry.provenance !== null
    && typeof entry.provenance.source === 'string'
    && typeof entry.provenance.evidenceId === 'string'
}
