import type { ProjectBinding } from '@nester/delivery'
import type { BoardAuthority } from './huly-board.js'
import { McpError, record } from './mcp-client.js'

export interface HttpBoardAuthorityConfig {
  url: string
  token: string
  allowInsecureHttp?: boolean
  timeoutMs?: number
  resolveActorEmail(actorId: string): Promise<string | undefined>
  /** The authority API returns stable Huly project object IDs, not display identifiers. */
  resolveProjectId?(project: ProjectBinding): Promise<string | undefined>
}

export function createHttpBoardAuthority(config: HttpBoardAuthorityConfig, fetchClient: typeof fetch = globalThis.fetch): BoardAuthority {
  const base = new URL(config.url)
  if (base.username || base.password || base.search || base.hash || base.protocol !== 'https:' && !(config.allowInsecureHttp && base.protocol === 'http:') || config.token.length < 16) throw new McpError('invalid_configuration', 'Knowledge authority requires a trusted endpoint and an internal credential')
  const endpoint = new URL('/v1/membership', base)
  return async ({ project, actorId }) => {
    try {
      const email = await config.resolveActorEmail(actorId)
      const projectId = config.resolveProjectId ? await config.resolveProjectId(project) : project.board.projectId
      if (!email || !projectId) return false
      const response = await fetchClient(endpoint, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(config.timeoutMs ?? 10_000), body: JSON.stringify({ email }) })
      if (!response.ok) { await response.body?.cancel(); return false }
      const body: unknown = await response.json()
      return record(body) && body.found === true && Array.isArray(body.projectIds) && body.projectIds.every((id) => typeof id === 'string') && body.projectIds.includes(projectId)
    } catch { return false }
  }
}
