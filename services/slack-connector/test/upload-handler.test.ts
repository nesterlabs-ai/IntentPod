import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { FilePendingUploadStore } from '../src/transcript-upload.js'
import { handleUpload, type IngestOutcome, type UploadContext } from '../src/upload-handler.js'

const transcript = Array.from({ length: 8 }, (_, n) => `Sam: line ${n} of what was said`).join('\n')

const context = (over: Partial<UploadContext> = {}): UploadContext => ({
  workspaceId: 'T1', channelId: 'C1', threadTs: 'th1', slackUserId: 'U1',
  uploadedBy: 'Jamie', message: '<@U9> here is the workshop transcript', files: [], ...over
})

describe('handleUpload', () => {
  let deps: Parameters<typeof handleUpload>[1] & { replies: string[]; acknowledged: string[] }

  beforeEach(async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'uh-')), 'p.json')
    const replies: string[] = []
    const acknowledged: string[] = []
    deps = {
      replies, acknowledged,
      pending: new FilePendingUploadStore(path),
      download: vi.fn().mockResolvedValue(transcript),
      ingest: vi.fn().mockResolvedValue({ status: 'ingested', documentId: 'd1', note: 'Uploaded by Jamie.' } as IngestOutcome),
      channelProject: async () => ({ status: 'linked', projectIdentifier: 'WEB', projectName: 'SampleWebustine' }),
      // Facts in, one line out — the real one composes these with the model.
      respond: async (_c: unknown, s: { request: string; because?: string; next?: string; done?: string }) => {
        replies.push([s.done, s.because, s.next].filter(Boolean).join(' '))
      },
      acknowledge: async (_c: unknown, text: string) => { acknowledged.push(text) }
    } as never
  })

  it('ingests a pasted transcript and says where it went', async () => {
    expect(await handleUpload(context({ message: `<@U9> here you go\n${transcript}` }), deps)).toBe('done')
    expect(deps.replies[0]).toContain('written it up as a meeting document')
  })

  it('ingests an attached .txt', async () => {
    const ctx = context({ files: [{ name: 'workshop.txt', urlPrivate: 'https://files.slack.com/x' }] })

    expect(await handleUpload(ctx, deps)).toBe('done')
    expect(deps.download).toHaveBeenCalledWith('https://files.slack.com/x')
  })

  it('refuses a spreadsheet and says what to send', async () => {
    const ctx = context({ files: [{ name: 'budget.xlsx', urlPrivate: 'https://files.slack.com/x' }] })

    await handleUpload(ctx, deps)
    expect(deps.replies[0]).toContain('.txt')
    expect(deps.ingest).not.toHaveBeenCalled()
  })

  it('asks to own the thread only while it is waiting for an answer', async () => {
    // A refusal ends the exchange; a question does not. Owning the thread for a
    // refusal would make the bot answer every message posted after it.
    deps.ingest = vi.fn().mockResolvedValue({ status: 'needs_input', missing: ['date'], because: 'no date', next: 'Reply with a date.' })
    expect(await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)).toBe('awaiting')

    // A refusal with no question open ends the exchange.
    await deps.pending.remove('T1:C1:th1')
    const spreadsheet = context({ files: [{ name: 'budget.xlsx', urlPrivate: 'https://files.slack.com/x' }] })
    expect(await handleUpload(spreadsheet, deps)).toBe('done')
  })

  it('says a Word file needs saving as text when extraction is unavailable', async () => {
    const ctx = context({ files: [{ name: 'notes.docx', urlPrivate: 'https://files.slack.com/x' }] })

    await handleUpload(ctx, deps)
    expect(deps.replies[0]).toContain('Save it as .txt')
  })

  it('asks for a missing title, then ingests the answer without the file being resent', async () => {
    // Re-uploading should not be the price of answering a question.
    deps.ingest = vi.fn()
      .mockResolvedValueOnce({ status: 'needs_input', missing: ['title'], because: 'it does not say what the meeting was called', next: 'Reply with `title: ...`' })
      .mockResolvedValueOnce({ status: 'ingested', documentId: 'd1', note: 'ok' })

    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)
    expect(deps.replies[0]).toContain('does not say what the meeting was called')

    await handleUpload(context({ message: 'title: Intake walkthrough', files: [] }), deps)
    expect(deps.replies[1]).toContain('written it up as a meeting document')
    expect(vi.mocked(deps.ingest).mock.calls[1]![0]).toMatchObject({ title: 'Intake walkthrough' })
  })

  it('asks before filing into a project that does not recognise it, and files on yes', async () => {
    deps.ingest = vi.fn()
      .mockResolvedValueOnce({ status: 'needs_confirmation', because: 'it does not look like WEB', next: 'Reply `yes` to file it here.', suggests: 'RETL' })
      .mockResolvedValueOnce({ status: 'ingested', documentId: 'd1', note: 'ok' })

    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)
    await handleUpload(context({ message: 'yes' }), deps)

    expect(vi.mocked(deps.ingest).mock.calls[1]![0]).toMatchObject({ confirmedRelated: true })
  })

  it('asks before filing a paste nobody labelled, then files it on yes', async () => {
    // Three exchanges with no explanation could be a transcript or could be
    // someone quoting a meeting. Guessing produces a document; asking costs one
    // message.
    const short = ['Sam: we should drop the second field', 'Priya: I will take that', 'Sam: good'].join('\n')

    expect(await handleUpload(context({ message: `<@U9>\n${short}` }), deps)).toBe('awaiting')
    expect(deps.replies[0]).toContain('cannot tell whether you want it filed')
    expect(deps.ingest).not.toHaveBeenCalled()

    expect(await handleUpload(context({ message: 'yes' }), deps)).toBe('done')
    expect(deps.ingest).toHaveBeenCalledOnce()
  })

  it('does not let "is this a transcript" also answer "does it belong here"', async () => {
    // Two questions, two answers. One yes must not settle both, or a confirmed
    // transcript is filed into a project without the relevance check running.
    const short = ['Sam: drop the second field', 'Priya: I will take that', 'Sam: good'].join('\n')
    deps.ingest = vi.fn()
      .mockResolvedValueOnce({ status: 'needs_confirmation', because: 'it does not look like WEB', next: 'Reply `yes`.' })
      .mockResolvedValueOnce({ status: 'ingested', documentId: 'd1', note: 'ok' })

    await handleUpload(context({ message: `<@U9>\n${short}` }), deps)

    // First yes: that is a transcript. The project check still has to run.
    await handleUpload(context({ message: 'yes' }), deps)
    expect(vi.mocked(deps.ingest).mock.calls[0]![0].confirmedRelated).toBeUndefined()

    // Second yes: file it here anyway.
    await handleUpload(context({ message: 'yes' }), deps)
    expect(vi.mocked(deps.ingest).mock.calls[1]![0]).toMatchObject({ confirmedRelated: true })
  })

  it('stays quiet when the answer comes back quickly', async () => {
    // Most outcomes take a second. Announcing "reading through the transcript
    // now" in front of a reply that lands immediately is noise.
    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)

    expect(deps.acknowledged).toEqual([])
    expect(deps.replies[0]).toContain('written it up as a meeting document')
  })

  it('says it is working once the work is actually taking a while', async () => {
    // The full pipeline runs for minutes and Slack offers no typing indicator
    // for a channel message, so saying so is the only signal available. The
    // result then arrives as its own message: an edited one sends no
    // notification, and the person told to wait would never learn it finished.
    deps.acknowledgeAfterMs = 5
    deps.ingest = vi.fn().mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
      return { status: 'ingested', documentId: 'd1', note: 'ok' }
    })

    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)

    expect(deps.acknowledged[0]).toContain('reading through the transcript now')
    expect(deps.replies[0]).toContain('written it up as a meeting document')
  })

  it('says it once, however many answers it takes', async () => {
    deps.acknowledgeAfterMs = 5
    const slow = async (outcome: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 40)); return outcome
    }
    deps.ingest = vi.fn()
      .mockImplementationOnce(() => slow({ status: 'needs_input', missing: ['date'], because: 'no date', next: 'Reply with a date.' }))
      .mockImplementationOnce(() => slow({ status: 'ingested', documentId: 'd1', note: 'ok' }))

    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)
    await handleUpload(context({ message: 'date: 2026-09-04' }), deps)

    expect(deps.acknowledged).toHaveLength(1)
  })

  it('leaves an ordinary question alone', async () => {
    expect(await handleUpload(context({ message: '<@U9> what did we decide?' }), deps)).toBe('not-mine')
    expect(deps.ingest).not.toHaveBeenCalled()
  })

  it.each(['Thanks', 'ok', 'cool, thanks', 'one sec', 'let me check with the team'])(
    'stays out of it when "%s" was never an attempt to answer', async (message) => {
      // Live: someone said "Thanks" while a date was outstanding and was told
      // "I couldn't find a date in that" — a non-sequitur. A pleasantry is not
      // a failed answer.
      deps.ingest = vi.fn().mockResolvedValue({ status: 'needs_input', missing: ['date'], because: 'no date', next: 'Reply with a date.' })
      await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)
      const asked = deps.replies.length

      expect(await handleUpload(context({ message }), deps)).toBe('awaiting')
      expect(deps.replies).toHaveLength(asked)
    })

  it.each(['sometime around the 4th', 'it was on Friday', 'call it the intake walkthrough'])(
    'still answers "%s", which was an attempt that missed', async (message) => {
      deps.ingest = vi.fn().mockResolvedValue({ status: 'needs_input', missing: ['date'], because: 'no date', next: 'Reply with a date.' })
      // A date it cannot resolve, so the attempt fails and must be told so.
      deps.now = () => Date.parse('2026-09-07T12:00:00Z')
      await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)
      const asked = deps.replies.length

      await handleUpload(context({ message }), deps)
      expect(deps.replies.length).toBeGreaterThan(asked)
    })

  it('says once that it could not read an answer, then stays quiet', async () => {
    // The live failure: an answer it could not parse fell through to the
    // question path, which re-offered to receive a transcript — three times.
    deps.ingest = vi.fn().mockResolvedValue({ status: 'needs_input', missing: ['date'], because: 'no date', next: 'Reply with a date.' })
    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)
    const asked = deps.replies.length

    expect(await handleUpload(context({ message: 'maybe the 3rd?' }), deps)).toBe('awaiting')
    expect(deps.replies[asked]).toContain('could not find a date')

    // Everything after is swallowed: never a fall-through, never a repeat.
    expect(await handleUpload(context({ message: 'or the 5th' }), deps)).toBe('awaiting')
    expect(await handleUpload(context({ message: 'or the 6th' }), deps)).toBe('awaiting')
    expect(deps.replies).toHaveLength(asked + 1)
  })

  it('lets an explicit mention through, so a new question is not swallowed', async () => {
    deps.ingest = vi.fn().mockResolvedValue({ status: 'needs_input', missing: ['date'], because: 'no date', next: 'Reply with a date.' })
    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)

    expect(await handleUpload(context({ message: 'what is open on this project?', mentioned: true }), deps)).toBe('not-mine')
  })

  it('reads a date the way a person writes one', async () => {
    // "last Friday" is how the question actually gets answered.
    deps.ingest = vi.fn()
      .mockResolvedValueOnce({ status: 'needs_input', missing: ['date'], because: 'no date', next: 'Reply with a date.' })
      .mockResolvedValueOnce({ status: 'ingested', documentId: 'd1', note: 'ok' })
    deps.now = () => Date.parse('2026-09-07T12:00:00Z')

    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)
    await handleUpload(context({ message: 'Meeting held on last Friday, 8:30pm' }), deps)

    expect(vi.mocked(deps.ingest).mock.calls[1]![0]).toMatchObject({ date: '2026-09-04' })
  })

  it('says it cannot read an image, and repeats what it still needs', async () => {
    // Someone answered "attendees: image attached". Replying only about the
    // file leaves them thinking they answered the question.
    deps.ingest = vi.fn().mockResolvedValue({ status: 'needs_input', missing: ['date'], because: 'no date', next: 'Reply with a date.' })
    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)
    const asked = deps.replies.length

    const withImage = context({ message: 'attendees', files: [{ name: 'attendees.png', urlPrivate: 'https://files.slack.com/i', mimetype: 'image/png' }] })
    expect(await handleUpload(withImage, deps)).toBe('awaiting')
    expect(deps.replies[asked]).toContain('cannot read images yet')
    expect(deps.replies[asked]).toContain('when it happened')
  })

  it('says so when the channel is not linked to a project', async () => {
    deps.channelProject = async () => ({ status: 'unlinked' })

    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)
    expect(deps.replies[0]).toContain('not linked to a project')
    expect(deps.replies[0]).toContain('@NesterAI link')
  })

  it('will not file a meeting into a project Space does not put the uploader on', async () => {
    // Filing a meeting is a write. It cannot be a looser gate than reading.
    deps.channelProject = async () => ({ status: 'not_a_member', projectIdentifier: 'WEB', projectName: 'SampleWebustine' })

    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)
    expect(deps.replies[0]).toContain('SampleWebustine')
    expect(deps.ingest).not.toHaveBeenCalled()
  })

  it('requires the original uploader and current project access before completing a pending upload', async () => {
    vi.mocked(deps.ingest).mockResolvedValueOnce({status:'needs_input',missing:['date'],because:'date missing',next:'give a date'})
    await handleUpload(context({message:transcript}),deps)
    expect(await handleUpload(context({message:'date: 2026-10-31',slackUserId:'UOTHER'}),deps)).toBe('not-mine')
    expect(deps.ingest).toHaveBeenCalledTimes(1)
    deps.channelProject = async()=>({status:'not_a_member',projectIdentifier:'WEB',projectName:'SampleWebustine'})
    await handleUpload(context({message:'date: 2026-10-31'}),deps)
    expect(deps.ingest).toHaveBeenCalledTimes(1)
    expect(await deps.pending.get('T1:C1:th1')).toBeUndefined()
  })

  it('discards a pending upload when the channel has been linked to another project', async () => {
    vi.mocked(deps.ingest).mockResolvedValueOnce({status:'needs_input',missing:['date'],because:'date missing',next:'give a date'})
    await handleUpload(context({message:transcript}),deps)
    deps.channelProject = async()=>({status:'linked',projectIdentifier:'OTHER',projectName:'Other project'})
    await handleUpload(context({message:'date: 2026-10-31'}),deps)
    expect(deps.ingest).toHaveBeenCalledTimes(1)
    expect(await deps.pending.get('T1:C1:th1')).toBeUndefined()
  })

  it('forgets the transcript once it is written, so a stray reply cannot refile it', async () => {
    await handleUpload(context({ message: `<@U9>\n${transcript}` }), deps)

    expect(await handleUpload(context({ message: 'yes' }), deps)).toBe('not-mine')
  })
})
