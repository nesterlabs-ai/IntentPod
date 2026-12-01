import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DerivedKnowledgeIndex } from '@nester/knowledge'
import { describe, expect, it } from 'vitest'

import { FileConversationStore, type ConversationScope } from '../src/conversation.js'
import { AnsweringService as ProductionAnsweringService, type AnswerGenerator, type IdentityResolver, type IntentPlanner } from '../src/index.js'
import { ExtractiveAnswerGenerator } from '../src/runtime.js'
import { testIntentPlanner } from './helpers/intent-planner.js'

class AnsweringService extends ProductionAnsweringService {
  constructor(
    index: ConstructorParameters<typeof ProductionAnsweringService>[0], identities: IdentityResolver, generator: AnswerGenerator,
    planner: IntentPlanner | undefined = testIntentPlanner,
    conversations?: ConstructorParameters<typeof ProductionAnsweringService>[4], now?: () => number
  ) { super(index, identities, generator, planner, conversations, now) }
}

const scope: ConversationScope = { workspaceId: 'T1', channelId: 'C1', conversationId: 'thread-1', mode: 'channel' }

describe('authorised project follow-up routing', () => {
  it('re-resolves every user, and inherits a thread project only where they may see it', async () => {
    const index = new DerivedKnowledgeIndex()
    for (const [projectId, name] of [['leadership', 'Leadership'], ['harbor', 'HARBOR']] as const) {
      const quote = `Project ${name} status — 2 total: 2 In Progress. Currently in progress: ${name} item.`
      index.upsert([{
        id: `${projectId}:status`, projectId, allowedPrincipals: ['user:one', 'user:two'], kind: 'project', title: `${name} project status`, text: quote,
        evidence: [{
          evidenceId: `${projectId}:ev`, sourceId: `${projectId}:source`, occurredAt: '2026-08-22T00:00:00.000Z',
          quote, hulyRevision: 'rev-1', semanticRole: 'declarative'
        }]
      }])
    }
    let resolutions = 0
    const identities: IdentityResolver = {
      async resolve(token) {
        resolutions += 1
        // user:three is on neither project, so nothing in the thread is theirs
        // to inherit however plainly it is written above them.
        return token === 'user:three'
          ? { subject: token, principals: [token], projectIds: [] }
          : { subject: token, principals: [token], projectIds: ['leadership', 'harbor'] }
      }
    }
    const conversations = new FileConversationStore(join(await mkdtemp(join(tmpdir(), 'follow-up-')), 'context.json'))
    const service = new AnsweringService(index, identities, new ExtractiveAnswerGenerator(), testIntentPlanner, conversations, () => 100)

    await expect(service.answer({ token: 'user:one', question: 'What is the Leadership project status?', context: scope }))
      .resolves.toMatchObject({ status: 'answered', citations: [{ evidenceId: 'leadership:ev' }] })
    await expect(service.answer({ token: 'user:one', question: 'What is currently in progress?', context: scope }))
      .resolves.toMatchObject({ status: 'answered', citations: [{ evidenceId: 'leadership:ev' }] })
    // A thread is one conversation: user:two picks up where the thread is,
    // because Space lists them on the project and on the evidence behind it.
    await expect(service.answer({ token: 'user:two', question: 'What is currently in progress?', context: scope }))
      .resolves.toMatchObject({ status: 'answered', citations: [{ evidenceId: 'leadership:ev' }] })
    // The gate that matters: someone who may not see the project inherits
    // nothing from it, however much of the thread they can read on screen.
    await expect(service.answer({ token: 'user:three', question: 'What is currently in progress?', context: scope }))
      .resolves.toMatchObject({ status: 'unsupported', citations: [] })
    expect(resolutions).toBe(4)
  })
})
