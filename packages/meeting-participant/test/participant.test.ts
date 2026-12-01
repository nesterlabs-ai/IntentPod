import { createServer, type Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyIdentityClaim } from '@nester/core'
import { createMeetingParticipantService, type LiveTranscriptEvent, type MeetingParticipantConfig, MeetingParticipant, signMeetingStreamEvent } from '../src/index.js'

const servers: Server[] = []
const services: Array<{ stop(): Promise<void> }> = []
afterEach(async () => { for (const service of services.splice(0)) await service.stop(); for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } })
const identitySecret = 'answering-identity-secret-long-enough'
const event = (id = 'turn-1'): LiveTranscriptEvent => ({ id, meetingId: 'meeting-1', projectId: 'project-1', speakerId: 'speaker-1', audienceIds: ['speaker-1', 'speaker-2'], text: 'NesterAI, what was the approved scope?', final: true, occurredAt: new Date().toISOString() })

async function fixture(options: { holdAnswer?: boolean; loseOutputResponse?: boolean } = {}) {
  const outputs: Array<{ path: string; body: Record<string, unknown> }> = [], answers: Array<Record<string, unknown>> = []
  let beginAnswer!: () => void, finishAnswer!: () => void
  const answerStarted = new Promise<void>((resolve) => { beginAnswer = resolve })
  const answerRelease = new Promise<void>((resolve) => { finishAnswer = resolve })
  const server = createServer(async (request, response) => {
    let text = ''; for await (const part of request) text += String(part)
    const body = JSON.parse(text) as Record<string, unknown>
    if (request.url === '/v1/answer') {
      const token = request.headers.authorization?.slice(7) ?? ''
      expect(verifyIdentityClaim(identitySecret, token)).toMatchObject({ workspaceId: 'workspace-1', slackUserId: 'U-OWNER', email: 'owner@example.test' })
      expect(body.context).toMatchObject({ workspaceId: 'workspace-1', channelId: 'C-PILOT', conversationId: 'meeting:meeting-1' })
      answers.push(body); beginAnswer()
      if (options.holdAnswer) await answerRelease
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'answered', answer: 'The approved scope is the pilot feature.', citations: [] })); return
    }
    expect(request.headers.authorization).toBe('Token attendee-test-key')
    outputs.push({ path: request.url!, body })
    if (options.loseOutputResponse) { request.socket.destroy(); return }
    response.writeHead(200).end()
  })
  servers.push(server); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); if (!address || typeof address === 'string') throw new Error('no address')
  const config: MeetingParticipantConfig = { enabled: true, attendeeBaseUrl: `http://127.0.0.1:${address.port}`, attendeeApiKey: 'attendee-test-key', answeringBaseUrl: `http://127.0.0.1:${address.port}`, answeringIdentitySecret: identitySecret, bindings: [{ meetingId: 'meeting-1', botId: 'bot-1', projectId: 'project-1', workspaceId: 'workspace-1', channelId: 'C-PILOT', invited: true, botParticipantId: 'bot-speaker' }], journalDirectory: await mkdtemp(join(tmpdir(), 'nester-meeting-participant-')), allowInsecureHttp: true }
  const dependencies = { resolveSpeaker: async () => ({ slackUserId: 'U-OWNER', email: 'owner@example.test' }), authorizeAudience: async () => true }
  return { config, dependencies, outputs, answers, answerStarted, finishAnswer, participant: new MeetingParticipant(config, dependencies) }
}

describe('experimental meeting participation', () => {
  it('answers a bound invited meeting using identity-bound context and the actual Attendee chat API', async () => {
    const { participant, outputs, answers } = await fixture()
    expect(await participant.handleTranscript(event())).toMatchObject({ state: 'answered', eventId: 'turn-1' })
    expect(answers).toHaveLength(1)
    expect(outputs).toEqual([{ path: '/api/v1/bots/bot-1/send_chat_message', body: { to: 'everyone', message: 'The approved scope is the pilot feature.' } }])
  })

  it('requires explicit enablement, ignores bot/interim/unaddressed speech and rejects another project', async () => {
    const { config, dependencies, outputs, answers, participant } = await fixture()
    expect((await new MeetingParticipant({ ...config, enabled: undefined }, dependencies).handleTranscript(event())).state).toBe('disabled')
    expect((await participant.handleTranscript({ ...event(), final: false })).state).toBe('ignored')
    expect((await participant.handleTranscript({ ...event(), text: 'Just discussing our project' })).state).toBe('ignored')
    expect((await participant.handleTranscript({ ...event(), speakerId: 'bot-speaker', audienceIds: ['bot-speaker'] })).state).toBe('ignored')
    await expect(participant.handleTranscript({ ...event(), projectId: 'other-project' })).rejects.toMatchObject({ code: 'meeting_unbound' })
    expect(outputs).toHaveLength(0); expect(answers).toHaveLength(0)
  })

  it('checks the whole audience again before output and blocks revoked access', async () => {
    const { config, dependencies, outputs, answers } = await fixture()
    let checks = 0
    const participant = new MeetingParticipant(config, { ...dependencies, authorizeAudience: async (_binding, audience) => { expect(audience).toEqual(['speaker-1', 'speaker-2']); return ++checks === 1 } })
    await expect(participant.handleTranscript(event())).rejects.toMatchObject({ code: 'audience_unauthorized' })
    expect(answers).toHaveLength(1); expect(outputs).toHaveLength(0)
  })

  it('keeps duplicate event receipts and turn budgets across participant restarts', async () => {
    const { config, dependencies, outputs } = await fixture()
    const oneTurn = { ...config, maxTurns: 1 }
    expect((await new MeetingParticipant(oneTurn, dependencies).handleTranscript(event())).state).toBe('answered')
    const restarted = new MeetingParticipant(oneTurn, dependencies)
    expect((await restarted.handleTranscript(event())).state).toBe('already_seen')
    expect((await restarted.handleTranscript(event('turn-2'))).state).toBe('turn_limit')
    expect(outputs).toHaveLength(1)
  })

  it('interrupts an in-flight context request before any reply is submitted', async () => {
    const { participant, answerStarted, finishAnswer, outputs } = await fixture({ holdAnswer: true })
    const running = participant.handleTranscript(event())
    await answerStarted
    expect(participant.interrupt('meeting-1')).toEqual({ localCancelled: true, remoteState: 'not_submitted' })
    finishAnswer()
    expect((await running).state).toBe('interrupted')
    expect(outputs).toHaveLength(0)
  })

  it('uses the speech API when explicitly configured and refuses to repeat uncertain queued audio', async () => {
    const { config, dependencies, outputs } = await fixture({ loseOutputResponse: true })
    const speech = { ...config, output: 'speech' as const, speechSettings: { google: { voice_language_code: 'en-US', voice_name: 'en-US-Casual-K' } } }
    const participant = new MeetingParticipant(speech, dependencies)
    expect((await participant.handleTranscript(event())).state).toBe('output_unknown')
    expect(outputs[0]).toMatchObject({ path: '/api/v1/bots/bot-1/speech', body: { text: 'The approved scope is the pilot feature.', text_to_speech_settings: speech.speechSettings } })
    expect((await new MeetingParticipant(speech, dependencies).handleTranscript(event())).state).toBe('already_seen')
    expect(outputs).toHaveLength(1)
    expect(participant.interrupt('meeting-1').remoteState).toBe('unknown')
  })

  it('persists an operator stop across restart', async () => {
    const { config, dependencies, participant, answers } = await fixture()
    await participant.stop('meeting-1')
    expect((await new MeetingParticipant(config, dependencies).handleTranscript(event())).reason).toBe('meeting_stopped')
    expect(answers).toHaveLength(0)
  })

  it('accepts only authenticated signed normalized transcript events and binds the signature to the control endpoint', async () => {
    const { participant } = await fixture()
    const token = 'participant-stream-token', streamSecret = 'participant-stream-signing-secret-over-thirty-two'
    const service = createMeetingParticipantService(participant, { token, streamSecret }); services.push(service)
    const base = await service.start()
    const body = Buffer.from(JSON.stringify(event())), timestamp = String(Math.floor(Date.now() / 1000))
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-nester-timestamp': timestamp, 'x-nester-signature': signMeetingStreamEvent(streamSecret, timestamp, body) }
    expect((await fetch(`${base}/v1/transcript`, { method: 'POST', headers: { ...headers, authorization: 'Bearer wrong' }, body })).status).toBe(401)
    expect((await fetch(`${base}/v1/stop`, { method: 'POST', headers, body })).status).toBe(401)
    const valid = await fetch(`${base}/v1/transcript`, { method: 'POST', headers, body })
    expect(valid.status).toBe(200); expect(await valid.json()).toMatchObject({ state: 'answered' })
  })
})
