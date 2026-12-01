import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { signIdentityClaim } from '@nester/core'
export { AttendeeAudienceAuthority, LiveAudioGateway, signAudioBinding, type LiveMeetingConfig } from './live-gateway.js'

export interface MeetingBinding {
  meetingId: string
  botId: string
  projectId: string
  workspaceId: string
  channelId: string
  invited: true
  botParticipantId: string
}
export interface LiveTranscriptEvent {
  id: string
  meetingId: string
  projectId: string
  speakerId: string
  audienceIds: string[]
  text: string
  final: boolean
  occurredAt: string
}
export interface MeetingIdentity { slackUserId: string; email?: string }
export interface MeetingParticipantConfig {
  enabled?: boolean
  attendeeBaseUrl: string
  attendeeApiKey: string
  answeringBaseUrl: string
  answeringIdentitySecret: string
  bindings: MeetingBinding[]
  output?: 'chat' | 'speech'
  speechSettings?: { google: { voice_language_code: string; voice_name: string } }
  maxTurns?: number
  timeoutMs?: number
  maxReplyCharacters?: number
  maxTranscriptAgeMs?: number
  journalDirectory?: string
  allowInsecureHttp?: boolean
}
export interface MeetingParticipantDependencies {
  fetch?: typeof fetch
  resolveSpeaker(binding: MeetingBinding, speakerId: string): Promise<MeetingIdentity | undefined>
  /** Must verify the current complete meeting audience, not just the asker, before every public reply. */
  authorizeAudience(binding: MeetingBinding, audienceIds: string[]): Promise<boolean>
  now?: () => number
  output?(binding:MeetingBinding,text:string,signal:AbortSignal):Promise<void>
  cancelOutput?(binding:MeetingBinding):Promise<'stopped'|'unknown'>
  answer?(binding:MeetingBinding,identity:MeetingIdentity,question:string,signal:AbortSignal):Promise<{status:'answered'|'unsupported';answer:string}>
}
export interface MeetingTurnResult { eventId: string; state: 'disabled' | 'ignored' | 'answered' | 'interrupted' | 'already_seen' | 'turn_limit' | 'output_unknown'; reason?: string }
export class MeetingParticipantError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'MeetingParticipantError' }
}
interface ActiveTurn { controller: AbortController; submitted: boolean }

/** Experimental normalized-transcript adapter; capture and speech recognition remain the meeting provider’s responsibility. */
export class MeetingParticipant {
  private readonly attendee: string
  private readonly answering: string
  private readonly directory: string
  private readonly bindings = new Map<string, MeetingBinding>()
  private readonly active = new Map<string, ActiveTurn>()
  private readonly halted = new Set<string>()
  private readonly now: () => number
  private readonly fetchClient: typeof fetch

  constructor(private readonly config: MeetingParticipantConfig, private readonly dependencies: MeetingParticipantDependencies) {
    this.attendee = endpoint(config.attendeeBaseUrl, config.allowInsecureHttp)
    this.answering = endpoint(config.answeringBaseUrl, config.allowInsecureHttp)
    if (!config.attendeeApiKey.trim() || config.answeringIdentitySecret.length < 16 || !dependencies.resolveSpeaker || !dependencies.authorizeAudience) throw new MeetingParticipantError('invalid_configuration', 'Meeting participation requires provider credentials and current participant authority')
    if (config.output === 'speech' && !config.speechSettings?.google?.voice_language_code || config.output === 'speech' && !config.speechSettings?.google?.voice_name) throw new MeetingParticipantError('invalid_configuration', 'Speech output requires explicit supported voice settings')
    const maximum = config.maxTurns ?? 20
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 100) throw new MeetingParticipantError('invalid_configuration', 'Meeting turn limit must be between 1 and 100')
    for (const binding of config.bindings) {
      if (binding.invited !== true || ![binding.meetingId, binding.botId, binding.projectId, binding.workspaceId, binding.channelId, binding.botParticipantId].every((value) => typeof value === 'string' && value.trim()) || this.bindings.has(binding.meetingId)) throw new MeetingParticipantError('invalid_configuration', 'Meeting requires one explicit invited project binding')
      this.bindings.set(binding.meetingId, structuredClone(binding))
    }
    this.directory = config.journalDirectory ?? '.data/meeting-participant'
    this.now = dependencies.now ?? Date.now
    this.fetchClient = dependencies.fetch ?? globalThis.fetch
  }

  async handleTranscript(event: LiveTranscriptEvent): Promise<MeetingTurnResult> {
    if (this.config.enabled !== true) return { eventId: event.id, state: 'disabled' }
    validateEvent(event)
    const binding = this.bindings.get(event.meetingId)
    if (!binding || binding.projectId !== event.projectId) throw new MeetingParticipantError('meeting_unbound', 'Meeting is not invited and bound to this project')
    try { await readFile(join(this.directory, `${hash(event.meetingId)}.stopped`)); this.halted.add(event.meetingId) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new MeetingParticipantError('journal_unavailable', 'Meeting stop state is unreadable') }
    if (this.halted.has(event.meetingId)) return { eventId: event.id, state: 'ignored', reason: 'meeting_stopped' }
    if (!event.final || event.speakerId === binding.botParticipantId || !/\bnester\s*ai\b|\bnesterai\b/i.test(event.text)) return { eventId: event.id, state: 'ignored', reason: 'not_addressed' }
    const age = this.now() - Date.parse(event.occurredAt)
    if (!Number.isFinite(age) || age > (this.config.maxTranscriptAgeMs ?? 60_000) || age < -5000) return { eventId: event.id, state: 'ignored', reason: 'stale_transcript' }
    if (this.active.has(event.meetingId)) return { eventId: event.id, state: 'ignored', reason: 'turn_in_progress' }
    const active: ActiveTurn = { controller: new AbortController(), submitted: false }
    this.active.set(event.meetingId, active)
    try {
      if (!await this.dependencies.authorizeAudience(binding, event.audienceIds)) throw new MeetingParticipantError('audience_unauthorized', 'Current meeting audience is not authorized for this project')
      const identity = await this.dependencies.resolveSpeaker(binding, event.speakerId)
      if (!identity?.slackUserId) throw new MeetingParticipantError('speaker_unverified', 'Meeting speaker has no verified project identity')
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      const eventPath = join(this.directory, `${hash(`${event.meetingId}:${event.id}`)}.json`)
      try { const receipt = await open(eventPath, 'wx', 0o600); try { await receipt.writeFile(JSON.stringify({ eventId: event.id, state: 'processing', meetingId: event.meetingId, projectId: event.projectId })); await receipt.sync() } finally { await receipt.close() } }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { eventId: event.id, state: 'already_seen', reason: 'inspect_existing_receipt_before_replay' }; throw error }
      if (!await this.claimTurn(event.meetingId)) { await this.save(eventPath, { eventId: event.id, state: 'turn_limit' }); return { eventId: event.id, state: 'turn_limit' } }
      try {
        const signal = AbortSignal.any([active.controller.signal, AbortSignal.timeout(this.config.timeoutMs ?? 15_000)])
        const token = signIdentityClaim(this.config.answeringIdentitySecret, { workspaceId: binding.workspaceId, slackUserId: identity.slackUserId, ...(identity.email ? { email: identity.email } : {}) }, this.now())
        let answer:unknown
        if(this.dependencies.answer)answer=await this.dependencies.answer(binding,identity,event.text,signal)
        else{
          const response = await this.fetchClient(`${this.answering}/v1/answer`, { method: 'POST', redirect: 'error', signal, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ question: event.text, context: { workspaceId: binding.workspaceId, channelId: binding.channelId, conversationId: `meeting:${binding.meetingId}`, mode: 'channel' }, directlyAddressed: true, deliveryId: `meeting:${event.meetingId}:${event.id}` }) })
          if (!response.ok) throw new MeetingParticipantError('answering_unavailable', 'Meeting context answer is unavailable')
          answer=await response.json()
        }
        if (!record(answer) || !['answered', 'unsupported'].includes(String(answer.status)) || typeof answer.answer !== 'string' || !answer.answer.trim()) throw new MeetingParticipantError('answer_unavailable', 'No authorized meeting answer is available')
        if (active.controller.signal.aborted || this.halted.has(event.meetingId)) { await this.save(eventPath, { eventId: event.id, state: 'interrupted' }); return { eventId: event.id, state: 'interrupted' } }
        if (!await this.dependencies.authorizeAudience(binding, event.audienceIds)) throw new MeetingParticipantError('audience_unauthorized', 'Meeting audience access changed while composing its answer')
        if (active.controller.signal.aborted) { await this.save(eventPath, { eventId: event.id, state: 'interrupted' }); return { eventId: event.id, state: 'interrupted' } }
        const text = answer.answer.slice(0, this.config.maxReplyCharacters ?? 1600)
        const speech = this.config.output === 'speech'
        const path = speech ? 'speech' : 'send_chat_message'
        const body = speech ? { text, text_to_speech_settings: this.config.speechSettings } : { to: 'everyone', message: text }
        active.submitted = true
        if(this.dependencies.output)await this.dependencies.output(binding,text,signal)
        else{
          const output = await this.fetchClient(`${this.attendee}/api/v1/bots/${encodeURIComponent(binding.botId)}/${path}`, { method: 'POST', redirect: 'error', signal, headers: { authorization: `Token ${this.config.attendeeApiKey}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
          if (!output.ok) { await output.body?.cancel(); throw new MeetingParticipantError('output_unknown', 'Meeting output was not confirmed; automatic replay is disabled') }
          await output.body?.cancel()
        }
        await this.save(eventPath, { eventId: event.id, state: 'answered', output: speech ? 'speech' : 'chat', at: new Date(this.now()).toISOString() })
        return { eventId: event.id, state: 'answered' }
      } catch (error) {
        const interrupted = active.controller.signal.aborted && !active.submitted
        const state = active.submitted ? 'output_unknown' : interrupted ? 'interrupted' : 'failed'
        await this.save(eventPath, { eventId: event.id, state, reason: error instanceof MeetingParticipantError ? error.code : 'request_failed' })
        if (state === 'output_unknown') return { eventId: event.id, state, reason: 'remote_output_may_have_been_queued' }
        if (interrupted) return { eventId: event.id, state: 'interrupted' }
        throw error instanceof MeetingParticipantError ? error : new MeetingParticipantError('request_failed', 'Meeting answer request failed or timed out')
      }
    } finally { if (this.active.get(event.meetingId) === active) this.active.delete(event.meetingId) }
  }

  interrupt(meetingId: string): { localCancelled: boolean; remoteState: 'not_submitted' | 'unknown' } {
    const active = this.active.get(meetingId)
    if (!active) return { localCancelled: false, remoteState: this.config.output === 'speech' ? 'unknown' : 'not_submitted' }
    active.controller.abort()
    // The inspected Attendee speech API queues media and exposes no verified stop endpoint.
    return { localCancelled: true, remoteState: active.submitted ? 'unknown' : 'not_submitted' }
  }
  async interruptConfirmed(meetingId:string):Promise<{localCancelled:boolean;remoteState:'not_submitted'|'unknown'|'stopped'}>{
    const result=this.interrupt(meetingId),binding=this.bindings.get(meetingId)
    if(!binding)throw new MeetingParticipantError('meeting_unbound','Meeting is not configured')
    if(this.dependencies.cancelOutput)return {...result,remoteState:await this.dependencies.cancelOutput(binding)}
    return result
  }
  async stop(meetingId: string): Promise<{ localCancelled: boolean; remoteState: 'not_submitted' | 'unknown' | 'stopped' }> {
    if (!this.bindings.has(meetingId)) throw new MeetingParticipantError('meeting_unbound', 'Meeting is not configured')
    this.halted.add(meetingId)
    const result = await this.interruptConfirmed(meetingId)
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await writeFile(join(this.directory, `${hash(meetingId)}.stopped`), JSON.stringify({ stoppedAt: new Date(this.now()).toISOString() }), { mode: 0o600 })
    return result
  }

  private async claimTurn(meetingId: string): Promise<boolean> {
    const directory = join(this.directory, hash(meetingId))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    for (let turn = 1; turn <= (this.config.maxTurns ?? 20); turn++) {
      try { const claim = await open(join(directory, `${turn}.turn`), 'wx', 0o600); await claim.close(); return true }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    return false
  }
  private async save(path: string, value: unknown): Promise<void> { const temporary = `${path}.${randomUUID()}.tmp`; await writeFile(temporary, JSON.stringify(value), { mode: 0o600 }); await rename(temporary, path) }
}

export function signMeetingStreamEvent(secret: string, timestamp: string, body: Buffer, path = '/v1/transcript'): string { return `v1=${createHmac('sha256', secret).update(`v1:${timestamp}:POST:${path}:`).update(body).digest('hex')}` }

/** Receives normalized transcript JSON; it is not an audio/WebSocket transcription server. */
export function createMeetingParticipantService(participant: MeetingParticipant, config: { host?: string; port?: number; streamSecret: string; token: string }) {
  if (config.streamSecret.length < 32 || config.token.length < 16) throw new MeetingParticipantError('invalid_configuration', 'Meeting stream requires dedicated credentials')
  let server: Server | undefined
  return {
    async start(): Promise<string> {
      if (server) throw new MeetingParticipantError('already_started', 'Meeting participant service is already running')
      server = createServer(async (request, response) => {
        const send = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
        if (request.method === 'GET' && request.url === '/health') { send(200, { status: 'ok', experimental: true }); return }
        if (request.method !== 'POST' || !['/v1/transcript', '/v1/interrupt', '/v1/stop'].includes(request.url ?? '')) { send(404, { error: 'not_found' }); return }
        try {
          const parts: Buffer[] = []; let size = 0
          for await (const part of request) { const bytes = Buffer.from(part); size += bytes.length; if (size > 100_000) throw new MeetingParticipantError('body_too_large', 'Meeting event is too large'); parts.push(bytes) }
          const body = Buffer.concat(parts), timestamp = request.headers['x-nester-timestamp'], signature = request.headers['x-nester-signature']
          if (typeof timestamp !== 'string' || typeof signature !== 'string' || !/^\d+$/.test(timestamp) || !Number.isSafeInteger(Number(timestamp)) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 || !equal(request.headers.authorization ?? '', `Bearer ${config.token}`) || !equal(signature, signMeetingStreamEvent(config.streamSecret, timestamp, body, request.url!))) { send(401, { error: 'unauthorized' }); return }
          const value: unknown = JSON.parse(body.toString('utf8'))
          if (request.url === '/v1/transcript') { send(200, await participant.handleTranscript(value as LiveTranscriptEvent)); return }
          if (!record(value) || typeof value.meetingId !== 'string') throw new MeetingParticipantError('invalid_event', 'Meeting ID is required')
          send(200, request.url === '/v1/stop' ? await participant.stop(value.meetingId) : await participant.interruptConfirmed(value.meetingId))
        } catch (error) { send(error instanceof MeetingParticipantError && error.code === 'body_too_large' ? 413 : 400, { error: error instanceof MeetingParticipantError ? error.code : 'invalid_event' }) }
      })
      await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(config.port ?? 0, config.host ?? '127.0.0.1', () => { server!.off('error', reject); resolve() }) })
      const address = server.address(); if (!address || typeof address === 'string') throw new Error('no address')
      return `http://${config.host ?? '127.0.0.1'}:${address.port}`
    },
    async stop(): Promise<void> { if (!server) return; const closing = server; server = undefined; closing.closeAllConnections(); await new Promise<void>((resolve) => closing.close(() => resolve())) }
  }
}

function endpoint(value: string, allowHttp?: boolean): string { const url = new URL(value); if (url.username || url.password || url.hash || url.search || url.protocol !== 'https:' && !(url.protocol === 'http:' && allowHttp)) throw new MeetingParticipantError('invalid_configuration', 'Meeting services require trusted HTTPS endpoints or explicit internal HTTP configuration'); return url.toString().replace(/\/+$/, '') }
function validateEvent(event: LiveTranscriptEvent): void { if (!event || ![event.id, event.meetingId, event.projectId, event.speakerId, event.text, event.occurredAt].every((value) => typeof value === 'string' && value.trim()) || typeof event.final !== 'boolean' || event.text.length > 10_000 || !Array.isArray(event.audienceIds) || !event.audienceIds.length || event.audienceIds.length > 100 || event.audienceIds.some((id) => typeof id !== 'string' || !id.trim()) || !event.audienceIds.includes(event.speakerId)) throw new MeetingParticipantError('invalid_event', 'Live transcript event requires a bounded, identified meeting audience') }
function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function hash(value: string): string { return createHash('sha256').update(value).digest('hex') }
function equal(left: string, right: string): boolean { const a = Buffer.from(left), b = Buffer.from(right); return a.length === b.length && timingSafeEqual(a, b) }
