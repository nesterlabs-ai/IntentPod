import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import {
  CachingMembershipReader,
  createMembershipIdentityToken,
  HttpMembershipReader,
  MembershipIdentityResolver,
  projectPrincipal
} from '../src/membership.js'
import { FileChannelProjectStore, InMemoryChannelProjectStore } from '../src/channel-projects.js'
import { DerivedKnowledgeIndex } from '@nester/knowledge'
import { testIntentPlanner } from './helpers/intent-planner.js'

const SECRET = 'membership-secret-32-characters!!'

const reader = (memberships: Record<string, string[]>) => ({
  projectsFor: async (email: string) => email in memberships
    ? { found: true, projectIds: memberships[email]! }
    : { found: false, projectIds: [] }
})

describe('membership identity', () => {
  it('scopes a person to exactly the Huly projects they belong to', async () => {
    const resolve = new MembershipIdentityResolver(SECRET, reader({
      'jamie@example.test': ['p-retl', 'p-nai']
    }))

    const identity = await resolve.resolve(createMembershipIdentityToken(SECRET, {
      workspaceId: 'T1', slackUserId: 'U1', email: 'jamie@example.test'
    }))

    expect(identity).toEqual({
      subject: 'slack:T1:U1',
      projectIds: ['p-retl', 'p-nai'],
      principals: ['project:p-retl', 'project:p-nai']
    })
  })

  it('gives someone on no project an empty scope rather than another project', async () => {
    const resolve = new MembershipIdentityResolver(SECRET, reader({ 'abhijith@example.test': [] }))

    const identity = await resolve.resolve(createMembershipIdentityToken(SECRET, {
      workspaceId: 'T1', slackUserId: 'U2', email: 'abhijith@example.test'
    }))

    // An empty scope makes DerivedKnowledgeIndex.search return nothing at all,
    // so a refusal cannot accidentally become an answer.
    expect(identity.projectIds).toEqual([])
    expect(identity.principals).toEqual([])
  })

  it('gives an address with no Huly account an empty scope', async () => {
    const resolve = new MembershipIdentityResolver(SECRET, reader({}))
    const identity = await resolve.resolve(createMembershipIdentityToken(SECRET, {
      workspaceId: 'T1', slackUserId: 'U3', email: 'stranger@example.com'
    }))
    expect(identity.principals).toEqual([])
  })

  it.each([
    ['a forged token', 'not-a-real.token'],
    ['a token signed with another secret', createMembershipIdentityToken('a-different-secret-32-chars!!', {
      workspaceId: 'T1', slackUserId: 'U1', email: 'jamie@example.test'
    })],
    ['a token with no signature', 'eyJhIjoxfQ']
  ])('refuses %s', async (_case, token) => {
    const resolve = new MembershipIdentityResolver(SECRET, reader({ 'jamie@example.test': ['p-retl'] }))
    await expect(resolve.resolve(token)).rejects.toThrow('unauthorized')
  })

  it('refuses a token whose email was edited without re-signing', async () => {
    const honest = createMembershipIdentityToken(SECRET, { workspaceId: 'T1', slackUserId: 'U1', email: 'dana@example.test' })
    const [, signature] = honest.split('.')
    const forgedPayload = Buffer.from(JSON.stringify({
      workspaceId: 'T1', slackUserId: 'U1', email: 'jamie@example.test'
    }), 'utf8').toString('base64url')

    const resolve = new MembershipIdentityResolver(SECRET, reader({ 'jamie@example.test': ['p-retl'] }))
    await expect(resolve.resolve(`${forgedPayload}.${signature}`)).rejects.toThrow('unauthorized')
  })

  it('caches a membership answer so one question is not one Huly read', async () => {
    let now = 0
    const projectsFor = vi.fn(async () => ({ found: true, projectIds: ['p-retl'] }))
    const caching = new CachingMembershipReader({ projectsFor }, 60_000, () => now)

    await caching.projectsFor('jamie@example.test')
    await caching.projectsFor('jamie@example.test')
    expect(projectsFor).toHaveBeenCalledOnce()

    // Membership must not be cached indefinitely: removing someone in Huly has to
    // revoke access without a redeploy.
    now = 60_001
    await caching.projectsFor('jamie@example.test')
    expect(projectsFor).toHaveBeenCalledTimes(2)
  })

  it('treats an authority outage as an error rather than an empty membership', async () => {
    const fetchClient = vi.fn().mockResolvedValue(new Response('', { status: 503 }))
    const http = new HttpMembershipReader('http://authority:3300', SECRET, fetchClient as unknown as typeof fetch)
    await expect(http.projectsFor('jamie@example.test')).rejects.toThrow('membership_unavailable')
  })

  it('rejects a membership response that is not the expected shape', async () => {
    const fetchClient = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ found: true, projectIds: [1, 2] }), { status: 200 })
    )
    const http = new HttpMembershipReader('http://authority:3300', SECRET, fetchClient as unknown as typeof fetch)
    await expect(http.projectsFor('jamie@example.test')).rejects.toThrow('membership_invalid')
  })

  it('derives a stable principal per project', () => {
    expect(projectPrincipal('p-retl')).toBe('project:p-retl')
  })
})

describe('channel project links', () => {
  const link = {
    workspaceId: 'T1', channelId: 'C1', projectId: 'p-retl', projectIdentifier: 'RETL',
    projectName: 'ExampleRetail D2C Website Launch', linkedBy: 'U1', linkedAt: '2026-09-03T10:00:00.000Z'
  }

  it('stores and returns a link per workspace and channel', async () => {
    const store = new InMemoryChannelProjectStore()
    await store.set(link)
    expect(await store.get('T1', 'C1')).toEqual(link)
    expect(await store.get('T1', 'C-other')).toBeUndefined()
    expect(await store.get('T-other', 'C1')).toBeUndefined()
  })

  it('survives a restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'channel-links-'))
    const path = join(directory, 'links.json')
    await new FileChannelProjectStore(path).set(link)
    expect(await new FileChannelProjectStore(path).get('T1', 'C1')).toEqual(link)
  })

  it('records who linked the channel, because it is an authorization boundary', async () => {
    const store = new InMemoryChannelProjectStore()
    await store.set(link)
    expect((await store.get('T1', 'C1'))?.linkedBy).toBe('U1')
  })

  it.each([
    ['a missing field', { ...link, projectId: '' }],
    ['an unknown field', { ...link, extra: 'x' }],
    ['a non-date timestamp', { ...link, linkedAt: 'whenever' }]
  ])('refuses %s', async (_case, candidate) => {
    const store = new InMemoryChannelProjectStore()
    await expect(store.set(candidate as unknown as typeof link)).rejects.toThrow('invalid_channel_project_link')
  })

  it('replaces an existing link rather than keeping both', async () => {
    const store = new InMemoryChannelProjectStore()
    await store.set(link)
    await store.set({ ...link, projectId: 'p-nai', projectIdentifier: 'NAI', projectName: 'NesterAI' })
    expect(await store.get('T1', 'C1')).toMatchObject({ projectIdentifier: 'NAI' })
    expect(await store.all()).toHaveLength(1)
  })
})

describe('everyone on a project can be answered, nobody else', () => {
  const record = (projectId: string, id: string, text: string) => ({
    id,
    projectId,
    // What the backfill now emits: readable by the project, not by a named user.
    allowedPrincipals: [projectPrincipal(projectId)],
    kind: 'issue' as const,
    title: text,
    text,
    evidence: [{ evidenceId: `ev-${id}`, sourceId: `src-${id}`, occurredAt: '2026-09-03T00:00:00.000Z', quote: text }]
  })

  const index = () => {
    const built = new DerivedKnowledgeIndex()
    built.upsert([
      record('p-retl', 'a1', 'ExampleRetail website launch milestone'),
      record('p-leade', 'l1', 'Leadership hiring plan milestone')
    ])
    return built
  }

  const identityFor = async (email: string, memberships: Record<string, string[]>) =>
    new MembershipIdentityResolver(SECRET, reader(memberships)).resolve(
      createMembershipIdentityToken(SECRET, { workspaceId: 'T1', slackUserId: 'U1', email })
    )

  it('answers a second person who was never in the identity file', async () => {
    // Jamie has no entry anywhere; his access comes from Huly saying he is on RETL.
    const jamie = await identityFor('jamie@example.test', { 'jamie@example.test': ['p-retl'] })

    const hits = index().search({
      query: 'ExampleRetail milestone', projectIds: jamie.projectIds, principals: jamie.principals
    })

    expect(hits.map(({ record: found }) => found.id)).toEqual(['a1'])
  })

  it('does not reach a project the asker is not on', async () => {
    const jamie = await identityFor('jamie@example.test', { 'jamie@example.test': ['p-retl'] })

    const hits = index().search({
      query: 'Leadership hiring plan', projectIds: jamie.projectIds, principals: jamie.principals
    })

    // A shared word may still match his own project; what must never appear is a
    // record belonging to a project he is not on.
    expect(hits.map(({ record: found }) => found.id)).not.toContain('l1')
    expect(hits.every(({ record: found }) => found.projectId === 'p-retl')).toBe(true)
  })

  it('reaches nothing at all for someone on no project', async () => {
    const abhijith = await identityFor('abhijith@example.test', { 'abhijith@example.test': [] })

    for (const query of ['ExampleRetail milestone', 'Leadership hiring milestone']) {
      expect(index().search({ query, projectIds: abhijith.projectIds, principals: abhijith.principals })).toEqual([])
    }
  })

  it('cannot be widened by asking for a project the asker is not on', async () => {
    const jamie = await identityFor('jamie@example.test', { 'jamie@example.test': ['p-retl'] })

    // Even handed the other project id, the principal filter still refuses it.
    expect(index().search({
      query: 'Leadership hiring milestone', projectIds: ['p-leade'], principals: jamie.principals
    })).toEqual([])
  })

  it('loses access when Huly membership is removed', async () => {
    const before = await identityFor('dana@example.test', { 'dana@example.test': ['p-retl'] })
    expect(index().search({ query: 'ExampleRetail milestone', projectIds: before.projectIds, principals: before.principals }))
      .toHaveLength(1)

    const after = await identityFor('dana@example.test', { 'dana@example.test': [] })
    expect(index().search({ query: 'ExampleRetail milestone', projectIds: after.projectIds, principals: after.principals }))
      .toEqual([])
  })
})

describe('a channel speaks for one project', () => {
  const RETL = { projectId: 'p-retl', identifier: 'RETL', name: 'ExampleRetail' }
  const LEADE = { projectId: 'p-leade', identifier: 'LEADE', name: 'Leadership' }
  const directory = { activeProjects: async () => [RETL, LEADE] }
  const context = { workspaceId: 'T1', channelId: 'C-retl', conversationId: '1.1', mode: 'channel' as const }

  const build = async (email: string, memberships: Record<string, string[]>, linked?: typeof RETL) => {
    const { AnsweringService } = await import('../src/index.js')
    const channels = new InMemoryChannelProjectStore()
    if (linked) {
      await channels.set({
        workspaceId: 'T1', channelId: 'C-retl', projectId: linked.projectId,
        projectIdentifier: linked.identifier, projectName: linked.name,
        linkedBy: 'slack:T1:U0', linkedAt: '2026-09-03T10:00:00.000Z'
      })
    }
    const index = new DerivedKnowledgeIndex()
    index.upsert([{
      id: 'a1', projectId: 'p-retl', allowedPrincipals: [projectPrincipal('p-retl')], kind: 'document',
      title: 'ExampleRetail launch', text: 'ExampleRetail launch milestone',
      // semanticRole is what lets evidence cross the trust boundary; without it
      // sanitizeSourceEvidence drops the record and synthesis abstains.
      evidence: [{
        evidenceId: 'ev-a1', sourceId: 's1', occurredAt: '2026-09-03T00:00:00.000Z',
        quote: 'ExampleRetail launch milestone', semanticRole: 'declarative' as const
      }]
    }])
    const service = new AnsweringService(
      index,
      new MembershipIdentityResolver(SECRET, reader(memberships)),
      { generate: async () => ({ text: 'ExampleRetail launch milestone', citationIds: ['ev-a1'] }) },
      testIntentPlanner, undefined, () => 1_788_000_000_000, undefined, channels, directory
    )
    const token = createMembershipIdentityToken(SECRET, { workspaceId: 'T1', slackUserId: 'U1', email })
    return { service, token, channels }
  }

  it('tells someone the channel is not linked yet, instead of silence', async () => {
    const { service, token } = await build('jamie@example.test', { 'jamie@example.test': ['p-retl'] })
    const result = await service.answer({ token, question: 'what is open?', context })
    expect(result.status).toBe('channel_unlinked')
    expect(result.answer).toContain('@NesterAI link')
  })

  it('tells a non-member which project the channel answers from', async () => {
    const { service, token } = await build('dana@example.test', { 'dana@example.test': ['p-leade'] }, RETL)
    const result = await service.answer({ token, question: 'what is open?', context })
    expect(result.status).toBe('not_a_member')
    expect(result.answer).toContain('ExampleRetail')
    expect(result.citations).toEqual([])
  })

  it('answers a member of the linked project', async () => {
    const { service, token } = await build('jamie@example.test', { 'jamie@example.test': ['p-retl'] }, RETL)
    expect((await service.answer({ token, question: 'summarise the launch milestone', context })).status).toBe('answered')
  })

  it('does not widen a member to their other projects inside a linked channel', async () => {
    // Jamie is on both, but this channel is RETL, so LEADE must stay out of scope.
    const { service, token } = await build('jamie@example.test',
      { 'jamie@example.test': ['p-retl', 'p-leade'] }, RETL)
    const result = await service.answer({ token, question: 'summarise the launch milestone', context })
    if (result.status !== 'answered') throw new Error('expected an answer')
    expect(result.citations.every(({ evidenceId }) => evidenceId === 'ev-a1')).toBe(true)
  })

  it('links a channel only for someone on that project', async () => {
    const { service, token, channels } = await build('jamie@example.test', { 'jamie@example.test': ['p-retl'] })
    expect(await service.linkChannel({ token, workspaceId: 'T1', channelId: 'C-retl', projectIdentifier: 'RETL' }))
      .toMatchObject({ status: 'linked', project: RETL })
    expect(await channels.get('T1', 'C-retl')).toMatchObject({ projectIdentifier: 'RETL', linkedBy: 'slack:T1:U1' })
  })

  it('refuses to link a channel to a project the linker is not on', async () => {
    const { service, token, channels } = await build('dana@example.test', { 'dana@example.test': ['p-leade'] })
    expect(await service.linkChannel({ token, workspaceId: 'T1', channelId: 'C-retl', projectIdentifier: 'RETL' }))
      .toMatchObject({ status: 'not_a_member' })
    // Linking must never be a way to widen what a channel can read.
    expect(await channels.get('T1', 'C-retl')).toBeUndefined()
  })

  it('offers only the linker their own projects when the name is unknown', async () => {
    const { service, token } = await build('dana@example.test', { 'dana@example.test': ['p-leade'] })
    const result = await service.linkChannel({ token, workspaceId: 'T1', channelId: 'C-retl', projectIdentifier: 'NOPE' })
    expect(result).toMatchObject({ status: 'unknown_project' })
    if (result.status !== 'unknown_project') throw new Error('expected unknown_project')
    expect(result.available).toEqual([{ identifier: 'LEADE', name: 'Leadership' }])
  })

  it('leaves a direct message scoped to everything the asker is on', async () => {
    const { service, token } = await build('jamie@example.test', { 'jamie@example.test': ['p-retl'] })
    const result = await service.answer({
      token, question: 'summarise the launch milestone',
      context: { ...context, mode: 'dm', channelId: 'D1' }
    })
    // A DM is not a project channel, so the unlinked refusal must not apply.
    expect(result.status).toBe('answered')
  })
})
