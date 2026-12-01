import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import type { HulyClient, HulyClientFactory } from '../src/huly-client.js'
import { HulyWriter, renderMeetingDocument } from '../src/huly-writer.js'
import type { MeetingTranscript } from '@nester/core'

const meeting: MeetingTranscript = {
  source: 'zoom',
  topic: 'Product sync',
  start: '2026-08-12T09:00:00.000Z',
  end: '2026-08-12T09:30:00.000Z',
  participants: ['Ava', 'Ben'],
  utterances: [
    { speaker: 'Ava', ts: '2026-08-12T09:00:03.000Z', text: 'Welcome.' },
    { speaker: 'Ben', ts: '2026-08-12T09:00:10.000Z', text: 'Thanks.' },
    { speaker: 'Ben', ts: '2026-08-12T09:00:15.000Z', text: 'I will send the launch brief.' },
    { speaker: 'Ava', ts: '2026-08-12T09:00:20.000Z', text: 'The next step is to confirm the launch date.' }
  ]
}

function mocks() {
  const client: HulyClient = {
    getAccount: vi.fn().mockResolvedValue({ uuid: 'bot-account' }),
    findOne: vi.fn().mockResolvedValue({ _id: 'meetings-space' }),
    findAll: vi.fn().mockResolvedValue([]),
    createDoc: vi.fn().mockResolvedValue('document-id'),
    uploadMarkup: vi.fn().mockResolvedValue('markup-ref'),
    fetchMarkup: vi.fn().mockResolvedValue(''),
    updateDoc: vi.fn().mockResolvedValue(undefined),
    addCollection: vi.fn().mockResolvedValue('collection-id'),
    close: vi.fn().mockResolvedValue(undefined)
  }
  const factory: HulyClientFactory = vi.fn().mockResolvedValue(client)
  return { client, factory }
}

describe('HulyWriter', () => {
  it('returns trusted typed claims with the exact-revision reference for a confirmed project write', async () => {
    const { client, factory } = mocks()
    const stableMeeting = {
      ...meeting, id: 'bot-reference-1',
      projectLink: { eventId: 'event-1', recurringEventId: 'series-1', attendees: [] }
    }
    let created = false
    vi.mocked(client.createDoc).mockImplementation(async (objectClass, _space, _attributes, id) => {
      if (objectClass === 'document:class:Document') created = true
      return id ?? 'document-id'
    })
    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'team-acme' }
      if (objectClass === 'document:class:Document' && created) {
        return { _id: query._id as string, space: 'team-acme', parent: 'document:ids:NoParent', _rev: 'rev-7', content: 'markup-ref' }
      }
      if (objectClass === 'tags:class:TagElement') return { _id: 'auto-tag', color: 0 }
      return undefined
    })
    const writer = new HulyWriter({
      url: 'https://space.example.test', workspace: 'nester', email: 'bot', password: 'secret'
    }, factory)

    const receipt = await writer.writeWithKnowledgeReceipt(stableMeeting, {
      summary: 'The GMA pilot launches on 30 September.', keyDiscussions: [], insights: [],
      participantHighlights: [], actionItems: [],
      claims: [{ version: 1, kind: 'project_milestone_date', milestone: 'pilot_launch', month: 9, day: 30 }]
    }, {
      confidence: 'confirmed', project: {
        projectId: 'acme', identifier: 'ACME', teamspaceId: 'team-acme', parentDocumentId: 'document:ids:NoParent'
      }, evidence: [{ evidenceId: 'event:event-1', occurredAt: meeting.start, quote: 'confirmed' }]
    })

    expect(receipt.knowledgeReference).toMatchObject({
      workspaceId: 'nester', documentId: receipt.documentId, revision: 'rv:document:cmV2LTc',
      teamspaceId: 'team-acme', projectId: 'acme', observedAt: meeting.end,
      meetingStart: meeting.start, meetingEnd: meeting.end,
      claims: [{ version: 1, kind: 'project_milestone_date', milestone: 'pilot_launch', month: 9, day: 30 }]
    })
    expect(receipt.knowledgeReference?.seriesId).toBe('ms:bmVzdGVy:c2VyaWVzLTE')
    expect(JSON.stringify(receipt)).not.toContain('Product sync')
    expect(JSON.stringify(receipt)).not.toContain('Welcome')
  })

  it('loads in the production Node ESM runtime', async () => {
    await expect(import('../src/huly-writer.js')).resolves.toHaveProperty('HulyWriter')
  })

  it('renders participant highlights and action items as a checklist', () => {
    const body = renderMeetingDocument(meeting, {
      summary: 'The team aligned on launch preparation.',
      keyDiscussions: [
        { topic: 'Launch readiness', points: ['Brief is outstanding.', 'Date is unconfirmed.'] }
      ],
      insights: ['The launch date depends on the brief landing first.'],
      participantHighlights: [
        { participant: 'Ava', bullets: ['Opened the discussion.'] },
        { participant: 'Ben', bullets: ['Accepted ownership of the brief.'] }
      ],
      actionItems: [
        { owner: 'Ben', description: 'Send the launch brief.', source: { kind: 'transcript', utterance: 2 } },
        { description: 'Confirm the launch date.', source: { kind: 'transcript', utterance: 3 } }
      ]
    })

    expect(body).toContain('The team aligned on launch preparation.')
    expect(body).toContain('### Ava\n\n- Opened the discussion.')
    expect(body).toContain('## Action items')
    expect(body).toContain('- [ ] **Ben:** Send the launch brief.')
    expect(body).toContain('- [ ] Confirm the launch date.')
    expect(body).toContain('## Key discussions')
    expect(body).toContain('### Launch readiness\n\n- Brief is outstanding.\n- Date is unconfirmed.')
    expect(body).toContain('## Insights\n\n- The launch date depends on the brief landing first.')
    expect(body).not.toContain('## Trusted claims')
    expect(body.indexOf('## Key discussions')).toBeLessThan(body.indexOf('## Insights'))
    expect(body.indexOf('## Insights')).toBeLessThan(body.indexOf('## Action items'))
    expect(body.indexOf('## Action items')).toBeLessThan(body.indexOf('## Transcript'))
  })

  it('renders the required sections when the model returns no discussions or insights', () => {
    const body = renderMeetingDocument(meeting, {
      summary: 'Short sync.',
      keyDiscussions: [],
      insights: [],
      participantHighlights: [],
      actionItems: []
    })

    // Trusted claims is absent rather than empty; the rest always render.
    expect(body.match(/^## .+$/gm)).toEqual([
      '## Summary', '## Key discussions', '## Insights', '## Action items', '## Transcript'
    ])
    expect(body).toContain('## Key discussions\n\n_No key discussions were extracted._')
    expect(body).toContain('## Insights\n\n_No insights were extracted._')
  })

  it('reuses a deterministic document id and repairs an interrupted prior write', async () => {
    const { client, factory } = mocks()
    const stableMeeting = { ...meeting, id: 'bot-stable-1' }
    let documentExists = false
    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'document:class:Document' && query._id === 'ded67455c0001a306480eeb6') {
        return documentExists
          ? { _id: query._id as string, space: 'meetings-space', parent: 'document:ids:NoParent' }
          : undefined
      }
      return undefined
    })
    vi.mocked(client.createDoc).mockImplementation(async (_class, _space, _attributes, id) => {
      documentExists = true
      return id ?? 'unexpected-random-id'
    })
    const writer = new HulyWriter({
      url: 'https://space.example.test', workspace: 'nester', email: 'bot', password: 'secret'
    }, factory)

    const first = await writer.write(stableMeeting)
    const second = await writer.write(stableMeeting)

    expect(first).toBe('ded67455c0001a306480eeb6')
    expect(second).toBe(first)
    const documentCreates = vi.mocked(client.createDoc).mock.calls.filter(([objectClass]) => (
      objectClass === 'document:class:Document'
    ))
    expect(documentCreates).toHaveLength(1)
    expect(documentCreates[0]).toEqual([
      'document:class:Document',
      'meetings-space',
      expect.objectContaining({ title: 'Product sync — 2026-08-12' }),
      first
    ])
    expect(client.uploadMarkup).toHaveBeenCalledTimes(2)
    expect(client.updateDoc).toHaveBeenCalledTimes(2)
    const autoReferenceIds = vi.mocked(client.addCollection).mock.calls
      .filter(([objectClass, , , attachedToClass, , attributes]) => (
        objectClass === 'tags:class:TagReference'
        && attachedToClass === 'document:class:Document'
        && attributes.title === 'auto'
      ))
      .map((call) => call[6])
    expect(new Set(autoReferenceIds)).toEqual(new Set([
      createHash('sha256')
        .update(`huly-label-reference:document:class:Document:${first}:auto`)
        .digest('hex')
        .slice(0, 24)
    ]))
  })

  it.each([
    'Product sync — 2026-08-12',
    'Zoom meeting bot-legacy — 2026-08-12'
  ])('adopts the sole legacy Huly document titled %s when local idempotency state is absent', async (legacyTitle) => {
    const { client, factory } = mocks()
    vi.mocked(client.findOne).mockImplementation(async (objectClass) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'tags:class:TagElement') return { _id: 'auto-tag', color: 0 }
      return undefined
    })
    vi.mocked(client.findAll).mockResolvedValue([
      { _id: 'legacy-document-id', space: 'meetings-space', title: legacyTitle, content: 'legacy-markup-ref' }
    ])
    vi.mocked(client.fetchMarkup!).mockResolvedValue(renderMeetingDocument(meeting))
    const writer = new HulyWriter({
      url: 'https://space.example.test', workspace: 'nester', email: 'bot', password: 'secret'
    }, factory)

    const id = await writer.write({ ...meeting, id: 'bot-legacy' })

    expect(id).toBe('legacy-document-id')
    expect(client.findAll).toHaveBeenCalledWith('document:class:Document', {
      title: { $in: ['Product sync — 2026-08-12', 'Zoom meeting bot-legacy — 2026-08-12'] },
      space: 'meetings-space'
    })
    expect(client.createDoc).not.toHaveBeenCalledWith(
      'document:class:Document', expect.anything(), expect.anything(), expect.anything()
    )
    expect(client.uploadMarkup).toHaveBeenCalledWith(
      'document:class:Document', 'legacy-document-id', 'content', expect.any(String), 'markdown'
    )
    if (legacyTitle.startsWith('Zoom meeting')) {
      expect(client.updateDoc).toHaveBeenCalledWith(
        'document:class:Document', 'meetings-space', 'legacy-document-id', { title: 'Product sync — 2026-08-12' }
      )
    }
  })

  it('does not adopt an unrelated document that only shares the generated title', async () => {
    const { client, factory } = mocks()
    vi.mocked(client.findOne).mockImplementation(async (objectClass) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'tags:class:TagElement') return { _id: 'auto-tag', color: 0 }
      return undefined
    })
    vi.mocked(client.findAll).mockResolvedValue([{
      _id: 'unrelated-document-id',
      space: 'meetings-space',
      title: 'Product sync — 2026-08-12',
      content: 'unrelated-markup-ref'
    }])
    vi.mocked(client.fetchMarkup!).mockResolvedValue('## Transcript\n\nSomeone else: Different meeting.')
    vi.mocked(client.createDoc).mockImplementation(async (_class, _space, _attributes, id) => id ?? 'random-id')

    const id = await new HulyWriter({
      url: 'https://space.example.test', workspace: 'nester', email: 'bot', password: 'secret'
    }, factory).write({ ...meeting, id: 'bot-new' })

    expect(id).not.toBe('unrelated-document-id')
    expect(client.uploadMarkup).not.toHaveBeenCalledWith(
      'document:class:Document', 'unrelated-document-id', 'content', expect.any(String), 'markdown'
    )
  })

  it('logs in, finds Meetings, and creates a formatted document', async () => {
    const { client, factory } = mocks()
    const writer = new HulyWriter({
      url: 'https://space.example.test',
      workspace: 'nester',
      email: 'meeting-bot@example.test',
      password: 'not-a-real-password'
    }, factory)

    const id = await writer.write(meeting, 'Ava: Introduced the product sync.')

    expect(factory).toHaveBeenCalledWith('https://space.example.test', {
      email: 'meeting-bot@example.test',
      password: 'not-a-real-password',
      workspace: 'nester'
    })
    expect(client.findOne).toHaveBeenCalledWith('document:class:Teamspace', { name: 'Meetings' })
    expect(client.createDoc).toHaveBeenCalledWith(
      'document:class:Document',
      'meetings-space',
      expect.objectContaining({
        title: 'Product sync — 2026-08-12',
        // Markup is uploaded separately and linked by reference, so the created
        // document starts with an empty content field.
        content: '',
        parent: 'document:ids:NoParent'
      })
    )
    expect(client.uploadMarkup).toHaveBeenCalledWith(
      'document:class:Document',
      'document-id',
      'content',
      expect.stringContaining('## Summary'),
      'markdown'
    )
    expect(client.updateDoc).toHaveBeenCalledWith(
      'document:class:Document',
      'meetings-space',
      'document-id',
      { content: 'markup-ref' }
    )
    const markdownBody = vi.mocked(client.uploadMarkup).mock.calls[0][3]
    expect(markdownBody).toContain('Ava: Introduced the product sync.')
    expect(markdownBody).toContain('## Transcript')
    expect(markdownBody).toContain('**Ava** [09:00:03]: Welcome.')
    expect(client.close).toHaveBeenCalledOnce()
    expect(id).toBe('document-id')
  })

  it('renders notes markdown when a source provides notes instead of utterances', async () => {
    const { client, factory } = mocks()
    const writer = new HulyWriter({
      url: 'https://space.example.test', workspace: 'nester', email: 'bot', password: 'secret'
    }, factory)
    const notesMeeting: MeetingTranscript = {
      source: 'slack', topic: 'Huddle', start: '2026-08-12T10:00:00Z', end: '2026-08-12T10:05:00Z',
      participants: ['Ava'], notes: '- Discussed launch plan'
    }

    await writer.write(notesMeeting)

    const markdownBody = vi.mocked(client.uploadMarkup).mock.calls[0][3]
    expect(markdownBody).toContain('_No summary was generated._')
    expect(markdownBody).toContain('- Discussed launch plan')
  })

  it('labels every transcript-only meeting document auto and medium-confidence documents needs-review', async () => {
    const { client, factory } = mocks()
    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'tags:class:TagElement' && typeof query.title === 'string') {
        return { _id: `${query.title}-tag`, color: 0 }
      }
      return undefined
    })
    const writer = new HulyWriter({
      url: 'https://space.example.test', workspace: 'nester', email: 'bot', password: 'secret'
    }, factory)

    await writer.write({ ...meeting, id: 'bot-medium' }, undefined, { confidence: 'medium', evidence: [] })

    const documentLabels = vi.mocked(client.addCollection).mock.calls
      .filter(([, , , attachedToClass]) => attachedToClass === 'document:class:Document')
      .map((call) => call[5].title)
    expect(documentLabels).toEqual(['auto', 'needs-review'])
  })

  it('re-applies labels idempotently so a re-ingest can refresh an existing document', async () => {
    const { client, factory } = mocks()
    const documentId = createHash('sha256').update('huly-meeting-document:bot-relabel').digest('hex').slice(0, 24)
    const autoReferenceId = createHash('sha256')
      .update(`huly-label-reference:document:class:Document:${documentId}:auto`).digest('hex').slice(0, 24)
    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'document:class:Document') {
        return { _id: documentId, space: 'meetings-space', parent: 'document:ids:NoParent', content: 'markup-ref' }
      }
      if (objectClass === 'tags:class:TagElement' && typeof query.title === 'string') {
        return { _id: `${query.title}-tag`, color: 0 }
      }
      // The auto label survives from the first ingest; needs-link does not yet exist.
      if (objectClass === 'tags:class:TagReference' && query._id === autoReferenceId) {
        return { _id: autoReferenceId, title: 'auto' }
      }
      return undefined
    })
    const writer = new HulyWriter({
      url: 'https://space.example.test', workspace: 'nester', email: 'bot', password: 'secret'
    }, factory)

    await writer.write({ ...meeting, id: 'bot-relabel' }, undefined, { confidence: 'unlinked', evidence: [] })

    const documentLabels = vi.mocked(client.addCollection).mock.calls
      .filter(([, , , attachedToClass]) => attachedToClass === 'document:class:Document')
      .map((call) => call[5].title)
    expect(documentLabels).toEqual(['needs-link'])
    expect(client.uploadMarkup).toHaveBeenCalled()
  })

  it('updates collaborative content in place when the document already has some', async () => {
    const { client, factory } = mocks()
    const updateMarkup = vi.fn().mockResolvedValue(undefined)
    const withUpdate = { ...client, updateMarkup }
    const documentId = createHash('sha256').update('huly-meeting-document:bot-rewrite').digest('hex').slice(0, 24)
    vi.mocked(client.findOne).mockImplementation(async (objectClass) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'document:class:Document') {
        return { _id: documentId, space: 'meetings-space', parent: 'document:ids:NoParent', content: 'existing-blob' }
      }
      if (objectClass === 'tags:class:TagElement') return { _id: 'auto-tag', color: 0 }
      return undefined
    })
    const writer = new HulyWriter({
      url: 'https://space.example.test', workspace: 'nester', email: 'bot', password: 'secret'
    }, vi.fn().mockResolvedValue(withUpdate) as unknown as HulyClientFactory)

    await writer.write({ ...meeting, id: 'bot-rewrite' })

    // uploadMarkup would be rejected by the collaborator with "content already exists".
    expect(updateMarkup).toHaveBeenCalledWith(
      'document:class:Document', documentId, 'content', expect.stringContaining('## Transcript'), 'markdown'
    )
    expect(client.uploadMarkup).not.toHaveBeenCalled()
    expect(factory).toBeDefined()
  })

  it('uploads collaborative content the first time a document is written', async () => {
    const { client } = mocks()
    const updateMarkup = vi.fn().mockResolvedValue(undefined)
    const withUpdate = { ...client, updateMarkup }
    vi.mocked(client.findOne).mockImplementation(async (objectClass) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'tags:class:TagElement') return { _id: 'auto-tag', color: 0 }
      return undefined
    })
    const writer = new HulyWriter({
      url: 'https://space.example.test', workspace: 'nester', email: 'bot', password: 'secret'
    }, vi.fn().mockResolvedValue(withUpdate) as unknown as HulyClientFactory)

    await writer.write({ ...meeting, id: 'bot-first-write' })

    expect(client.uploadMarkup).toHaveBeenCalled()
    expect(updateMarkup).not.toHaveBeenCalled()
  })

  it('fails clearly when the Meetings teamspace is absent and still closes the client', async () => {
    const { client, factory } = mocks()
    vi.mocked(client.findOne).mockResolvedValue(undefined)
    const writer = new HulyWriter({
      url: 'https://space.example.test', workspace: 'nester', email: 'bot', password: 'secret'
    }, factory)

    await expect(writer.write(meeting)).rejects.toThrow('Meetings teamspace was not found')
    expect(client.createDoc).not.toHaveBeenCalled()
    expect(client.close).toHaveBeenCalledOnce()
  })

  it('requires bot credentials from the environment', () => {
    expect(() => HulyWriter.fromEnv({})).toThrow('HULY_EMAIL and HULY_PASSWORD are required')
    expect(() => HulyWriter.fromEnv({ HULY_EMAIL: 'bot@example.test', HULY_PASSWORD: 'fixture' })).toThrow('HULY_URL and HULY_WORKSPACE are required')
  })
})
