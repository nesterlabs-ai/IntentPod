import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface UnresolvedMeetingIdentity {
  topic: string
  start: string
  end: string
  projectLink?: {
    eventId: string
    recurringEventId?: string
    icalUid?: string
    recurrenceAnchorStart?: string
    attendees: Array<{ email: string }>
  }
}

export interface UnresolvedOccurrence {
  meetingId: string
  actionItemCount: number
  identity?: UnresolvedMeetingIdentity
}

export class FileUnresolvedMeetingStore {
  private mutation = Promise.resolve()
  constructor(private readonly path: string) {}

  async add(seriesKey: string, meetingId: string, actionItemCount: number, identity?: UnresolvedMeetingIdentity): Promise<void> {
    this.mutation = this.mutation.then(async () => {
      const entries = await this.read()
      const occurrences = entries[seriesKey] ?? []
      if (!occurrences.some((entry) => entry.meetingId === meetingId)) {
        occurrences.push({ meetingId, actionItemCount, ...(identity ? { identity: structuredClone(identity) } : {}) })
      }
      entries[seriesKey] = occurrences
      await this.write(entries)
    })
    await this.mutation
  }

  async list(seriesKey: string): Promise<UnresolvedOccurrence[]> {
    return (await this.read())[seriesKey] ?? []
  }

  async clear(seriesKey: string): Promise<void> {
    this.mutation = this.mutation.then(async () => {
      const entries = await this.read()
      delete entries[seriesKey]
      await this.write(entries)
    })
    await this.mutation
  }

  private async read(): Promise<Record<string, UnresolvedOccurrence[]>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!isRecord(parsed)) throw new Error('invalid_unresolved_meeting_store')
      return parsed as Record<string, UnresolvedOccurrence[]>
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return {}
      throw error
    }
  }

  private async write(entries: Record<string, UnresolvedOccurrence[]>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    await writeFile(this.path, `${JSON.stringify(entries, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
