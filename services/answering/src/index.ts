import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import { isMeetingClaim } from '@nester/core'
import type { DerivedKnowledgeIndex, KnowledgeEvidence, KnowledgeRecord } from '@nester/knowledge'
import type { ConversationDialogueState, ConversationScope, ConversationStore, ConversationTurn } from './conversation.js'
import type { UtteranceUnderstanding } from './agents.js'
import { createConversationalGraph, type GraphObserverEvent } from './conversational-graph.js'
import type { GroundedClaim } from './grounding.js'
import type { VerifiedKnowledge } from './knowledge-synthesis.js'
import type { DurableIncrementalKnowledgeIndexer, KnowledgeChangeReference } from './incremental-indexing.js'
import type { ChannelProjectStore } from './channel-projects.js'
import { projectPrincipal, type ActiveProject, type ProjectDirectory } from './membership.js'
import { composeSituation, type Situation } from './situation.js'
import { gateSubject } from './channel-gate.js'

export interface AnswerIdentity {
  subject: string
  displayName?: string
  principals: string[]
  projectIds: string[]
}

export interface IdentityResolver {
  resolve(token: string): Promise<AnswerIdentity>
}

export interface AnswerGenerator {
  generate(input: {
    question: string
    systemPolicy: string
    evidence: Array<KnowledgeEvidence & { title: string; text: string }>
  }): Promise<{ text: string; citationIds: string[]; claims?: GroundedClaim[]; knowledge?: VerifiedKnowledge; failure?: 'timeout' | 'provider' | 'validation' | 'evidence_limit' }>
}

export type AnswerResult =
  | { status: 'answered'; answer: string; citations: KnowledgeEvidence[]; view?: SlackViewPlan; conversationCommit?: ConversationCommit; expectsReply?: boolean }
  | { status: 'unsupported'; answer: string; citations: []; conversationCommit?: ConversationCommit; expectsReply?: boolean }
  /** An unmentioned channel message was directed to people, not NesterAI. */
  | { status: 'silent'; answer: ''; citations: [] }
  /** The channel speaks for a project the asker is not on. */
  | { status: 'not_a_member'; answer: string; citations: [] }
  /** Nobody has said which project this channel is about. */
  | { status: 'channel_unlinked'; answer: string; citations: [] }

export type GraphAnswerResult =
  | { status: 'answered'; answer: string; citations: KnowledgeEvidence[]; view?: SlackViewPlan; conversationCommit?: DeferredConversationCommit; expectsReply?: boolean }
  /**
   * `expectsReply` marks an answer that asks the person to do something here.
   * "Paste the transcript in this thread" is only true if the thread is being
   * listened to; without this the invitation was a promise the connector did
   * not keep, and a real transcript was posted into silence.
   */
  | { status: 'unsupported'; answer: string; citations: []; conversationCommit?: DeferredConversationCommit; expectsReply?: boolean }
  | { status: 'silent'; answer: ''; citations: [] }

export type ChannelLinkResult =
  | { status: 'linked'; project: ActiveProject }
  | { status: 'not_a_member'; project: ActiveProject }
  | { status: 'unknown_project'; available: Array<{ identifier: string; name: string }> }

export interface ConversationCommit { settlementToken: string }
export interface DeferredConversationCommit { context: ConversationScope; turn: ConversationTurn }

export type AnswerIntent = 'greeting' | 'thanks' | 'help' | 'company_faq' | 'tracker_status' | 'project_knowledge' | 'clarification' | 'refusal'

export interface AnswerPlan {
  intents: AnswerIntent[]
  confidence: number
}

export interface IntentPlanner {
  plan(input: {
    question: string
    authorisedProjectAliases: string[]
    /** Server time for semantic normalization of relative dates. */
    currentTime?: string
    /** Typed state from the immediately preceding visible, re-authorized turn. */
    dialogue?: ConversationDialogueState
    /** Invocation boundary used only to decide whether a model-selected silence may be honoured. */
    conversation?: { mode: 'channel' | 'dm'; directlyAddressed: boolean }
    /**
     * What was already said in this thread, oldest first, both sides of it.
     *
     * Lines are prefixed "Them:" and "You:". Without the replies a follow-up
     * like "tell me more about that action item" points at something only
     * NesterAI ever said, so it resolves to nothing and is refused as unclear.
     *
     * Without the thread at all every message is read as if it were the first,
     * and refusals compound: the anchor only carries turns that produced a
     * project answer, so a refusal leaves nothing behind and makes the next
     * refusal likelier.
     */
    thread?: string[]
    context?: {
      question: string
      projectIds: string[]
      intents?: string[]
      evidence?: Array<{ evidenceId: string; revision?: string }>
    }
  }): Promise<UtteranceUnderstanding>
  /**
   * Phrases a decision the service has already reached.
   *
   * Optional so a planner without it degrades to the rendered facts rather than
   * to silence.
   */
  composeSituation?(situation: Situation, recent: readonly string[]): Promise<string>
  selectEvidence?(input: {
    question: string
    candidates: Array<{ recordId: string; projectId: string; kind: string; title: string }>
    context?: {
      question: string
      projectIds: string[]
      intents?: string[]
      evidence?: Array<{ evidenceId: string; revision?: string }>
    }
  }): Promise<string[]>
  composeSocial?(input: {
    request: string
    socialActs: UtteranceUnderstanding['socialActs']
    displayName?: string
    currentTime: string
    compoundRequest: boolean
    recentContext: Array<{ question: string; at: number }>
  }): Promise<{ text: string }>
  reviewSocial?(input: {
    request: string
    text: string
    socialActs: UtteranceUnderstanding['socialActs']
    displayName?: string
    currentTime: string
    compoundRequest: boolean
    recentContext: Array<{ question: string; at: number }>
  }): Promise<boolean>
  planView?(input: {
    request: string
    answer: string
    citations: KnowledgeEvidence[]
    requestedShape?: UtteranceUnderstanding['requestedShape']
  }): Promise<SlackViewPlan>
}

export interface SlackViewPlan {
  mode: 'text' | 'blocks' | 'unicode_chart' | 'document'
  fallbackText: string
  visualSpec?: SlackVisualSpec
  blocks?: Array<Record<string, unknown>>
  chartSpec?: { title: string; rows: Array<{ label: string; value: number }>; width: number }
  documentSpec?: { title: string; filename: string; markdown: string }
}

export interface SlackVisualSpec {
  template: 'project_status' | 'issue_detail' | 'project_comparison'
}

export class AnsweringService {
  constructor(
    private readonly index: Pick<DerivedKnowledgeIndex, 'search'> & Partial<Pick<DerivedKnowledgeIndex, 'snapshot' | 'authoriseEvidence'>>,
    private readonly identities: IdentityResolver,
    private readonly generator: AnswerGenerator,
    private readonly planner?: IntentPlanner,
    private readonly conversations?: ConversationStore,
    private readonly now: () => number = Date.now,
    private readonly observe?: (event: GraphObserverEvent) => void,
    private readonly channels?: ChannelProjectStore,
    private readonly directory?: ProjectDirectory,
    /** Reads a project's compiled cell instead of ranking its text, when it has one. */
    private readonly selectCell?: (projectId: string, question: string) => Promise<KnowledgeRecord[] | undefined>,
    /** Answers a validated portfolio plan from the organisation-safe registry. */
    private readonly spine?: {
      answerPlan(question: import('./spine-questions.js').SpineQuestion): Promise<{ answer: string; cells: string[] }>
      learningEvidence(filter?: {
        industry?: import('@nester/wiki').Industry
        technology?: import('@nester/wiki').Technology
      }): Promise<Array<KnowledgeEvidence & { title: string; text: string }>>
    },
    /**
     * What the system can currently do, for telling "I did not understand" apart
     * from "I understood and cannot". Wrong either way is a bad answer, so it is
     * configured from whether the path is actually wired rather than hardcoded.
     */
    private readonly capabilities?: { transcriptUpload: boolean },
    /** Company-local timezones for trusted current date/time replies. */
    private readonly timeZones = [
      { label: 'IST', timeZone: 'Asia/Kolkata' },
      { label: 'California', timeZone: 'America/Los_Angeles' }
    ]
  ) {}

  /**
   * Points a channel at a project. Only someone Huly lists on that project may do
   * it, so linking cannot be used to widen what a channel can read.
   */
  async linkChannel(request: {
    token: string
    workspaceId: string
    channelId: string
    projectIdentifier: string
  }): Promise<ChannelLinkResult> {
    if (!this.channels || !this.directory) throw new Error('channel_linking_unavailable')
    const identity = await this.identities.resolve(request.token)
    const wanted = request.projectIdentifier.trim().toLowerCase()
    const projects = await this.directory.activeProjects()
    const project = projects.find(({ identifier }) => identifier.toLowerCase() === wanted)
      ?? projects.find(({ name }) => name.toLowerCase() === wanted)
    if (!project) {
      return {
        status: 'unknown_project',
        available: projects.filter(({ projectId }) => identity.projectIds.includes(projectId))
          .map(({ identifier, name }) => ({ identifier, name }))
      }
    }
    if (!identity.projectIds.includes(project.projectId)) return { status: 'not_a_member', project }
    await this.channels.set({
      workspaceId: request.workspaceId,
      channelId: request.channelId,
      projectId: project.projectId,
      projectIdentifier: project.identifier,
      projectName: project.name,
      linkedBy: identity.subject,
      linkedAt: new Date(this.now()).toISOString()
    })
    return { status: 'linked', project }
  }

  /**
   * Which project a channel speaks for, for a caller who is on it.
   *
   * The upload path needs this before it can do anything with a transcript, and
   * it has to be the same gate the question path applies: someone Space does not
   * list on the project must not be able to file a meeting into it either.
   */
  /**
   * Says a decided outcome in the assistant's own voice, with the thread in view.
   *
   * Reading the thread matters more here than anywhere else: the refusals people
   * complain about are the ones that ignore everything they just explained.
   */
  private async phrase(
    situation: Situation,
    context?: { token: string; scope?: ConversationScope; question?: string }
  ): Promise<string> {
    const planner = this.planner
    let recent: string[] = []
    if (context?.scope && this.conversations) {
      recent = await this.identities.resolve(context.token)
        .then(({ subject }) => this.conversations!.load(context.scope!, subject, this.now()))
        .then((turns) => turns.map(({ question: asked }) => asked))
        .catch(() => [])
    }
    if (context?.question) recent = [...recent, context.question]
    return await composeSituation(situation, {
      ...(planner?.composeSituation ? { model: { compose: (value, lines) => planner.composeSituation!(value, lines) } } : {}),
      recent
    })
  }

  /**
   * Phrases a situation another service reached.
   *
   * The upload path lives in the connector but its replies should not sound like
   * they came from somewhere else, so it reports the facts and gets a sentence
   * back in the same voice as every other reply.
   */
  async phraseSituation(request: { token: string; situation: Situation; scope?: ConversationScope }): Promise<{ text: string }> {
    return { text: await this.phrase(request.situation, { token: request.token, ...(request.scope ? { scope: request.scope } : {}) }) }
  }

  /**
   * Which Slack channels speak for a project.
   *
   * The reverse of channelProject, and the only way a service that is not
   * answering a question can find where to say something: the links live here
   * because linking is an authorisation act, and duplicating them into the
   * connector would give two components a say in what a channel may read.
   */
  async projectChannels(projectIdentifier: string): Promise<Array<{ workspaceId: string; channelId: string }>> {
    if (!this.channels) return []
    const wanted = projectIdentifier.trim().toLowerCase()
    return (await this.channels.all())
      .filter((link) => link.projectIdentifier.toLowerCase() === wanted)
      .map(({ workspaceId, channelId }) => ({ workspaceId, channelId }))
  }

  async channelProject(request: { token: string; workspaceId: string; channelId: string }): Promise<
    | { status: 'linked'; projectIdentifier: string; projectName: string }
    | { status: 'not_a_member'; projectIdentifier: string; projectName: string }
    | { status: 'unlinked' }
  > {
    if (!this.channels) return { status: 'unlinked' }
    const link = await this.channels.get(request.workspaceId, request.channelId)
    if (!link) return { status: 'unlinked' }
    const identity = await this.identities.resolve(request.token)
    return {
      status: identity.projectIds.includes(link.projectId) ? 'linked' : 'not_a_member',
      projectIdentifier: link.projectIdentifier,
      projectName: link.projectName
    }
  }

  async answer(request: { token: string; question: string; context?: ConversationScope; directlyAddressed?: boolean; deferCommit?: boolean; deliveryId?: string }): Promise<AnswerResult> {
    const question = request.question.trim()
    if (!question) throw new Error('question_required')
    if (request.deliveryId !== undefined && (!request.deferCommit || !isDeliveryId(request.deliveryId))) throw new Error('invalid_delivery_id')

    // A channel speaks for one project. Narrowing here rather than inside the graph
    // keeps the refusal explicit: silence is what made this look broken before.
    let identities = this.identities
    if (this.channels && request.context?.mode === 'channel') {
      const link = await this.channels.get(request.context.workspaceId, request.context.channelId)
      // What they were trying to do, so the refusal is about their request and
      // not about whichever one the gate happened to assume.
      const subject = gateSubject(question)
      if (!link) {
        return {
          status: 'channel_unlinked',
          answer: await this.phrase({
            request: subject.request,
            because: subject.because('this channel is not linked to a Space project yet, and I do not know which project it belongs to'),
            next: `Anyone on the project can link it with \`@NesterAI link <PROJECT>\` — for example \`@NesterAI link GMA\` — and then you can ${subject.then}.`
          }, { token: request.token, scope: request.context, question }),
          citations: []
        }
      }
      const identity = await this.identities.resolve(request.token)
      if (!identity.projectIds.includes(link.projectId)) {
        return {
          status: 'not_a_member',
          answer: await this.phrase({
            request: subject.request,
            because: subject.because(`this channel belongs to ${link.projectName} (${link.projectIdentifier}), and Space does not list you as a member of that project`),
            next: 'Ask someone on the project to add you in Space and I will pick it up within a few minutes.'
          }, { token: request.token, scope: request.context, question }),
          citations: []
        }
      }
      const scoped: AnswerIdentity = {
        ...identity, projectIds: [link.projectId], principals: [projectPrincipal(link.projectId)]
      }
      identities = { resolve: async () => scoped }
    }

    const graph = createConversationalGraph({
      index: this.index, identities, generator: this.generator, planner: this.planner,
      conversations: this.conversations, now: this.now, observe: this.observe,
      timeZones: this.timeZones,
      ...(this.selectCell ? { selectCell: this.selectCell } : {}),
      ...(this.capabilities ? { capabilities: this.capabilities } : {}),
      ...(this.spine ? { spine: this.spine } : {})
    })
    const output = await graph.invoke({ request: { ...request, question } })
    if (!output.result) throw new Error('invalid_graph_result')
    if (output.result.status === 'silent') return output.result
    if (!output.result.conversationCommit) {
      const { conversationCommit: _deferred, ...result } = output.result
      return result
    }
    const conversations = this.conversations
    if (!conversations) throw new Error('invalid_conversation_commit')
    const identity = await this.identities.resolve(request.token)
    const deferred = output.result.conversationCommit
    const deliveryId = request.deliveryId ?? deferred.turn.commitId
    if (!deliveryId || deferred.turn.projectIds.some((projectId) => !identity.projectIds.includes(projectId))) {
      throw new Error('invalid_conversation_commit')
    }
    const settlementToken = await conversations.issueSettlement(
      deferred.context, identity.subject, deliveryId, deferred.turn, this.now()
    )
    const { conversationCommit: _deferred, ...result } = output.result
    return { ...result, conversationCommit: { settlementToken } }
  }

  async commitConversation(token: string, commit: ConversationCommit): Promise<void> {
    const conversations = this.conversations
    if (!conversations || !isConversationCommit(commit)) throw new Error('invalid_conversation_commit')
    const identity = await this.identities.resolve(token)
    await conversations.settle(commit.settlementToken, identity.subject, identity.projectIds, this.now())
  }
}

export function createAnsweringHttpService(
  answering: Pick<AnsweringService, 'answer' | 'commitConversation'> & Partial<Pick<AnsweringService, 'linkChannel' | 'channelProject' | 'phraseSituation' | 'projectChannels'>>,
  config: {
    host: string
    port: number
    maxBodyBytes: number
    /** Service-to-service secret for the internal, non-identity routes. */
    internalSecret?: string
    modelProvider?: {
      enabled: boolean; model: string; lightModel?: string
      thinking?: 'enabled' | 'disabled'; lightThinking?: 'enabled' | 'disabled'; healthCategory: string
    }
    knowledgeEvents?: {
      secret: string
      indexer: Pick<DurableIncrementalKnowledgeIndexer, 'accept' | 'process'> & Partial<Pick<DurableIncrementalKnowledgeIndexer, 'status'>>
    }
  }
): { start(): Promise<string>; stop(): Promise<void> } {
  let server: Server | undefined
  let knowledgeProcessing: Promise<unknown> | undefined
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method === 'GET' && request.url === '/health') {
      return sendJson(response, 200, { status: 'ok', ...(config.modelProvider === undefined ? {} : { modelProvider: config.modelProvider }) })
    }
    if (request.method === 'GET' && request.url === '/internal/knowledge-status') {
      if (!config.internalSecret || request.headers.authorization !== `Bearer ${config.internalSecret}`) {
        return sendJson(response, 401, { error: 'unauthorized' })
      }
      if (!config.knowledgeEvents?.indexer.status) return sendJson(response, 404, { error: 'not_found' })
      try { return sendJson(response, 200, await config.knowledgeEvents.indexer.status()) }
      catch { return sendJson(response, 503, { error: 'knowledge_status_unavailable' }) }
    }
    if (request.method === 'POST' && request.url === '/internal/project-channels') {
      // A service secret rather than an identity token: the caller is
      // meeting-ingest's connector hop, not a person, and the answer carries no
      // project content — only where a link already exists.
      if (!config.internalSecret || !answering.projectChannels) return sendJson(response, 404, { error: 'not_found' })
      const supplied = request.headers.authorization
      if (supplied !== `Bearer ${config.internalSecret}`) return sendJson(response, 401, { error: 'unauthorized' })
      try {
        const body = await readJson(request, config.maxBodyBytes)
        if (!isRecord(body) || typeof body.projectIdentifier !== 'string' || body.projectIdentifier.trim() === '') {
          return sendJson(response, 400, { error: 'invalid_request' })
        }
        return sendJson(response, 200, { channels: await answering.projectChannels(body.projectIdentifier) })
      } catch {
        return sendJson(response, 400, { error: 'invalid_request' })
      }
    }
    if (request.method === 'POST' && request.url === '/internal/knowledge-events') {
      if (!config.knowledgeEvents) return sendJson(response, 404, { error: 'not_found' })
      try {
        const body = await readRaw(request, config.maxBodyBytes)
        const supplied = request.headers['x-knowledge-signature']
        if (typeof supplied !== 'string' || !validKnowledgeSignature(body, supplied, config.knowledgeEvents.secret)) {
          return sendJson(response, 401, { error: 'unauthorized' })
        }
        const parsed: unknown = JSON.parse(body.toString('utf8'))
        const reference = toKnowledgeChangeReference(parsed)
        await config.knowledgeEvents.indexer.accept(reference)
        // Acceptance transfers durable custody, not a promise that this source
        // revision is already indexed. A rejected revision must not retain every
        // later meeting in the producer's outbox.
        if (!knowledgeProcessing) {
          knowledgeProcessing = config.knowledgeEvents.indexer.process()
            .catch(() => { console.error(JSON.stringify({ event: 'knowledge_indexing_deferred' })) })
            .finally(() => { knowledgeProcessing = undefined })
        }
        return sendJson(response, 200, { accepted: true })
      } catch (error) {
        const status = error instanceof BodyError ? error.status : 503
        return sendJson(response, status, { error: status === 413 ? 'request_too_large' : 'indexing_deferred' })
      }
    }
    if (request.method !== 'POST' || !['/v1/answer', '/v1/conversation/commit', '/v1/channel-link', '/v1/channel-project', '/v1/phrase'].includes(request.url ?? '')) return sendJson(response, 404, { error: 'not_found' })
    const authorization = request.headers.authorization
    if (!authorization?.startsWith('Bearer ') || authorization.slice(7).trim() === '') return sendJson(response, 401, { error: 'unauthorized' })
    try {
      const body = await readJson(request, config.maxBodyBytes)
      const token = authorization.slice(7).trim()
      if (request.url === '/v1/channel-link') {
        if (!answering.linkChannel) return sendJson(response, 404, { error: 'not_found' })
        if (!isRecord(body) || typeof body.workspaceId !== 'string' || typeof body.channelId !== 'string'
          || typeof body.projectIdentifier !== 'string' || body.projectIdentifier.trim().length === 0
          || body.projectIdentifier.length > 128) {
          return sendJson(response, 400, { error: 'invalid_request' })
        }
        return sendJson(response, 200, await answering.linkChannel({
          token, workspaceId: body.workspaceId, channelId: body.channelId, projectIdentifier: body.projectIdentifier
        }))
      }
      if (request.url === '/v1/phrase') {
        if (!answering.phraseSituation) return sendJson(response, 404, { error: 'not_found' })
        if (!isSituation(body)) return sendJson(response, 400, { error: 'invalid_request' })
        return sendJson(response, 200, await answering.phraseSituation({
          token, situation: body,
          ...(isRecord(body) && isConversationScope(body.scope) ? { scope: body.scope } : {})
        }))
      }
      if (request.url === '/v1/channel-project') {
        if (!answering.channelProject) return sendJson(response, 404, { error: 'not_found' })
        if (!isRecord(body) || typeof body.workspaceId !== 'string' || typeof body.channelId !== 'string') {
          return sendJson(response, 400, { error: 'invalid_request' })
        }
        return sendJson(response, 200, await answering.channelProject({
          token, workspaceId: body.workspaceId, channelId: body.channelId
        }))
      }
      if (request.url === '/v1/conversation/commit') {
        if (!isConversationCommit(body)) return sendJson(response, 400, { error: 'invalid_request' })
        await answering.commitConversation(token, body)
        return sendJson(response, 200, { settled: true })
      }
      if (!isRecord(body) || typeof body.question !== 'string' || (body.context !== undefined && !isConversationScope(body.context))
        || (body.directlyAddressed !== undefined && typeof body.directlyAddressed !== 'boolean')
        || (body.deliveryId !== undefined && (body.deferCommit !== true || !isDeliveryId(body.deliveryId)))) {
        return sendJson(response, 400, { error: 'invalid_request' })
      }
      return sendJson(response, 200, await answering.answer({
        token,
        question: body.question,
        ...(body.context === undefined ? {} : { context: body.context }),
        ...(typeof body.directlyAddressed === 'boolean' ? { directlyAddressed: body.directlyAddressed } : {}),
        ...(body.deferCommit === true ? { deferCommit: true } : {}),
        ...(typeof body.deliveryId === 'string' ? { deliveryId: body.deliveryId } : {})
      }))
    } catch (error) {
      const status = error instanceof BodyError ? error.status : error instanceof Error && error.message === 'unauthorized' ? 401 : 400
      return sendJson(response, status, { error: status === 401 ? 'unauthorized' : 'invalid_request' })
    }
  }
  return {
    async start() {
      server = createServer((request, response) => { void handle(request, response) })
      await new Promise<void>((resolve, reject) => {
        server?.once('error', reject)
        server?.listen(config.port, config.host, resolve)
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('no_tcp_address')
      return `http://${address.address}:${address.port}`
    },
    async stop() {
      if (!server) return
      const current = server
      server = undefined
      await new Promise<void>((resolve, reject) => current.close((error) => error ? reject(error) : resolve()))
    }
  }
}

class BodyError extends Error { constructor(readonly status: number) { super('body_error') } }

async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  return JSON.parse((await readRaw(request, limit)).toString('utf8'))
}

async function readRaw(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buffer.length
    if (length > limit) throw new BodyError(413)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function validKnowledgeSignature(body: Buffer, supplied: string, secret: string): boolean {
  if (secret.length < 16 || !/^[A-Za-z0-9_-]{43}$/.test(supplied)) return false
  const expected = createHmac('sha256', secret).update(body).digest()
  const received = Buffer.from(supplied, 'base64url')
  return received.length === expected.length && timingSafeEqual(received, expected)
}

function toKnowledgeChangeReference(value: unknown): KnowledgeChangeReference {
  if (!isRecord(value)) throw new Error('invalid_knowledge_event')
  const allowed = new Set(['eventId', 'workspaceId', 'documentId', 'revision', 'teamspaceId', 'projectId',
    'occurrenceId', 'seriesId', 'observedAt', 'meetingStart', 'meetingEnd', 'canonicalUrl', 'operation', 'claims'])
  if (Object.keys(value).some((key) => !allowed.has(key))) throw new Error('invalid_knowledge_event')
  const required = [...allowed].filter((field) => field !== 'seriesId' && field !== 'operation' && field !== 'claims')
  if (!required.every((field) => typeof value[field] === 'string' && (value[field] as string).length > 0)
    || (value.seriesId !== undefined && typeof value.seriesId !== 'string')
    || (value.operation !== undefined && !['update', 'archive', 'delete'].includes(value.operation as string))
    || !validDeclarativeClaims(value.claims)) {
    throw new Error('invalid_knowledge_event')
  }
  const workspaceId = value.workspaceId as string
  const documentId = value.documentId as string
  const canonicalUrl = value.canonicalUrl as string
  if (['observedAt', 'meetingStart', 'meetingEnd'].some((field) => Number.isNaN(Date.parse(value[field] as string)))) {
    throw new Error('invalid_knowledge_event')
  }
  if (new URL(canonicalUrl).protocol !== 'https:') throw new Error('invalid_knowledge_event')
  return {
    eventId: value.eventId as string,
    workspaceId,
    sourceId: `hd:${Buffer.from(workspaceId, 'utf8').toString('base64url')}:${Buffer.from(documentId, 'utf8').toString('base64url')}`,
    sourceKind: 'meeting', revision: value.revision as string,
    operation: (value.operation as KnowledgeChangeReference['operation'] | undefined) ?? 'update',
    observedAt: value.observedAt as string, projectId: value.projectId as string,
    teamspaceId: value.teamspaceId as string, documentId, occurrenceId: value.occurrenceId as string,
    ...(value.seriesId === undefined ? {} : { seriesId: value.seriesId as string }),
    meetingStart: value.meetingStart as string, meetingEnd: value.meetingEnd as string,
    ...(value.claims === undefined ? {} : { claims: structuredClone(value.claims) as NonNullable<KnowledgeChangeReference['claims']> }),
    canonicalUrl, schemaVersion: 1
  }
}

function validDeclarativeClaims(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.length <= 32 && value.every(isMeetingClaim))
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isConversationScope(value: unknown): value is ConversationScope {
  return isRecord(value) && typeof value.workspaceId === 'string' && typeof value.channelId === 'string'
    && typeof value.conversationId === 'string' && (value.mode === 'channel' || value.mode === 'dm')
}

function isDeliveryId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && /^[A-Za-z0-9._:-]+$/.test(value)
}

function isConversationCommit(value: unknown): value is ConversationCommit {
  return isRecord(value) && Object.keys(value).join(',') === 'settlementToken'
    && typeof value.settlementToken === 'string' && /^[0-9a-f-]{36}$/.test(value.settlementToken)
}

/**
 * A situation supplied by another service.
 *
 * Bounded on the way in: this text reaches a model and comes back as a reply, so
 * an unbounded field here is an unbounded prompt.
 */
function isSituation(value: unknown): value is Situation {
  if (!isRecord(value)) return false
  const optional = (field: unknown): boolean => field === undefined || (typeof field === 'string' && field.length <= 500)
  // One of the two has to be there, or there is nothing to say.
  return typeof value.request === 'string' && value.request.length > 0 && value.request.length <= 500
    && optional(value.because) && optional(value.next) && optional(value.done)
    && (typeof value.because === 'string' || typeof value.done === 'string')
}
