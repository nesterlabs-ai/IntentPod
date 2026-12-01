import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { FileConversationStore, type ConversationScope } from '../src/conversation.js'

const scope: ConversationScope = { workspaceId: 'T1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel' }

describe('bounded durable conversation context', () => {
  it('survives restart, isolates thread/workspace, evicts old turns, and expires deterministically', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'answering-context-')), 'context.json')
    const first = new FileConversationStore(path, 1_000, 8)
    for (let index = 0; index < 10; index += 1) {
      await first.append(scope, 'slack:T1:U1', {
        at: 100 + index, projectIds: ['leadership'], intents: ['tracker_status'],
        evidence: [{ evidenceId: `ev-${index}`, revision: `rev-${index}` }], question: `turn ${index}`
      }, 100 + index)
    }

    const restarted = new FileConversationStore(path, 1_000, 8)
    const turns = await restarted.load(scope, 'slack:T1:U1', 200)
    expect(turns).toHaveLength(8)
    expect(turns.map(({ question }) => question)).toEqual(Array.from({ length: 8 }, (_, index) => `turn ${index + 2}`))
    await expect(restarted.load({ ...scope, conversationId: 'thread-2' }, 'slack:T1:U1', 200)).resolves.toEqual([])
    await expect(restarted.load({ ...scope, workspaceId: 'T2' }, 'slack:T1:U1', 200)).resolves.toEqual([])
    // Deliberately NOT isolated by person: a thread is one conversation, and
    // what is stored here was posted where everyone in it could read it.
    // Authorisation is applied to each turn when the graph loads it, not by
    // hiding the thread from the person asking.
    await expect(restarted.load(scope, 'slack:T1:U2', 200)).resolves.toHaveLength(8)
    await expect(restarted.load(scope, 'slack:T1:U1', 2_000)).resolves.toEqual([])
  })

  it('keeps what NesterAI said, so a follow-up can point at it', async () => {
    // "tell me about that action item" refers to something only the reply
    // mentioned. Storing questions alone leaves the reference unresolvable.
    const path = join(await mkdtemp(join(tmpdir(), 'answering-context-answer-')), 'context.json')
    const store = new FileConversationStore(path)
    await store.append(scope, 'slack:T1:U1', {
      at: 100, projectIds: ['web'], intents: ['project_knowledge'], evidence: [{ evidenceId: 'ev-1' }],
      question: 'summarise yesterday’s meeting',
      answer: 'Three things were agreed. WEB-14 was raised for the intake form.'
    }, 100)

    const [turn] = await store.load(scope, 'slack:T1:U1', 100)
    expect(turn?.answer).toContain('WEB-14')
  })

  it('persists bounded typed dialogue state for corrections and clarification resolution', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'answering-context-dialogue-')), 'context.json')
    const store = new FileConversationStore(path)
    await store.append(scope, 'slack:T1:U1', {
      at: 100, projectIds: [], intents: ['clarify'], evidence: [], question: 'the launch one',
      dialogue: {
        entities: [{ kind: 'project', value: 'GMA' }, { kind: 'issue', value: 'Launch owner' }],
        references: ['the launch one'], tasks: ['tracker'], requestedShape: 'blocks', unresolved: true,
        clarification: {
          prompt: 'Which authorised project should I use?',
          options: [
            { id: '1', label: 'GMA', entity: { kind: 'project', value: 'GMA' } },
            { id: '2', label: 'Leadership', entity: { kind: 'project', value: 'Leadership' } }
          ]
        }
      }
    }, 100)

    const [turn] = await store.load(scope, 'slack:T1:U1', 100)
    expect(turn?.dialogue).toEqual({
      entities: [{ kind: 'project', value: 'GMA' }, { kind: 'issue', value: 'Launch owner' }],
      references: ['the launch one'], tasks: ['tracker'], requestedShape: 'blocks', unresolved: true,
      clarification: {
        prompt: 'Which authorised project should I use?',
        options: [
          { id: '1', label: 'GMA', entity: { kind: 'project', value: 'GMA' } },
          { id: '2', label: 'Leadership', entity: { kind: 'project', value: 'Leadership' } }
        ]
      }
    })
  })

  it('redacts a secret in the reply as thoroughly as one in the question', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'answering-context-answer-redaction-')), 'context.json')
    const store = new FileConversationStore(path)
    await store.append(scope, 'slack:T1:U1', {
      at: 100, projectIds: [], intents: [], evidence: [], question: 'what is the key',
      answer: 'It is sk-1234567890abcdef, mailed to alice@example.invalid'
    }, 100)

    const [turn] = await store.load(scope, 'slack:T1:U1', 100)
    expect(turn?.answer).toBe('It is [redacted-secret], mailed to [redacted-email]')
  })

  it('gives the reply more room than the question, and still a hard limit', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'answering-context-answer-bound-')), 'context.json')
    const store = new FileConversationStore(path)
    await store.append(scope, 'slack:T1:U1', {
      at: 100, projectIds: [], intents: [], evidence: [], question: 'q', answer: 'a'.repeat(4_000)
    }, 100)

    const [turn] = await store.load(scope, 'slack:T1:U1', 100)
    expect(turn?.answer).toHaveLength(1_200)
  })

  it('redacts obvious personal data and secrets before persistence', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'answering-context-redaction-')), 'context.json')
    const store = new FileConversationStore(path)
    await store.append(scope, 'slack:T1:U1', {
      at: 100, projectIds: ['leadership'], intents: ['project_knowledge'], evidence: [{ evidenceId: 'ev-1' }],
      question: 'email alice@example.invalid and key sk-1234567890abcdef'
    }, 100)
    const [turn] = await store.load(scope, 'slack:T1:U1', 100)
    expect(turn?.question).toBe('email [redacted-email] and key [redacted-secret]')
  })

  it('returns recent channel context only when one active project is unique for the same subject/workspace/channel', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'answering-context-recent-')), 'context.json')
    const store = new FileConversationStore(path)
    await store.append({ ...scope, conversationId: 'old-thread' }, 'slack:T1:U1', {
      at: 900, projectIds: ['leadership'], intents: ['tracker_status'], evidence: [{ evidenceId: 'ev-1' }], question: 'Leadership status'
    }, 900)
    await expect(store.loadRecentChannel(scope, 'slack:T1:U1', 1_000, 1_800_000)).resolves.toMatchObject({ projectIds: ['leadership'] })
    await expect(store.loadRecentChannel({ ...scope, channelId: 'C2' }, 'slack:T1:U1', 1_000, 1_800_000)).resolves.toBeUndefined()
    await expect(store.loadRecentChannel(scope, 'slack:T1:U2', 1_000, 1_800_000)).resolves.toBeUndefined()

    await store.append({ ...scope, conversationId: 'second-thread' }, 'slack:T1:U1', {
      at: 950, projectIds: ['harbor'], intents: ['tracker_status'], evidence: [{ evidenceId: 'ev-2' }], question: 'HARBOR status'
    }, 950)
    await expect(store.loadRecentChannel(scope, 'slack:T1:U1', 1_000, 1_800_000)).resolves.toBeUndefined()
    await expect(store.loadRecentChannel(scope, 'slack:T1:U1', 2_000_000, 1_800_000)).resolves.toBeUndefined()
  })
})

describe('a thread is one conversation, whoever is in it', () => {
  it('lets a colleague refer to what was already said in the thread', async () => {
    // Keying by person gave everyone a private history of the same thread, so
    // someone joining could not refer to anything in it — while reading all of
    // it on screen.
    const path = join(await mkdtemp(join(tmpdir(), 'answering-shared-')), 'context.json')
    const store = new FileConversationStore(path)
    await store.append(scope, 'slack:T1:JAMIE', {
      at: 100, projectIds: [], intents: [], evidence: [],
      question: 'can I send you the workshop transcript?', answer: 'Yes — paste it here.', byName: 'Jamie'
    }, 100)

    const asAva = await store.load(scope, 'slack:T1:AVA', 100)
    expect(asAva).toHaveLength(1)
    expect(asAva[0]?.question).toContain('workshop transcript')
    expect(asAva[0]?.by).toBe('slack:T1:JAMIE')
    expect(asAva[0]?.byName).toBe('Jamie')
  })

  it('keeps a cross-thread anchor personal', async () => {
    // Carrying one person's context between threads is the point of it; handing
    // them someone else's is not.
    const path = join(await mkdtemp(join(tmpdir(), 'answering-anchor-')), 'context.json')
    const store = new FileConversationStore(path)
    await store.append({ ...scope, conversationId: 'other-thread' }, 'slack:T1:JAMIE', {
      at: 100, projectIds: ['retl'], intents: [], evidence: [], question: 'status?'
    }, 100)

    await expect(store.loadRecentChannel(scope, 'slack:T1:AVA', 150, 1_000)).resolves.toBeUndefined()
    await expect(store.loadRecentChannel(scope, 'slack:T1:JAMIE', 150, 1_000)).resolves.toMatchObject({ question: 'status?' })
  })

  it('reads state written by the older per-person key without throwing', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'answering-legacy-')), 'context.json')
    await (await import('node:fs/promises')).writeFile(path, JSON.stringify({
      '["T1","C1","thread-1","channel","slack:T1:U1"]': [
        { at: 100, projectIds: [], intents: [], evidence: [], question: 'old turn' }
      ]
    }))
    const store = new FileConversationStore(path)

    await expect(store.load(scope, 'slack:T1:U1', 100)).resolves.toEqual([])
    await expect(store.loadRecentChannel(scope, 'slack:T1:U1', 150, 1_000)).resolves.toBeUndefined()
  })
})
