import { createHmac } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { isMeetingClaim, type MeetingClaim } from '@nester/core'

export interface MeetingKnowledgeReference {
  eventId: string
  workspaceId: string
  documentId: string
  revision: string
  operation?: 'update' | 'archive' | 'delete'
  teamspaceId: string
  projectId: string
  occurrenceId: string
  seriesId?: string
  observedAt: string
  meetingStart: string
  meetingEnd: string
  claims?: MeetingClaim[]
  canonicalUrl: string
}

interface HandoffState { pending: MeetingKnowledgeReference[] }

export class DurableKnowledgeHandoff {
  private serial: Promise<void> = Promise.resolve()

  constructor(
    private readonly path: string,
    private readonly send: (reference: MeetingKnowledgeReference) => Promise<{ accepted: true }>,
    private readonly options: { maxPending: number } = { maxPending: 10_000 }
  ) {
    if (!Number.isSafeInteger(options.maxPending) || options.maxPending < 1 || options.maxPending > 10_000) {
      throw new Error('invalid_knowledge_handoff_limit')
    }
  }

  async enqueue(reference: MeetingKnowledgeReference): Promise<void> {
    return this.exclusive(async () => {
      validateReference(reference)
      const state = await this.load()
      if (state.pending.some(({ eventId }) => eventId === reference.eventId)) return
      if (state.pending.length >= this.options.maxPending) throw new Error('knowledge_handoff_capacity')
      state.pending.push(structuredClone(reference))
      await this.save(state)
    })
  }

  async flush(): Promise<{ delivered: number; pending: number }> {
    return this.exclusive(async () => {
      const state = await this.load()
      let delivered = 0
      let failed = false
      for (const reference of [...state.pending]) {
        try {
          const acknowledgement = await this.send(structuredClone(reference))
          if (acknowledgement.accepted !== true) throw new Error('invalid_acknowledgement')
        } catch {
          failed = true
          continue
        }
        state.pending = state.pending.filter(({ eventId }) => eventId !== reference.eventId)
        delivered += 1
        await this.save(state)
      }
      if (failed) throw new Error('knowledge_handoff_failed')
      return { delivered, pending: state.pending.length }
    })
  }

  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = this.serial.then(action, action)
    this.serial = result.then(() => undefined, () => undefined)
    return result
  }

  private async load(): Promise<HandoffState> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!isRecord(parsed) || !Array.isArray(parsed.pending)) throw new Error()
      for (const reference of parsed.pending) validateReference(reference)
      return { pending: structuredClone(parsed.pending as MeetingKnowledgeReference[]) }
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return { pending: [] }
      throw new Error('invalid_knowledge_handoff_state')
    }
  }

  private async save(state: HandoffState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, this.path)
  }
}

export function createKnowledgeHandoffSender(
  endpoint: string,
  secret: string,
  request: typeof fetch = fetch
): (reference: MeetingKnowledgeReference) => Promise<{ accepted: true }> {
  const url = new URL('/internal/knowledge-events', endpoint)
  if (!['http:', 'https:'].includes(url.protocol) || secret.length < 16) throw new Error('invalid_knowledge_handoff_config')
  return async (reference) => {
    validateReference(reference)
    const body = JSON.stringify(reference)
    const signature = createHmac('sha256', secret).update(body).digest('base64url')
    const response = await request(url, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-knowledge-signature': signature }, body,
      signal: AbortSignal.timeout(10_000)
    })
    if (!response.ok) throw new Error('knowledge_handoff_rejected')
    const acknowledgement: unknown = await response.json()
    if (!isRecord(acknowledgement) || acknowledgement.accepted !== true) throw new Error('knowledge_handoff_rejected')
    return { accepted: true }
  }
}

function validateReference(value: unknown): asserts value is MeetingKnowledgeReference {
  if (!isRecord(value)) throw new Error('invalid_knowledge_reference')
  const required = ['eventId', 'workspaceId', 'documentId', 'revision', 'teamspaceId', 'projectId',
    'occurrenceId', 'observedAt', 'meetingStart', 'meetingEnd', 'canonicalUrl']
  if (!required.every((field) => typeof value[field] === 'string' && (value[field] as string).length > 0)
    || (value.seriesId !== undefined && typeof value.seriesId !== 'string')
    || (value.operation !== undefined && !['update', 'archive', 'delete'].includes(value.operation as string))
    || !validDeclarativeClaims(value.claims)) {
    throw new Error('invalid_knowledge_reference')
  }
  for (const field of ['observedAt', 'meetingStart', 'meetingEnd'] as const) {
    if (Number.isNaN(Date.parse(value[field] as string))) throw new Error('invalid_knowledge_reference')
  }
  try {
    if (new URL(value.canonicalUrl as string).protocol !== 'https:') throw new Error()
  } catch { throw new Error('invalid_knowledge_reference') }
}

function validDeclarativeClaims(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.length <= 32 && value.every(isMeetingClaim))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function isNodeError(value: unknown, code: string): boolean { return isRecord(value) && value.code === code }
