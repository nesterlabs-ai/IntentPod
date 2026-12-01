import { describe, expect, it } from 'vitest'

import { plannedCapability, recogniseCapability, renderCapability } from '../src/capabilities.js'

const thread = [
  'I forgot to add you in our first workshop, can I give the transcript to you so that you can add it in Nester Space as a meeting doc?',
  'There was a workshop conducted last week friday with the client. My ask is that if I share the transcript of that meeting with you, will you be able to write a similar document of this workshop.'
]
const off = { transcriptUpload: false }
const on = { transcriptUpload: true }

describe('recogniseCapability', () => {
  it('renders validated planner capability without inspecting Slack wording', () => {
    expect(renderCapability(plannedCapability('transcript_upload', on)!)).toContain('Paste it in this thread')
    expect(renderCapability(plannedCapability('edit_tracker', off)!)).toContain('only read Tracker')
  })
  it('answers a bare follow-up from what the thread already established', () => {
    // "do you understand?" is two words. The ask is two messages back, and the
    // person is owed an answer about that, not about the two words.
    const response = recogniseCapability('do you understand?', thread, off)

    expect(renderCapability(response!)).toContain('I understand —')
    expect(renderCapability(response!)).toContain('transcript of a meeting I was not in')
  })

  it('says it cannot yet, rather than that it did not understand', () => {
    // Telling someone to rephrase a request that was perfectly clear is how one
    // thread came to hold the same refusal five times over.
    const rendered = renderCapability(recogniseCapability('Do you understand the point of this entire thread?', thread, off)!)

    expect(rendered).toContain('cannot do that yet')
    expect(rendered).not.toContain('could not safely understand')
  })

  it('says it can once the feature is on', () => {
    const rendered = renderCapability(recogniseCapability('can I send you a transcript?', [], on)!)

    expect(rendered).toContain('I can do that')
    expect(rendered).toContain('Paste it in this thread')
  })

  it.each([
    ['create an issue for the missing forms', 'only read Tracker'],
    ['can you schedule a call with the client', 'cannot create calendar events'],
    ['write a document about the intake process', 'only write meeting documents']
  ])('names the boundary for "%s"', (message, expected) => {
    expect(renderCapability(recogniseCapability(message, [], off)!)).toContain(expected)
  })

  it('falls through when the request really was unclear', () => {
    // Not everything is a capability gap. Where it is genuinely unclear, asking
    // for a rephrase is the right answer.
    expect(recogniseCapability('asdf qwerty', [], off)).toBeUndefined()
    expect(recogniseCapability('hmm', ['what did we decide'], off)).toBeUndefined()
  })
})

describe('a refused turn still becomes context', () => {
  it('is the difference between one refusal and five', async () => {
    // The planner is given the thread, but a refused turn was never written to
    // the conversation store — so the thread stayed empty however long it grew,
    // and every message was read as if it were the first.
    const { createConversationalGraph } = await import('../src/conversational-graph.js')
    const appended: Array<{ question: string }> = []
    const graph = createConversationalGraph({
      index: { search: () => [] },
      identities: { resolve: async () => ({ subject: 'slack:T1:U1', principals: [], projectIds: [] }) },
      generator: { generate: async () => ({ text: '', citationIds: [] }) },
      conversations: {
        load: async () => [],
        loadRecentChannel: async () => undefined,
        append: async (_scope: unknown, _subject: unknown, turn: { question: string }) => {
          appended.push({ question: turn.question })
        },
        issueSettlement: async () => 'x'
      } as never,
      now: () => 1000
    })

    await graph.invoke({
      request: {
        token: 't', question: 'do you understand?',
        context: { workspaceId: 'T1', channelId: 'C1', conversationId: 'th1', mode: 'channel' }
      }
    })

    expect(appended.map(({ question }) => question)).toEqual(['do you understand?'])
  })
})

describe('a thread carries both sides of the conversation', () => {
  const graphWith = async (options: {
    prior: Array<{ question: string; answer?: string }>
    seen: { thread?: string[] }
    appended: Array<{ question: string; answer?: string }>
  }) => {
    const { createConversationalGraph } = await import('../src/conversational-graph.js')
    return createConversationalGraph({
      index: { search: () => [] },
      identities: { resolve: async () => ({ subject: 'slack:T1:U1', principals: [], projectIds: [] }) },
      generator: { generate: async () => ({ text: '', citationIds: [] }) },
      planner: {
        plan: async (input: { thread?: string[] }) => {
          options.seen.thread = input.thread
          throw new Error('stop here — the thread is what is under test')
        }
      } as never,
      conversations: {
        load: async () => options.prior.map(({ question, answer }) => ({
          at: 900, projectIds: [], intents: [], evidence: [], question, ...(answer ? { answer } : {})
        })),
        loadRecentChannel: async () => undefined,
        append: async (_scope: unknown, _subject: unknown, turn: { question: string; answer?: string }) => {
          options.appended.push({ question: turn.question, ...(turn.answer ? { answer: turn.answer } : {}) })
        },
        issueSettlement: async () => 'x'
      } as never,
      now: () => 1000
    })
  }

  it('shows the planner what NesterAI said, not only what was asked', async () => {
    // "what about that action item" points at something that only ever appeared
    // in the reply. Questions alone leave it pointing at nothing.
    const seen: { thread?: string[] } = {}
    const graph = await graphWith({
      prior: [{ question: 'summarise yesterday’s meeting', answer: 'Three decisions. WEB-14 was raised for intake.' }],
      seen, appended: []
    })

    await graph.invoke({
      request: {
        token: 't', question: 'what about that action item?',
        context: { workspaceId: 'T1', channelId: 'C1', conversationId: 'th1', mode: 'channel' }
      }
    })

    expect(seen.thread).toEqual([
      'Them: summarise yesterday’s meeting',
      'You: Three decisions. WEB-14 was raised for intake.'
    ])
  })

  it('records the reply it gave, so the next turn can refer to it', async () => {
    const appended: Array<{ question: string; answer?: string }> = []
    const graph = await graphWith({ prior: [], seen: {}, appended })

    await graph.invoke({
      request: {
        token: 't', question: 'can I send you a transcript?',
        context: { workspaceId: 'T1', channelId: 'C1', conversationId: 'th1', mode: 'channel' }
      }
    })

    expect(appended).toHaveLength(1)
    expect(appended[0]?.answer).toBeTruthy()
  })
})

describe('an affirmation is not an obstacle', () => {
  it('does not put "I can do that" where the blocker goes', async () => {
    // Verbatim from production: "I can do that, but I can't give you a
    // transcript of a meeting you weren't in — that's what's standing in the
    // way." Inverted and self-contradicting, from facts each of which was
    // right. The composer was told the good news was the blocker.
    const { situationFromCapability } = await import('../src/capabilities.js')
    const recognised = recogniseCapability('can I give you the transcript?', [], on)!

    expect(recognised.available).toBe(true)
    const situation = situationFromCapability(recognised)
    expect(situation.because).toBeUndefined()
    expect(situation.done).toBe('I can do that.')
  })

  it('still reports a real blocker as one', async () => {
    const { situationFromCapability } = await import('../src/capabilities.js')
    const recognised = recogniseCapability('can I give you the transcript?', [], off)!

    expect(recognised.available).toBe(false)
    expect(situationFromCapability(recognised).because).toContain('cannot do that yet')
    expect(situationFromCapability(recognised).done).toBeUndefined()
  })

  it('renders the enabled answer as an invitation, not a refusal', async () => {
    const { situationFromCapability } = await import('../src/capabilities.js')
    const { renderSituation } = await import('../src/situation.js')
    const reply = renderSituation(situationFromCapability(recogniseCapability('can I send a transcript?', [], on)!))

    expect(reply).toMatch(/^I can do that\./)
    expect(reply).toContain('Paste it in this thread')
    expect(reply).not.toContain('standing in the way')
  })
})

describe('a shared thread does not share what it is grounded in', () => {
  const graphFor = async (options: {
    prior: Array<{ question: string; answer?: string; projectIds: string[]; by?: string; byName?: string }>
    identityProjects: string[]
    seen: { thread?: string[]; context?: unknown }
  }) => {
    const { createConversationalGraph } = await import('../src/conversational-graph.js')
    return createConversationalGraph({
      index: {
        search: () => [],
        // Nothing is authorised here, so any turn carrying evidence is stripped.
        authoriseEvidence: () => []
      },
      identities: {
        resolve: async () => ({
          subject: 'slack:T1:AVA', principals: [], projectIds: options.identityProjects, displayName: 'Ava'
        })
      },
      generator: { generate: async () => ({ text: '', citationIds: [] }) },
      planner: {
        plan: async (input: { thread?: string[]; context?: unknown }) => {
          options.seen.thread = input.thread
          options.seen.context = input.context
          throw new Error('stop here — the thread is what is under test')
        }
      } as never,
      conversations: {
        load: async () => options.prior.map(({ question, answer, projectIds, by, byName }) => ({
          at: 900, projectIds, intents: [], evidence: projectIds.length ? [{ evidenceId: 'ev-1' }] : [],
          question, ...(answer ? { answer } : {}), ...(by ? { by } : {}), ...(byName ? { byName } : {})
        })),
        loadRecentChannel: async () => undefined,
        append: async () => undefined,
        issueSettlement: async () => 'x'
      } as never,
      now: () => 1000
    })
  }
  const ask = async (graph: Awaited<ReturnType<typeof graphFor>>) => graph.invoke({
    request: {
      token: 't', question: 'what about that?',
      context: { workspaceId: 'T1', channelId: 'C1', conversationId: 'th1', mode: 'channel' }
    }
  })

  it('shows a colleague what was said, and names who said it', async () => {
    const seen: { thread?: string[]; context?: unknown } = {}
    await ask(await graphFor({
      seen, identityProjects: [],
      prior: [{ question: 'can I send the workshop transcript?', answer: 'Yes — paste it here.', projectIds: [], by: 'slack:T1:JAMIE', byName: 'Jamie' }]
    }))

    expect(seen.thread).toEqual([
      'Them (Jamie): can I send the workshop transcript?',
      'You: Yes — paste it here.'
    ])
  })

  it('does not attribute a person to their own turns', async () => {
    const seen: { thread?: string[]; context?: unknown } = {}
    await ask(await graphFor({
      seen, identityProjects: [],
      prior: [{ question: 'what is open?', answer: 'Two issues.', projectIds: [], by: 'slack:T1:AVA', byName: 'Ava' }]
    }))

    expect(seen.thread?.[0]).toBe('Them: what is open?')
  })

  it('keeps the words but never the grounding when the project is out of bounds', async () => {
    // Jamie asked about RETL and got a grounded answer. Both were posted in
    // this thread, so Ava has read them. What he must not inherit is the
    // evidence or the project, which would let a later answer be grounded in
    // records he cannot see.
    const seen: { thread?: string[]; context?: unknown } = {}
    await ask(await graphFor({
      seen, identityProjects: ['web'],
      prior: [{ question: 'what is open on RETL?', answer: 'RETL-14 is open.', projectIds: ['retl'], by: 'slack:T1:JAMIE', byName: 'Jamie' }]
    }))

    expect(seen.thread).toEqual(['Them (Jamie): what is open on RETL?', 'You: RETL-14 is open.'])
    // The grounding is gone: no settled context, so nothing to inherit RETL from.
    expect(seen.context).toBeUndefined()
  })

  it('still inherits the project when the person is on it', async () => {
    const seen: { thread?: string[]; context?: unknown } = {}
    await ask(await graphFor({
      seen, identityProjects: ['retl'],
      prior: [{ question: 'what is open on RETL?', answer: 'RETL-14 is open.', projectIds: [], by: 'slack:T1:JAMIE', byName: 'Jamie' }]
    }))

    expect(seen.thread?.[0]).toContain('Jamie')
  })
})
