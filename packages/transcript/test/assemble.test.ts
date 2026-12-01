import { describe, expect, it } from 'vitest'

import { assembleUploadedMeeting, identifyMeeting, parseTranscript, provenanceNote, uploadMeetingId } from '../src/index.js'

const vtt = [
  'WEBVTT', '',
  '00:00:10.000 --> 00:00:14.000', '<v Sam>Orientation is every Monday.', '',
  '00:05:00.000 --> 00:05:04.000', '<v Taylor>And the paperwork?'
].join('\n')

const build = (content: string, filename: string, over: Record<string, string> = {}) => {
  const parsed = parseTranscript(content)
  const identity = { ...identifyMeeting({ parsed, filename }), title: 'Intake walkthrough', date: '2026-09-04', ...over }
  return assembleUploadedMeeting({ parsed, identity, content, uploadedBy: 'Ava', filename })
}

describe('assembleUploadedMeeting', () => {
  it('anchors caption offsets to the recorded start time', () => {
    const { meeting, timesApproximate } = build(vtt, 'GMT20260904-153000_Recording.transcript.vtt')

    expect(timesApproximate).toBe(false)
    expect(meeting.utterances![0]!.ts).toBe('2026-09-04T15:30:10.000Z')
    expect(meeting.utterances![1]!.ts).toBe('2026-09-04T15:35:00.000Z')
  })

  it('says so when it had to anchor at midnight', () => {
    // Presenting a constructed clock as observed would assert precision nobody
    // has.
    const { timesApproximate, meeting } = build(vtt, 'export.vtt')

    expect(timesApproximate).toBe(true)
    expect(meeting.utterances![0]!.ts).toBe('2026-09-04T00:00:10.000Z')
  })

  it('keeps untimed lines in order without implying measured gaps', () => {
    const { meeting } = build('Sam: First.\nTaylor: Second.', 'notes.txt')

    expect(meeting.utterances!.map(({ ts }) => ts)).toEqual([
      '2026-09-04T00:00:00.000Z', '2026-09-04T00:01:00.000Z'
    ])
  })

  it('is idempotent on content, so the same file twice is one meeting', () => {
    // Keying on the upload would make a re-post a second meeting, and a
    // duplicate is worse than a rejected re-upload.
    expect(build(vtt, 'a.vtt').meetingId).toBe(build(vtt, 'renamed.vtt').meetingId)
    expect(uploadMeetingId(vtt)).not.toBe(uploadMeetingId(`${vtt}\n`))
  })

  it('lists real speakers and drops the unattributed ones', () => {
    const { meeting } = build(['WEBVTT', '', '00:00:01.000 --> 00:00:03.000', 'no speaker here'].join('\n'), 'x.vtt')

    expect(meeting.participants).toEqual([])
  })

  it('carries a stable id and a topic into the shape the pipeline already takes', () => {
    const { meeting } = build(vtt, 'x.vtt')

    expect(meeting).toMatchObject({ source: 'zoom', topic: 'Intake walkthrough' })
    expect(meeting.id).toMatch(/^upload:[0-9a-f]{32}$/)
  })
})

describe('provenanceNote', () => {
  it('says it was uploaded, by whom, and where its identity came from', () => {
    const note = provenanceNote({
      uploadedBy: 'Ava', filename: 'export.vtt', timesApproximate: true,
      identity: { title: 'x', date: '2026-09-04', titleFrom: 'message', dateFrom: 'filename' }
    })

    expect(note).toContain('uploaded by Ava')
    expect(note).toContain('title from the message')
    expect(note).toContain('date from the filename')
    expect(note).toContain('order rather than clock time')
  })

  it('stays quiet about fields the file itself declared', () => {
    const note = provenanceNote({
      uploadedBy: 'Ava', filename: 'x.vtt', timesApproximate: false,
      identity: { title: 'x', date: '2026-09-04', titleFrom: 'file', dateFrom: 'file' }
    })

    expect(note).not.toContain('title from')
    expect(note).not.toContain('clock time')
  })
})
