import { acceptFile, readDate, readSpokenDate, readTranscriptIntent, textFromDocxXml } from '@nester/transcript'

import { pendingKey, readAnswer, type PendingUpload, type PendingUploadStore } from './transcript-upload.js'

/**
 * The Slack side of accepting a transcript.
 *
 * Three things can arrive: a file, a paste, or an answer to something already
 * asked. They are one flow because they are one conversation — someone attaches
 * a file, is asked when the meeting was, and replies. Treating the reply as a
 * new request would lose the file and start the asking again.
 */

/**
 * What the message turned out to be.
 *
 * `awaiting` is separate from `done` because it is the only case where the
 * conversation continues: the person is expected to reply with a title, a date
 * or a yes, and that reply will not mention the bot. The caller owns the thread
 * on `awaiting` so the answer reaches us.
 */
export type UploadResult = 'not-mine' | 'done' | 'awaiting'

export interface SlackAttachment {
  name: string
  mimetype?: string
  urlPrivate: string
}

export interface UploadContext {
  /** True when the person named the bot, rather than replying in its thread. */
  mentioned?: boolean
  workspaceId: string
  channelId: string
  threadTs: string
  slackUserId: string
  uploadedBy: string
  message: string
  files: SlackAttachment[]
}

export interface Facts {
  /** What is true that stopped it, or holds it up. */
  because: string
  /** What the person can do next. */
  next: string
}

export type IngestOutcome =
  | { status: 'ingested'; documentId: string; note: string }
  | ({ status: 'needs_input'; missing: Array<'title' | 'date'> } & Facts)
  | ({ status: 'needs_confirmation'; suggests?: string } & Facts)
  | ({ status: 'unreadable' } & Facts)

/** Where a channel points, and whether this person may file into it. */
export type ChannelProject =
  | { status: 'linked'; projectIdentifier: string; projectName: string; linkRevision?: string }
  | { status: 'not_a_member'; projectIdentifier: string; projectName: string }
  | { status: 'unlinked' }

export interface UploadDependencies {
  pending: PendingUploadStore
  download(urlPrivate: string): Promise<string>
  /** Text from a Word attachment, or undefined where that is not supported. */
  extractDocx?(urlPrivate: string): Promise<string | undefined>
  ingest(request: {
    content: string; filename: string; uploadedBy: string; cell: string
    message?: string; title?: string; date?: string; confirmedRelated?: boolean
  }): Promise<IngestOutcome>
  /** The project this channel files into, and whether this person is on it. */
  channelProject(workspaceId: string, channelId: string): Promise<ChannelProject>
  /**
   * Says what happened.
   *
   * Given facts rather than a sentence: the wording is composed by the
   * conversation agent, which can see the thread and answer what was actually
   * asked instead of emitting the same line to everyone.
   */
  respond(context: UploadContext, situation: {
    request: string; because?: string; next?: string; done?: string
  }): Promise<void>
  /**
   * Says the request has landed, before work that will not finish quickly.
   *
   * Reading a transcript runs the whole meeting pipeline and takes minutes.
   * Silence for that long reads as nothing happening, and Slack has no typing
   * indicator for a channel message, so saying so is the only honest signal.
   * Failing to say it must never stop the work.
   */
  acknowledge?(context: UploadContext, text: string): Promise<void>
  /** Injected so "last Friday" resolves the same way on a retry. */
  now?: () => number
  /**
   * How long work may run before it is worth saying it is running.
   *
   * Most outcomes come back in a second or two — a missing date, a transcript
   * that belongs elsewhere — and announcing those would be noise. Only the full
   * pipeline takes minutes, and that is not knowable in advance, so it is timed
   * rather than predicted.
   */
  acknowledgeAfterMs?: number
}

/**
 * Whether a reply was trying to answer the question, or was just conversation.
 *
 * Someone who says "Thanks" while a question is open has not failed to answer
 * it — they are being polite, and telling them "I couldn't find a date in that"
 * is a non-sequitur. An attempt that missed always carries something answer
 * shaped: a number, a month, a weekday, or a word naming the meeting.
 *
 * Silence is the default, because the cost of missing one genuine attempt is
 * that the person repeats themselves, while the cost of the opposite is the bot
 * answering every pleasantry in a thread it is waiting in.
 */
const LOOKS_LIKE_AN_ANSWER = new RegExp([
  '\\d',
  '\\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)',
  '\\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\\b',
  '\\b(?:yesterday|today|tonight|last\\s+week|this\\s+week|morning|afternoon|evening)\\b',
  '\\b(?:title[ds]?|call(?:ed|s|ing)?|name[sd]?|subject|topic)\\b',
  '["\u201c]'
].join('|'), 'i')

/**
 * Runs work, and says it is running only if it is still running.
 *
 * The alternative was to announce every upload, which put "reading through the
 * transcript now" in front of answers that arrived a second later.
 */
async function whileSlow<T>(work: Promise<T>, afterMs: number, say: () => Promise<void>): Promise<T> {
  const timer = setTimeout(() => { void say().catch(() => undefined) }, afterMs)
  try {
    return await work
  } finally {
    clearTimeout(timer)
  }
}

/** "a date", "a meeting name", or both, for saying what could not be read. */
function describeAwaited(fields: PendingUpload['awaiting']): string {
  const wanted = (fields ?? ['title', 'date']).map((field) => field === 'title' ? 'a meeting name' : 'a date')
  return wanted.join(' or ')
}

/** The same fields as a thing still needed, rather than a thing not found. */
function wantedPhrase(fields: PendingUpload['awaiting']): string {
  const wanted = (fields ?? ['title', 'date'])
    .map((field) => field === 'title' ? 'what the meeting was called' : 'when it happened')
  return wanted.join(' and ')
}

/** Whether this message is about a transcript at all. */
export function looksLikeUpload(context: UploadContext): boolean {
  if (context.files.length > 0) return true
  const intent = readTranscriptIntent(context.message).kind
  return intent === 'has-transcript' || intent === 'unsure'
}

async function contentFrom(context: UploadContext, dependencies: UploadDependencies): Promise<
  { content: string; filename: string } | { refusal: Facts & { request: string } }
> {
  const file = context.files[0]
  if (file === undefined) {
    return { content: readTranscriptIntent(context.message).kind === 'has-transcript'
      ? context.message.replace(/<@[A-Z0-9]+>/g, ' ').trim() : context.message, filename: 'pasted.txt' }
  }
  const accepted = acceptFile(file.name, file.mimetype)
  if (!accepted.accept) {
    return { refusal: { request: `read ${file.name}`, because: accepted.because, next: accepted.next } }
  }
  if (accepted.needsExtraction) {
    const extracted = dependencies.extractDocx ? await dependencies.extractDocx(file.urlPrivate) : undefined
    if (extracted === undefined) {
      return { refusal: {
        request: `read ${file.name}`,
        because: 'I cannot open Word files yet',
        next: 'Save it as .txt and attach that, or paste the transcript straight into this thread.'
      } }
    }
    return { content: extracted, filename: file.name }
  }
  return { content: await dependencies.download(file.urlPrivate), filename: file.name }
}

/**
 * Handles a message carrying a transcript, or answering a question about one.
 *
 * Returns `not-mine` when the message is not about an upload at all, so the
 * caller can treat it as an ordinary question.
 */
export async function handleUpload(context: UploadContext, dependencies: UploadDependencies): Promise<UploadResult> {
  const key = pendingKey(context.workspaceId, context.channelId, context.threadTs)
  const waiting = await dependencies.pending.get(key)

  // An answer only means something while something was asked.
  if (waiting !== undefined && context.files.length === 0) {
    if (waiting.slackUserId !== context.slackUserId) return 'not-mine'
    const current = await dependencies.channelProject(context.workspaceId, context.channelId)
    if (current.status !== 'linked' || (waiting.projectIdentifier !== undefined && current.projectIdentifier !== waiting.projectIdentifier)
      || (waiting.linkRevision !== undefined && current.linkRevision !== waiting.linkRevision)) {
      await dependencies.pending.remove(key)
      await dependencies.respond(context, {
        request: 'continue filing that transcript',
        because: 'the project link or your project access has changed since the upload started',
        next: 'Check the channel project and send the transcript again.'
      })
      return 'done'
    }
    const at = (dependencies.now ?? Date.now)()
    const answer = readAnswer(context.message, (value) => readDate(value) ?? readSpokenDate(value, at))
    if (answer.title === undefined && answer.date === undefined && answer.confirmed !== true) {
      // While a question is open, an unreadable reply is a failed answer, not a
      // new request. Falling through sent it to the question path, which
      // recognised the word "transcript" and re-offered to receive one — so the
      // person who had just answered was asked the same thing again, three
      // times over.
      //
      // A new transcript, or an explicit mention, is a genuinely new request and
      // still goes to the main path. Everything else is swallowed: said once,
      // then silent, so a thread cannot fill with the same nudge.
      if (looksLikeUpload(context) || context.mentioned === true) return 'not-mine'
      // Nothing answer-shaped in it, so it was not an attempt. Stay out of it.
      if (waiting.nudged === true || !LOOKS_LIKE_AN_ANSWER.test(context.message)) return 'awaiting'
      await dependencies.pending.put(key, { ...waiting, nudged: true })
      await dependencies.respond(context, {
        request: 'use that',
        because: waiting.awaitingIsTranscript === true
          ? 'I could not tell whether that was a yes'
          : `I could not find ${describeAwaited(waiting.awaiting)} in that`,
        next: waiting.awaitingIsTranscript === true
          ? 'Reply `yes` and I will write it up, or ignore me and I will drop it.'
          : 'Reply with something like `title: Weekly delivery sync` or `date: 2026-09-04` — "last Friday" works too.'
      })
      return 'awaiting'
    }
    // "Yes, that is a transcript" and "yes, file it here anyway" are different
    // answers to different questions. Clearing the first must not answer the
    // second, or a confirmed transcript skips the project check entirely.
    if (waiting.awaitingIsTranscript === true) {
      if (answer.confirmed !== true) return 'not-mine'
      const settled: PendingUpload = { ...waiting, awaitingIsTranscript: false }
      await dependencies.pending.put(key, settled)
      return finish(context, key, settled, dependencies)
    }
    const merged: PendingUpload = {
      ...waiting,
      ...(answer.title ? { title: answer.title } : {}),
      ...(answer.date ? { date: answer.date } : {}),
      ...(answer.confirmed ? { confirmedRelated: true } : {})
    }
    await dependencies.pending.put(key, merged)
    return finish(context, key, merged, dependencies)
  }

  if (!looksLikeUpload(context)) return 'not-mine'

  const channel = await dependencies.channelProject(context.workspaceId, context.channelId)
  if (channel.status === 'unlinked') {
    await dependencies.respond(context, {
      request: 'file that transcript as a meeting',
      because: 'this channel is not linked to a project yet, so I do not know where the meeting belongs',
      next: 'Anyone on the project can point me at it with `@NesterAI link <PROJECT>`, and then the transcript can go straight back in here.'
    })
    return 'done'
  }
  if (channel.status === 'not_a_member') {
    // The same gate the question path applies. Filing a meeting into a project
    // is a write, so it cannot be looser than reading from one.
    await dependencies.respond(context, {
      request: 'file that transcript',
      because: `this channel files into ${channel.projectName} (${channel.projectIdentifier}), and Space does not list you as a member of that project`,
      next: 'Ask someone on the project to add you in Space and send it again — I will keep nothing in the meantime.'
    })
    return 'done'
  }

  const source = await contentFrom(context, dependencies)
  if ('refusal' in source) {
    // A question already open is still open. Someone answering "attendees were
    // these" with a screenshot has told us nothing we can read, and replying
    // only about the file leaves them thinking they answered.
    if (waiting !== undefined) {
      const still = wantedPhrase(waiting.awaiting)
      await dependencies.respond(context, {
        request: source.refusal.request,
        because: source.refusal.because,
        next: `${source.refusal.next} I still need ${still} for the transcript you sent.`
      })
      return 'awaiting'
    }
    await dependencies.respond(context, source.refusal)
    return 'done'
  }
  const pending: PendingUpload = {
    threadTs: context.threadTs, channelId: context.channelId, workspaceId: context.workspaceId,
    slackUserId: context.slackUserId, content: source.content, filename: source.filename,
    uploadedBy: context.uploadedBy, askedAt: Date.now(),
    projectIdentifier: channel.projectIdentifier,
    ...(channel.linkRevision === undefined ? {} : { linkRevision: channel.linkRevision })
  }

  // Something conversation-shaped arrived and nobody said what it was. Filing it
  // as a meeting would be a guess with a document at the end of it, and ignoring
  // it would drop a transcript. One question settles it.
  if (context.files.length === 0 && readTranscriptIntent(context.message).kind === 'unsure') {
    await dependencies.pending.put(key, { ...pending, awaitingIsTranscript: true })
    await dependencies.respond(context, {
      request: 'be sure what to do with that',
      because: 'it reads like part of a meeting, but I cannot tell whether you want it filed as one',
      next: `Reply \`yes\` and I will write it up as a meeting for ${channel.projectName}. Otherwise ignore me.`
    })
    return 'awaiting'
  }

  await dependencies.pending.put(key, pending)
  return finish(context, key, pending, dependencies, context.message)
}

async function finish(
  context: UploadContext, key: string, pending: PendingUpload,
  dependencies: UploadDependencies, message?: string
): Promise<UploadResult> {
  const channel = await dependencies.channelProject(pending.workspaceId, pending.channelId)
  if (context.slackUserId !== pending.slackUserId || channel.status !== 'linked'
    || (pending.projectIdentifier !== undefined && channel.projectIdentifier !== pending.projectIdentifier)
    || (pending.linkRevision !== undefined && channel.linkRevision !== pending.linkRevision)) {
    await dependencies.pending.remove(key)
    await dependencies.respond(context, {
      request: 'file that transcript', because: 'the original project authorization no longer applies',
      next: 'Check your project access and send the transcript again.'
    })
    return 'done'
  }
  const held: PendingUpload = { ...pending, acknowledged: true }
  const outcome = await whileSlow(dependencies.ingest({
    content: pending.content, filename: pending.filename, uploadedBy: pending.uploadedBy,
    cell: channel.projectIdentifier,
    ...(message ? { message } : {}),
    ...(pending.title ? { title: pending.title } : {}),
    ...(pending.date ? { date: pending.date } : {}),
    ...(pending.confirmedRelated ? { confirmedRelated: true } : {})
  }), dependencies.acknowledgeAfterMs ?? 4_000, async () => {
    // Only reached when the work is still running, and only once per
    // transcript: a second attempt after an answer is usually the slow one too,
    // and saying it twice is chatter.
    if (pending.acknowledged === true) return
    await dependencies.pending.put(key, held)
    await dependencies.acknowledge?.(
      context, 'Got it — reading through the transcript now. I will post here once it is written up.'
    )
  })

  if (outcome.status === 'ingested') {
    // The transcript is safely written; keeping it here would only let a later
    // stray reply in the thread ingest it a second time.
    await dependencies.pending.remove(key)
    await dependencies.respond(context, {
      request: 'write that meeting up',
      done: `I have written it up as a meeting document. ${outcome.note}`,
      next: 'Ask me anything about it and I will answer from it the way I do for a meeting I sat in.'
    })
    return 'done'
  }
  if (outcome.status === 'unreadable') {
    await dependencies.pending.remove(key)
    await dependencies.respond(context, { request: 'write that meeting up', because: outcome.because, next: outcome.next })
    return 'done'
  }
  if (outcome.status === 'needs_input') {
    // Remember which question is open, so a reply that misses it can say which.
    await dependencies.pending.put(key, { ...held, awaiting: outcome.missing, nudged: false })
  }
  await dependencies.respond(context, { request: 'write that meeting up', because: outcome.because, next: outcome.next })
  return 'awaiting'
}
