import { createHash } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { connectHuly, hulyDocumentRevision } from '@nester/huly'
import { DerivedKnowledgeIndex, FileBackfillCheckpointStore, backfillKnowledge, type BackfillCheckpointStore, type KnowledgeRecord } from '@nester/knowledge'
import { supportedMeetingClaims } from './meeting-claims.js'
import { projectPrincipal } from './membership.js'

export interface HulyBackfillClient {
  getAccount?(): Promise<{ uuid: string }>
  findOne(objectClass: string, query: Record<string, unknown>, options?: Record<string, unknown>): Promise<{ _id: string; [key: string]: unknown } | undefined>
  findAll(objectClass: string, query: Record<string, unknown>, options?: Record<string, unknown>): Promise<Array<{ _id: string; [key: string]: unknown }>>
  fetchMarkup?(objectClass: string, objectId: string, objectAttr: string, markup: string, format: 'markdown'): Promise<string>
  close(): Promise<void>
}

interface ProjectRoute { projectId: string; identifier: string; name: string; teamspaceId: string; revision: string; modifiedOn: number }
interface HulyDocument { _id: string; [key: string]: unknown }
type TrackerAssignee = { state: 'assigned'; displayName: string } | { state: 'unassigned' } | { state: 'unresolved' }
interface CorpusDiscovery {
  projects: ProjectRoute[]
  trackerRecords: KnowledgeRecord[]
  issuesEnumerated: number
  issuesExcluded: number
  documents: HulyDocument[]
  textByDocumentId: Map<string, string>
  routeByDocumentId: Map<string, ProjectRoute>
  emptyDocumentIds: Set<string>
  unmappedDocumentIds: Set<string>
  ambiguousDocumentIds: Set<string>
}
interface BackfillDependencies {
  connect?: (url: string, options: { email: string; password: string; workspace: string }) => Promise<HulyBackfillClient>
  now?: () => number
}
interface BackfillOutput { stdout(line: string): void; stderr(line: string): void }

class BackfillFailure extends Error {
  constructor(message: string, readonly clientDiagnosticsSuppressed: number) {
    super(message)
  }
}

let diagnosticSuppressionTail = Promise.resolve()

export async function runBackfill(
  env: NodeJS.ProcessEnv = process.env,
  args: string[] = process.argv.slice(2),
  dependencies: BackfillDependencies = {}
): Promise<{
  indexed: number
  completed: boolean
  dryRun: boolean
  activeProjectsEnumerated: number
  documentsEnumerated: number
  issuesEnumerated: number
  issuesExcluded: number
  documentsExcluded: number
  emptyDocumentsExcluded: number
  unmappedDocumentsExcluded: number
  ambiguousDocumentsExcluded: number
  clientDiagnosticsSuppressed: number
}> {
  const checkpointFile = required(env, 'KNOWLEDGE_CHECKPOINT_FILE')
  const identityFile = required(env, 'ANSWERING_IDENTITY_FILE')
  const maxPages = boundedInteger(env.BACKFILL_MAX_PAGES ?? '100', 1, 1_000)
  const pageSize = boundedInteger(env.BACKFILL_PAGE_SIZE ?? '100', 1, 1_000)
  const readAttempts = boundedInteger(env.HULY_READ_RETRIES ?? '3', 1, 10)
  const readTimeoutMs = boundedInteger(env.HULY_READ_TIMEOUT_MS ?? '10000', 1, 120_000)
  const retryDelayMs = boundedInteger(env.HULY_READ_RETRY_DELAY_MS ?? '250', 0, 10_000)
  const dryRun = args.includes('--dry-run')
  const approvedUsers = approvedSlackUsers(required(env, 'PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS'))
  const teamId = required(env, 'SLACK_TEAM_ID')
  const connection = await connectSuppressingDiagnostics(dependencies.connect ?? connectHuly, required(env, 'HULY_URL'), {
    workspace: required(env, 'HULY_WORKSPACE'), email: required(env, 'HULY_EMAIL'), password: required(env, 'HULY_PASSWORD')
  })
  const { client, clientDiagnosticsSuppressed } = connection
  const read = <T>(operation: () => Promise<T>): Promise<T> => boundedRead(operation, readAttempts, readTimeoutMs, retryDelayMs)
  try {
    const { records: corpusRecords, discovery } = await buildCorpusRecords(client, read, {
      maxPages, pageSize, baseUrl: env.HULY_URL as string, workspace: env.HULY_WORKSPACE as string,
      measuredAt: startOfUtcDay((dependencies.now ?? Date.now)())
    })
    const projectIds = discovery.projects.map(({ projectId }) => projectId).sort()
    const source = {
      version: createHash('sha256').update(JSON.stringify(corpusRecords)).digest('hex'),
      async page(cursor?: string): Promise<{ records: KnowledgeRecord[]; nextCursor?: string }> {
        const ordered = corpusRecords
          .filter(({ id }) => cursor === undefined || id > cursor)
          .slice(0, pageSize)
        const last = ordered.at(-1)?.id
        const hasMore = last !== undefined && corpusRecords.some(({ id }) => id > last)
        return { records: ordered, ...(hasMore && last ? { nextCursor: last } : {}) }
      }
    }
    const persistent = new FileBackfillCheckpointStore(checkpointFile)
    const checkpoints: BackfillCheckpointStore = dryRun
      ? { load: async () => undefined, save: async () => undefined }
      : persistent
    const result = await backfillKnowledge(source, new DerivedKnowledgeIndex(), checkpoints)
    if (!dryRun) await writeIdentitiesAtomically(identityFile, teamId, approvedUsers, projectIds)
    return {
      ...result,
      dryRun,
      activeProjectsEnumerated: discovery.projects.length,
      documentsEnumerated: discovery.documents.length,
      issuesEnumerated: discovery.issuesEnumerated,
      issuesExcluded: discovery.issuesExcluded,
      documentsExcluded: discovery.emptyDocumentIds.size + discovery.unmappedDocumentIds.size + discovery.ambiguousDocumentIds.size,
      emptyDocumentsExcluded: discovery.emptyDocumentIds.size,
      unmappedDocumentsExcluded: discovery.unmappedDocumentIds.size,
      ambiguousDocumentsExcluded: discovery.ambiguousDocumentIds.size,
      clientDiagnosticsSuppressed
    }
  } catch (error) {
    throw error instanceof BackfillFailure
      ? error
      : new BackfillFailure(redactBackfillError(error), clientDiagnosticsSuppressed)
  } finally {
    try {
      await client.close()
    } catch {
      throw new BackfillFailure('backfill_failed', clientDiagnosticsSuppressed)
    }
  }
}

/**
 * The corpus exactly as the backfill builds it. Shared so a live sweep indexes the
 * same records by the same rules, rather than a second implementation that drifts.
 */
export async function buildCorpusRecords(
  client: HulyBackfillClient,
  read: <T>(operation: () => Promise<T>) => Promise<T>,
  options: { maxPages: number; pageSize: number; baseUrl: string; workspace: string; measuredAt: number }
): Promise<{ records: KnowledgeRecord[]; discovery: CorpusDiscovery }> {
  const account = client.getAccount ? await read(() => client.getAccount!()) : undefined
  const producerAccountId = typeof account?.uuid === 'string' && account.uuid.trim() === account.uuid && account.uuid
    ? account.uuid : undefined
  const discovery = await discoverCorpus(
    client, read, options.maxPages, options.pageSize, options.baseUrl, options.workspace, options.measuredAt
  )
  const records: KnowledgeRecord[] = [...discovery.trackerRecords]
  for (const document of discovery.documents) {
    if (discovery.emptyDocumentIds.has(document._id)) continue
    if (discovery.unmappedDocumentIds.has(document._id) || discovery.ambiguousDocumentIds.has(document._id)) continue
    const route = discovery.routeByDocumentId.get(document._id)
    const text = discovery.textByDocumentId.get(document._id)
    if (!route || text === undefined) throw new Error('invalid_huly_document')
    records.push(...toKnowledgeRecords(document, route, text, options.baseUrl, options.workspace, producerAccountId))
  }
  records.sort((left, right) => left.id.localeCompare(right.id))
  return { records, discovery }
}

async function discoverCorpus(
  client: HulyBackfillClient,
  read: <T>(operation: () => Promise<T>) => Promise<T>,
  maxPages: number,
  pageSize: number,
  baseUrl: string,
  workspace: string,
  measuredAt: number
): Promise<CorpusDiscovery> {
  const projectDocuments = await enumerateClass(client, read, 'tracker:class:Project', { archived: false }, maxPages, pageSize)
  if (projectDocuments.length === 0) throw new Error('active_huly_projects_not_found')
  const identifiers = new Set<string>()
  const projects = projectDocuments.map((project) => {
    if (typeof project.identifier !== 'string' || !project.identifier.trim() || typeof project.name !== 'string' || !project.name.trim() || project.archived !== false) {
      throw new Error('invalid_huly_project')
    }
    const identifier = project.identifier.trim()
    const normalizedIdentifier = normalizeHulyName(identifier)
    if (identifiers.has(normalizedIdentifier)) throw new Error('invalid_huly_project')
    identifiers.add(normalizedIdentifier)
    if (!project._id.trim()) throw new Error('invalid_huly_project')
    const revision = projectSourceRevision(project)
    const modifiedOn = projectSourceTimestamp(project)
    return { projectId: project._id, identifier, teamspaceId: '', name: project.name.trim(), revision, modifiedOn }
  })
  const statusDocuments = await enumerateClass(client, read, 'tracker:class:IssueStatus', {}, maxPages, pageSize)
  const statusNames = new Map<string, string>()
  for (const status of statusDocuments) {
    if (!status._id.trim() || typeof status.name !== 'string' || !status.name.trim()) continue
    statusNames.set(status._id, status.name.trim())
  }
  const trackerRecords: KnowledgeRecord[] = []
  let issuesEnumerated = 0
  let issuesExcluded = 0
  for (const project of projects) {
    const issueDocuments = await enumerateClass(client, read, 'tracker:class:Issue', { space: project.projectId }, maxPages, pageSize)
    issuesEnumerated += issueDocuments.length
    const validIssues: Array<{
      document: HulyDocument; identifier: string; statusName: string; title: string; priority: string
      assignee: TrackerAssignee; dueDate?: string; revision: string; modifiedOn: number
    }> = []
    for (const issue of issueDocuments) {
      const statusName = typeof issue.status === 'string' ? statusNames.get(issue.status) : undefined
      const title = typeof issue.title === 'string' ? issue.title.trim() : ''
      if (issue.space !== project.projectId || !statusName || !title) {
        issuesExcluded += 1
        continue
      }
      try {
        const identifier = typeof issue.identifier === 'string' && issue.identifier.trim() ? issue.identifier.trim() : title
        const assignee = await resolveTrackerAssignee(client, read, issue.assignee)
        const dueDate = normaliseDueDate(issue.dueDate)
        validIssues.push({
          document: issue, identifier, statusName, title, priority: issuePriority(issue.priority), assignee,
          ...(dueDate ? { dueDate } : {}), revision: sourceRevision(issue), modifiedOn: sourceTimestamp(issue)
        })
      } catch {
        issuesExcluded += 1
      }
    }
    trackerRecords.push(...toTrackerKnowledgeRecords(project, validIssues, baseUrl, workspace, measuredAt))
  }
  const teamspaces = await enumerateClass(client, read, 'document:class:Teamspace', { archived: false }, maxPages, pageSize)
  const projectsByName = new Map<string, typeof projects>()
  for (const project of projects) {
    const normalized = normalizeHulyName(project.name)
    projectsByName.set(normalized, [...(projectsByName.get(normalized) ?? []), project])
  }
  const routesByTeamspace = new Map<string, ProjectRoute[]>()
  const globalMeetingTeamspaceIds = new Set<string>()
  for (const teamspace of teamspaces) {
    if (typeof teamspace.name !== 'string' || !teamspace.name.trim() || teamspace.archived !== false) throw new Error('invalid_huly_teamspace')
    if (normalizeHulyName(teamspace.name) === 'meetings') globalMeetingTeamspaceIds.add(teamspace._id)
    const matches = projectsByName.get(normalizeHulyName(teamspace.name)) ?? []
    routesByTeamspace.set(teamspace._id, matches.map((project) => ({ ...project, teamspaceId: teamspace._id })))
  }
  const documents = await enumerateClass(client, read, 'document:class:Document', {}, maxPages, pageSize)
  const documentsById = new Map(documents.map((document) => [document._id, document]))
  const emptyDocumentIds = new Set<string>()
  const unmappedDocumentIds = new Set<string>()
  const ambiguousDocumentIds = new Set<string>()
  const textByDocumentId = new Map<string, string>()
  const routeByDocumentId = new Map<string, ProjectRoute>()
  for (const document of documents) {
    if (document.archived === true || document.deleted === true) {
      unmappedDocumentIds.add(document._id)
      continue
    }
    const text = await resolveMarkup(client, document, read)
    if (text === undefined) {
      emptyDocumentIds.add(document._id)
      continue
    }
    textByDocumentId.set(document._id, text)
    let routes = typeof document.space === 'string' ? routesByTeamspace.get(document.space) ?? [] : []
    if (routes.length === 0 && typeof document.space === 'string' && globalMeetingTeamspaceIds.has(document.space)
      && typeof document.parent === 'string') {
      const connectionRoot = documentsById.get(document.parent)
      routes = connectionRoot?.parent === 'document:ids:NoParent' && typeof connectionRoot.space === 'string'
        ? routesByTeamspace.get(connectionRoot.space) ?? []
        : []
    }
    if (routes.length === 0) unmappedDocumentIds.add(document._id)
    else if (routes.length > 1) ambiguousDocumentIds.add(document._id)
    else routeByDocumentId.set(document._id, routes[0] as ProjectRoute)
  }
  return {
    projects,
    trackerRecords,
    issuesEnumerated,
    issuesExcluded,
    documents, textByDocumentId, routeByDocumentId, emptyDocumentIds, unmappedDocumentIds, ambiguousDocumentIds
  }
}

async function enumerateClass(
  client: HulyBackfillClient,
  read: <T>(operation: () => Promise<T>) => Promise<T>,
  objectClass: string,
  baseQuery: Record<string, unknown>,
  maxPages: number,
  pageSize: number
): Promise<HulyDocument[]> {
  const all = new Map<string, HulyDocument>()
  let cursor: string | undefined
  for (let pageNumber = 0; ; pageNumber += 1) {
    if (pageNumber >= maxPages) throw new Error('backfill_page_limit_reached')
    const query = cursor === undefined ? baseQuery : { ...baseQuery, _id: { $gt: cursor } }
    const page = await read(() => client.findAll(objectClass, query, { limit: pageSize, sort: { _id: 1 } }))
    for (const document of page) {
      if (!document._id.trim()) throw new Error('invalid_huly_page')
      const existing = all.get(document._id)
      if (existing && JSON.stringify(existing) !== JSON.stringify(document)) throw new Error('invalid_huly_page')
      all.set(document._id, document)
    }
    const last = page.at(-1)?._id
    if (page.length < pageSize || !last) break
    if (cursor !== undefined && last <= cursor) throw new Error('invalid_huly_page')
    cursor = last
  }
  return [...all.values()].sort((left, right) => left._id.localeCompare(right._id))
}

export async function runBackfillCli(
  env: NodeJS.ProcessEnv = process.env,
  args: string[] = process.argv.slice(2),
  dependencies: BackfillDependencies = {},
  output: BackfillOutput = {
    stdout: (line) => { process.stdout.write(line) },
    stderr: (line) => { process.stderr.write(line) }
  }
): Promise<number> {
  try {
    output.stdout(`${JSON.stringify(await runBackfill(env, args, dependencies))}\n`)
    return 0
  } catch (error) {
    output.stderr(`${JSON.stringify({
      error: redactBackfillError(error),
      clientDiagnosticsSuppressed: error instanceof BackfillFailure ? error.clientDiagnosticsSuppressed : 0
    })}\n`)
    return 1
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runBackfillCli().then((exitCode) => { process.exitCode = exitCode }).catch(() => {
    process.stderr.write(`${JSON.stringify({ error: 'backfill_failed', clientDiagnosticsSuppressed: 0 })}\n`)
    process.exitCode = 1
  })
}

async function connectSuppressingDiagnostics(
  connect: NonNullable<BackfillDependencies['connect']>,
  url: string,
  options: { email: string; password: string; workspace: string }
): Promise<{ client: HulyBackfillClient; clientDiagnosticsSuppressed: number }> {
  let releaseSuppression!: () => void
  const precedingSuppression = diagnosticSuppressionTail
  diagnosticSuppressionTail = new Promise<void>((resolve) => { releaseSuppression = resolve })
  await precedingSuppression
  let suppressed = 0
  const countSuppressed = (): void => { suppressed += 1 }
  const original = {
    stdoutWrite: process.stdout.write,
    stderrWrite: process.stderr.write,
    log: console.log,
    info: console.info,
    debug: console.debug,
    warn: console.warn,
    error: console.error,
    trace: console.trace,
    dir: console.dir
  }
  const suppressWrite = ((...args: unknown[]) => {
    countSuppressed()
    const callback = args.at(-1)
    if (typeof callback === 'function') queueMicrotask(() => { (callback as () => void)() })
    return true
  }) as typeof process.stdout.write
  const suppressConsole = ((..._args: unknown[]) => { countSuppressed() }) as typeof console.log
  try {
    // The third-party client writes raw model identifiers while connecting. The
    // backfill CLI is single-purpose, so suppress only this bounded initialization.
    process.stdout.write = suppressWrite
    process.stderr.write = suppressWrite as typeof process.stderr.write
    console.log = suppressConsole
    console.info = suppressConsole
    console.debug = suppressConsole
    console.warn = suppressConsole
    console.error = suppressConsole
    console.trace = suppressConsole
    console.dir = suppressConsole as typeof console.dir
    return { client: await connect(url, options), clientDiagnosticsSuppressed: suppressed }
  } catch {
    throw new BackfillFailure('huly_connection_failed', suppressed)
  } finally {
    process.stdout.write = original.stdoutWrite
    process.stderr.write = original.stderrWrite
    console.log = original.log
    console.info = original.info
    console.debug = original.debug
    console.warn = original.warn
    console.error = original.error
    console.trace = original.trace
    console.dir = original.dir
    releaseSuppression()
  }
}

async function resolveMarkup(client: HulyBackfillClient, document: { _id: string; [key: string]: unknown }, read: <T>(operation: () => Promise<T>) => Promise<T>): Promise<string | undefined> {
  if (document.content === null) return undefined
  if (typeof document.content !== 'string') throw new Error('invalid_huly_document')
  const content = client.fetchMarkup
    ? await read(() => client.fetchMarkup!('document:class:Document', document._id, 'content', document.content as string, 'markdown'))
    : document.content
  if (typeof content !== 'string') throw new Error('invalid_huly_document')
  if (!content.trim()) return undefined
  return content
}

async function resolveTrackerAssignee(
  client: HulyBackfillClient,
  read: <T>(operation: () => Promise<T>) => Promise<T>,
  value: unknown
): Promise<TrackerAssignee> {
  if (value === null || value === undefined || value === '') return { state: 'unassigned' }
  if (typeof value !== 'string' || value.length > 256) return { state: 'unresolved' }
  const person = await read(() => client.findOne('contact:class:Person', { _id: value }, { projection: { _id: 1, name: 1 } }))
  if (!person || typeof person.name !== 'string') return { state: 'unresolved' }
  const displayName = person.name.normalize('NFKC').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 256)
  return displayName ? { state: 'assigned', displayName } : { state: 'unresolved' }
}

function normaliseDueDate(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const instant = typeof value === 'number' ? new Date(value) : typeof value === 'string' ? new Date(value) : undefined
  if (!instant || Number.isNaN(instant.getTime())) return undefined
  return instant.toISOString().slice(0, 10)
}

function normalizeHulyName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US')
}

function toKnowledgeRecords(
  document: { _id: string; [key: string]: unknown },
  route: ProjectRoute,
  text: string,
  baseUrl: string,
  workspace: string,
  producerAccountId?: string
): KnowledgeRecord[] {
  const revision = String(document._rev ?? document.modifiedOn ?? '')
  const teamspaceId = typeof document.space === 'string' ? document.space : route.teamspaceId
  const title = typeof document.title === 'string' && document.title.trim() ? document.title : document._id
  if (!revision || !teamspaceId) throw new Error('invalid_huly_document_provenance')
  const occurredAt = new Date(typeof document.modifiedOn === 'number' ? document.modifiedOn : Number(document.modifiedOn)).toISOString()
  const chunks = chunkMarkup(text, 4_000)
  const baseEvidenceId = `huly:document:${document._id}:${revision}`
  const sourceId = `huly:document:${document._id}`
  const producerOwned = producerAccountId !== undefined
    && document.createdBy === producerAccountId && document.modifiedBy === producerAccountId
  const typedClaims = producerOwned ? supportedMeetingClaims(text, route.name, { requireProducerTemplate: true }) : []
  const rawRecords = chunks.map((chunk, index): KnowledgeRecord => {
    const evidenceId = chunks.length === 1 ? baseEvidenceId : `${baseEvidenceId}:chunk:${String(index + 1).padStart(4, '0')}`
    return {
      id: evidenceId, projectId: route.projectId, allowedPrincipals: [projectPrincipal(route.projectId)], kind: 'document', title, text: chunk,
      // When the document was last written. Without it "yesterday's meeting"
      // matches on the word "meeting" alone, which happens to be right while a
      // project has one meeting and silently wrong the moment it has two.
      facets: { occurredAt },
      evidence: [{
        evidenceId, sourceId, occurredAt, quote: chunk,
        displayLabel: `Space Document — ${title}`,
        url: `${baseUrl.replace(/\/$/, '')}/workbench/${encodeURIComponent(workspace)}/document/${encodeURIComponent(document._id)}`,
        hulyObjectId: document._id, hulyRevision: revision, hulyTeamspaceId: teamspaceId, hulyProjectId: route.projectId
      }]
    }
  })
  if (typedClaims.length === 0) return rawRecords
  const canonicalRevision = hulyDocumentRevision(document)
  const meeting = backfillMeetingIdentity(text, title, route.projectId, workspace)
  if (!meeting) return rawRecords
  const canonicalUrl = buildDocumentUrl(baseUrl, workspace, title, document._id)
  const typedSourceId = `hd:${base64url(workspace)}:${base64url(document._id)}`
  const bundleHash = createHash('sha256').update(JSON.stringify([
    sourceId, canonicalRevision, typedClaims.map(({ claim, quote }) => [claim, quote])
  ])).digest('hex')
  const claimRecord: KnowledgeRecord = {
    id: `${baseEvidenceId}:claim:${bundleHash}`,
    projectId: route.projectId,
    allowedPrincipals: [projectPrincipal(route.projectId)],
    kind: 'meeting',
    title: `${route.name} meeting claims`,
    text: typedClaims.map(({ quote }) => quote).join('\n'),
    evidence: typedClaims.map(({ quote }, claimIndex) => {
      const claimHash = createHash('sha256').update(JSON.stringify([
        sourceId, canonicalRevision, claimIndex, quote
      ])).digest('hex')
      return {
        evidenceId: `ev:backfill-meeting:${claimHash}`, sourceId: typedSourceId,
        occurredAt: meeting.scheduledStart, quote, semanticRole: 'declarative' as const,
        displayLabel: `Space Meeting — ${route.name}`, url: canonicalUrl,
        hulyObjectId: document._id, hulyRevision: canonicalRevision,
        hulyTeamspaceId: teamspaceId, hulyProjectId: route.projectId
      }
    }),
    provenance: {
      workspaceId: workspace, sourceId: typedSourceId, revision: canonicalRevision,
      teamspaceId, documentId: document._id, canonicalUrl, meeting
    }
  }
  return [...rawRecords, claimRecord]
}

function toTrackerKnowledgeRecords(
  project: ProjectRoute,
  issues: Array<{
    document: HulyDocument; identifier: string; statusName: string; title: string; priority: string
    assignee: TrackerAssignee; dueDate?: string; revision: string; modifiedOn: number
  }>,
  baseUrl: string,
  workspace: string,
  measuredAt: number
): KnowledgeRecord[] {
  const statusCounts = new Map<string, number>()
  for (const issue of issues) statusCounts.set(issue.statusName, (statusCounts.get(issue.statusName) ?? 0) + 1)
  const counts = [...statusCounts]
    .sort(([left], [right]) => statusOrder(left) - statusOrder(right) || left.localeCompare(right))
    .map(([status, count]) => `${count} ${status}`)
    .join(', ')
  const orderedIssues = [...issues].sort((left, right) => left.document._id.localeCompare(right.document._id))
  const current = orderedIssues.filter(({ statusName }) => normalizeHulyName(statusName) !== 'done')
  const currentText = current.length === 0
    ? 'No current non-done issues.'
    : `Currently in progress or todo: ${current.map(({ title, statusName, priority }) => `${title} (${statusName}, ${priority})`).join('; ')}.`
  const triageInbox = normalizeHulyName(project.identifier) === 'meet'
    ? triageHygiene(current, measuredAt)
    : undefined
  const triageQuote = triageInbox
    ? ` Triage hygiene measured ${triageInbox.measuredAt}: ${triageInbox.staleCount} of ${current.length} pending items have had no update for at least ${triageInbox.staleAfterDays} days; oldest pending age ${triageInbox.oldestPendingAgeDays} full days.`
    : ''
  const summaryQuote = `Project ${project.name} status — ${issues.length} total${counts ? `: ${counts}` : ''}. ${currentText}${triageQuote}`
  const summaryRevision = createHash('sha256').update(JSON.stringify({
    projectRevision: project.revision,
    issues: orderedIssues.map(({ document, identifier, revision, statusName, title, priority, assignee, dueDate }) => ({
      id: document._id, identifier, revision, statusName, title, priority, assignee, dueDate
    })),
    triageInbox
  })).digest('hex')
  const summaryEvidenceId = `huly:tracker-project:${project.projectId}:${summaryRevision}`
  const projectUrl = `${baseUrl.replace(/\/$/, '')}/workbench/${encodeURIComponent(workspace)}/tracker/${encodeURIComponent(project.identifier)}`
  const records: KnowledgeRecord[] = [{
    id: summaryEvidenceId,
    projectId: project.projectId,
    allowedPrincipals: [projectPrincipal(project.projectId)],
    kind: 'project',
    title: `${project.name} project status`,
    text: summaryQuote,
    evidence: [{
      evidenceId: summaryEvidenceId,
      sourceId: `huly:tracker-project:${project.projectId}`,
      occurredAt: new Date(Math.max(project.modifiedOn, ...orderedIssues.map(({ modifiedOn }) => modifiedOn))).toISOString(),
      quote: summaryQuote,
      url: projectUrl,
      displayLabel: `Space Tracker — ${project.name}`,
      trackerFacts: {
        projectName: project.name,
        totalCount: issues.length,
        pendingItems: current.map(({ identifier, title, statusName, priority, assignee, dueDate }) => ({
          identifier, title, status: statusName, priority, assignee, ...(dueDate ? { dueDate } : {})
        })),
        ...(triageInbox === undefined ? {} : { triageInbox })
      },
      hulyObjectId: project.projectId,
      hulyRevision: summaryRevision,
      hulyProjectId: project.projectId
    }]
  }]
  for (const issue of orderedIssues) {
    const assigneeText = issue.assignee.state === 'assigned' ? ` Assigned to ${issue.assignee.displayName}.`
      : issue.assignee.state === 'unassigned' ? ' Unassigned.' : ' Assignee unresolved.'
    const dueText = issue.dueDate ? ` Due: ${issue.dueDate}.` : ''
    const quote = `${project.name} issue ${issue.identifier}: ${issue.title}. Status: ${issue.statusName}. Priority: ${issue.priority}.${assigneeText}${dueText}`
    const evidenceId = `huly:tracker-issue:${issue.document._id}:${issue.revision}`
    records.push({
      id: evidenceId,
      projectId: project.projectId,
      allowedPrincipals: [projectPrincipal(project.projectId)],
      kind: 'issue',
      title: `${issue.identifier} ${project.name}: ${issue.title}`,
      text: quote,
      // The same values the quote renders as prose, kept queryable. Tracker is the
      // authority for issue state, so these are carried exactly as it declares
      // them and never normalised into a guess.
      facets: {
        status: issue.statusName,
        priority: issue.priority,
        identifier: issue.identifier,
        assignee: issue.assignee.state === 'assigned' ? issue.assignee.displayName
          : issue.assignee.state === 'unassigned' ? 'unassigned' : 'unresolved',
        occurredAt: new Date(issue.modifiedOn).toISOString(),
        ...(issue.dueDate ? { dueDate: issue.dueDate } : {})
      },
      evidence: [{
        evidenceId,
        sourceId: `huly:tracker-issue:${issue.document._id}`,
        occurredAt: new Date(issue.modifiedOn).toISOString(),
        quote,
        url: `${projectUrl}/${encodeURIComponent(typeof issue.document.identifier === 'string' ? issue.document.identifier : issue.document._id)}`,
        displayLabel: `Space Tracker — ${issue.identifier}`,
        trackerIssueFacts: {
          projectName: project.name, identifier: issue.identifier, title: issue.title, status: issue.statusName,
          priority: issue.priority, assignee: issue.assignee, ...(issue.dueDate ? { dueDate: issue.dueDate } : {})
        },
        hulyObjectId: issue.document._id,
        hulyRevision: issue.revision,
        hulyProjectId: project.projectId
      }]
    })
  }
  return records
}

function sourceRevision(document: HulyDocument): string {
  const revision = document._rev ?? document.modifiedOn
  if ((typeof revision !== 'string' && typeof revision !== 'number') || String(revision).trim() === '') throw new Error('invalid_huly_tracker_provenance')
  return String(revision)
}

function projectSourceRevision(project: HulyDocument): string {
  try { return sourceRevision(project) } catch {
    return createHash('sha256').update(JSON.stringify({
      _id: project._id, identifier: project.identifier, name: project.name, archived: project.archived
    })).digest('hex')
  }
}

function projectSourceTimestamp(project: HulyDocument): number {
  try { return sourceTimestamp(project) } catch { return 0 }
}

function sourceTimestamp(document: HulyDocument): number {
  const value = Number(document.modifiedOn)
  if (!Number.isFinite(value) || value < 0) throw new Error('invalid_huly_tracker_provenance')
  return value
}

function issuePriority(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value.trim()
  const priorities: Record<number, string> = { 0: 'No priority', 1: 'Urgent', 2: 'High', 3: 'Medium', 4: 'Low' }
  if (typeof value === 'number' && priorities[value]) return priorities[value]
  throw new Error('invalid_huly_issue')
}

function statusOrder(value: string): number {
  return ({ 'in progress': 0, todo: 1, done: 2 } as Record<string, number>)[normalizeHulyName(value)] ?? 1
}

function triageHygiene(
  issues: Array<{ modifiedOn: number }>,
  measuredAt: number
): { measuredAt: string; staleAfterDays: number; staleCount: number; oldestPendingAgeDays: number } {
  const staleAfterDays = 7
  const ages = issues.map(({ modifiedOn }) => Math.max(0, Math.floor((measuredAt - modifiedOn) / 86_400_000)))
  return {
    measuredAt: new Date(measuredAt).toISOString(),
    staleAfterDays,
    staleCount: ages.filter((age) => age >= staleAfterDays).length,
    oldestPendingAgeDays: ages.reduce((oldest, age) => Math.max(oldest, age), 0)
  }
}

function startOfUtcDay(value: number): number {
  const date = new Date(value)
  if (!Number.isFinite(value) || Number.isNaN(date.getTime())) throw new Error('invalid_backfill_clock')
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

function chunkMarkup(text: string, maximum: number): string[] {
  const chunks: string[] = []
  let current = ''
  for (const paragraph of text.split(/\n{2,}/)) {
    const pieces = paragraph.length <= maximum
      ? [paragraph]
      : Array.from({ length: Math.ceil(paragraph.length / maximum) }, (_, index) => paragraph.slice(index * maximum, (index + 1) * maximum))
    for (const piece of pieces) {
      const combined = current ? `${current}\n\n${piece}` : piece
      if (combined.length > maximum && current) {
        chunks.push(current)
        current = piece
      } else current = combined
    }
  }
  if (current) chunks.push(current)
  return chunks
}

function backfillMeetingIdentity(
  markup: string,
  title: string,
  projectId: string,
  workspace: string
): { occurrenceId: string; seriesId: string; scheduledStart: string; end: string } | undefined {
  const titleMatch = /^(.*\S) — (\d{4}-\d{2}-\d{2})$/.exec(title)
  if (!titleMatch) return undefined
  const transcript = markup.split(/^## Transcript\s*$/m)[1]
  if (!transcript) return undefined
  const times = [...transcript.matchAll(/^\*\*[^*\r\n]{1,200}\*\* \[(\d{2}:\d{2}:\d{2})\]: /gm)]
    .map((match) => match[1]!)
  if (times.length === 0) return undefined
  const instants = times.map((time) => `${titleMatch[2]}T${time}.000Z`)
  if (instants.some((instant) => Number.isNaN(Date.parse(instant)))) return undefined
  const seriesKey = createHash('sha256').update(JSON.stringify([projectId, titleMatch[1]])).digest('hex')
  const seriesId = `ms:${base64url(workspace)}:${seriesKey}`
  const occurrenceHash = createHash('sha256').update(JSON.stringify([seriesId, titleMatch[2]])).digest('hex')
  return {
    occurrenceId: `mo:${base64url(workspace)}:${occurrenceHash}`,
    seriesId,
    scheduledStart: instants[0]!,
    end: instants.at(-1)!
  }
}

function base64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

function buildDocumentUrl(baseUrl: string, workspace: string, title: string, id: string): string {
  const slug = title.toLowerCase()
    .replace(/[^a-z0-9.\-\s]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '')
  return `${baseUrl.replace(/\/+$/, '')}/workbench/${workspace}/document/${slug ? `${slug}-` : ''}${id}`
}

function approvedSlackUsers(value: string): string[] {
  const users = [...new Set(value.split(',').map((item) => item.trim()).filter(Boolean))].sort()
  if (users.length === 0 || users.some((id) => !/^U[A-Z0-9]+$/.test(id))) throw new Error('invalid_approved_slack_users')
  return users
}

async function writeIdentitiesAtomically(path: string, teamId: string, users: string[], projectIds: string[]): Promise<void> {
  const identities = Object.fromEntries(users.map((userId) => [`${teamId}:${userId}`, {
    subject: `slack:${teamId}:${userId}`, principals: projectIds.map(projectPrincipal), projectIds
  }]))
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(identities)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, path)
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

function boundedInteger(value: string, minimum: number, maximum: number): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) throw new Error('invalid_backfill_limit')
  return parsed
}

async function boundedRead<T>(operation: () => Promise<T>, attempts: number, timeoutMs: number, delayMs: number): Promise<T> {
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

export function redactBackfillError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'backfill_failed'
  if (/^[A-Z0-9_]+ is required$/.test(message)) return message
  return SAFE_ERROR_CODES.has(message) ? message : 'backfill_failed'
}

const SAFE_ERROR_CODES = new Set([
  'backfill_page_limit_reached', 'huly_read_timeout', 'invalid_approved_slack_users', 'invalid_backfill_limit', 'invalid_huly_page',
  'invalid_huly_document', 'invalid_huly_document_provenance', 'invalid_huly_project', 'invalid_huly_teamspace',
  'invalid_huly_issue', 'invalid_huly_issue_status', 'invalid_huly_tracker_provenance',
  'active_huly_projects_not_found', 'huly_connection_failed', 'invalid_backfill_clock'
])
