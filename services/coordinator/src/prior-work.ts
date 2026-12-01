import {
  DeliveryError, emptyMemory, readMemory, requiredText,
  type FeatureRecord, type FeatureScope, type MemoryClaim, type MemoryState, type ProjectBinding, type ScopeRevision
} from '@nester/delivery'
import type { WorkflowState, WorkflowStore } from '@nester/workflow-store'
import type { ProjectLifecycle } from './lifecycle.js'
import type { KnowledgeSpaces } from './spaces.js'
import type { MemoryCompiler } from './memory-compiler.js'

/*
 * Cross-project prior-work search and decision history.
 *
 * Ranking is a deterministic lexical floor: it decides which retained evidence
 * to show, never who may see it. Every project is authorized independently by
 * its own membership rules, and authorization is checked again after ranking so
 * that a revocation during the search removes that project's evidence.
 */

const STOP = new Set(['nesterai', 'what', 'when', 'where', 'which', 'should', 'please', 'does', 'have', 'with', 'this', 'that', 'could',
  'tell', 'about', 'before', 'reuse', 'reused', 'handle', 'handled', 'solve', 'solved', 'there', 'their', 'them', 'they', 'from', 'into', 'were',
  'been', 'would', 'also', 'some', 'again', 'anything', 'something', 'done', 'built', 'project', 'projects', 'work', 'similar', 'same', 'like',
  'the', 'and', 'for', 'are', 'can', 'did', 'how', 'why', 'who', 'our', 'you', 'any', 'was', 'not', 'but', 'its'])
const RATIONALE = /\b(because|since|so that|in order to|to avoid|to prevent|due to|as a result|the reason|which is why|otherwise)\b/i
const MAX_PROJECTS = 200, MAX_WORK = 5, MAX_DECISIONS = 5, MAX_LINKED = 5, MAX_GUIDANCE = 3

/** Lowercase terms truncated to a six-character stem, so "invoices" and "invoice" match. */
export function searchTerms(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []
  return [...new Set(words.filter(word => !STOP.has(word)).map(word => word.length > 6 ? word.slice(0, 6) : word.replace(/s$/, '')).filter(word => word.length >= 3))]
}
function score(terms: string[], text: string): number {
  const own = new Set(searchTerms(text))
  return terms.filter(term => own.has(term)).length
}

export interface SourceCitation { kind: 'source'; projectId: string; sourceKey: string; sourceId: string; title: string; revision: string; start: number; end: number; quote: string }
export interface ScopeCitation { kind: 'scope'; featureId: string; scopeHash: string; scopeRevision: number; recordedAt: string }
export interface CitedDecision { claimId: string; subject: string; statement: string; status: MemoryClaim['status']; rationale: boolean; recordedAt: string; citation: SourceCitation; disagreesWith?: Array<{ claimId: string; statement: string; citation: SourceCitation }> }
type Readable = { id: string; name: string; kind: 'project' | 'knowledge_base' }

const cite = (memory: MemoryState, claim: MemoryClaim): SourceCitation => ({ kind: 'source', projectId: claim.projectId, sourceKey: claim.sourceKey, sourceId: claim.span.sourceId, title: own(memory.sources, claim.sourceKey)?.title ?? claim.span.sourceId, revision: claim.span.revision, start: claim.span.start, end: claim.span.end, quote: claim.span.quote })
const currentScope = (work: FeatureRecord): ScopeRevision => work.scopes.find(item => item.hash === work.currentScopeHash)!
const own = <T>(records: Record<string, T> | undefined, id: string): T | undefined => records && Object.hasOwn(records, id) ? records[id] : undefined
function denied(error: unknown): boolean { return error instanceof DeliveryError && (error.status === 403 || error.status === 404) }
function scopeText(scope: FeatureScope): string {
  return [scope.title, scope.description, ...scope.acceptanceCriteria, ...(scope.constraints ?? []), ...(scope.artifacts ?? []).map(item => `${item.title} ${item.content}`)].join(' ')
}
function decision(memory: MemoryState, claim: MemoryClaim): CitedDecision {
  // A disputed statement carries the opposing statements from the same subject, so both sides are shown together.
  const opposing = claim.status !== 'contested' ? [] : (own(memory.subjects, claim.subjectId)?.claimIds ?? []).map(id => own(memory.claims, id)).filter((other): other is MemoryClaim =>
    !!other && other.id !== claim.id && other.status === 'contested' && !!own(memory.sources, other.sourceKey)).slice(0, 3)
  return { claimId: claim.id, subject: own(memory.subjects, claim.subjectId)?.title ?? claim.title ?? claim.subjectId, statement: claim.statement, status: claim.status, rationale: RATIONALE.test(claim.span.quote), recordedAt: claim.recordedAt, citation: cite(memory, claim),
    ...(opposing.length ? { disagreesWith: opposing.map(other => ({ claimId: other.id, statement: other.statement, citation: cite(memory, other) })) } : {}) }
}
/** The run that delivered the accepted revision, so its exact committed diff can be opened. */
function deliveringRun(state: WorkflowState, work: FeatureRecord, codeRevision: string) {
  const result = [...work.results].reverse().find(item => item.codeRevision === codeRevision && work.assignmentIds.includes(item.assignmentId))
  const assignment = result ? own(state.assignments, result.assignmentId) : undefined
  return result && assignment ? { assignmentId: result.assignmentId, implementerId: result.implementerId, baseRevision: assignment.scope.repositoryRevision, completedAt: result.completedAt } : undefined
}
function approvalsFor(state: WorkflowState, work: FeatureRecord) {
  const revisionOf = new Map(work.scopes.map(item => [item.hash, item.revision]))
  const rows = [
    ...Object.values(state.lifecycle?.gateApprovals ?? {}).filter(item => item.featureId === work.id).map(item => ({ id: item.id, kind: 'gate' as const, gate: item.gate as string | undefined, actorId: item.actorId, scopeHash: item.scopeHash, at: item.approvedAt, invalidatedAt: item.invalidatedAt })),
    ...work.approvals.map(item => ({ id: item.id, kind: 'execution' as const, gate: undefined, actorId: item.actorId, scopeHash: item.scopeHash, at: item.approvedAt, invalidatedAt: item.invalidatedAt })),
    ...(work.startAuthorization ? [{ id: `start:${work.id}:${work.startAuthorization.scopeHash}`, kind: 'start' as const, gate: undefined, actorId: work.startAuthorization.actorId, scopeHash: work.startAuthorization.scopeHash, at: undefined, invalidatedAt: undefined }] : [])
  ]
  return rows.map(row => ({ ...row, scopeRevision: revisionOf.get(row.scopeHash) ?? null, current: !row.invalidatedAt && row.scopeHash === work.currentScopeHash })).sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))
}

export class PriorWork {
  constructor(private readonly dependencies: { store: WorkflowStore; lifecycle: ProjectLifecycle; spaces?: KnowledgeSpaces; compiler?: MemoryCompiler; now: () => string }) {}

  /** Authorizes each requested project by its own membership rules. Customer audiences are excluded: this is internal evidence. */
  private async readable(actorId: string, ids: string[], development: boolean) {
    const state = await this.dependencies.store.read(), allowed: Readable[] = [], unavailable: string[] = []
    for (const id of ids) {
      try {
        const space = own(state.spaces, id)
        if (space && this.dependencies.spaces) { await this.dependencies.spaces.knowledge.check(id, actorId, 'read'); allowed.push({ id, name: space.name, kind: 'knowledge_base' }); continue }
        const project = own(state.projects, id)
        if (!project || !development) continue
        const authority = await this.dependencies.lifecycle.knowledge.check(id, actorId, 'read')
        if (!authority.customer) allowed.push({ id, name: project.name, kind: 'project' })
      } catch (error) {
        if (!denied(error)) unavailable.push(id)
      }
    }
    return { allowed, unavailable }
  }

  /**
   * Lets the configured model choose which already-authorized evidence answers the question, so
   * paraphrases such as "billing" and "invoice" match. Selections must read back exactly; any
   * failure leaves the deterministic word match as the result.
   */
  private async select(question: string, candidates: Array<{ project: Readable; claims: MemoryClaim[]; features: Array<{ item: FeatureRecord; scope: FeatureScope }> }>, practices: Array<{ id: string; title: string; guidance: string }>): Promise<Map<string, number>> {
    if (!this.dependencies.compiler) return new Map()
    const entry = (id: string, projectId: string, title: string, statement: string) => ({ subject: { id, projectId, key: id, title, claimIds: [id] }, claims: [{ id, subjectId: id, projectId, statement, status: 'current' } as MemoryClaim] })
    const memory = (await this.dependencies.store.read()).memory ?? emptyMemory()
    const observations = [
      ...candidates.flatMap(({ project, claims }) => claims.filter(claim => claim.status === 'current').map(claim => entry(claim.id, project.id, `${project.name}: ${own(memory.subjects, claim.subjectId)?.title ?? 'decision'}`, claim.statement))),
      ...candidates.flatMap(({ project, features }) => features.map(({ item, scope }) => entry(`feature:${item.id}`, project.id, `${project.name}: accepted work`, `${scope.title}. ${scope.description}`))),
      ...practices.map(item => entry(`practice:${item.id}`, 'company', 'Company lesson', `${item.title}. ${item.guidance}`))
    ]
    if (!observations.length) return new Map()
    try { return new Map((await this.dependencies.compiler.select(question, observations)).map((id, index) => [id, index])) }
    catch { return new Map() }
  }

  async find(input: { actorId: string; question: string; projectIds: string[] }, options: { development: boolean }) {
    requiredText(input.actorId, 'actorId', 300); requiredText(input.question, 'question', 4000)
    if (!Array.isArray(input.projectIds) || input.projectIds.length > MAX_PROJECTS || input.projectIds.some(id => typeof id !== 'string' || !id || id.length > 200))
      throw new DeliveryError('invalid_projects', 'projectIds must be a bounded list of project identities', 400)
    const terms = searchTerms(input.question)
    if (!terms.length) return { status: 'needs_detail' as const, message: 'Describe the problem or decision to look for, for example “duplicate invoice files from the import provider”.', matches: [], guidance: [], searched: { projects: 0, knowledgeBases: 0 }, unavailable: [] }
    const first = await this.readable(input.actorId, [...new Set(input.projectIds)], options.development)
    const state = await this.dependencies.store.read(), memory = state.memory ?? emptyMemory(), now = this.dependencies.now()
    const threshold = Math.min(2, terms.length)
    const acceptedWork = (project: Readable, item: FeatureRecord, linked: MemoryClaim[]) => {
      const scope = currentScope(item), acceptance = item.acceptances.filter(record => !record.invalidatedAt && record.scopeHash === item.currentScopeHash).at(-1)!
      const run = deliveringRun(state, item, acceptance.codeRevision), approvals = approvalsFor(state, item).filter(row => row.current)
      const gaps = [
        ...(!approvals.length ? ['No approval is recorded for the requirements that were accepted.'] : []),
        ...(!run ? ['No recorded run delivered the accepted revision, so its code change cannot be opened here.'] : []),
        ...(!linked.length ? ['No stored source explains why this was built.'] : [])
      ]
      return { kind: 'accepted_work' as const, projectId: project.id, projectName: project.name, featureId: item.id, title: scope.scope.title, state: item.state, scopeHash: item.currentScopeHash, scopeRevision: scope.revision,
        acceptedAt: acceptance.acceptedAt, acceptedBy: acceptance.actorId, implementation: { codeRevision: acceptance.codeRevision, ...(run ?? {}) },
        decisions: linked.map(claim => decision(memory, claim)).slice(0, MAX_LINKED), gaps }
    }
    // Collect every candidate this member may read before deciding relevance.
    const candidates = first.allowed.map(project => {
      const claims = readMemory(memory, { projectId: project.id, now }).flatMap(item => item.claims).filter(claim => claim.status === 'current' || claim.status === 'contested')
      const features = project.kind !== 'project' ? [] : Object.values(state.features).filter(item => item.projectId === project.id && (item.state === 'accepted' || item.state === 'released') && item.acceptances.some(record => !record.invalidatedAt && record.scopeHash === item.currentScopeHash))
        .map(item => { const scope = currentScope(item).scope, sourceIds = new Set(scope.sources.map(source => source.id)); return { item, scope, linked: claims.filter(claim => sourceIds.has(claim.span.sourceId)) } })
      return { project, claims, features }
    })
    const internal = first.allowed.filter(project => project.kind === 'project').map(project => project.id)
    const practices = !internal.length ? [] : Object.values(state.lifecycle?.companyPractices ?? {}).filter(item => item.state === 'active')
    const chosen = await this.select(input.question, candidates, practices)

    const collect = (minimum: number) => {
      const work: Array<ReturnType<typeof acceptedWork> & { score: number; rank: number }> = []
      const decisions: Array<CitedDecision & { kind: 'decision'; projectId: string; projectName: string; projectKind: Readable['kind']; score: number; rank: number }> = []
      for (const { project, claims, features } of candidates) {
        const linkedIds = new Set<string>()
        for (const { item, scope, linked } of features) {
          const value = score(terms, `${scopeText(scope)} ${linked.map(claim => claim.statement).join(' ')}`)
          // The model lists the most relevant evidence first; work ranks by its earliest pick, direct or through one of its decisions.
          const picks = [chosen.get(`feature:${item.id}`), ...linked.map(claim => chosen.get(claim.id))].filter((index): index is number => index !== undefined), selected = picks.length > 0
          if (value < minimum && !selected) continue
          const ordered = [...linked].sort((a, b) => (chosen.get(a.id) ?? 99) - (chosen.get(b.id) ?? 99) || score(terms, b.statement) - score(terms, a.statement) || a.id.localeCompare(b.id))
          for (const claim of linked) linkedIds.add(claim.id)
          // Without a model pick: coverage, then a title match above work that only mentions the terms.
          work.push({ ...acceptedWork(project, item, ordered), score: value, rank: (selected ? 1000 - Math.min(...picks) * 100 : 0) + value * 3 + score(terms, scope.title) + (linked.some(claim => RATIONALE.test(claim.span.quote)) ? 1 : 0) })
        }
        for (const claim of claims) {
          if (linkedIds.has(claim.id)) continue
          const value = score(terms, `${own(memory.subjects, claim.subjectId)?.title ?? ''} ${claim.statement}`), pick = chosen.get(claim.id), selected = pick !== undefined
          if (value >= minimum || selected) decisions.push({ kind: 'decision', projectId: project.id, projectName: project.name, projectKind: project.kind, ...decision(memory, claim), score: value, rank: (selected ? 1000 - pick! * 100 : 0) + value })
        }
      }
      const guidance = practices.map(item => ({ item, score: score(terms, `${item.title} ${item.guidance}`) + (chosen.has(`practice:${item.id}`) ? 1000 - chosen.get(`practice:${item.id}`)! * 100 : 0), origin: own(state.lifecycle?.practiceProvenance, item.id) }))
        .filter(row => row.score >= minimum).sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id)).slice(0, MAX_GUIDANCE)
      return { work, decisions, guidance }
    }
    // Nothing matching the whole question is not proof that nothing is related: retry with partial word
    // matches, which the reply presents as possibly related rather than as an answer.
    let found = collect(threshold), partial = false
    if (!chosen.size && threshold > 1 && !found.work.length && !found.decisions.length && !found.guidance.length) { found = collect(1); partial = true }
    const { work, decisions, guidance } = found

    // Membership can change while evidence is ranked. Drop anything whose project is no longer readable.
    const second = await this.readable(input.actorId, first.allowed.map(project => project.id), options.development)
    const still = new Set(second.allowed.map(project => project.id)), names = new Map(second.allowed.map(project => [project.id, project.name]))
    const stillInternal = second.allowed.some(project => project.kind === 'project')
    const matches = [
      ...work.filter(row => still.has(row.projectId)).sort((a, b) => b.rank - a.rank || b.acceptedAt.localeCompare(a.acceptedAt)).slice(0, MAX_WORK).map(({ rank, ...row }) => row),
      ...decisions.filter(row => still.has(row.projectId)).sort((a, b) => b.rank - a.rank || a.claimId.localeCompare(b.claimId)).slice(0, MAX_DECISIONS).map(({ rank, ...row }) => row)
    ]
    return {
      status: matches.length || (stillInternal && guidance.length) ? 'found' as const : 'none' as const,
      matches,
      // Company guidance is published to every internal member. Its originating project is shown only to its current readers.
      guidance: !stillInternal ? [] : guidance.map(({ item, origin }) => ({ id: item.id, title: item.title, guidance: item.guidance, revision: item.revision, publishedAt: item.publishedAt,
        ...(origin && still.has(origin.projectId) ? { origin: { projectId: origin.projectId, projectName: names.get(origin.projectId), improvementId: origin.improvementId } } : {}) })),
      matchedBy: chosen.size ? 'meaning' as const : partial ? 'partial' as const : 'words' as const,
      searched: { projects: second.allowed.filter(project => project.kind === 'project').length, knowledgeBases: second.allowed.filter(project => project.kind === 'knowledge_base').length },
      unavailable: [...new Set([...first.unavailable, ...second.unavailable])]
    }
  }

  /** What was built, why, how it changed and what was delivered, each statement tied to retained evidence. */
  async history(featureId: string, actorId: string) {
    requiredText(featureId, 'featureId', 300); requiredText(actorId, 'actorId', 300)
    const before = own((await this.dependencies.store.read()).features, featureId)
    if (!before) throw new DeliveryError('feature_not_found', 'Task is unavailable', 404)
    const authority = await this.dependencies.lifecycle.knowledge.check(before.projectId, actorId, 'read')
    if (authority.customer) throw new DeliveryError('not_authorized', 'Decision history is internal project evidence.', 403)
    const state = await this.dependencies.store.read(), work = own(state.features, featureId)!, project = own(state.projects, work.projectId) as ProjectBinding
    const memory = state.memory ?? emptyMemory(), now = this.dependencies.now()
    const scopes = [...work.scopes].sort((a, b) => a.revision - b.revision), original = scopes[0]
    const scopeCitation = (item: ScopeRevision): ScopeCitation => ({ kind: 'scope', featureId: work.id, scopeHash: item.hash, scopeRevision: item.revision, recordedAt: item.createdAt })
    const references = new Map<string, { id: string; source: string; revision?: string; url?: string }>()
    for (const item of scopes) for (const source of item.scope.sources) references.set(source.id, source)
    const retained = Object.entries(memory.sources).filter(([, source]) => source.projectId === work.projectId && references.has(source.id) && (!source.retainUntil || Date.parse(source.retainUntil) > Date.parse(now)))
    const sources = [...references.values()].map(reference => {
      const versions = retained.filter(([, source]) => source.id === reference.id).sort(([, a], [, b]) => a.occurredAt.localeCompare(b.occurredAt))
      const exact = versions.find(([, source]) => source.revision === reference.revision) ?? versions.at(-1)
      return { id: reference.id, kind: reference.source, revision: reference.revision ?? null, title: exact?.[1].title ?? null, sourceKey: exact?.[0] ?? null, retained: !!exact }
    })
    // History includes superseded statements so later changes stay visible.
    const all = readMemory(memory, { projectId: work.projectId, now, includeHistory: true }).flatMap(item => item.claims)
    const linked = all.filter(claim => references.has(claim.span.sourceId)).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id))
    const decisions = linked.map(claim => decision(memory, claim))
    const contestedSubjects = [...new Set(linked.filter(claim => claim.status === 'contested').map(claim => claim.subjectId))]
    const disagreements = contestedSubjects.map(subjectId => ({ subject: own(memory.subjects, subjectId)?.title ?? subjectId,
      claims: all.filter(claim => claim.subjectId === subjectId && claim.status === 'contested').map(claim => decision(memory, claim)) }))
    const rationale = decisions.filter(item => item.rationale && item.status !== 'superseded' && item.status !== 'stale')
    const changes = scopes.slice(1).map((item, index) => {
      const prior = scopes[index].scope, next = item.scope
      const fields = (['title', 'description', 'acceptanceCriteria', 'constraints', 'sources', 'artifacts', 'dependencies'] as const).filter(field => JSON.stringify(prior[field] ?? null) !== JSON.stringify(next[field] ?? null))
      return { title: next.title, changed: fields, citation: scopeCitation(item) }
    })
    const approvals = approvalsFor(state, work)
    const results = work.results.filter(item => work.assignmentIds.includes(item.assignmentId)).map(item => ({ assignmentId: item.assignmentId, codeRevision: item.codeRevision, implementerId: item.implementerId, completedAt: item.completedAt ?? null,
      checks: item.checks.map(check => ({ name: check.name, passed: check.passed })), limitations: item.limitations, baseRevision: own(state.assignments, item.assignmentId)?.scope.repositoryRevision ?? null }))
    const acceptances = work.acceptances.map(item => {
      const result = [...results].reverse().find(row => row.codeRevision === item.codeRevision)
      return { actorId: item.actorId, codeRevision: item.codeRevision, scopeHash: item.scopeHash, scopeRevision: work.scopes.find(scope => scope.hash === item.scopeHash)?.revision ?? null, acceptedAt: item.acceptedAt,
        criteria: item.criteria, summary: item.summary, delegatedBy: item.delegatedBy, current: !item.invalidatedAt && item.scopeHash === work.currentScopeHash,
        // An implementation cannot accept itself; record which acceptances were made by someone else.
        independent: !!result && result.implementerId !== item.actorId, assignmentId: result?.assignmentId ?? null }
    })
    const releases = work.releases.map(item => ({ actorId: item.actorId, codeRevision: item.codeRevision, scopeHash: item.scopeHash, releasedAt: item.releasedAt, deploymentUrl: item.deploymentUrl, current: !item.invalidatedAt && item.scopeHash === work.currentScopeHash }))
    const current = acceptances.filter(item => item.current).at(-1)
    const gaps = [
      ...sources.filter(item => !item.retained).map(item => `The requirements cite “${item.id}”, but that source is not stored, so it cannot be checked.`),
      ...(!linked.length ? ['No stored source passage is linked to this work.'] : []),
      ...(!current ? ['The current requirements have not been accepted.'] : []),
      ...(current && !approvals.some(item => item.current) ? ['Nobody approved the final requirements before they were accepted. The recorded approval covers an earlier version.'] : []),
      ...(current && !current.assignmentId ? ['The accepted code was not delivered by a recorded run.'] : []),
      ...(current?.assignmentId && !current.independent ? ['The accepted code was accepted by the same agent or person who built it.'] : []),
      ...[...approvals, ...acceptances].some(item => !item.current) ? ['Some approvals or acceptances apply to an earlier version of the requirements.'] : []
    ]
    const scope = currentScope(work).scope
    const result = {
      projectId: work.projectId, projectName: project.name, featureId: work.id, title: scope.title, state: work.state, currentScopeHash: work.currentScopeHash,
      problem: { title: original.scope.title, statement: original.scope.description, citation: scopeCitation(original) },
      criteria: scope.acceptanceCriteria, sources, decisions,
      rationale: rationale.length ? { status: 'cited' as const, claimIds: rationale.map(item => item.claimId) }
        : { status: 'missing' as const, claimIds: [] as string[], message: 'The retained evidence records what was decided, but no cited passage explains why.' },
      disagreements,
      proposals: (scope.artifacts ?? []).map(item => ({ id: item.id, kind: item.kind, title: item.title, content: item.content, revision: item.revision, authorId: item.authorId, proposal: true as const })),
      changes, approvals, delivery: { results, acceptances, releases }, gaps
    }
    // Recheck before returning retained evidence.
    await this.dependencies.lifecycle.knowledge.check(work.projectId, actorId, 'read')
    return result
  }
}
