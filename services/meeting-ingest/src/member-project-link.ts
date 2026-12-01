import { readFile } from 'node:fs/promises'

import type { ProjectRegistryReader } from './project-resolution.js'

export interface MemberMeetingProjectLink {
  eventId: string
  projectId: string
  email: string
}
export interface MemberProjectLinkReceipt { accepted: true; changed: boolean; duplicate?: true }
export interface MemberProjectLinkBoundary {
  token: string
  confirm(input: MemberMeetingProjectLink): Promise<MemberProjectLinkReceipt>
}
export class MemberProjectLinkError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

/** Accept only a portal correlation, a native project ID and the verified member email. */
export function parseMemberMeetingProjectLink(value: unknown): MemberMeetingProjectLink {
  if (!isRecord(value) || Object.keys(value).some((key) => !['eventId', 'projectId', 'email'].includes(key))
    || typeof value.eventId !== 'string' || !/^member-meeting:[a-f0-9]{64}$/.test(value.eventId)
    || typeof value.projectId !== 'string' || value.projectId.length < 1 || value.projectId.length > 200 || /[\s\0]/.test(value.projectId)
    || typeof value.email !== 'string' || value.email.length > 254 || !/^[^\s@\0]+@[^\s@\0]+\.[^\s@\0]+$/.test(value.email)) {
    throw new MemberProjectLinkError(400, 'invalid_member_project_link')
  }
  return { eventId: value.eventId, projectId: value.projectId, email: value.email.toLowerCase() }
}

export function createMemberProjectLinkBoundary(options: {
  token: string
  authorityUrl: string
  authoritySecret: string
  projectsFile: string
  workspaceId: string
  registry: ProjectRegistryReader
  confirm(input: MemberMeetingProjectLink): Promise<MemberProjectLinkReceipt>
  fetchClient?: typeof fetch
  timeoutMs?: number
}): MemberProjectLinkBoundary {
  const authority = new URL(options.authorityUrl)
  if (!['http:', 'https:'].includes(authority.protocol) || authority.username || authority.password || authority.search || authority.hash
    || !options.token || !options.authoritySecret || !options.projectsFile || !options.workspaceId) throw new Error('invalid_member_project_link_configuration')
  const timeoutMs = options.timeoutMs ?? 10_000
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error('invalid_member_project_link_configuration')
  const fetchClient = options.fetchClient ?? globalThis.fetch
  return {
    token: options.token,
    async confirm(raw): Promise<MemberProjectLinkReceipt> {
      const input = parseMemberMeetingProjectLink(raw)
      // This read is deliberately per call, including an otherwise idempotent retry.
      let membership: unknown
      try {
        const response = await fetchClient(`${authority.toString().replace(/\/+$/, '')}/v1/membership`, {
          method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${options.authoritySecret}`, 'content-type': 'application/json' },
          body: JSON.stringify({ email: input.email }), signal: AbortSignal.timeout(timeoutMs)
        })
        if (!response.ok) throw new Error('membership_unavailable')
        const text = await response.text()
        if (Buffer.byteLength(text) > 256 * 1024) throw new Error('membership_unavailable')
        membership = JSON.parse(text)
      } catch { throw new MemberProjectLinkError(503, 'member_project_membership_unavailable') }
      if (!isRecord(membership) || typeof membership.found !== 'boolean' || !Array.isArray(membership.projectIds)
        || membership.projectIds.length > 10_000 || membership.projectIds.some((id) => typeof id !== 'string' || id.length > 200)) {
        throw new MemberProjectLinkError(503, 'member_project_membership_unavailable')
      }
      if (!membership.found || !membership.projectIds.includes(input.projectId)) throw new MemberProjectLinkError(403, 'member_project_forbidden')
      let configured: unknown
      try {
        const text = await readFile(options.projectsFile, 'utf8')
        if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('invalid_registry')
        configured = JSON.parse(text)
      } catch { throw new MemberProjectLinkError(503, 'member_project_registry_unavailable') }
      if (!isRecord(configured) || !Array.isArray(configured.projects) || configured.projects.length > 1000) throw new MemberProjectLinkError(503, 'member_project_registry_unavailable')
      const allowed = configured.projects.some((project) => isRecord(project) && isRecord(project.board)
        && project.board.provider === 'huly' && project.board.workspaceId === options.workspaceId && project.board.projectId === input.projectId)
      if (!allowed) throw new MemberProjectLinkError(403, 'member_project_not_configured')
      const project = options.registry.get(input.projectId)
      if (!project || project.status !== 'confirmed' || !project.teamspaceId || !project.parentDocumentId) throw new MemberProjectLinkError(503, 'member_project_filing_unavailable')
      return options.confirm(input)
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
