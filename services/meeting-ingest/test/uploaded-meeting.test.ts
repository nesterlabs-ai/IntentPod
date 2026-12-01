import { describe, expect, it, vi } from 'vitest'
import type { WikiCell, WikiCellReader } from '@nester/wiki'

import { ingestUploadedTranscript } from '../src/uploaded-meeting.js'

const cell = (articles = 2): WikiCell => ({
  cell: 'WEB',
  index: { path: 'WEB/_index.md', title: 'WEB', fields: {}, body: '# WEB\nHR for an old-age home.' },
  articles: Array.from({ length: articles }, (_, n) =>
    ({ path: `WEB/process/p${n}.md`, title: `Process ${n}`, fields: {}, body: 'intake' }))
})

const deps = (over: Partial<Parameters<typeof ingestUploadedTranscript>[1]> = {}) => ({
  cells: ({ read: async () => cell(), cells: async () => ['WEB'], spine: async () => [] }) as unknown as WikiCellReader,
  model: { complete: vi.fn().mockResolvedValue('{"related":true,"reason":"about intake"}') },
  otherCells: async () => ['RETL'],
  ingest: vi.fn().mockResolvedValue('doc-1'),
  ...over
})

const vtt = ['WEBVTT', '', '00:00:10.000 --> 00:00:14.000', '<v Sam>Orientation is Monday.'].join('\n')
const base = { content: vtt, filename: 'GMT20260904-153000_Recording.transcript.vtt', uploadedBy: 'Ava', cell: 'WEB' }

describe('ingestUploadedTranscript', () => {
  it('ingests when the file settles its own identity', async () => {
    const dependencies = deps()
    const result = await ingestUploadedTranscript({ ...base, title: 'Intake walkthrough' }, dependencies)

    expect(result).toMatchObject({ status: 'ingested', documentId: 'doc-1' })
    expect(dependencies.ingest).toHaveBeenCalledOnce()
  })

  it('asks for what no source settled, naming both fields', async () => {
    const result = await ingestUploadedTranscript({ ...base, filename: 'export.vtt' }, deps())

    expect(result).toMatchObject({ status: 'needs_input', missing: ['title', 'date'] })
    expect(result.status === 'needs_input' && result.next).toContain('title:')
  })

  it('lets an answer override what was guessed, so a correction sticks', async () => {
    const dependencies = deps()
    await ingestUploadedTranscript({ ...base, title: 'Corrected name', date: '2026-01-15' }, dependencies)

    const [meeting] = vi.mocked(dependencies.ingest).mock.calls[0]!
    expect(meeting).toMatchObject({ topic: 'Corrected name' })
    expect(meeting.start.startsWith('2026-01-15')).toBe(true)
  })

  it('asks before filing a transcript the project does not recognise', async () => {
    // Pasting one project's transcript into another's channel files it silently
    // under the wrong project, where it is also confidential.
    const dependencies = deps({
      model: { complete: vi.fn().mockResolvedValue('{"related":false,"reason":"about a D2C launch","suggests":"RETL"}') }
    })
    const result = await ingestUploadedTranscript({ ...base, title: 'Kickoff' }, dependencies)

    expect(result).toMatchObject({ status: 'needs_confirmation', suggests: 'RETL' })
    expect(dependencies.ingest).not.toHaveBeenCalled()
  })

  it('files it anyway once the uploader confirms', async () => {
    const dependencies = deps({
      model: { complete: vi.fn().mockResolvedValue('{"related":false,"reason":"x"}') }
    })
    const result = await ingestUploadedTranscript(
      { ...base, title: 'Kickoff', confirmedRelated: true }, dependencies)

    expect(result.status).toBe('ingested')
    expect(dependencies.model.complete).not.toHaveBeenCalled()
  })

  it('says plainly when the file is not a transcript', async () => {
    const result = await ingestUploadedTranscript({ ...base, content: 'id,amount\n1,20' }, deps())

    expect(result.status).toBe('unreadable')
  })

  it('carries speakerless notes through as notes, not as empty utterances', async () => {
    const dependencies = deps()
    const notes = '# Weekly sync\n\n- Orientation happens every Monday for all new starters here\n- Paperwork is due the same day'
    await ingestUploadedTranscript({ ...base, content: notes, filename: 'notes.md', title: 'Sync', date: '2026-09-04' }, dependencies)

    const [meeting] = vi.mocked(dependencies.ingest).mock.calls[0]!
    expect(meeting.notes).toContain('Orientation happens every Monday')
    expect(meeting.utterances).toBeUndefined()
  })

  it('records that it was uploaded rather than recorded', async () => {
    const dependencies = deps()
    await ingestUploadedTranscript({ ...base, filename: 'export.vtt', title: 'Sync', date: '2026-09-04' }, dependencies)

    const [, note] = vi.mocked(dependencies.ingest).mock.calls[0]!
    expect(note).toContain('uploaded by Ava')
    expect(note).toContain('order rather than clock time')
  })
})
