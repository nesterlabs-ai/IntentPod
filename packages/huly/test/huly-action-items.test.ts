import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import type { HulyClient, HulyClientFactory } from '../src/huly-client.js'
import { HulyWriter } from '../src/huly-writer.js'
import type { MeetingAnalysis, MeetingTranscript } from '@nester/core'

const meeting: MeetingTranscript = {
  id: 'zoom-bot-123',
  source: 'zoom',
  topic: 'Product sync',
  start: '2026-08-12T09:00:00.000Z',
  end: '2026-08-12T09:30:00.000Z',
  participants: ['Ava', 'Ben'],
  utterances: [
    { speaker: 'Ava', ts: '2026-08-12T09:00:03.000Z', text: 'Welcome.' },
    { speaker: 'Ben', ts: '2026-08-12T09:00:10.000Z', text: 'I will send the launch brief.' },
    { speaker: 'Ava', ts: '2026-08-12T09:00:20.000Z', text: 'The next step is to confirm the launch date.' }
  ]
}

const analysis: MeetingAnalysis = {
  summary: 'The team aligned on launch preparation.',
  keyDiscussions: [],
  insights: [],
  participantHighlights: [],
  actionItems: [
    { owner: 'Ben', description: 'Send the launch brief.', source: { kind: 'transcript', utterance: 1 } },
    { description: 'Confirm the launch date.', source: { kind: 'transcript', utterance: 2 } }
  ]
}

const routingEvidence = {
  confidence: 'confirmed' as const,
  evidence: [{ evidenceId: 'ev_action', occurredAt: '2026-08-12T09:00:03.000Z', quote: 'Send the launch brief.' }]
}

function meetingIdentityReference(id: string, space: string, attachedTo: string) {
  return {
    _id: id,
    space,
    attachedTo,
    attachedToClass: 'document:class:Document',
    collection: 'labels',
    tag: 'auto-tag',
    title: 'auto',
    color: 0
  }
}

function mocks() {
  const client: HulyClient = {
    getAccount: vi.fn().mockResolvedValue({ uuid: 'bot-account' }),
    findOne: vi.fn(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'tracker:class:Project') {
        return { _id: 'meet-project', identifier: 'MEET', sequence: 40, defaultIssueStatus: 'status-todo' }
      }
      if (objectClass === 'tags:class:TagElement') {
        return { _id: 'auto-tag', title: 'auto', color: 0 }
      }
      if (objectClass === 'tracker:class:Issue' && '_id' in query) return undefined
      return undefined
    }),
    findAll: vi.fn().mockResolvedValue([]),
    createDoc: vi.fn(async (objectClass) => objectClass === 'document:class:Document' ? 'document-id' : 'created-id'),
    uploadMarkup: vi.fn().mockResolvedValue('markup-ref'),
    updateDoc: vi.fn().mockResolvedValue({ object: { sequence: 41 } }),
    addCollection: vi.fn().mockResolvedValue('created-id'),
    close: vi.fn().mockResolvedValue(undefined)
  }
  const factory: HulyClientFactory = vi.fn().mockResolvedValue(client)
  return { client, factory }
}

function writer(factory: HulyClientFactory) {
  return new HulyWriter({
    url: 'https://space.example.test',
    workspace: 'nester',
    email: 'meeting-bot@example.test',
    password: 'not-a-real-password',
    actionProject: 'MEET'
  }, factory)
}

/** addCollection also writes labels, so count only tracker issue creations. */
const issueWrites = (client: { addCollection: unknown }): unknown[][] =>
  vi.mocked(client.addCollection as (...args: unknown[]) => unknown).mock.calls
    .filter(([objectClass]) => objectClass === 'tracker:class:Issue')

describe('HulyWriter action-item issues', () => {
  it('refiles an adopted random-id legacy document after project confirmation', async () => {
    const { client, factory } = mocks()
    const legacyId = 'legacy-random-id'
    const identityReferenceId = createHash('sha256')
      .update('huly-meeting-identity:zoom-bot-123')
      .digest('hex')
      .slice(0, 24)
    let identityReference: Record<string, unknown> | undefined

    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace' && query.name === 'Meetings') return { _id: 'meetings-space' }
      if (objectClass === 'document:class:Teamspace' && query._id === 'gma-space') return { _id: 'gma-space' }
      if (objectClass === 'document:class:Document' && query._id === legacyId) {
        return { _id: legacyId, space: 'meetings-space', parent: 'document:ids:NoParent' }
      }
      if (objectClass === 'tags:class:TagReference' && query._id === identityReferenceId) {
        return identityReference as { _id: string } | undefined
      }
      if (objectClass === 'tags:class:TagElement') {
        return { _id: 'auto-tag', title: 'auto', targetClass: 'document:class:Document', color: 0 }
      }
      return undefined
    })
    vi.mocked(client.findAll).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Document' && query.space === 'meetings-space') {
        return [{
          _id: legacyId,
          space: 'meetings-space',
          title: 'Zoom meeting zoom-bot-123 — 2026-08-12',
          content: 'legacy-markup-ref'
        }]
      }
      if (objectClass === 'tags:class:TagReference' && query.attachedTo !== undefined) {
        return identityReference ? [identityReference as { _id: string }] : []
      }
      return []
    })
    client.fetchMarkup = vi.fn().mockResolvedValue([
      '## Transcript', '', '**Ava** [09:00:03]: Welcome.', '',
      '**Ben** [09:00:10]: I will send the launch brief.', '',
      '**Ava** [09:00:20]: The next step is to confirm the launch date.'
    ].join('\n'))
    vi.mocked(client.addCollection).mockImplementation(async (objectClass, space, attachedTo, attachedToClass, collection, attributes, id) => {
      if (objectClass === 'tags:class:TagReference' && id === identityReferenceId) {
        identityReference = { _id: id, space, attachedTo, attachedToClass, collection, ...attributes }
      }
      return id ?? 'created-id'
    })

    const hulyWriter = writer(factory)
    await expect(hulyWriter.write(meeting)).resolves.toBe(legacyId)
    await hulyWriter.refileMeeting(meeting.id!, 0, {
      projectId: 'p-gma', identifier: 'GMA', teamspaceId: 'gma-space', parentDocumentId: 'document:ids:NoParent'
    })

    expect(client.updateDoc).toHaveBeenCalledWith('document:class:Document', 'meetings-space', legacyId, {
      space: 'gma-space', parent: 'document:ids:NoParent'
    })
    expect(client.updateDoc).toHaveBeenCalledWith(
      'tags:class:TagReference', 'meetings-space', identityReferenceId, { space: 'gma-space' }
    )
    expect(client.createDoc).not.toHaveBeenCalledWith(
      'document:class:Document', expect.anything(), expect.anything(), expect.anything()
    )
  })

  it('reconciles an adopted legacy identity on routed replay after local state loss', async () => {
    const { client, factory } = mocks()
    const legacyId = 'legacy-random-id'
    const deterministicId = createHash('sha256').update('huly-meeting-document:zoom-bot-123').digest('hex').slice(0, 24)
    const identityReferenceId = createHash('sha256')
      .update('huly-meeting-identity:zoom-bot-123')
      .digest('hex')
      .slice(0, 24)

    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace' && query._id === 'gma-space') return { _id: 'gma-space' }
      if (objectClass === 'document:class:Document' && query._id === legacyId) {
        return { _id: legacyId, space: 'meetings-space', parent: 'document:ids:NoParent' }
      }
      if (objectClass === 'document:class:Document' && query._id === deterministicId) return undefined
      if (objectClass === 'tags:class:TagReference' && query._id === identityReferenceId) {
        return meetingIdentityReference(identityReferenceId, 'meetings-space', legacyId)
      }
      if (objectClass === 'tracker:class:Project') {
        return { _id: 'p-gma', identifier: 'GMA', sequence: 7, defaultIssueStatus: 'gma-todo' }
      }
      if (objectClass === 'tags:class:TagElement') {
        return { _id: 'auto-tag', title: 'auto', targetClass: 'document:class:Document', color: 0 }
      }
      return undefined
    })
    vi.mocked(client.findAll).mockImplementation(async (objectClass) => (
      objectClass === 'tags:class:TagReference'
        ? [meetingIdentityReference(identityReferenceId, 'meetings-space', legacyId)]
        : []
    ))

    await expect(writer(factory).write(meeting, { ...analysis, actionItems: [] }, {
      project: { projectId: 'p-gma', identifier: 'GMA', teamspaceId: 'gma-space', parentDocumentId: 'document:ids:NoParent' },
      confidence: 'confirmed',
      evidence: []
    })).resolves.toBe(legacyId)

    expect(client.updateDoc).toHaveBeenCalledWith('document:class:Document', 'meetings-space', legacyId, {
      space: 'gma-space', parent: 'document:ids:NoParent'
    })
    expect(client.updateDoc).toHaveBeenCalledWith(
      'tags:class:TagReference', 'meetings-space', identityReferenceId, { space: 'gma-space' }
    )
    expect(client.createDoc).not.toHaveBeenCalledWith(
      'document:class:Document', 'gma-space', expect.anything(), deterministicId
    )
  })

  it('repairs identity-reference placement after an interrupted routed replay', async () => {
    const { client, factory } = mocks()
    const legacyId = 'legacy-random-id'
    const deterministicId = createHash('sha256').update('huly-meeting-document:zoom-bot-123').digest('hex').slice(0, 24)
    const identityReferenceId = createHash('sha256')
      .update('huly-meeting-identity:zoom-bot-123')
      .digest('hex')
      .slice(0, 24)

    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace' && query._id === 'gma-space') return { _id: 'gma-space' }
      if (objectClass === 'document:class:Document' && query._id === deterministicId) return undefined
      if (objectClass === 'document:class:Document' && query._id === legacyId) {
        return { _id: legacyId, space: 'gma-space', parent: 'document:ids:NoParent' }
      }
      if (objectClass === 'tags:class:TagReference' && query._id === identityReferenceId) {
        return meetingIdentityReference(identityReferenceId, 'meetings-space', legacyId)
      }
      if (objectClass === 'tags:class:TagElement') {
        return { _id: 'auto-tag', title: 'auto', targetClass: 'document:class:Document', color: 0 }
      }
      return undefined
    })
    vi.mocked(client.findAll).mockResolvedValue([
      meetingIdentityReference(identityReferenceId, 'meetings-space', legacyId)
    ])

    await expect(writer(factory).write(meeting, undefined, {
      project: { projectId: 'p-gma', identifier: 'GMA', teamspaceId: 'gma-space', parentDocumentId: 'document:ids:NoParent' },
      confidence: 'confirmed',
      evidence: []
    })).resolves.toBe(legacyId)

    expect(client.updateDoc).not.toHaveBeenCalledWith(
      'document:class:Document', expect.anything(), legacyId, expect.objectContaining({ space: 'gma-space' })
    )
    expect(client.updateDoc).toHaveBeenCalledWith(
      'tags:class:TagReference', 'meetings-space', identityReferenceId, { space: 'gma-space' }
    )
  })

  it('does not move a previously filed adopted document back to Meetings on an unrouted replay', async () => {
    const { client, factory } = mocks()
    const legacyId = 'legacy-random-id'
    const deterministicId = createHash('sha256').update('huly-meeting-document:zoom-bot-123').digest('hex').slice(0, 24)
    const identityReferenceId = createHash('sha256')
      .update('huly-meeting-identity:zoom-bot-123')
      .digest('hex')
      .slice(0, 24)

    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace' && query.name === 'Meetings') return { _id: 'meetings-space' }
      if (objectClass === 'document:class:Document' && query._id === deterministicId) return undefined
      if (objectClass === 'document:class:Document' && query._id === legacyId) {
        return { _id: legacyId, space: 'gma-space', parent: 'gma-parent' }
      }
      if (objectClass === 'tags:class:TagReference' && query._id === identityReferenceId) {
        return meetingIdentityReference(identityReferenceId, 'gma-space', legacyId)
      }
      if (objectClass === 'tags:class:TagElement') {
        return { _id: 'auto-tag', title: 'auto', targetClass: 'document:class:Document', color: 0 }
      }
      return undefined
    })

    await expect(writer(factory).write(meeting)).resolves.toBe(legacyId)

    expect(client.updateDoc).not.toHaveBeenCalledWith(
      'document:class:Document', 'gma-space', legacyId,
      expect.objectContaining({ space: 'meetings-space' })
    )
    expect(client.updateDoc).toHaveBeenCalledWith(
      'document:class:Document', 'gma-space', legacyId, { content: 'markup-ref' }
    )
    expect(client.createDoc).not.toHaveBeenCalledWith(
      'document:class:Document', expect.anything(), expect.anything(), deterministicId
    )
  })

  it('fails closed when deterministic and adopted identities resolve to different documents', async () => {
    const { client, factory } = mocks()
    const deterministicId = createHash('sha256').update('huly-meeting-document:zoom-bot-123').digest('hex').slice(0, 24)
    const identityReferenceId = createHash('sha256')
      .update('huly-meeting-identity:zoom-bot-123')
      .digest('hex')
      .slice(0, 24)

    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'document:class:Document' && query._id === deterministicId) {
        return { _id: deterministicId, space: 'meetings-space', parent: 'document:ids:NoParent' }
      }
      if (objectClass === 'document:class:Document' && query._id === 'legacy-random-id') {
        return { _id: 'legacy-random-id', space: 'meetings-space', parent: 'document:ids:NoParent' }
      }
      if (objectClass === 'tags:class:TagReference' && query._id === identityReferenceId) {
        return meetingIdentityReference(identityReferenceId, 'meetings-space', 'legacy-random-id')
      }
      if (objectClass === 'tags:class:TagElement') {
        return { _id: 'auto-tag', title: 'auto', targetClass: 'document:class:Document', color: 0 }
      }
      return undefined
    })

    await expect(writer(factory).write(meeting)).rejects.toThrow('ambiguous_existing_meeting_document')
    await expect(writer(factory).refileMeeting(meeting.id!, 0, {
      projectId: 'meet-project', identifier: 'MEET', teamspaceId: 'meetings-space', parentDocumentId: 'document:ids:NoParent'
    })).rejects.toThrow('ambiguous_existing_meeting_document')
    expect(client.createDoc).not.toHaveBeenCalled()
    expect(client.updateDoc).not.toHaveBeenCalled()
    expect(client.uploadMarkup).not.toHaveBeenCalled()
  })

  it('fails closed on a malformed adopted identity reference', async () => {
    const { client, factory } = mocks()
    const deterministicId = createHash('sha256').update('huly-meeting-document:zoom-bot-123').digest('hex').slice(0, 24)
    const identityReferenceId = createHash('sha256')
      .update('huly-meeting-identity:zoom-bot-123')
      .digest('hex')
      .slice(0, 24)

    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'document:class:Document' && query._id === deterministicId) return undefined
      if (objectClass === 'tags:class:TagReference' && query._id === identityReferenceId) {
        return {
          ...meetingIdentityReference(identityReferenceId, 'meetings-space', 'unrelated-document'),
          attachedToClass: 'tracker:class:Issue'
        }
      }
      return undefined
    })

    await expect(writer(factory).write(meeting)).rejects.toThrow('invalid_existing_meeting_identity')
    expect(client.createDoc).not.toHaveBeenCalled()
    expect(client.updateDoc).not.toHaveBeenCalled()
    expect(client.uploadMarkup).not.toHaveBeenCalled()
  })

  it('refiles an unresolved meeting and its deterministic issues while preserving non-link labels idempotently', async () => {
    const { client, factory } = mocks()
    const documentId = createHash('sha256').update('huly-meeting-document:zoom-bot-123').digest('hex').slice(0, 24)
    const issueId = createHash('sha256').update('zoom-bot-123:0').digest('hex').slice(0, 24)
    let documentReads = 0
    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'gma-space' }
      if (objectClass === 'document:class:Document' && query._id === documentId) {
        documentReads += 1
        return { _id: documentId, _rev: documentReads === 1 ? 'rev-before' : 'rev-after',
          space: documentReads === 1 ? 'meetings-space' : 'gma-space', parent: 'document:ids:NoParent',
          title: 'Product sync — 2026-08-12', modifiedOn: Date.parse(meeting.end), content: 'markup-ref' }
      }
      if (objectClass === 'tracker:class:Project' && query._id === 'p-gma') return { _id: 'p-gma', identifier: 'GMA', sequence: 7, defaultIssueStatus: 'gma-todo' }
      if (objectClass === 'tracker:class:Issue' && query._id === issueId) return { _id: issueId, space: 'meet-project', identifier: 'MEET-41' }
      return undefined
    })
    vi.mocked(client.findAll).mockResolvedValue([
      { _id: 'document-needs-link-ref', space: 'meetings-space', attachedTo: documentId, title: 'needs-link' },
      { _id: 'needs-link-ref', space: 'meet-project', attachedTo: issueId, title: 'needs-link' },
      { _id: 'auto-ref', space: 'meet-project', attachedTo: issueId, title: 'auto' }
    ])
    vi.mocked(client.updateDoc).mockImplementation(async (objectClass, _space, objectId) => (
      objectClass === 'tracker:class:Project' && objectId === 'p-gma' ? { object: { sequence: 8 } } : undefined
    ))
    ;(client as typeof client & { removeDoc: ReturnType<typeof vi.fn> }).removeDoc = vi.fn().mockResolvedValue(undefined)

    const receipt = await writer(factory).refileMeeting('zoom-bot-123', 1, {
      projectId: 'p-gma', identifier: 'GMA', teamspaceId: 'gma-space', parentDocumentId: 'document:ids:NoParent'
    }, { ...meeting, projectLink: { eventId: 'event-1', recurringEventId: 'series-1', attendees: [] } })

    expect(client.updateDoc).toHaveBeenCalledWith('document:class:Document', 'meetings-space', documentId, {
      space: 'gma-space', parent: 'document:ids:NoParent'
    })
    expect(client.findOne).not.toHaveBeenCalledWith('document:class:Document', { _id: 'document:ids:NoParent' })
    expect(client.updateDoc).toHaveBeenCalledWith('tracker:class:Issue', 'meet-project', issueId, expect.objectContaining({
      space: 'p-gma', identifier: 'GMA-8', number: 8, status: 'gma-todo'
    }))
    expect(client.updateDoc).toHaveBeenCalledWith('tags:class:TagReference', 'meet-project', 'auto-ref', { space: 'p-gma' })
    expect((client as typeof client & { removeDoc: ReturnType<typeof vi.fn> }).removeDoc).toHaveBeenCalledWith(
      'tags:class:TagReference', 'meet-project', 'needs-link-ref'
    )
    expect((client as typeof client & { removeDoc: ReturnType<typeof vi.fn> }).removeDoc).toHaveBeenCalledWith(
      'tags:class:TagReference', 'meetings-space', 'document-needs-link-ref'
    )
    expect(vi.mocked(client.addCollection).mock.calls.filter(([objectClass]) => objectClass === 'tracker:class:Issue')).toHaveLength(0)
    expect(receipt).toMatchObject({
      documentId, revision: 'rv:document:cmV2LWFmdGVy', operation: 'update', teamspaceId: 'gma-space',
      projectId: 'p-gma', meetingStart: meeting.start, meetingEnd: meeting.end
    })
  })

  it('fails open to Meetings/MEET with needs-link when configured project filing is unavailable', async () => {
    const { client, factory } = mocks()
    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace' && query._id === 'missing-space') return undefined
      if (objectClass === 'document:class:Teamspace' && query.name === 'Meetings') return { _id: 'meetings-space' }
      if (objectClass === 'tracker:class:Project') return { _id: 'meet-project', identifier: 'MEET', sequence: 40, defaultIssueStatus: 'status-todo' }
      if (objectClass === 'tags:class:TagElement') return { _id: 'tag', color: 0 }
      return undefined
    })

    await expect(writer(factory).write(meeting, { ...analysis, actionItems: [analysis.actionItems[0]!] }, {
      project: { projectId: 'p', identifier: 'GMA', teamspaceId: 'missing-space', parentDocumentId: 'missing-parent' },
      confidence: 'high',
      evidence: [{ evidenceId: 'ev', occurredAt: meeting.start, quote: 'project key in title' }]
    })).resolves.toBe('document-id')

    expect(client.createDoc).toHaveBeenCalledWith('document:class:Document', 'meetings-space', expect.objectContaining({
      parent: 'document:ids:NoParent'
    }), expect.any(String))
    expect(client.findOne).toHaveBeenCalledWith('tracker:class:Project', { identifier: 'MEET' })
    expect(client.addCollection).toHaveBeenCalledWith(
      'tags:class:TagReference', 'meet-project', expect.any(String), 'tracker:class:Issue', 'labels',
      expect.objectContaining({ title: 'needs-link' })
    )
  })

  it('files confirmed project meetings under the project parent and routes evidence-linked issues idempotently', async () => {
    const { client, factory } = mocks()
    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace' && query._id === 'gma-space') return { _id: 'gma-space' }
      if (objectClass === 'document:class:Document' && query._id === 'gma-parent') return { _id: 'gma-parent', space: 'gma-space' }
      if (objectClass === 'tracker:class:Project') return { _id: 'gma-project', identifier: 'GMA', sequence: 7, defaultIssueStatus: 'status-todo' }
      if (objectClass === 'tags:class:TagElement') return { _id: 'auto-tag', title: 'auto', color: 0 }
      return undefined
    })

    await writer(factory).write(meeting, { ...analysis, actionItems: [analysis.actionItems[0]!] }, {
      project: { projectId: 'gma-project', identifier: 'GMA', teamspaceId: 'gma-space', parentDocumentId: 'gma-parent' },
      confidence: 'confirmed',
      evidence: [{ evidenceId: 'ev_launch', occurredAt: '2026-08-12T09:00:03.000Z', quote: 'Ben will send the launch brief.' }]
    })

    expect(client.createDoc).toHaveBeenCalledWith('document:class:Document', 'gma-space', expect.objectContaining({ parent: 'gma-parent' }), expect.any(String))
    expect(client.findOne).toHaveBeenCalledWith('tracker:class:Project', { identifier: 'GMA' })
    const issueDescription = vi.mocked(client.uploadMarkup).mock.calls.find(([objectClass]) => objectClass === 'tracker:class:Issue')?.[3]
    expect(issueDescription).toContain('ev_launch')
    expect(issueDescription).toContain('2026-08-12T09:00:03.000Z')
    expect(issueDescription).toContain('Ben will send the launch brief.')
  })

  it('keeps unresolved content in Meetings/MEET with needs-link and never deletes or moves existing Huly content', async () => {
    const { client, factory } = mocks()

    await writer(factory).write(meeting, { ...analysis, actionItems: [analysis.actionItems[0]!] }, {
      confidence: 'unlinked',
      evidence: [{ evidenceId: 'ev_launch', occurredAt: '2026-08-12T09:00:03.000Z', quote: 'Ben will send the launch brief.' }]
    })

    expect(client.findOne).toHaveBeenCalledWith('tracker:class:Project', { identifier: 'MEET' })
    expect(client.addCollection).toHaveBeenCalledWith(
      'tags:class:TagReference', 'meet-project', expect.any(String), 'tracker:class:Issue', 'labels',
      expect.objectContaining({ title: 'needs-link' })
    )
    expect(client.addCollection).toHaveBeenCalledWith(
      'tags:class:TagReference', 'meetings-space', expect.any(String), 'document:class:Document', 'labels',
      expect.objectContaining({ title: 'needs-link' }), expect.any(String)
    )
    expect(client).not.toHaveProperty('deleteDoc')
    expect(vi.mocked(client.updateDoc).mock.calls.some(([, , , operations]) => 'space' in operations || 'parent' in operations)).toBe(false)
  })

  it('creates one auto-labelled Tracker issue per action item linking to the meeting document', async () => {
    const { client, factory } = mocks()

    await writer(factory).write(meeting, analysis, routingEvidence)

    expect(client.findOne).toHaveBeenCalledWith('tracker:class:Project', { identifier: 'MEET' })
    // Filtered by class because the meeting document links its own content via
    // updateDoc before any action item is processed.
    const sequenceUpdates = vi.mocked(client.updateDoc).mock.calls.filter(([objectClass]) => (
      objectClass === 'tracker:class:Project'
    ))
    expect(sequenceUpdates).toHaveLength(2)
    for (const call of sequenceUpdates) {
      expect(call).toEqual([
        'tracker:class:Project',
        'core:space:Space',
        'meet-project',
        { $inc: { sequence: 1 } },
        true
      ])
    }

    const issueCalls = vi.mocked(client.addCollection).mock.calls.filter(([objectClass]) => (
      objectClass === 'tracker:class:Issue'
    ))
    expect(issueCalls).toHaveLength(2)
    expect(issueCalls[0]).toEqual([
      'tracker:class:Issue',
      'meet-project',
      'tracker:ids:NoParent',
      'tracker:class:Issue',
      'subIssues',
      expect.objectContaining({
        title: 'Ben: Send the launch brief.',
        // Description markup is uploaded separately, then linked by reference.
        description: '',
        identifier: 'MEET-41',
        status: 'status-todo',
        priority: 0,
        assignee: null
      }),
      createHash('sha256').update('zoom-bot-123:0').digest('hex').slice(0, 24)
    ])

    const descriptionUploads = vi.mocked(client.uploadMarkup).mock.calls.filter(([objectClass]) => (
      objectClass === 'tracker:class:Issue'
    ))
    expect(descriptionUploads).toHaveLength(2)
    expect(descriptionUploads[0][2]).toBe('description')
    expect(descriptionUploads[0][3]).toContain(
      '[Product sync — 2026-08-12](https://space.example.test/workbench/nester/document/product-sync-2026-08-12-document-id)'
    )

    const labelCalls = vi.mocked(client.addCollection).mock.calls.filter(([objectClass, , , attachedToClass]) => (
      objectClass === 'tags:class:TagReference' && attachedToClass === 'tracker:class:Issue'
    ))
    expect(labelCalls).toHaveLength(2)
    expect(labelCalls[0]).toEqual([
      'tags:class:TagReference',
      'meet-project',
      createHash('sha256').update('zoom-bot-123:0').digest('hex').slice(0, 24),
      'tracker:class:Issue',
      'labels',
      { tag: 'auto-tag', title: 'auto', color: 0 }
    ])
  })

  it('skips an existing deterministic issue on re-ingest', async () => {
    const { client, factory } = mocks()
    const existingId = createHash('sha256').update('zoom-bot-123:0').digest('hex').slice(0, 24)
    vi.mocked(client.findOne).mockImplementation(async (objectClass, query) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'tracker:class:Project') {
        return { _id: 'meet-project', identifier: 'MEET', sequence: 40, defaultIssueStatus: 'status-todo' }
      }
      if (objectClass === 'tags:class:TagElement') return { _id: 'auto-tag', title: 'auto', color: 0 }
      if (objectClass === 'tracker:class:Issue' && query._id === existingId) return { _id: existingId }
      return undefined
    })

    await writer(factory).write(meeting, { ...analysis, actionItems: [analysis.actionItems[0]] }, routingEvidence)

    // The meeting document still links its own content, so assert specifically
    // that no project sequence was consumed and no issue was created.
    const sequenceUpdates = vi.mocked(client.updateDoc).mock.calls.filter(([objectClass]) => (
      objectClass === 'tracker:class:Project'
    ))
    expect(sequenceUpdates).toHaveLength(0)
    const issueLabels = vi.mocked(client.addCollection).mock.calls.filter(([, , , attachedToClass]) => (
      attachedToClass === 'tracker:class:Issue'
    ))
    expect(issueLabels).toHaveLength(0)
  })

  it('creates the configured action project when it is absent', async () => {
    const { client, factory } = mocks()
    vi.mocked(client.findOne).mockImplementation(async (objectClass) => {
      if (objectClass === 'document:class:Teamspace') return { _id: 'meetings-space' }
      if (objectClass === 'tags:class:TagElement') return { _id: 'auto-tag', title: 'auto', color: 0 }
      return undefined
    })

    await writer(factory).write(meeting, { ...analysis, actionItems: [analysis.actionItems[0]] }, routingEvidence)

    const projectId = createHash('sha256').update('huly-action-project:MEET').digest('hex').slice(0, 24)
    expect(client.createDoc).toHaveBeenCalledWith(
      'tracker:class:Project',
      projectId,
      expect.objectContaining({
        name: 'Meeting action items',
        identifier: 'MEET',
        sequence: 0,
        defaultIssueStatus: 'tracker:status:Todo',
        type: 'tracker:ids:ClassingProjectType',
        members: ['bot-account'],
        owners: ['bot-account']
      }),
      projectId
    )
  })

  it('skips action-item issues without a stable meeting id, but still writes the notes', async () => {
    const { client, factory } = mocks()
    const meetingWithoutId = { ...meeting, id: undefined }

    // Issues need a stable id to stay idempotent. The meeting does not, and
    // refusing the document over issues that cannot be created loses the notes.
    await expect(writer(factory).write(meetingWithoutId, analysis)).resolves.toBeTruthy()
    expect(issueWrites(client)).toEqual([])
    expect(client.close).toHaveBeenCalledOnce()
  })

  it('skips action-item issues when motivating evidence is incomplete, but still writes the notes', async () => {
    const { client, factory } = mocks()

    // An ad-hoc recording carries no calendar link, so there is no evidence and
    // no project to file issues against. The transcript is still worth keeping.
    await expect(writer(factory).write(meeting, analysis)).resolves.toBeTruthy()
    await expect(writer(factory).write(meeting, analysis, {
      confidence: 'unlinked', evidence: [{ evidenceId: 'ev', occurredAt: '', quote: '' }]
    })).resolves.toBeTruthy()
    expect(issueWrites(client)).toEqual([])
  })

  it('uses HULY_ACTION_PROJECT and defaults it to MEET', () => {
    const configured = HulyWriter.fromEnv({ HULY_URL: 'https://space.example.test', HULY_WORKSPACE: 'example', HULY_EMAIL: 'bot', HULY_PASSWORD: 'secret', HULY_ACTION_PROJECT: 'OPS' })
    const defaulted = HulyWriter.fromEnv({ HULY_URL: 'https://space.example.test', HULY_WORKSPACE: 'example', HULY_EMAIL: 'bot', HULY_PASSWORD: 'secret' })

    expect(configured).toHaveProperty('config.actionProject', 'OPS')
    expect(defaulted).toHaveProperty('config.actionProject', 'MEET')
  })
})
