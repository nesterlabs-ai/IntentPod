import { signIdentityClaim, verifyIdentityClaim } from '@nester/core'

import type { AnswerIdentity, IdentityResolver } from './index.js'

/**
 * Reads Huly project membership for an email address. Implemented by the
 * knowledge-authority service, which is the only component on the Huly network.
 */
export interface MembershipReader {
  projectsFor(email: string): Promise<{ found: boolean; projectIds: string[]; displayName?: string }>
}

export interface ActiveProject {
  projectId: string
  identifier: string
  name: string
}

export interface ProjectDirectory {
  activeProjects(): Promise<ActiveProject[]>
}

export class HttpMembershipReader implements MembershipReader, ProjectDirectory {
  private readonly endpoint: URL
  private readonly projectsEndpoint: URL

  constructor(baseUrl: string, private readonly secret: string, private readonly request: typeof fetch = fetch) {
    this.endpoint = new URL('/v1/membership', baseUrl)
    this.projectsEndpoint = new URL('/v1/projects', baseUrl)
    if (!['http:', 'https:'].includes(this.endpoint.protocol) || secret.length < 16) {
      throw new Error('invalid_membership_reader_config')
    }
  }

  async activeProjects(): Promise<ActiveProject[]> {
    const response = await this.request(this.projectsEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.secret}` },
      body: '{}',
      signal: AbortSignal.timeout(10_000)
    })
    if (!response.ok) throw new Error('projects_unavailable')
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null || !Array.isArray((body as { projects?: unknown }).projects)) {
      throw new Error('projects_invalid')
    }
    return (body as { projects: ActiveProject[] }).projects
  }

  async projectsFor(email: string): Promise<{ found: boolean; projectIds: string[]; displayName?: string }> {
    const response = await this.request(this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.secret}` },
      body: JSON.stringify({ email }),
      signal: AbortSignal.timeout(10_000)
    })
    if (!response.ok) throw new Error('membership_unavailable')
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null || typeof (body as { found?: unknown }).found !== 'boolean'
      || !Array.isArray((body as { projectIds?: unknown }).projectIds)) throw new Error('membership_invalid')
    const value = body as { found: boolean; projectIds: unknown[]; displayName?: unknown }
    if (!value.projectIds.every((id) => typeof id === 'string')) throw new Error('membership_invalid')
    // The name Space records, which is what Tracker writes on an assignee and
    // what tells a portfolio question that the asker is a known person. Dropping
    // it here disabled both silently: the caller saw a valid response and simply
    // never learned who was asking.
    return {
      found: value.found,
      projectIds: value.projectIds as string[],
      ...(typeof value.displayName === 'string' && value.displayName !== '' ? { displayName: value.displayName } : {})
    }
  }
}

/** Caches a membership answer briefly so one question is not one Huly read. */
export class CachingMembershipReader implements MembershipReader {
  private readonly entries = new Map<string, { at: number; value: { found: boolean; projectIds: string[] } }>()

  constructor(
    private readonly inner: MembershipReader,
    private readonly ttlMs = 300_000,
    private readonly now: () => number = Date.now
  ) {}

  async projectsFor(email: string): Promise<{ found: boolean; projectIds: string[]; displayName?: string }> {
    const cached = this.entries.get(email)
    if (cached && this.now() - cached.at < this.ttlMs) return structuredClone(cached.value)
    const value = await this.inner.projectsFor(email)
    this.entries.set(email, { at: this.now(), value })
    return structuredClone(value)
  }
}

export interface SlackIdentityClaim {
  workspaceId: string
  slackUserId: string
  email: string
}

/** Signed by the Slack connector, which is the only component that can read an email from Slack. */
export function createMembershipIdentityToken(secret: string, claim: SlackIdentityClaim): string {
  return signIdentityClaim(secret, claim)
}

/**
 * Resolves who is asking from Huly rather than from a static file.
 *
 * `projectIds` is exactly the set of active Tracker projects the person belongs to,
 * and their principals are derived from those projects, so a record is readable
 * only by people Huly already puts on its project. Removing someone from a project
 * in Huly revokes their access on the next protected read, with nothing to redeploy.
 */
export class MembershipIdentityResolver implements IdentityResolver {
  constructor(private readonly secret: string, private readonly membership: MembershipReader) {}

  async resolve(token: string): Promise<AnswerIdentity> {
    const claim = verifyClaim(token, this.secret)
    const { found, projectIds, displayName } = await this.membership.projectsFor(claim.email)
    // No Huly account, or an account on no project, is not an error — it is a
    // person with nothing to read. Callers turn an empty scope into a refusal
    // that names what to do about it.
    return {
      subject: `slack:${claim.workspaceId}:${claim.slackUserId}`,
      principals: found ? projectIds.map(projectPrincipal) : [],
      projectIds,
      ...(displayName === undefined ? {} : { displayName })
    }
  }
}

export function projectPrincipal(projectId: string): string {
  return `project:${projectId}`
}

function verifyClaim(token: string, secret: string): SlackIdentityClaim {
  const value = verifyIdentityClaim(secret, token)
  if (!value.email) throw new Error('unauthorized')
  return { ...value, email: value.email }
}
