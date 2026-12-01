import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import { isMeetingClaim } from '@nester/core'
import { connectHuly, hulyDocumentRevision } from '@nester/huly'
import type { KnowledgeRecord } from '@nester/knowledge'
import type { KnowledgeChangeReference } from './incremental-indexing.js'
import { producerClaimsMatch, supportedMeetingClaims } from './meeting-claims.js'
import { projectPrincipal } from './membership.js'
import { buildCorpusRecords, type HulyBackfillClient } from './backfill.js'

interface AuthorityClient {
  findOne(objectClass: string, query: Record<string, unknown>): Promise<(Record<string, unknown> & { _id: string }) | undefined>
  findAll?(objectClass: string, query: Record<string, unknown>): Promise<Array<Record<string, unknown> & { _id: string }>>
  fetchMarkup?(objectClass: string, objectId: string, attribute: string, reference: string, format: 'markdown'): Promise<string>
  close(): Promise<void>
}

export interface KnowledgeAuthorityConfig {
  host: string
  port: number
  maxBodyBytes: number
  secret: string
  identitiesFile: string
  hulyUrl: string
  workspaceId: string
}

export function createKnowledgeAuthorityService(
  config: KnowledgeAuthorityConfig,
  dependencies: { connect(): Promise<AuthorityClient> }
): { start(): Promise<string>; stop(): Promise<void> } {
  if (config.secret.length < 16 || config.maxBodyBytes < 1 || config.maxBodyBytes > 1_000_000
    || !config.workspaceId || !isCanonicalHttpsOrigin(config.hulyUrl)) {
    throw new Error('invalid_knowledge_authority_config')
  }
  let server: Server | undefined
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method === 'GET' && request.url === '/health') return sendJson(response, 200, { status: 'ok' })
    if (request.method !== 'POST' || !['/v1/fetch-revision', '/v1/membership', '/v1/projects', '/v1/project-records'].includes(request.url ?? '')) {
      return sendJson(response, 404, { error: 'not_found' })
    }
    const bearer = request.headers.authorization
    if (!bearer?.startsWith('Bearer ') || !constantTimeEqual(bearer.slice(7), config.secret)) {
      return sendJson(response, 401, { error: 'unauthorized' })
    }
    if (request.url === '/v1/project-records') {
      try {
        const body: unknown = JSON.parse((await readBody(request, config.maxBodyBytes)).toString('utf8'))
        if (!isRecord(body) || typeof body.projectId !== 'string' || body.projectId.trim().length === 0) {
          return sendJson(response, 400, { error: 'invalid_project_records_request' })
        }
        return sendJson(response, 200, {
          records: await fetchProjectRecords(body.projectId, config, dependencies.connect)
        })
      } catch {
        return sendJson(response, 503, { error: 'project_records_unavailable' })
      }
    }
    if (request.url === '/v1/projects') {
      try {
        return sendJson(response, 200, { projects: await fetchActiveProjects(dependencies.connect) })
      } catch {
        return sendJson(response, 503, { error: 'projects_unavailable' })
      }
    }
    if (request.url === '/v1/membership') {
      try {
        const body: unknown = JSON.parse((await readBody(request, config.maxBodyBytes)).toString('utf8'))
        if (!isRecord(body) || typeof body.email !== 'string' || !isPlausibleEmail(body.email)) {
          return sendJson(response, 400, { error: 'invalid_membership_request' })
        }
        return sendJson(response, 200, await fetchProjectMembership(body.email, dependencies.connect))
      } catch {
        return sendJson(response, 503, { error: 'membership_unavailable' })
      }
    }
    try {
      const reference = parseReference(JSON.parse((await readBody(request, config.maxBodyBytes)).toString('utf8')))
      const record = await fetchMeetingRecord(reference, config, dependencies.connect)
      response.setHeader('x-knowledge-claims-rejected', String((reference.claims?.length ?? 0)
        - record.evidence.filter(({ semanticRole }) => semanticRole === 'declarative').length))
      return sendJson(response, 200, record)
    } catch (error) {
      const reason = error instanceof Error && AUTHORITY_REJECTIONS.has(error.message) ? error.message : undefined
      return reason
        ? sendJson(response, 409, { error: 'authority_rejected', reason })
        : sendJson(response, 503, { error: 'authority_unavailable' })
    }
  }
  return {
    async start() {
      server = createServer((request, response) => { void handle(request, response) })
      await new Promise<void>((resolve, reject) => {
        server?.once('error', reject)
        server?.listen(config.port, config.host, resolve)
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('no_tcp_address')
      return `http://${address.address}:${address.port}`
    },
    async stop() {
      if (!server) return
      const current = server
      server = undefined
      await new Promise<void>((resolve, reject) => current.close((error) => error ? reject(error) : resolve()))
    }
  }
}

export interface ProjectMembership {
  /** Empty when the address matches no Huly account at all. */
  found: boolean
  projectIds: string[]
  /**
   * The person's name as Space records it, which is what Tracker writes on an
   * assignee — "Pandurangi,Abishek". Absent when Space has no contact for them,
   * in which case a question about "me" cannot be answered rather than guessed.
   */
  displayName?: string
}

/**
 * Which active Tracker projects an email address is a member of, read-only.
 *
 * Huly holds no email on the account itself: an address is a `SocialIdentity` of
 * type `email` attached to a Person, and the account uuid that appears in a
 * project's `members` is a second `SocialIdentity` of type `huly` on that same
 * Person. Both hops are needed to answer "is this person on this project".
 */
async function fetchProjectMembership(
  email: string,
  connect: () => Promise<AuthorityClient>
): Promise<ProjectMembership> {
  const client = await connect()
  try {
    if (!client.findAll) throw new Error('membership_unavailable')
    const identities = await client.findAll('contact:class:SocialIdentity', {})
    const normalized = email.normalize('NFKC').trim().toLowerCase()
    const person = identities.find((identity) => identity.type === 'email'
      && typeof identity.value === 'string' && identity.value.trim().toLowerCase() === normalized)?.attachedTo
    if (typeof person !== 'string') return { found: false, projectIds: [] }
    const account = identities.find((identity) => identity.type === 'huly' && identity.attachedTo === person)?.value
    if (typeof account !== 'string') return { found: false, projectIds: [] }
    const projects = await client.findAll('tracker:class:Project', { archived: false })
    // The name Tracker writes on an assignee, so "what is on me" can be answered.
    // Space stores a person as "Surname,Forename"; an email cannot be matched
    // against that without asking Space who the email belongs to.
    const contact = client.findOne ? await client.findOne('contact:class:Person', { _id: person }) : undefined
    const displayName = typeof contact?.name === 'string' ? contact.name : undefined
    return {
      found: true,
      ...(displayName === undefined ? {} : { displayName }),
      projectIds: projects
        .filter((project) => project.archived === false
          && Array.isArray(project.members) && (project.members as unknown[]).includes(account))
        .map((project) => project._id)
        .sort()
    }
  } finally { await client.close() }
}

export interface ActiveProject {
  projectId: string
  identifier: string
  name: string
}

/** Active Tracker projects, so a channel can be linked by the identifier people type. */
async function fetchActiveProjects(connect: () => Promise<AuthorityClient>): Promise<ActiveProject[]> {
  const client = await connect()
  try {
    if (!client.findAll) throw new Error('projects_unavailable')
    return (await client.findAll('tracker:class:Project', { archived: false }))
      .filter((project) => project.archived === false
        && typeof project.identifier === 'string' && project.identifier.trim()
        && typeof project.name === 'string' && project.name.trim())
      .map((project) => ({
        projectId: project._id,
        identifier: (project.identifier as string).trim(),
        name: (project.name as string).trim()
      }))
      .sort((left, right) => left.identifier.localeCompare(right.identifier))
  } finally { await client.close() }
}

/**
 * Everything currently readable for one project, built by the same corpus rules the
 * backfill uses. A sweep replaces a project's records wholesale, so a deleted
 * document disappears rather than lingering as an orphan.
 */
async function fetchProjectRecords(
  projectId: string,
  config: KnowledgeAuthorityConfig,
  connect: () => Promise<AuthorityClient>
): Promise<KnowledgeRecord[]> {
  const client = await connect()
  try {
    const { records } = await buildCorpusRecords(client as unknown as HulyBackfillClient,
      async (operation) => operation(), {
        maxPages: 100, pageSize: 100, baseUrl: config.hulyUrl,
        workspace: config.workspaceId, measuredAt: Date.now()
      })
    return records.filter((record) => record.projectId === projectId)
  } finally { await client.close() }
}

function isPlausibleEmail(value: string): boolean {
  const trimmed = value.trim()
  return trimmed === value && trimmed.length > 2 && trimmed.length <= 254 && /^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(trimmed)
}

async function fetchMeetingRecord(
  reference: KnowledgeChangeReference,
  config: KnowledgeAuthorityConfig,
  connect: () => Promise<AuthorityClient>
): Promise<KnowledgeRecord> {
  const client = await connect()
  try {
    const document = await client.findOne('document:class:Document', { _id: reference.documentId })
    const teamspace = await client.findOne('document:class:Teamspace', { _id: reference.teamspaceId })
    const project = await client.findOne('tracker:class:Project', { _id: reference.projectId })
    if (!document || !teamspace || !project || document._id !== reference.documentId
      || teamspace._id !== reference.teamspaceId || project._id !== reference.projectId
      || reference.workspaceId !== config.workspaceId
      || reference.sourceId !== `hd:${base64url(config.workspaceId)}:${base64url(reference.documentId as string)}`
      || teamspace.archived === true || project.archived === true
      || document.archived === true || document.deleted === true
      || document.space !== reference.teamspaceId
      || normalizeName(teamspace.name) === '' || normalizeName(teamspace.name) !== normalizeName(project.name)
      || typeof document.content !== 'string' || !client.fetchMarkup) throw new Error('authority_mismatch')
    if (hulyDocumentRevision(document) !== reference.revision) throw new Error('authority_revision_mismatch')
    const title = typeof document.title === 'string' && document.title.trim() ? document.title.trim() : document._id
    const projectName = trustedDisplayName(project.name)
    if (!projectName) throw new Error('authority_project_name_invalid')
    if (reference.canonicalUrl !== buildDocumentUrl(config.hulyUrl, config.workspaceId, title, document._id)) {
      throw new Error('authority_url_mismatch')
    }
    const markup = await client.fetchMarkup('document:class:Document', document._id, 'content', document.content, 'markdown')
    const text = analysisOnly(markup)
    // A record is readable by the project's members, resolved live at question
    // time. Baking a user list in here would freeze access at backfill time and
    // survive someone being removed from the project in Huly.
    const principals = [projectPrincipal(reference.projectId)]
    const claims = reference.claims ?? []
    if (claims.length > 0 && !producerClaimsMatch(markup, claims)) {
      throw new Error('authority_claims_unsupported')
    }
    const supportedClaims = claims.length > 0 ? supportedMeetingClaims(markup, projectName, { producerClaims: claims }) : []
    // A failed proposition is withheld, not a reason to discard every supported
    // proposition in this meeting. With no supported claim the record stays raw.
    const quotes = supportedClaims.length > 0 ? supportedClaims.map(({ quote }) => quote) : [text]
    return {
      id: `meeting:${reference.documentId}`,
      projectId: reference.projectId,
      allowedPrincipals: principals,
      kind: 'meeting',
      title,
      text,
      evidence: quotes.map((quote, index) => ({
        evidenceId: `ev:meeting:${createHash('sha256').update(JSON.stringify([
          reference.sourceId, reference.revision, index, quote
        ])).digest('hex')}`,
        sourceId: reference.sourceId, occurredAt: reference.meetingStart ?? reference.observedAt,
        quote, ...(supportedClaims.length > 0 ? { semanticRole: 'declarative' as const } : {}),
        url: reference.canonicalUrl, displayLabel: `Space Meeting — ${title}`,
        hulyObjectId: reference.documentId, hulyRevision: reference.revision,
        hulyTeamspaceId: reference.teamspaceId, hulyProjectId: reference.projectId
      })),
      provenance: {
        workspaceId: reference.workspaceId, sourceId: reference.sourceId, revision: reference.revision,
        teamspaceId: reference.teamspaceId, documentId: reference.documentId, canonicalUrl: reference.canonicalUrl,
        meeting: {
          occurrenceId: reference.occurrenceId as string,
          ...(reference.seriesId ? { seriesId: reference.seriesId } : {}),
          scheduledStart: reference.meetingStart as string,
          end: reference.meetingEnd as string
        }
      }
    }
  } finally { await client.close() }
}

const AUTHORITY_REJECTIONS = new Set([
  'invalid_reference', 'authority_mismatch', 'authority_revision_mismatch', 'authority_project_name_invalid',
  'authority_url_mismatch', 'authority_claims_unsupported', 'invalid_meeting_markup', 'meeting_analysis_oversize'
])

function analysisOnly(markup: string): string {
  if (typeof markup !== 'string') throw new Error('invalid_meeting_markup')
  const text = markup.split(/^## Transcript\s*$/m, 1)[0]?.trim() ?? ''
  if (!text || Buffer.byteLength(text) > 64_000) throw new Error('meeting_analysis_oversize')
  return text
}

function parseReference(value: unknown): KnowledgeChangeReference {
  if (!isRecord(value)) throw new Error('invalid_reference')
  const fields = ['eventId', 'workspaceId', 'sourceId', 'sourceKind', 'revision', 'operation', 'observedAt',
    'projectId', 'teamspaceId', 'documentId', 'occurrenceId', 'meetingStart', 'meetingEnd', 'canonicalUrl', 'schemaVersion']
  if (Object.keys(value).some((key) => !fields.includes(key) && key !== 'seriesId' && key !== 'claims')
    || !fields.filter((field) => field !== 'schemaVersion').every((field) => typeof value[field] === 'string' && value[field] !== '')
    || value.schemaVersion !== 1 || value.sourceKind !== 'meeting' || !['create', 'update'].includes(value.operation as string)
    || (value.seriesId !== undefined && typeof value.seriesId !== 'string')
    || !validClaims(value.claims)) throw new Error('invalid_reference')
  if (new URL(value.canonicalUrl as string).protocol !== 'https:') throw new Error('invalid_reference')
  return value as unknown as KnowledgeChangeReference
}

function validClaims(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.length <= 32 && value.every(isMeetingClaim))
}

function trustedDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.normalize('NFKC').trim()
  return normalized.length > 0 && normalized.length <= 80 && /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(normalized)
    ? normalized : undefined
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += value.length
    if (length > limit) throw new Error('request_too_large')
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}
function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}
function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left); const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeName(value: unknown): string {
  return typeof value === 'string'
    ? value.normalize('NFKC').trim().toLocaleLowerCase('en-US').replace(/[^a-z0-9]+/g, '')
    : ''
}
function base64url(value: string): string { return Buffer.from(value, 'utf8').toString('base64url') }
function buildDocumentUrl(baseUrl: string, workspace: string, title: string, id: string): string {
  const slug = title.toLowerCase()
    .replace(/[^a-z0-9.\-\s]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '')
  return `${baseUrl}/workbench/${workspace}/document/${slug ? `${slug}-` : ''}${id}`
}
function isCanonicalHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.username === '' && url.password === '' && url.search === '' && url.hash === ''
      && url.pathname === '/' && value === url.origin
  } catch { return false }
}

async function main(): Promise<void> {
  const required = (name: string): string => {
    const value = process.env[name]?.trim()
    if (!value) throw new Error(`${name} is required`)
    return value
  }
  const service = createKnowledgeAuthorityService({
    host: process.env.HOST ?? '0.0.0.0', port: Number(process.env.PORT ?? '3300'), maxBodyBytes: 1_000_000,
    secret: required('KNOWLEDGE_AUTHORITY_SECRET'), identitiesFile: required('ANSWERING_IDENTITY_FILE'),
    hulyUrl: required('HULY_URL'), workspaceId: required('HULY_WORKSPACE')
  }, { connect: () => connectHuly(required('HULY_URL'), {
    email: required('HULY_EMAIL'), password: required('HULY_PASSWORD'), workspace: required('HULY_WORKSPACE')
  }) })
  await service.start()
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(() => { process.exitCode = 1 })
}
