import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface ConversationScope {
  workspaceId: string
  channelId: string
  conversationId: string
  mode: 'channel' | 'dm'
}

export interface ConversationClarification {
  prompt: string
  options: Array<{
    id: string
    label: string
    entity: { kind: 'project' | 'issue' | 'document' | 'meeting'; value: string }
  }>
}

export interface ConversationDialogueState {
  entities: Array<{ kind: 'project' | 'issue' | 'document' | 'meeting'; value: string }>
  references: string[]
  tasks: string[]
  requestedShape?: 'brief' | 'list' | 'grouped' | 'comparison' | 'text' | 'blocks' | 'unicode_chart' | 'document'
  /** Authorised choices NesterAI actually showed, so a number or label can resolve the next turn. */
  clarification?: ConversationClarification
  /** The previous turn asked for clarification and expects this turn to resolve it. */
  unresolved: boolean
}

export interface ConversationTurn {
  commitId?: string
  /**
   * Who said it.
   *
   * A thread is one conversation even when several people are in it, so turns
   * are stored per thread rather than per person. This is what still makes them
   * attributable — for filtering a cross-thread anchor to the person it belongs
   * to, and for telling the planner who spoke.
   */
  by?: string
  /** Their name as Space knows it, for a readable thread. */
  byName?: string
  at: number
  projectIds: string[]
  intents: string[]
  evidence: Array<{ evidenceId: string; revision?: string }>
  question: string
  /**
   * What NesterAI said back.
   *
   * Without it a thread is a list of questions with the answers cut out, and a
   * follow-up like "tell me more about that action item" refers to something the
   * system has no record of ever saying. The evidence ids pin down which records
   * were used; this is what the person actually read, which is what they are
   * referring to.
   *
   * Bounded hard, because it is replayed into a prompt on every later turn.
   */
  answer?: string
  /** Typed dialogue state for references, corrections, and clarification resolution. */
  dialogue?: ConversationDialogueState
}

export interface ConversationStore {
  load(scope: ConversationScope, subject: string, now: number): Promise<ConversationTurn[]>
  loadRecentChannel(scope: ConversationScope, subject: string, now: number, windowMs: number): Promise<ConversationTurn | undefined>
  append(scope: ConversationScope, subject: string, turn: ConversationTurn, now: number): Promise<void>
  issueSettlement(scope: ConversationScope, subject: string, deliveryId: string, turn: ConversationTurn, now: number): Promise<string>
  settle(token: string, subject: string, authorisedProjectIds: string[], now: number): Promise<void>
}

interface StoredSettlement {
  token: string
  scope: ConversationScope
  subject: string
  deliveryId: string
  turn: ConversationTurn
  issuedAt: number
  settledAt?: number
}

const SETTLEMENTS_KEY = '__conversation_settlements_v1'

export class FileConversationStore implements ConversationStore {
  private mutation = Promise.resolve()
  constructor(private readonly path: string, private readonly ttlMs = 86_400_000, private readonly maxTurns = 8) {}

  /**
   * Everything said in this thread, by anyone.
   *
   * `subject` is no longer a filter. It stays in the signature because the
   * caller re-authorises what comes back against that person, and a store that
   * silently returned another person's evidence would make that easy to forget.
   */
  async load(scope: ConversationScope, _subject: string, now: number): Promise<ConversationTurn[]> {
    const state = await this.read()
    return this.validTurns(state[key(scope)], now)
  }

  async loadRecentChannel(scope: ConversationScope, subject: string, now: number, windowMs: number): Promise<ConversationTurn | undefined> {
    if (scope.mode !== 'channel' || !Number.isFinite(windowMs) || windowMs <= 0) return undefined
    const state = await this.read()
    const candidates: ConversationTurn[] = []
    for (const [storageKey, value] of Object.entries(state)) {
      const parts = parseKey(storageKey)
      if (!parts || parts.workspaceId !== scope.workspaceId || parts.channelId !== scope.channelId || parts.mode !== 'channel'
        || parts.conversationId === scope.conversationId) continue
      // A cross-thread anchor is still personal: it exists to carry one person's
      // context between threads, not to hand them someone else's.
      const recent = this.validTurns(value, now)
        .filter((turn) => turn.at >= now - windowMs && (turn.by === undefined || turn.by === subject)).at(-1)
      if (recent?.projectIds.length) candidates.push(recent)
    }
    const projects = new Set(candidates.flatMap(({ projectIds }) => projectIds))
    if (projects.size !== 1) return undefined
    const latest = candidates.sort((left, right) => right.at - left.at)[0]
    return latest ? structuredClone(latest) : undefined
  }

  async append(scope: ConversationScope, subject: string, turn: ConversationTurn, now: number): Promise<void> {
    const operation = this.mutation.then(async () => {
      const state = await this.read()
      this.appendToState(state, scope, subject, turn, now)
      this.cleanState(state, now)
      await this.write(state)
    })
    this.mutation = operation.catch(() => undefined)
    await operation
  }

  async issueSettlement(
    scope: ConversationScope, subject: string, deliveryId: string, turn: ConversationTurn, now: number
  ): Promise<string> {
    if (!deliveryId || deliveryId.length > 256) throw new Error('invalid_conversation_commit')
    let issued = ''
    const operation = this.mutation.then(async () => {
      const state = await this.read()
      this.cleanState(state, now)
      const settlements = this.settlements(state)
      const existing = Object.values(settlements).find((candidate) => candidate.subject === subject
        && candidate.deliveryId === deliveryId && key(candidate.scope) === key(scope))
      if (existing) issued = existing.token
      else {
        issued = randomUUID()
        settlements[issued] = {
          token: issued, scope: structuredClone(scope), subject, deliveryId,
          turn: validateTurn(turn), issuedAt: now
        }
      }
      state[SETTLEMENTS_KEY] = settlements
      await this.write(state)
    })
    this.mutation = operation.catch(() => undefined)
    await operation
    return issued
  }

  async settle(token: string, subject: string, authorisedProjectIds: string[], now: number): Promise<void> {
    const operation = this.mutation.then(async () => {
      const state = await this.read()
      this.cleanState(state, now)
      const settlements = this.settlements(state)
      const settlement = settlements[token]
      if (!settlement || settlement.subject !== subject
        || settlement.turn.projectIds.some((projectId) => !authorisedProjectIds.includes(projectId))) {
        throw new Error('invalid_conversation_commit')
      }
      if (settlement.settledAt === undefined) {
        this.appendToState(state, settlement.scope, settlement.subject, settlement.turn, now)
        settlement.settledAt = now
      }
      state[SETTLEMENTS_KEY] = settlements
      await this.write(state)
    })
    this.mutation = operation.catch(() => undefined)
    await operation
  }

  private appendToState(
    state: Record<string, unknown>, scope: ConversationScope, subject: string, turn: ConversationTurn, now: number
  ): void {
    const storageKey = key(scope)
    turn = { ...turn, by: subject, ...(turn.byName ? { byName: turn.byName } : {}) }
    const current = this.validTurns(state[storageKey], now)
    const validated = validateTurn(turn)
    if (validated.commitId && current.some(({ commitId }) => commitId === validated.commitId)) return
    state[storageKey] = [...current, validated].slice(-this.maxTurns)
  }

  private cleanState(state: Record<string, unknown>, now: number): void {
    for (const [candidate, turns] of Object.entries(state)) {
      if (candidate === SETTLEMENTS_KEY) continue
      const valid = this.validTurns(turns, now)
      if (valid.length === 0) delete state[candidate]
      else state[candidate] = valid
    }
    const settlements = this.settlements(state)
    for (const [token, settlement] of Object.entries(settlements)) {
      if (settlement.issuedAt > now || now - settlement.issuedAt > this.ttlMs) delete settlements[token]
    }
    if (Object.keys(settlements).length > 0) state[SETTLEMENTS_KEY] = settlements
    else delete state[SETTLEMENTS_KEY]
  }

  private settlements(state: Record<string, unknown>): Record<string, StoredSettlement> {
    const value = state[SETTLEMENTS_KEY]
    if (value === undefined) return {}
    if (!isRecord(value)) throw new Error('invalid_conversation_store')
    const output: Record<string, StoredSettlement> = {}
    for (const [token, candidate] of Object.entries(value)) output[token] = validateSettlement(token, candidate)
    return output
  }

  private async write(state: Record<string, unknown>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, this.path)
  }

  private validTurns(value: unknown, now: number): ConversationTurn[] {
    if (!Array.isArray(value)) return []
    return value.map(validateTurn).filter(({ at }) => at <= now && now - at <= this.ttlMs).slice(-this.maxTurns)
  }

  private async read(): Promise<Record<string, unknown>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!isRecord(parsed)) throw new Error('invalid_conversation_store')
      return parsed
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return {}
      throw new Error('invalid_conversation_store', { cause: error })
    }
  }
}

/**
 * A thread, not a person in a thread.
 *
 * Keying by subject gave everyone their own private history of the same
 * conversation, so a colleague joining a thread could not refer to anything
 * already said in it — while reading all of it on screen. What is stored here
 * is what Slack already showed them.
 *
 * Authorisation does not live in this key. Every turn is re-checked against the
 * person asking when it is loaded, and anything they may not see is stripped
 * there.
 */
function key(scope: ConversationScope): string {
  for (const value of [scope.workspaceId, scope.channelId, scope.conversationId, scope.mode]) {
    if (!value || value.length > 256) throw new Error('invalid_conversation_scope')
  }
  return JSON.stringify([scope.workspaceId, scope.channelId, scope.conversationId, scope.mode])
}

/** Tolerates the older per-person key so a deploy does not throw on old state. */
function parseKey(value: string): ConversationScope | undefined {
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length < 4 || parsed.length > 5
      || !parsed.every((item) => typeof item === 'string')) return undefined
    const [workspaceId, channelId, conversationId, mode] = parsed
    if ((mode !== 'channel' && mode !== 'dm') || !workspaceId || !channelId || !conversationId) return undefined
    return { workspaceId, channelId, conversationId, mode }
  } catch { return undefined }
}

function validateTurn(value: unknown): ConversationTurn {
  if (!isRecord(value) || typeof value.at !== 'number' || typeof value.question !== 'string' || value.question.length > 500
    || (value.commitId !== undefined && (typeof value.commitId !== 'string' || value.commitId.length === 0 || value.commitId.length > 128))
    || (value.answer !== undefined && typeof value.answer !== 'string')
    || (value.by !== undefined && typeof value.by !== 'string')
    || (value.byName !== undefined && typeof value.byName !== 'string')
    || (value.dialogue !== undefined && !isDialogueState(value.dialogue))
    || !Array.isArray(value.projectIds) || !value.projectIds.every((item) => typeof item === 'string')
    || !Array.isArray(value.intents) || !value.intents.every((item) => typeof item === 'string')
    || !Array.isArray(value.evidence) || !value.evidence.every((item) => isRecord(item) && typeof item.evidenceId === 'string'
      && (item.revision === undefined || typeof item.revision === 'string'))) throw new Error('invalid_conversation_store')
  return {
    ...(value.commitId === undefined ? {} : { commitId: value.commitId as string }),
    at: value.at,
    ...(typeof value.by === 'string' ? { by: value.by } : {}),
    ...(typeof value.byName === 'string' && value.byName.trim() !== ''
      ? { byName: sanitize(value.byName, 80) } : {}),
    question: sanitize(value.question),
    // Longer than a question because an answer is: a summary cut at 500
    // characters loses the part a follow-up is usually about.
    ...(typeof value.answer === 'string' && value.answer.trim() !== ''
      ? { answer: sanitize(value.answer, 1_200) } : {}),
    ...(value.dialogue === undefined ? {} : { dialogue: sanitizeDialogueState(value.dialogue) }),
    projectIds: [...new Set(value.projectIds as string[])].sort(),
    intents: (value.intents as string[]).slice(0, 3),
    evidence: (value.evidence as Array<{ evidenceId: string; revision?: string }>).slice(0, 16)
  }
}

const DIALOGUE_ENTITY_KINDS = new Set(['project', 'issue', 'document', 'meeting'])
const DIALOGUE_SHAPES = new Set(['brief', 'list', 'grouped', 'comparison', 'text', 'blocks', 'unicode_chart', 'document'])

function isDialogueState(value: unknown): value is ConversationDialogueState {
  if (!isRecord(value) || !Array.isArray(value.entities) || value.entities.length > 8
    || !value.entities.every((entity) => isRecord(entity) && Object.keys(entity).sort().join(',') === 'kind,value'
      && typeof entity.kind === 'string' && DIALOGUE_ENTITY_KINDS.has(entity.kind)
      && typeof entity.value === 'string' && entity.value.length > 0 && entity.value.length <= 256)
    || !Array.isArray(value.references) || value.references.length > 8
    || !value.references.every((item) => typeof item === 'string' && item.length <= 128)
    || !Array.isArray(value.tasks) || value.tasks.length > 3
    || !value.tasks.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 64)
    || (value.clarification !== undefined && !isClarification(value.clarification))
    || typeof value.unresolved !== 'boolean'
    || (value.requestedShape !== undefined && (typeof value.requestedShape !== 'string' || !DIALOGUE_SHAPES.has(value.requestedShape)))) return false
  return Object.keys(value).every((key) => ['entities', 'references', 'tasks', 'requestedShape', 'clarification', 'unresolved'].includes(key))
}

function isClarification(value: unknown): value is ConversationClarification {
  return isRecord(value) && Object.keys(value).sort().join(',') === 'options,prompt'
    && typeof value.prompt === 'string' && value.prompt.length > 0 && value.prompt.length <= 500
    && Array.isArray(value.options) && value.options.length > 0 && value.options.length <= 8
    && value.options.every((option) => isRecord(option) && Object.keys(option).sort().join(',') === 'entity,id,label'
      && typeof option.id === 'string' && option.id.length > 0 && option.id.length <= 16
      && typeof option.label === 'string' && option.label.length > 0 && option.label.length <= 128
      && isRecord(option.entity) && Object.keys(option.entity).sort().join(',') === 'kind,value'
      && typeof option.entity.kind === 'string' && DIALOGUE_ENTITY_KINDS.has(option.entity.kind)
      && typeof option.entity.value === 'string' && option.entity.value.length > 0 && option.entity.value.length <= 256)
}

function sanitizeDialogueState(value: ConversationDialogueState): ConversationDialogueState {
  return {
    entities: value.entities.map(({ kind, value: entity }) => ({ kind, value: sanitize(entity, 256) })),
    references: value.references.map((item) => sanitize(item, 128)),
    tasks: value.tasks.map((item) => sanitize(item, 64)),
    ...(value.requestedShape ? { requestedShape: value.requestedShape } : {}),
    ...(value.clarification ? { clarification: {
      prompt: sanitize(value.clarification.prompt, 500),
      options: value.clarification.options.map(({ id, label, entity }) => ({
        id: sanitize(id, 16), label: sanitize(label, 128),
        entity: { kind: entity.kind, value: sanitize(entity.value, 256) }
      }))
    } } : {}),
    unresolved: value.unresolved
  }
}

function validateSettlement(token: string, value: unknown): StoredSettlement {
  if (!isRecord(value) || value.token !== token || typeof value.subject !== 'string' || typeof value.deliveryId !== 'string'
    || !isConversationScope(value.scope) || typeof value.issuedAt !== 'number'
    || (value.settledAt !== undefined && typeof value.settledAt !== 'number')) throw new Error('invalid_conversation_store')
  return {
    token, scope: value.scope, subject: value.subject, deliveryId: value.deliveryId,
    turn: validateTurn(value.turn), issuedAt: value.issuedAt,
    ...(value.settledAt === undefined ? {} : { settledAt: value.settledAt })
  }
}

function isConversationScope(value: unknown): value is ConversationScope {
  return isRecord(value) && typeof value.workspaceId === 'string' && typeof value.channelId === 'string'
    && typeof value.conversationId === 'string' && (value.mode === 'channel' || value.mode === 'dm')
}

function sanitize(value: string, limit = 500): string {
  return value.replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/\b(?:sk|xox[baprs]|ghp|api)[-_][A-Za-z0-9_-]{8,}\b/gi, '[redacted-secret]')
    .slice(0, limit)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
