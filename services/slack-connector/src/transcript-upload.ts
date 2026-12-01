import { mkdir, readFile, rename, open, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

/**
 * Holds a transcript while its missing details are asked for.
 *
 * The ingest side is stateless by design, so the waiting lives here, with the
 * thread it belongs to. Someone posts a transcript, is asked what the meeting
 * was called, and answers four minutes later — or tomorrow, or not at all. The
 * transcript has to survive that gap without being re-uploaded.
 */

export interface PendingUpload {
  /** Thread the question was asked in; the answer will arrive there. */
  threadTs: string
  channelId: string
  workspaceId: string
  slackUserId: string
  content: string
  filename: string
  uploadedBy: string
  projectIdentifier?: string
  linkRevision?: string
  /**
   * Set while the open question is whether this is a transcript at all.
   *
   * Distinct from confirmedRelated, which answers a different question — does
   * it belong to this project. Answering one must not skip the other.
   */
  awaitingIsTranscript?: boolean
  /**
   * Set once we have said the transcript arrived and is being read.
   *
   * A flag rather than a message id: the result is posted as its own message,
   * because editing the acknowledgement in place sends no notification and the
   * person who was told to wait never learns it finished.
   */
  acknowledged?: boolean
  /**
   * What is still outstanding, as the last ingest reported it.
   *
   * The pending record holds answers given, not facts derived, so without this
   * a follow-up could not say which question was still open — and told someone
   * it needed a meeting name when the transcript had carried one all along.
   */
  awaiting?: Array<'title' | 'date'>
  /**
   * Set once we have told them we could not read their answer.
   *
   * One nudge per open question. Repeating it is what turned a single
   * unreadable reply into the same sentence three times.
   */
  nudged?: boolean
  /** Answers already given, carried into the retry. */
  title?: string
  date?: string
  confirmedRelated?: boolean
  askedAt: number
}

export interface PendingUploadStore {
  get(key: string): Promise<PendingUpload | undefined>
  put(key: string, pending: PendingUpload): Promise<void>
  remove(key: string): Promise<void>
}

/** One thread, one pending upload. */
export function pendingKey(workspaceId: string, channelId: string, threadTs: string): string {
  return `${workspaceId}:${channelId}:${threadTs}`
}

/**
 * An upload nobody came back to.
 *
 * A transcript is large and a thread that went quiet a week ago is not waiting
 * on an answer. Expiring keeps the store from becoming an archive of abandoned
 * uploads, and re-posting the file is a smaller cost than never expiring.
 */
const TTL_MS = 24 * 60 * 60 * 1000

export class FilePendingUploadStore implements PendingUploadStore {
  private mutation = Promise.resolve()

  constructor(private readonly path: string, private readonly now: () => number = Date.now, private readonly ttlMs = TTL_MS) {}

  private async read(): Promise<Record<string, PendingUpload>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('invalid_pending_upload_store')
      const entries = parsed as Record<string, PendingUpload>
      if (Object.values(entries).some((entry) => !entry || !Number.isFinite(entry.askedAt) || typeof entry.slackUserId !== 'string')) throw new Error('invalid_pending_upload_store')
      return entries
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return {}
      throw error
    }
  }

  private async write(entries: Record<string, PendingUpload>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${randomUUID()}.tmp`
    const file = await open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify(entries)); await file.sync(); await file.close()
      await rename(temporary, this.path)
    } finally { await file.close().catch(() => undefined); await unlink(temporary).catch(() => undefined) }
  }

  /** Serialised, so two replies arriving together cannot lose one another. */
  private async mutate<T>(run: (entries: Record<string, PendingUpload>) => Promise<T> | T): Promise<T> {
    const next = this.mutation.then(async () => {
      const entries = await this.read()
      const result = await run(entries)
      await this.write(entries)
      return result
    })
    this.mutation = next.then(() => undefined, () => undefined)
    return next
  }

  async get(key: string): Promise<PendingUpload | undefined> {
    return this.mutate((entries) => {
      for (const [existing, value] of Object.entries(entries)) if (this.now() - value.askedAt > this.ttlMs) delete entries[existing]
      return entries[key]
    })
  }

  async put(key: string, pending: PendingUpload): Promise<void> {
    await this.mutate((entries) => {
      entries[key] = pending
      for (const [existing, value] of Object.entries(entries)) {
        if (this.now() - value.askedAt > this.ttlMs) delete entries[existing]
      }
    })
  }

  async remove(key: string): Promise<void> {
    await this.mutate((entries) => { delete entries[key] })
  }
}

/**
 * Reads an answer to what was asked.
 *
 * Deliberately forgiving about form. Someone told to reply `title: X` will as
 * often write "it was the intake walkthrough on Friday", and refusing that
 * would restart the loop the asking was meant to end.
 */
export function readAnswer(message: string, readDate: (value: string) => string | undefined): {
  title?: string; date?: string; confirmed?: boolean
} {
  const answer: { title?: string; date?: string; confirmed?: boolean } = {}
  const labelled = /(?:^|\n)\s*title\s*[:\-]\s*(.{2,90}?)\s*(?:$|\n)/i.exec(message)
  if (labelled) answer.title = labelled[1]!.trim()
  const quoted = /["“]([^"”]{2,90})["”]/.exec(message)
  if (answer.title === undefined && quoted) answer.title = quoted[1]!.trim()

  const date = readDate(message)
  if (date) answer.date = date

  // A bare yes confirms; a yes buried in a sentence about something else does not.
  if (/^\s*(?:yes|yep|yeah|correct|confirm(?:ed)?|go ahead|do it|please do)\b/i.test(message.trim())) {
    answer.confirmed = true
  }
  return answer
}
