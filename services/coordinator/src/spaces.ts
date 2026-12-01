import {
  DeliveryError, memoryHash, normalizeSpaceEmail,
  requiredText, sourceKey, spaceAccess, validateSpace,
  type KnowledgeSpace, type MemoryCompiler, type SourceDocument
} from '@nester/memory'
import { ProjectKnowledge } from './knowledge.js'
import type { WorkflowState, WorkflowStore } from '@nester/workflow-store'

/** Spaces retain knowledge without inventing a development project or tracker. */
export class KnowledgeSpaces {
  readonly knowledge: ProjectKnowledge
  constructor(private store: WorkflowStore, private compiler?: MemoryCompiler, private now = () => new Date().toISOString()) {
    this.knowledge = new ProjectKnowledge({ store, compiler, now,
      handles: (state, id) => Object.hasOwn(state.spaces ?? {}, id),
      authorize: async (id, actor, action) => {
        const space = this.require(await store.read(), id, actor, action)
        return { revision: String(space.revision), canResolve: spaceAccess(space, actor, 'control'), canPublishCustomer: false, customer: false }
      },
      stamp: (state, id, actor) => String(this.require(state, id, actor).revision)
    })
  }

  async expire() { return this.knowledge.maintain() }
  async list() { return Object.values((await this.store.read()).spaces ?? {}) }
  async has(id: string) { return Object.hasOwn((await this.store.read()).spaces ?? {}, id) }
  private require(state: WorkflowState, id: string, actor: string, action = 'read'): KnowledgeSpace {
    const space = Object.hasOwn(state.spaces ?? {}, id) ? state.spaces![id] : undefined
    if (!space || !spaceAccess(space, actor, action)) throw new DeliveryError('space_access_denied', 'Current knowledge-base membership and action authority are required.', 403)
    return space
  }
  async access(input: { projectId: string; email: string; action: string }) {
    const state = await this.store.read(), actor = `member:${normalizeSpaceEmail(input.email)}`
    const space = Object.hasOwn(state.spaces??{},input.projectId)?state.spaces![input.projectId]:undefined
    return { allowed: !!space && spaceAccess(space, actor, input.action) }
  }
  /** Operator-only route. Updates use optimistic revision checks to avoid lost revocations. */
  async save(input: KnowledgeSpace & { expectedRevision?: number }) {
    const clean = validateSpace(input)
    return this.store.transaction(({ state }) => {
      if (Object.hasOwn(state.projects, clean.id)) throw new DeliveryError('space_identity_conflict', 'A development project already uses this identifier.')
      const spaces = state.spaces ??= {}, previous = spaces[clean.id]
      if ((input.expectedRevision ?? 0) !== (previous?.revision ?? 0)) throw new DeliveryError('space_revision_changed', 'Reload the knowledge base before changing its members.')
      const next = { ...clean, revision: (previous?.revision ?? 0) + 1 }
      spaces[clean.id] = next
      return next
    })
  }
  async view(id: string, actor: string, includeDocuments = true) {
    const knowledge = await this.knowledge.view(id, actor, !includeDocuments)
    const space = this.require(await this.store.read(), id, actor)
    return { projectId: id, kind: 'space', name: space.name, customer: false, features: [], ...knowledge, capabilities: { write: spaceAccess(space, actor, 'propose'), curate: spaceAccess(space, actor, 'control') } }
  }
  async ingest(input: { eventId: string; actorId: string; source: SourceDocument }, deferModel = false) {
    if (input.source?.audience !== 'project') throw new DeliveryError('invalid_space_audience', 'Knowledge-base sources are visible only to current members.', 400)
    return this.knowledge.ingest(input, deferModel)
  }
  async meeting(input: { eventId: string; projectId: string; actorId: string; transcript: string; sources?: Array<{ id: string; source: string; revision?: string }> }, deferModel = false) {
    const transcript = requiredText(input.transcript, 'transcript', 120000)
    const reference = input.sources?.[0], now = this.now()
    const identity={id:reference?.id??input.eventId,revision:reference?.revision??memoryHash(transcript),projectId:input.projectId}
    const prior=(await this.store.read()).memory?.sources[sourceKey(identity)]
    await this.ingest({ eventId: input.eventId, actorId: input.actorId, source: {
      id: reference?.id ?? input.eventId, revision: reference?.revision ?? memoryHash(transcript), projectId: input.projectId,
      kind: 'meeting', title: reference?.source ?? 'Meeting transcript', text: transcript,
      owner: input.actorId, audience: 'project', occurredAt: prior?.occurredAt??now, capturedAt: now
    } }, deferModel)
    return { eventId: input.eventId, status: 'planned', message: 'Meeting notes retained in this knowledge base. No development work was created.' }
  }
  async answer(id: string, actor: string, question: string) {
    requiredText(question, 'question', 4000)
    const view = await this.view(id, actor)
    const terms = [...new Set(question.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])]
    let selected = view.memory.flatMap(item => item.claims.filter(claim => claim.status === 'current').map(claim => ({ claim, score: terms.filter(term => `${item.subject.title} ${claim.statement}`.toLowerCase().includes(term)).length }))).filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, 3).map(item => item.claim)
    if (this.compiler) {
      try { const ids = await this.compiler.select(question, view.memory); selected = view.memory.flatMap(item => item.claims).filter(claim => claim.status === 'current' && ids.includes(claim.id)).slice(0, 3) }
      catch { selected = [] }
    }
    // Re-read current membership, retention and source state after any model wait.
    const current = await this.view(id, actor), live = new Set(current.memory.flatMap(item => item.claims.filter(claim => claim.status === 'current').map(claim => claim.id)))
    selected = selected.filter(claim => live.has(claim.id))
    return selected.length ? { status: 'answered', answer: selected.map((claim, index) => `${claim.statement} [${index + 1}]`).join('\n'), citations: selected.map(claim => ({ id: claim.id, source: claim.span.sourceId, revision: claim.span.revision, quote: claim.statement })) } : { status: 'unsupported', answer: 'I do not have current authorized evidence to answer that question.', citations: [] }
  }
}
