import { describe, expect, it } from 'vitest'

import { resolveSpineQuestion } from '../src/spine-questions.js'

describe('resolveSpineQuestion', () => {
  it.each([
    ['how many healthcare projects did we do', 'healthcare'],
    ['how many fintech projects have we done', 'fintech'],
    ['which projects are running', undefined],
    ['list all our projects', undefined]
  ])('recognises "%s" as a portfolio question', (question, industry) => {
    const spine = resolveSpineQuestion(question)
    expect(spine?.kind).toBe('portfolio')
    expect(spine?.industry).toBe(industry)
  })

  it.each([
    ['have we built anything like this voice AI earlier', 'voice'],
    ['have we ever done a mobile app', 'mobile'],
    ['any prior work on agents', 'agents']
  ])('recognises "%s" as an experience question', (question, tech) => {
    const spine = resolveSpineQuestion(question)
    expect(spine?.kind).toBe('experience')
    expect(spine?.tech).toBe(tech)
  })

  it('maps the words people use onto the closed vocabulary', () => {
    expect(resolveSpineQuestion('how many medical projects have we done')?.industry).toBe('healthcare')
    expect(resolveSpineQuestion('how many senior care projects have we done')?.industry).toBe('healthcare')
    expect(resolveSpineQuestion('have we done any telephony work')?.tech).toBe('voice')
  })

  it('leaves project questions alone', () => {
    // These belong to a cell. Routing them to the registry would answer a
    // question about one project from a list of project names.
    expect(resolveSpineQuestion('what did we decide about the landing page')).toBeUndefined()
    expect(resolveSpineQuestion('summarise last meeting')).toBeUndefined()
    expect(resolveSpineQuestion('what is pending on me')).toBeUndefined()
    expect(resolveSpineQuestion('are we on track')).toBeUndefined()
  })

  it('falls through when an experience question names no domain', () => {
    // The registry knows domains, not resemblance. "Have we done this before"
    // needs the "this", which only the cell holds.
    expect(resolveSpineQuestion('have we done this before')).toBeUndefined()
  })

  it('reads both axes from one question', () => {
    const spine = resolveSpineQuestion('how many healthcare voice projects have we done')
    expect(spine).toMatchObject({ kind: 'portfolio', industry: 'healthcare', tech: 'voice' })
  })
})

describe('identity carries the name the answer depends on', () => {
  it('passes displayName through the HTTP membership reader', async () => {
    const { HttpMembershipReader } = await import('../src/membership.js')
    const reader = new HttpMembershipReader('http://authority:3300', 'a-secret-long-enough',
      (async () => new Response(JSON.stringify({
        found: true, projectIds: ['p1'], displayName: 'Pandurangi,Abishek'
      }), { status: 200 })) as unknown as typeof fetch)

    // Dropping this silently disabled both the assignee filter and the spine
    // gate: the caller saw a valid response and never learned who was asking.
    expect(await reader.projectsFor('a@example.test')).toEqual({
      found: true, projectIds: ['p1'], displayName: 'Pandurangi,Abishek'
    })
  })

  it('omits displayName when Space has no contact, rather than inventing one', async () => {
    const { HttpMembershipReader } = await import('../src/membership.js')
    const reader = new HttpMembershipReader('http://authority:3300', 'a-secret-long-enough',
      (async () => new Response(JSON.stringify({ found: true, projectIds: [] }), { status: 200 })) as unknown as typeof fetch)

    expect(await reader.projectsFor('unknown@example.com')).toEqual({ found: true, projectIds: [] })
  })

  it('keeps displayName through the cache', async () => {
    const { HttpMembershipReader, CachingMembershipReader } = await import('../src/membership.js')
    const inner = new HttpMembershipReader('http://authority:3300', 'a-secret-long-enough',
      (async () => new Response(JSON.stringify({ found: true, projectIds: ['p1'], displayName: 'Ava Shrivastava' }), { status: 200 })) as unknown as typeof fetch)
    const cached = new CachingMembershipReader(inner, 60_000, () => 0)

    await cached.projectsFor('k@example.test')
    expect((await cached.projectsFor('k@example.test')).displayName).toBe('Ava Shrivastava')
  })
})
