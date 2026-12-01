import { randomUUID } from 'node:crypto'
import {
  DeliveryError, emptyMemory, expireMemory, memoryHash, readMemory, replaceProvisionalClaims, sectionClaims,
  claimsContradict, reconcileMemory, sourceKey, validateSource, type ClaimDraft, type MemoryCompiler, type SourceDocument
} from '@nester/memory'
import { editWikiPage, emptyWikiGraph, readWikiGraph, SourceWikiCompiler, synchronizeWiki, wikiScopeDigest, type WikiReadOptions, type WikiSection } from '@nester/wiki'
import type { KnowledgeJob, WorkflowState, WorkflowStore, WorkflowTransaction } from '@nester/workflow-store'

export interface KnowledgeAuthority { revision: string; canResolve: boolean; canPublishCustomer: boolean; customer: boolean }
interface Dependencies {
  store: WorkflowStore; compiler?: MemoryCompiler; now(): string
  handles(state: WorkflowState, projectId: string): boolean
  authorize(projectId: string, actorId: string, action: 'read' | 'propose' | 'control'): Promise<KnowledgeAuthority>
  stamp(state: WorkflowState, projectId: string, actorId: string): string
  changed?(tx: WorkflowTransaction, source: SourceDocument, changedIds: string[], actorId: string, reason: string): void
}

/** Shared wiki custody for independent spaces and development projects. */
export class ProjectKnowledge {
  private compiler: SourceWikiCompiler
  constructor(private deps: Dependencies) { this.compiler = new SourceWikiCompiler(deps.compiler) }

  async check(projectId: string, actorId: string, action: 'read' | 'propose' | 'control' = 'read') {
    return this.deps.authorize(projectId, actorId, action)
  }

  async maintain() {
    return this.deps.store.transaction(({ state }) => {
      const now = this.deps.now(), memory = state.memory ??= emptyMemory(), graph = state.wiki ??= emptyWikiGraph()
      const expired = expireMemory(memory, now)
      // Recover sources accepted by older runtimes before wiki jobs existed.
      // A source's owner still has to pass live write authorization at execution.
      for (const source of Object.values(memory.sources)) if (this.deps.handles(state, source.projectId) && Object.values(memory.claims).some(claim => claim.sourceKey === sourceKey(source) && claim.status === 'unresolved')) {
        const actor = source.owner.startsWith('member:') ? source.owner : state.spaces?.[source.projectId]?.members.some(member => member.email === source.owner) ? `member:${source.owner}` : source.owner
        this.job(state, source, actor)
      }
      for (const job of Object.values(state.knowledgeJobs ?? {})) {
        if (!memory.sources[job.sourceKey]) { job.status = 'cancelled'; delete job.suppliedDrafts; delete job.leaseToken; delete job.leaseUntil }
        else if (job.status === 'processing' && Date.parse(job.leaseUntil ?? '') <= Date.parse(now) && job.attempts >= 6) { job.status = 'failed'; job.lastError = 'knowledge_lease_expired'; delete job.leaseToken; delete job.leaseUntil }
      }
      for (const scope of new Set(Object.values(graph.pages).map(page => page.projectId))) synchronizeWiki(graph, memory, scope, now)
      return expired
    })
  }

  private job(state: WorkflowState, source: SourceDocument, actorId: string, drafts?: ClaimDraft[]): KnowledgeJob {
    const id = `wiki-compile:${sourceKey(source)}`, jobs = state.knowledgeJobs ??= {}, previous = jobs[id]
    if (previous) return previous
    const retained = Object.values(state.memory?.claims ?? {}).filter(claim => claim.sourceKey === sourceKey(source))
    const classified = retained.length > 0 && !retained.some(claim => claim.status === 'unresolved')
    if (classified) return jobs[id] = { id, sourceKey: sourceKey(source), projectId: source.projectId, actorId, status: 'completed', attempts: 0, availableAt: this.deps.now(), completedAt: this.deps.now() }
    return jobs[id] = { id, sourceKey: sourceKey(source), projectId: source.projectId, actorId, status: 'pending', attempts: 0, availableAt: this.deps.now(), ...(drafts ? { suppliedDrafts: structuredClone(drafts) } : {}) }
  }
  async ingest(input: { eventId: string; actorId: string; source: SourceDocument; claims?: ClaimDraft[] }, deferModel = false, guard?: (state:WorkflowState)=>void) {
    const now = this.deps.now(), source = validateSource({ ...input.source, capturedAt: now })
    const authority = await this.deps.authorize(source.projectId, input.actorId, 'propose')
    if (input.claims !== undefined && (!Array.isArray(input.claims) || !input.claims.length || input.claims.length > 200)) throw new DeliveryError('invalid_claims', 'Provide 1–200 grounded claims.', 400)
    if (source.audience === 'customer' && !authority.canPublishCustomer) throw new DeliveryError('customer_publication_requires_authority', 'Publishing customer-visible knowledge requires explicit authority.', 403)
    if (input.claims?.some(claim => claim.supersedes?.length) && !authority.canResolve) throw new DeliveryError('supersession_requires_authority', 'Resolving prior claims requires a space owner or project approver.', 403)
    const digest = memoryHash({ ...input, source: { ...source, capturedAt: '', retainUntil: undefined } }), receiptId = `wiki-source:${input.eventId}`
    if (typeof input.eventId !== 'string' || !input.eventId.trim() || input.eventId.length > 500) throw new DeliveryError('invalid_event', 'A bounded stable source event identity is required.', 400)
    const jobId = await this.deps.store.transaction(tx => {
      guard?.(tx.state)
      if (this.deps.stamp(tx.state, source.projectId, input.actorId) !== authority.revision) throw new DeliveryError('source_authority_changed', 'Source authority changed before custody.', 403)
      const priorReceipt = tx.state.inbox[receiptId]
      if (priorReceipt) {
        if (priorReceipt.digest !== digest) throw new DeliveryError('idempotency_conflict', 'The accepted source event changed.')
        return (priorReceipt.result as { jobId: string }).jobId
      }
      const memory = tx.state.memory ??= emptyMemory(), prior = Object.values(memory.sources).filter(item => item.projectId === source.projectId && item.id === source.id && item.revision !== source.revision && Date.parse(item.occurredAt) < Date.parse(source.occurredAt))
      if (input.claims) replaceProvisionalClaims(structuredClone(memory), source, input.claims, now, authority.canResolve)
      const changedIds = prior.flatMap(item => [item.id, sourceKey(item), ...Object.values(memory.claims).filter(claim => claim.sourceKey === sourceKey(item)).flatMap(claim => [claim.id, claim.subjectId])])
      // Custody precedes model calls. Provisional evidence cannot answer questions.
      const stored = memory.sources[sourceKey(source)]
      if (!stored) replaceProvisionalClaims(memory, source, sectionClaims(source).map(claim => ({ ...claim, status: 'unresolved' })), now)
      else if (memoryHash({ ...stored, capturedAt: '', retainUntil: undefined }) !== memoryHash({ ...source, capturedAt: '', retainUntil: undefined })) throw new DeliveryError('source_revision_conflict', 'A retained source revision is immutable.')
      const job = this.job(tx.state, stored ?? source, input.actorId, input.claims)
      tx.state.inbox[receiptId] = { digest, acceptedAt: now, result: { sourceKey: job.sourceKey, jobId: job.id } }
      if (changedIds.length) this.deps.changed?.(tx, source, unique(changedIds), input.actorId, `Source ${source.id} changed revision.`)
      synchronizeWiki(tx.state.wiki ??= emptyWikiGraph(), memory, source.projectId, now)
      return job.id
    })
    // HTTP model work runs in the background; deterministic local compilation stays immediate.
    if (!deferModel || !this.deps.compiler) await this.process(1, jobId)
    await this.deps.authorize(source.projectId, input.actorId, 'propose')
    const current = await this.deps.store.read(), job = current.knowledgeJobs![jobId]
    const claims = Object.values(current.memory?.claims ?? {}).filter(claim => claim.sourceKey === job.sourceKey)
    return { sourceKey: job.sourceKey, jobId, processing: job.status, claimIds: claims.map(claim => claim.id), subjectIds: unique(claims.map(claim => claim.subjectId)) }
  }

  async compileRetained(key: string, actorId: string): Promise<void> {
    const snapshot = await this.deps.store.read(), source = snapshot.memory?.sources[key]
    if (!source) throw new DeliveryError('source_expired', 'Retained source is unavailable.', 410)
    await this.deps.authorize(source.projectId, actorId, 'propose')
    const id = await this.deps.store.transaction(({ state }) => this.job(state, source, actorId).id)
    await this.process(1, id)
  }

  async process(limit = 4, onlyJobId?: string): Promise<number> {
    await this.maintain()
    let processed = 0
    for (; processed < limit;) {
      const claimed = await this.deps.store.transaction(({ state }) => {
        const now = this.deps.now()
        const next = Object.values(state.knowledgeJobs ?? {}).find(job => (!onlyJobId || job.id === onlyJobId) && this.deps.handles(state, job.projectId) && job.attempts < 6 && (job.status === 'pending' && Date.parse(job.availableAt) <= Date.parse(now) || job.status === 'processing' && Date.parse(job.leaseUntil ?? '') <= Date.parse(now)))
        if (!next) return undefined
        next.status = 'processing'; next.attempts++; next.leaseToken = randomUUID(); next.leaseUntil = new Date(Date.parse(now) + 120000).toISOString()
        return structuredClone(next)
      })
      if (!claimed) break
      processed++
      let leaseLost = false
      const heartbeat = setInterval(() => { void this.deps.store.transaction(({ state }) => {
        const job = state.knowledgeJobs?.[claimed.id]
        if (!job || job.leaseToken !== claimed.leaseToken || job.status !== 'processing' || Date.parse(job.leaseUntil ?? '') <= Date.parse(this.deps.now())) { leaseLost = true; return }
        job.leaseUntil = new Date(Date.parse(this.deps.now()) + 120000).toISOString()
      }).catch(() => { leaseLost = true }) }, 20000)
      heartbeat.unref()
      try {
        const snapshot = await this.deps.store.read(), source = snapshot.memory?.sources[claimed.sourceKey]
        if (!source || source.retainUntil && Date.parse(source.retainUntil) <= Date.parse(this.deps.now())) throw new DeliveryError('source_expired', 'Retained source is unavailable.', 410)
        const authority = await this.deps.authorize(claimed.projectId, claimed.actorId, 'propose')
        if (source.audience === 'customer' && !authority.canPublishCustomer) throw new DeliveryError('source_authority_changed', 'Publication authority was revoked.', 403)
        const compilation = await this.compiler.compile(source, snapshot.memory!, snapshot.wiki ?? emptyWikiGraph(), this.deps.now(), claimed.suppliedDrafts)
        const liveAuthority = await this.deps.authorize(claimed.projectId, claimed.actorId, 'propose')
        if (authority.revision !== liveAuthority.revision) throw new DeliveryError('source_authority_changed', 'Source authority changed during compilation.', 403)
        await this.deps.store.transaction(tx => {
          const job = tx.state.knowledgeJobs?.[claimed.id], now = this.deps.now()
          if (leaseLost || !job || job.status !== 'processing' || job.leaseToken !== claimed.leaseToken || Date.parse(job.leaseUntil ?? '') <= Date.parse(now)) throw new DeliveryError('knowledge_lease_lost', 'A stale compiler cannot publish.', 409)
          if (this.deps.stamp(tx.state, job.projectId, job.actorId) !== liveAuthority.revision) throw new DeliveryError('source_authority_changed', 'Source authority changed before publication.', 403)
          const memory = tx.state.memory!, graph = tx.state.wiki ??= emptyWikiGraph()
          if (!memory.sources[job.sourceKey] || memory.sources[job.sourceKey].retainUntil && Date.parse(memory.sources[job.sourceKey].retainUntil!) <= Date.parse(now)) throw new DeliveryError('source_expired', 'Retained evidence expired during compilation.', 410)
          if (wikiScopeDigest(memory, graph, job.projectId) !== compilation.baseDigest) throw new DeliveryError('wiki_revision_changed', 'Knowledge changed during compilation; retry against current evidence.', 409)
          replaceProvisionalClaims(memory, source, compilation.drafts, now, !!job.suppliedDrafts && liveAuthority.canResolve)
          synchronizeWiki(graph, memory, job.projectId, now, 'compiler', compilation.plans)
          job.status = 'completed'; job.completedAt = now; delete job.suppliedDrafts; delete job.leaseToken; delete job.leaseUntil; delete job.lastError
        })
      } catch (error) {
        const code = error instanceof DeliveryError ? error.code : 'wiki_compilation_unavailable'
        await this.deps.store.transaction(({ state }) => {
          const job = state.knowledgeJobs?.[claimed.id]
          if (!job || job.leaseToken !== claimed.leaseToken || job.status !== 'processing') return
          const denied = error instanceof DeliveryError && [403, 410].includes(error.status)
          job.status = denied ? 'cancelled' : job.attempts >= 6 ? 'failed' : 'pending'
          if (denied) delete job.suppliedDrafts
          job.lastError = /^[a-z0-9_]{1,80}$/.test(code) ? code : 'wiki_compilation_unavailable'
          job.availableAt = new Date(Date.parse(this.deps.now()) + Math.min(60000, 1000 * 2 ** job.attempts)).toISOString()
          delete job.leaseToken; delete job.leaseUntil
        })
      } finally { clearInterval(heartbeat) }
    }
    return processed
  }

  async retry(projectId: string, actorId: string, jobId: string, deferModel = false) {
    const authority = await this.deps.authorize(projectId, actorId, 'propose')
    await this.deps.store.transaction(({ state }) => {
      if (this.deps.stamp(state, projectId, actorId) !== authority.revision) throw new DeliveryError('source_authority_changed', 'Access changed before retrying.', 403)
      const job = state.knowledgeJobs?.[jobId]
      if (!job || job.projectId !== projectId) throw new DeliveryError('knowledge_job_not_found', 'Knowledge job not found.', 404)
      if (job.status === 'processing' && Date.parse(job.leaseUntil ?? '') > Date.parse(this.deps.now())) throw new DeliveryError('knowledge_job_running', 'This source is still compiling.', 409)
      if (!state.memory?.sources[job.sourceKey]) throw new DeliveryError('source_expired', 'The source is no longer retained.', 410)
      if (job.status === 'completed') throw new DeliveryError('knowledge_job_completed', 'This source was already compiled. Publish a new source revision to change its facts.', 409)
      job.actorId = actorId; job.status = 'pending'; job.attempts = 0; job.availableAt = this.deps.now(); delete job.lastError
    })
    if (!deferModel || !this.deps.compiler) await this.process(1, jobId)
    return { accepted: true }
  }

  async edit(projectId: string, actorId: string, input: { pageId: string; expectedRevision: number; sections?: WikiSection[]; restoreRevision?: number }) {
    const authority = await this.deps.authorize(projectId, actorId, 'control')
    return this.deps.store.transaction(({ state }) => {
      if (this.deps.stamp(state, projectId, actorId) !== authority.revision) throw new DeliveryError('source_authority_changed', 'Page authority changed.', 403)
      const now = this.deps.now(), memory = state.memory ??= emptyMemory(), graph = state.wiki ??= emptyWikiGraph()
      expireMemory(memory, now); synchronizeWiki(graph, memory, projectId, now)
      const page = editWikiPage(graph, memory, { ...input, projectId, actorId }, now)
      return { pageId: page.id, revision: page.revision }
    })
  }

  async resolve(projectId: string, actorId: string, input: { pageId: string; expectedRevision: number; keepClaimId: string; reason: string }) {
    const authority = await this.deps.authorize(projectId, actorId, 'control')
    if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 2000) throw new DeliveryError('reason_required', 'Explain the evidence review behind this resolution.', 400)
    return this.deps.store.transaction(tx => {
      if (this.deps.stamp(tx.state, projectId, actorId) !== authority.revision) throw new DeliveryError('source_authority_changed', 'Resolution authority changed.', 403)
      const now = this.deps.now(), memory = tx.state.memory ??= emptyMemory(), graph = tx.state.wiki ??= emptyWikiGraph()
      expireMemory(memory, now); synchronizeWiki(graph, memory, projectId, now)
      const page = graph.pages[input.pageId], keep = memory.claims[input.keepClaimId]
      if (!page || page.projectId !== projectId || page.revision !== input.expectedRevision) throw new DeliveryError('wiki_revision_changed', 'Reload the page before resolving evidence.', 409)
      const ids = page.sections.flatMap(section => section.claimIds)
      if (!keep || !ids.includes(keep.id) || keep.status !== 'contested') throw new DeliveryError('invalid_resolution', 'Choose a currently disputed claim on this page.', 400)
      const audience = memory.sources[keep.sourceKey].audience
      if (audience === 'customer' && !authority.canPublishCustomer) throw new DeliveryError('customer_publication_requires_authority', 'Customer-visible resolution requires publication authority.', 403)
      const others = ids.map(id => memory.claims[id]).filter(claim => claim?.status === 'contested' && memory.sources[claim.sourceKey]?.audience === audience && claimsContradict(keep, claim))
      if (!others.length) throw new DeliveryError('invalid_resolution', 'No directly conflicting claim remains.', 409)
      for (const claim of others) { claim.status = 'superseded'; claim.invalidatedAt = now; claim.reason = `Reviewed by ${actorId}: ${input.reason}`; (claim.transitions ??= []).push({ at: now, status: claim.status, reason: claim.reason }) }
      reconcileMemory(memory, now)
      this.deps.changed?.(tx, memory.sources[keep.sourceKey], others.flatMap(claim => [claim.id, claim.subjectId]), actorId, input.reason)
      synchronizeWiki(graph, memory, projectId, now, actorId)
      return { resolved: true }
    })
  }

  async view(projectId: string, actorId: string, meetingsOnly = false) {
    await this.maintain()
    const authority = await this.deps.authorize(projectId, actorId, 'read')
    return this.deps.store.transaction(({ state }) => {
      if (this.deps.stamp(state, projectId, actorId) !== authority.revision) throw new DeliveryError('source_authority_changed', 'Access changed before loading knowledge.', 403)
      const now = this.deps.now(), memory = state.memory ??= emptyMemory(), graph = state.wiki ??= emptyWikiGraph()
      expireMemory(memory, now); synchronizeWiki(graph, memory, projectId, now)
      const options: WikiReadOptions = { projectId, now, customer: authority.customer, meetingsOnly }
      const jobs = authority.customer ? [] : Object.values(state.knowledgeJobs ?? {}).filter(job => job.projectId === projectId && (!meetingsOnly || memory.sources[job.sourceKey]?.kind === 'meeting')).map(job => ({ id: job.id, sourceKey: job.sourceKey, sourceId: memory.sources[job.sourceKey]?.id, sourceRevision: memory.sources[job.sourceKey]?.revision, status: job.status, attempts: job.attempts, nextAttemptAt: job.availableAt, errorCode: job.lastError }))
      const sources = Object.entries(memory.sources).filter(([, source]) => source.projectId === projectId && (!authority.customer || source.audience === 'customer') && (!meetingsOnly || source.kind === 'meeting') && !Object.values(memory.sources).some(other => other.projectId === projectId && other.id === source.id && Date.parse(other.occurredAt) > Date.parse(source.occurredAt))).map(([key, source]) => ({ sourceKey: key, id: source.id, title: source.title, revision: source.revision, kind: source.kind, url: source.url, origin: source.origin, capturedAt: source.capturedAt, occurredAt: source.occurredAt, totalChars: source.text.length }))
      return { sources, wiki: readWikiGraph(graph, memory, options), memory: readMemory(memory, { projectId, now, customer: authority.customer }).map(item => ({ ...item, claims: item.claims.filter(claim => !meetingsOnly || memory.sources[claim.sourceKey]?.kind === 'meeting') })).filter(item => item.claims.length), knowledgeJobs: jobs }
    })
  }

  async source(projectId: string, actorId: string, input: {sourceKey: string; offset?: number; length?: number; version?: string}) {
    const offset=input.offset??0,length=input.length??6000
    if(!Number.isInteger(offset)||offset<0||!Number.isInteger(length)||length<1||length>16000)throw new DeliveryError('invalid_source_range','Choose a source range of up to 16,000 characters.',400)
    const authority=await this.deps.authorize(projectId,actorId,'read')
    return this.deps.store.transaction(({state})=>{
      if(this.deps.stamp(state,projectId,actorId)!==authority.revision)throw new DeliveryError('source_authority_changed','Access changed before expanding evidence.',403)
      const source=state.memory?.sources[input.sourceKey],now=this.deps.now()
      if(!source||source.projectId!==projectId||source.retainUntil&&Date.parse(source.retainUntil)<=Date.parse(now)||authority.customer&&source.audience!=='customer')throw new DeliveryError('source_not_found','Current authorized source evidence is unavailable.',404)
      if(Object.values(state.memory!.sources).some(other=>other.projectId===projectId&&other.id===source.id&&Date.parse(other.occurredAt)>Date.parse(source.occurredAt)))throw new DeliveryError('source_revision_changed','This source has a newer revision. Refresh the wiki.',409)
      if(input.version!==undefined&&input.version!==source.revision)throw new DeliveryError('source_revision_changed','Source revision changed. Fetch the source again.',409)
      if(offset>source.text.length)throw new DeliveryError('invalid_source_range','The source range is outside the retained text.',400)
      if(offset>0&&/[\uD800-\uDBFF]/.test(source.text[offset-1])&&/[\uDC00-\uDFFF]/.test(source.text[offset]))throw new DeliveryError('invalid_source_range','The source range must begin at a complete character.',400)
      let end=Math.min(offset+length,source.text.length)
      if(end<source.text.length&&/[\uD800-\uDBFF]/.test(source.text[end-1])&&/[\uDC00-\uDFFF]/.test(source.text[end]))end--
      if(end===offset&&end<source.text.length)end=Math.min(offset+2,source.text.length)
      return {sourceKey:input.sourceKey,id:source.id,title:source.title,kind:source.kind,url:source.url,version:source.revision,occurredAt:source.occurredAt,capturedAt:source.capturedAt,offset,end,totalChars:source.text.length,text:source.text.slice(offset,end),nextOffset:end<source.text.length?end:undefined,previousOffset:offset?Math.max(0,offset-length):undefined}
    })
  }

  /** Only the trusted connector runtime calls this after a complete snapshot or explicit denial. */
  async withdrawImported(projectId: string, connectorId: string, keepIds: Set<string>) {
    const sources=Object.values((await this.deps.store.read()).memory?.sources??{}).filter(source=>source.projectId===projectId&&source.origin?.connectorId===connectorId&&!keepIds.has(source.id))
    let count=0
    for(const source of sources) count+=await this.deps.store.transaction(tx=>{
      const current=tx.state.memory?.sources[sourceKey(source)]
      if(!current||current.origin?.connectorId!==connectorId)return 0
      this.withdraw(tx,current,`connector:${connectorId}`,'Source was removed or its provider access was revoked.')
      return 1
    })
    return count
  }

  private withdraw(tx: WorkflowTransaction, source: SourceDocument, actorId: string, reason: string) {
    const projectId=source.projectId,memory=tx.state.memory!
    const keys = new Set(Object.entries(memory.sources).filter(([, item]) => item.projectId === projectId && item.id === source.id).map(([key]) => key)), removed = Object.values(memory.claims).filter(claim => keys.has(claim.sourceKey))
    for (const key of keys) { delete memory.sources[key]; (memory.expiredSources ??= {})[key] = this.deps.now() }
    for (const claim of removed) delete memory.claims[claim.id]
    for (const [id, subject] of Object.entries(memory.subjects)) { subject.claimIds = subject.claimIds.filter(id => !!memory.claims[id]); if (!subject.claimIds.length) delete memory.subjects[id]; else subject.title = memory.claims[subject.claimIds[0]].title ?? subject.title }
    reconcileMemory(memory, this.deps.now())
    for (const job of Object.values(tx.state.knowledgeJobs ?? {})) if (keys.has(job.sourceKey)) { job.status = 'cancelled'; delete job.suppliedDrafts; delete job.leaseToken; delete job.leaseUntil }
    this.deps.changed?.(tx, source, unique([source.id, ...keys, ...removed.flatMap(claim => [claim.id, claim.subjectId])]), actorId, reason)
    synchronizeWiki(tx.state.wiki ??= emptyWikiGraph(), memory, projectId, this.deps.now(), actorId)
  }

  async retract(projectId: string, actorId: string, key: string, reason: string) {
    const authority = await this.deps.authorize(projectId, actorId, 'control')
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000) throw new DeliveryError('reason_required', 'Explain why this source is withdrawn.', 400)
    return this.deps.store.transaction(tx => {
      if (this.deps.stamp(tx.state, projectId, actorId) !== authority.revision) throw new DeliveryError('source_authority_changed', 'Source authority changed.', 403)
      const memory = tx.state.memory ??= emptyMemory(), source = memory.sources[key]
      if (!source || source.projectId !== projectId) throw new DeliveryError('source_not_found', 'Retained source not found.', 404)
      this.withdraw(tx, source, actorId, reason)
      return { withdrawn: true }
    })
  }
}
const unique = <T>(values: T[]) => [...new Set(values)]
