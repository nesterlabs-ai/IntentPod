import { describe, expect, it } from 'vitest'

import { identifyMeeting, missingFields, parseTranscript } from '../src/index.js'

const plain = parseTranscript('Sam: Orientation is Monday.')
const withHeader = parseTranscript(['Meeting: Weekly delivery sync', 'Date: 2026-09-04', '', 'Sam: Hi.'].join('\n'))

describe('identifyMeeting', () => {
  it('reads the Zoom filename, which carries both date and start time', () => {
    const identity = identifyMeeting({ parsed: plain, filename: 'GMT20260904-153000_Recording.transcript.vtt' })

    expect(identity).toMatchObject({ date: '2026-09-04', startTime: '15:30:00', dateFrom: 'filename' })
  })

  it('reads the Teams filename shape', () => {
    const identity = identifyMeeting({ parsed: plain, filename: 'Weekly Sync-20260904_153000-Meeting Recording.vtt' })

    expect(identity).toMatchObject({ date: '2026-09-04', title: 'Weekly Sync' })
  })

  it('prefers what the file itself declares over the filename', () => {
    const identity = identifyMeeting({ parsed: withHeader, filename: 'GMT20260101-090000_Recording.transcript.vtt' })

    expect(identity).toMatchObject({ title: 'Weekly delivery sync', titleFrom: 'file', date: '2026-09-04', dateFrom: 'file' })
  })

  it('strips the machinery out of a filename rather than titling a meeting GMT', () => {
    const identity = identifyMeeting({ parsed: plain, filename: 'GMT20260904-153000_Recording.transcript.vtt' })

    expect(identity.title).toBeUndefined()
  })

  it('takes a quoted title from the message', () => {
    const identity = identifyMeeting({
      parsed: plain, filename: 'export.vtt', message: '<@U123> please ingest, meeting "Intake walkthrough"'
    })

    expect(identity).toMatchObject({ title: 'Intake walkthrough', titleFrom: 'message' })
  })

  it('takes a date from the message when nothing else has one', () => {
    const identity = identifyMeeting({ parsed: plain, filename: 'export.vtt', message: 'transcript from 4 September 2026' })

    expect(identity).toMatchObject({ date: '2026-09-04', dateFrom: 'message' })
  })

  it('asks for what no source settled', () => {
    // Guessing here would date a meeting by when it happened to be uploaded.
    expect(missingFields(identifyMeeting({ parsed: plain, filename: 'export.vtt' }))).toEqual(['title', 'date'])
  })

  it('asks for nothing when the file declared both', () => {
    expect(missingFields(identifyMeeting({ parsed: withHeader, filename: 'export.vtt' }))).toEqual([])
  })

  it('does not accept a message that is only the mention', () => {
    expect(identifyMeeting({ parsed: plain, filename: 'export.vtt', message: '<@U123>' }).title).toBeUndefined()
  })
})
