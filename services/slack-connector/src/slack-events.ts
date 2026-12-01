import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface DeliveryStore {
  has(deliveryId: string): Promise<boolean>
  add(deliveryId: string): Promise<void>
  claim(deliveryId: string): Promise<boolean>
  release(deliveryId: string): Promise<void>
}

export class InMemoryDeliveryStore implements DeliveryStore {
  private readonly ids = new Set<string>()
  async has(deliveryId: string): Promise<boolean> { return this.ids.has(deliveryId) }
  async add(deliveryId: string): Promise<void> { this.ids.add(deliveryId) }
  async claim(deliveryId: string): Promise<boolean> {
    if (this.ids.has(deliveryId)) return false
    this.ids.add(deliveryId)
    return true
  }
  async release(deliveryId: string): Promise<void> { this.ids.delete(deliveryId) }
}

export class FileDeliveryStore implements DeliveryStore {
  private mutation = Promise.resolve()
  private readonly inFlight = new Set<string>()
  constructor(private readonly path: string) {}

  async has(deliveryId: string): Promise<boolean> {
    return (await this.read()).includes(deliveryId)
  }

  async add(deliveryId: string): Promise<void> {
    this.mutation = this.mutation.then(async () => {
      const ids = await this.read()
      if (!ids.includes(deliveryId)) ids.push(deliveryId)
      await mkdir(dirname(this.path), { recursive: true })
      await writeFile(this.path, `${JSON.stringify(ids)}\n`, { encoding: 'utf8', mode: 0o600 })
    })
    await this.mutation
  }

  async claim(deliveryId: string): Promise<boolean> {
    let claimed = false
    this.mutation = this.mutation.then(async () => {
      if (this.inFlight.has(deliveryId)) return
      const ids = await this.read()
      if (ids.includes(deliveryId)) return
      this.inFlight.add(deliveryId)
      claimed = true
    })
    await this.mutation
    return claimed
  }

  async release(deliveryId: string): Promise<void> {
    this.mutation = this.mutation.then(async () => {
      this.inFlight.delete(deliveryId)
      const ids = (await this.read()).filter((id) => id !== deliveryId)
      await this.write(ids)
    })
    await this.mutation
  }

  private async write(ids: string[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    await writeFile(this.path, `${JSON.stringify(ids)}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  private async read(): Promise<string[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === 'string')) throw new Error('invalid_delivery_store')
      return parsed
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return []
      throw new Error('invalid_delivery_store', { cause: error })
    }
  }
}

export interface NormalizedSlackEvent {
  deliveryId: string
  workspaceId: string
  actor: { slackUserId: string }
  channel: { id: string; type: string }
  content: string
  provenance: { source: 'slack'; eventId: string; eventTs: string }
}

export async function normalizeSlackEvent(payload: unknown, store: DeliveryStore): Promise<NormalizedSlackEvent | undefined> {
  if (!isRecord(payload) || payload.type !== 'event_callback' || typeof payload.event_id !== 'string'
    || typeof payload.team_id !== 'string' || !isRecord(payload.event)) return undefined
  const event = payload.event
  if (event.type !== 'message' || typeof event.user !== 'string' || typeof event.channel !== 'string'
    || typeof event.channel_type !== 'string' || typeof event.ts !== 'string' || typeof event.text !== 'string') return undefined
  if (!await store.claim(payload.event_id)) return undefined
  const normalized: NormalizedSlackEvent = {
    deliveryId: payload.event_id,
    workspaceId: payload.team_id,
    actor: { slackUserId: event.user },
    channel: { id: event.channel, type: event.channel_type },
    content: event.text,
    provenance: { source: 'slack', eventId: payload.event_id, eventTs: event.ts }
  }
  return normalized
}

export interface CalendarAttendeeIdentity { email: string; accepted: boolean }
export type SlackRecipient = { kind: 'email' | 'channel'; value: string }

export function chooseSlackRecipient(
  organiserEmail: string,
  attendees: CalendarAttendeeIdentity[],
  fallbackChannel: string,
  internalDomain = ''
): SlackRecipient {
  if (isInternal(organiserEmail, internalDomain)) return { kind: 'email', value: organiserEmail }
  const attendee = attendees.find(({ email, accepted }) => accepted && isInternal(email, internalDomain))
  return attendee ? { kind: 'email', value: attendee.email } : { kind: 'channel', value: fallbackChannel }
}

function isInternal(email: string, domain: string): boolean {
  return Boolean(domain) && email.trim().toLowerCase().endsWith(`@${domain.toLowerCase()}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
