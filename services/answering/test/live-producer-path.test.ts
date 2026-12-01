import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { HulyClient, HulyClientFactory } from '@nester/huly'
import { HulyWriter } from '@nester/huly'
import { DerivedKnowledgeIndex } from '@nester/knowledge'
import { createKnowledgeHandoffSender, DurableKnowledgeHandoff, MeetingSummarizer } from '@nester/meeting-ingest'
import { AnsweringService, createAnsweringHttpService, type IntentPlanner } from '../src/index.js'
import { createKnowledgeAuthorityService } from '../src/authority-adapter.js'
import { DurableIncrementalKnowledgeIndexer, HttpKnowledgeAuthorityReader } from '../src/incremental-indexing.js'

const meeting = {
  id: 'bot-live-claims-1', source: 'zoom' as const, topic: 'GMA weekly',
  start: '2026-08-25T10:00:00.000Z', end: '2026-08-25T10:30:00.000Z', participants: ['Ava Patel'],
  utterances: [
    { speaker: 'Ava Patel', ts: '2026-08-25T10:05:00.000Z', text: 'The GMA meeting approved iOS and Android for mobile platforms.' },
    { speaker: 'Ava Patel', ts: '2026-08-25T10:06:00.000Z', text: 'The GMA meeting proposed a three-stage release for pilot rollout.' },
    { speaker: 'Ava Patel', ts: '2026-08-25T10:07:00.000Z', text: 'Ava Patel owns the GMA action to prepare the launch brief (open).' },
    { speaker: 'Ava Patel', ts: '2026-08-25T10:08:00.000Z', text: 'The GMA meeting recorded pilot cohort as 120 members.' },
    { speaker: 'Ava Patel', ts: '2026-08-25T10:09:00.000Z', text: 'The GMA pilot launches on 30 September.' }
  ],
  projectLink: { eventId: 'event-1', recurringEventId: 'series-1', attendees: [] }
}

const modelClaims = [
  { version: 1, kind: 'decision', topic: 'mobile platforms', outcome: 'approved', detail: 'iOS and Android' },
  { version: 1, kind: 'proposal', topic: 'pilot rollout', detail: 'a three-stage release' },
  { version: 1, kind: 'action', owner: 'Ava Patel', task: 'Prepare the launch brief', status: 'open' },
  { version: 1, kind: 'fact', subject: 'pilot cohort', value: '120 members' },
  { version: 1, kind: 'project_milestone_date', milestone: 'pilot_launch', month: 9, day: 30 }
]

const meetingPlanner: IntentPlanner = {
  async plan() {
    return {
      socialActs: [], tasks: [{ kind: 'meeting', operation: 'read', operationMode: 'read', entityHints: ['acme'] }],
      candidateEntities: [{ kind: 'project', value: 'acme' }], references: [], safetyCategory: 'safe', confidence: 1
    }
  }
}

describe('live typed meeting knowledge path', () => {
  it.each(['canonical', 'natural'] as const)('carries %s speech through summarization, Huly, signed handoff, authority, indexing, and answering', async (speech) => {
    const naturalSpeech = [
      'we approved iOS and Android for our mobile platforms',
      'for the pilot rollout we proposed a three-stage release',
      'Ava Patel will prepare the launch brief',
      'our pilot cohort is 120 members',
      'the pilot launch will be on 30 September'
    ]
    const input = speech === 'natural' ? { ...meeting, utterances: meeting.utterances.map((line, index) => ({
      ...line, text: naturalSpeech[index]!
    })) } : meeting
    const directory = await mkdtemp(join(tmpdir(), 'live-meeting-knowledge-'))
    const identitiesFile = join(directory, 'identities.json')
    await writeFile(identitiesFile, JSON.stringify({
      'T1:U1': { subject: 'user:ava', principals: ['project:acme'], projectIds: ['acme'] }
    }))
    const modelFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: {
      content: JSON.stringify({ summary: 'The team approved the mobile launch plan.', claims: speech === 'natural'
        ? modelClaims.map((claim, utterance) => ({ claim, utterance })) : modelClaims,
        keyDiscussions: [], insights: [], participantHighlights: [], actionItems: [] })
    } }] }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const analysis = await MeetingSummarizer.fromEnv({
      OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: 'https://llm.example/v1'
    }, modelFetch)!.summarize(input)
    expect(analysis.claims).toEqual(modelClaims)

    let created = false
    let writtenMarkup = ''
    const documentId = 'doc-live-1'
    const settledDocument = { _id: documentId, _rev: 'rev-7', space: 'team-acme', parent: 'document:ids:NoParent',
      title: 'GMA weekly — 2026-08-25', content: 'markup-ref', modifiedOn: Date.parse(meeting.end) }
    const client: HulyClient = {
      getAccount: vi.fn().mockResolvedValue({ uuid: 'bot-account' }),
      findOne: vi.fn(async (objectClass: string, query: Record<string, unknown>) => {
        if (objectClass === 'document:class:Teamspace') return { _id: 'team-acme' }
        if (objectClass === 'document:class:Document' && created) return { ...settledDocument, _id: query._id as string }
        if (objectClass === 'tags:class:TagElement') return { _id: 'auto-tag', color: 0 }
        return undefined
      }),
      findAll: vi.fn().mockResolvedValue([]),
      createDoc: vi.fn(async (objectClass: string, _space: string, _attributes: unknown, id?: string) => {
        if (objectClass === 'document:class:Document') created = true
        return id ?? documentId
      }),
      uploadMarkup: vi.fn(async (_class, _id, _attribute, markdown) => { writtenMarkup = markdown; return 'markup-ref' }),
      fetchMarkup: vi.fn().mockResolvedValue(''), updateDoc: vi.fn().mockResolvedValue(undefined),
      addCollection: vi.fn().mockResolvedValue('collection-id'), close: vi.fn().mockResolvedValue(undefined)
    }
    const writer = new HulyWriter({
      url: 'https://space.example.test', workspace: 'nester', email: 'bot', password: 'test-only'
    }, vi.fn().mockResolvedValue(client) as HulyClientFactory)
    const receipt = await writer.writeWithKnowledgeReceipt(input, analysis, {
      confidence: 'confirmed',
      project: { projectId: 'acme', identifier: 'ACME', teamspaceId: 'team-acme', parentDocumentId: 'document:ids:NoParent' },
      evidence: [{ evidenceId: 'event:event-1', occurredAt: meeting.start, quote: 'confirmed' }]
    })
    expect(receipt.knowledgeReference?.claims).toEqual(modelClaims)
    expect(writtenMarkup).toContain(`- ${JSON.stringify(modelClaims[0])}`)

    const authorityClient = {
      findOne: vi.fn(async (objectClass: string) => objectClass === 'document:class:Document'
        ? { ...settledDocument, _id: receipt.documentId }
        : objectClass === 'document:class:Teamspace' ? { _id: 'team-acme', name: 'GMA', archived: false }
          : { _id: 'acme', name: 'GMA', archived: false }),
      fetchMarkup: vi.fn().mockImplementation(async () => writtenMarkup), close: vi.fn().mockResolvedValue(undefined)
    }
    const authority = createKnowledgeAuthorityService({
      host: '127.0.0.1', port: 0, maxBodyBytes: 16_384, secret: 'authority-secret-123', identitiesFile,
      hulyUrl: 'https://space.example.test', workspaceId: 'nester'
    }, { connect: vi.fn().mockResolvedValue(authorityClient) })
    const authorityUrl = await authority.start()
    const index = new DerivedKnowledgeIndex()
    const indexer = new DurableIncrementalKnowledgeIndexer(join(directory, 'inbox.json'), index,
      new HttpKnowledgeAuthorityReader(authorityUrl, 'authority-secret-123'))
    const ingress = createAnsweringHttpService({ answer: vi.fn(), commitConversation: vi.fn() }, {
      host: '127.0.0.1', port: 0, maxBodyBytes: 16_384,
      knowledgeEvents: { secret: 'knowledge-secret-1234', indexer }
    })
    const ingressUrl = await ingress.start()
    try {
      let ingressFailure = ''
      const observedFetch: typeof fetch = async (input, init) => {
        const response = await fetch(input, init)
        if (!response.ok) ingressFailure = `${response.status}:${await response.clone().text()}`
        return response
      }
      const handoff = new DurableKnowledgeHandoff(join(directory, 'outbox.json'),
        createKnowledgeHandoffSender(ingressUrl, 'knowledge-secret-1234', observedFetch))
      await handoff.enqueue(receipt.knowledgeReference!)
      const settlement = await handoff.flush().catch((error: unknown) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}:${ingressFailure}`)
      })
      expect(settlement).toEqual({ delivered: 1, pending: 0 })
      await indexer.process()
      expect(authorityClient.fetchMarkup).toHaveBeenCalledOnce()
      expect(index.size).toBe(1)
      expect(index.snapshot()[0]?.provenance?.revision).toBe(receipt.knowledgeReference?.revision)

      const decision = 'The GMA meeting approved iOS and Android for mobile platforms.'
      const answer = await new AnsweringService(index, {
        async resolve() { return { subject: 'user:ava', principals: ['project:acme'], projectIds: ['acme'] } }
      }, {
        async generate({ evidence }) {
          const selected = evidence.find(({ quote }) => quote === decision)!
          return { text: decision, citationIds: [selected.evidenceId] }
        }
      }, meetingPlanner).answer({ token: 'valid', question: 'What was decided in the current GMA meeting?' })
      expect(answer).toMatchObject({ status: 'answered', answer: decision,
        citations: [expect.objectContaining({ quote: decision, url: receipt.knowledgeReference?.canonicalUrl })] })
    } finally {
      await ingress.stop()
      await authority.stop()
    }
  })
})
