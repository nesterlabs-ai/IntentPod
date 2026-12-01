import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { MeetingTranscript } from '@nester/core'
import { createPipelineWriter } from '../src/service.js'
import { DurableKnowledgeHandoff, type MeetingKnowledgeReference } from '../src/knowledge-handoff.js'

const meeting: MeetingTranscript = {
  id: 'bot-1', source: 'zoom', topic: 'Acme weekly',
  start: '2026-08-25T10:00:00.000Z', end: '2026-08-25T10:30:00.000Z',
  participants: [], utterances: [],
  projectLink: { eventId: 'event-1', recurringEventId: 'series-1', attendees: [] }
}

const reference: MeetingKnowledgeReference = {
  eventId: 'ce:document:rev-2', workspaceId: 'nester', documentId: 'doc-1', revision: 'rev-2',
  teamspaceId: 'team-acme', projectId: 'acme', occurrenceId: 'mo:nester:occ-1',
  seriesId: 'ms:nester:series-1', observedAt: '2026-08-25T10:31:00.000Z', meetingStart: meeting.start, meetingEnd: meeting.end,
  canonicalUrl: 'https://space.example.test/workbench/nester/doc-1'
}

describe('durable meeting knowledge handoff', () => {
  it('is queued only after Huly settlement and carries no transcript or model prompt', async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined)
    const write = vi.fn().mockResolvedValue({ documentId: 'doc-1', knowledgeReference: reference })
    const writer = createPipelineWriter({ write }, undefined, undefined, undefined, { enqueue })

    await expect(writer.write(meeting)).resolves.toBe('doc-1')
    expect(enqueue).toHaveBeenCalledWith(reference)
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain('utterances')
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain('Acme weekly')

    write.mockRejectedValueOnce(new Error('huly_failed'))
    await expect(writer.write(meeting)).rejects.toThrow('huly_failed')
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it('retries across restart and removes an event only after an idempotent acknowledgement', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'knowledge-handoff-'))
    const path = join(directory, 'outbox.json')
    const send = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue({ accepted: true })
    const first = new DurableKnowledgeHandoff(path, send, { maxPending: 10 })

    await first.enqueue(reference)
    await expect(first.flush()).rejects.toThrow('knowledge_handoff_failed')
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ pending: [reference] })

    const restarted = new DurableKnowledgeHandoff(path, send, { maxPending: 10 })
    await expect(restarted.flush()).resolves.toEqual({ delivered: 1, pending: 0 })
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ pending: [] })
    expect(send).toHaveBeenNthCalledWith(2, reference)
  })

  it('delivers later meetings when an earlier handoff fails without discarding the failed reference', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'knowledge-independent-'))
    const path = join(directory, 'outbox.json')
    const later = { ...reference, eventId: 'later-event', documentId: 'doc-2' }
    const send = vi.fn(async (item: MeetingKnowledgeReference) => {
      if (item.eventId === reference.eventId) throw new Error('rejected')
      return { accepted: true as const }
    })
    const handoff = new DurableKnowledgeHandoff(path, send)
    await handoff.enqueue(reference)
    await handoff.enqueue(later)
    await expect(handoff.flush()).rejects.toThrow('knowledge_handoff_failed')
    expect(send).toHaveBeenCalledWith(later)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ pending: [reference] })
  })
})
