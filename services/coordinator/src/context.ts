import { DeliveryError, canonicalJson, emptyMemory, readMemory, type EvidenceReference, type ProjectBinding } from '@nester/delivery'
import type { WorkflowState } from '@nester/workflow-store'
import { connectionId } from './connections.js'

export interface ProjectContextEvidence extends EvidenceReference {
  projectId: string
  text: string
  kind: 'knowledge' | 'scope' | 'outcome'
  status: 'current' | 'historical'
  truncated?: boolean
  occurredAt?: string
}
export interface ProjectContext { entries: ProjectContextEvidence[]; omittedCount: number; externalStatus: 'available' | 'unconfigured' }
export interface ProjectContextProvider { getContext(project: ProjectBinding): Promise<ProjectContext> }
export interface ContextBudget { maxBytes?: number; maxEntries?: number; maxEntryBytes?: number }
function isRecord(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
function excerpt(text: string, maxBytes: number): string {
  let bytes = 0; let end = 0
  for (const character of text) { const size = Buffer.byteLength(character); if (bytes + size > maxBytes) break; bytes += size; end += character.length }
  return text.slice(0, end)
}
/** Excerpts are explicitly marked; omitted context cannot imply that no other facts exist. */
export function boundProjectContext(projectId: string, input: ProjectContextEvidence[], budget: ContextBudget = {}, omittedCount = 0, externalStatus: ProjectContext['externalStatus'] = 'available'): ProjectContext {
  const maxBytes = budget.maxBytes ?? 32 * 1024; const maxEntries = budget.maxEntries ?? 24; const maxEntryBytes = budget.maxEntryBytes ?? 6 * 1024
  if (![maxBytes, maxEntries, maxEntryBytes].every(Number.isInteger) || maxBytes < 1024 || maxBytes > 128 * 1024 || maxEntries < 1 || maxEntries > 100 || maxEntryBytes < 256 || maxEntryBytes > 16 * 1024) throw new Error('invalid context budget')
  if (!Number.isSafeInteger(omittedCount) || omittedCount < 0) throw new Error('invalid omitted context count')
  const output: ProjectContext = { entries: [], omittedCount, externalStatus }; const seen = new Set<string>()
  const maximumOmittedCount = omittedCount + input.length
  const serializedSize = (entries: ProjectContextEvidence[]) => Buffer.byteLength(canonicalJson({ entries, omittedCount: maximumOmittedCount, externalStatus }))
  for (const entry of input) {
    if (entry.projectId !== projectId || [entry.id, entry.source, entry.revision].some((value) => typeof value !== 'string' || !value.trim() || value.length > 500) || typeof entry.text !== 'string' || !entry.text.trim() || seen.has(entry.id)) { output.omittedCount++; continue }
    if (output.entries.length >= maxEntries) { output.omittedCount++; continue }
    let candidate: ProjectContextEvidence = { id: entry.id, source: entry.source, revision: entry.revision, ...(typeof entry.url === 'string' && entry.url.length <= 2000 ? { url: entry.url } : {}), ...(typeof entry.occurredAt === 'string' && entry.occurredAt.length <= 100 ? { occurredAt: entry.occurredAt } : {}), projectId, text: excerpt(entry.text, maxEntryBytes), kind: entry.kind, status: entry.status, ...(entry.truncated || Buffer.byteLength(entry.text) > maxEntryBytes ? { truncated: true } : {}) }
    while (serializedSize([...output.entries, candidate]) > maxBytes && Buffer.byteLength(candidate.text) > 256) candidate = { ...candidate, text: excerpt(candidate.text, Math.max(256, Buffer.byteLength(candidate.text) - 256)), truncated: true }
    if (serializedSize([...output.entries, candidate]) > maxBytes) { output.omittedCount++; continue }
    seen.add(entry.id); output.entries.push(candidate)
  }
  return output
}

export class HttpProjectContextProvider implements ProjectContextProvider {
  private readonly endpoint: string
  constructor(private readonly config: { baseUrl: string; secret: string; timeoutMs?: number; maxResponseBytes?: number; budget?: ContextBudget }, private readonly fetchClient: typeof fetch = fetch) {
    const url = new URL(config.baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || config.secret.length < 16) throw new Error('invalid project context authority configuration')
    if (config.timeoutMs !== undefined && (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 30_000)) throw new Error('invalid project context timeout')
    if (config.maxResponseBytes !== undefined && (!Number.isInteger(config.maxResponseBytes) || config.maxResponseBytes < 1024 || config.maxResponseBytes > 8 * 1024 * 1024)) throw new Error('invalid project context response bound')
    boundProjectContext('validation', [], config.budget)
    this.endpoint = `${config.baseUrl.replace(/\/+$/, '')}/v1/project-records`
  }
  async getContext(project: ProjectBinding): Promise<ProjectContext> {
    if (connectionId(project)) return { entries: [], omittedCount: 0, externalStatus: 'unconfigured' }
    const response = await this.fetchClient(this.endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(this.config.timeoutMs ?? 15_000), headers: { authorization: `Bearer ${this.config.secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: project.board.projectId }) })
    if (!response.ok || !response.body) throw new DeliveryError('project_context_unavailable', `project context authority returned HTTP ${response.status}`, 503)
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0
    try {
      for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > (this.config.maxResponseBytes ?? 2 * 1024 * 1024)) throw new DeliveryError('project_context_too_large', 'project context authority response exceeds the configured bound', 503); chunks.push(part.value) }
    } catch (error) { await reader.cancel(); throw error }
    let body: unknown
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new DeliveryError('project_context_invalid', 'project context authority returned invalid JSON', 503) }
    if (!isRecord(body) || !Array.isArray(body.records)) throw new DeliveryError('project_context_invalid', 'project context authority returned no record collection', 503)
    const records = body.records.filter(isRecord).sort((left, right) => {
      const timestamp = (record: Record<string, unknown>) => isRecord(record.facets) && typeof record.facets.occurredAt === 'string' ? Date.parse(record.facets.occurredAt) || 0 : 0
      return timestamp(right) - timestamp(left)
    })
    const entries: ProjectContextEvidence[] = []; let omitted = body.records.length - records.length
    for (const record of records) {
      if (record.projectId !== project.board.projectId || !Array.isArray(record.allowedPrincipals) || !record.allowedPrincipals.includes(`project:${project.board.projectId}`) || typeof record.id !== 'string' || !Array.isArray(record.evidence)) { omitted++; continue }
      const provenance = isRecord(record.provenance) ? record.provenance : undefined
      if (provenance?.workspaceId !== undefined && provenance.workspaceId !== project.board.workspaceId) { omitted++; continue }
      const evidence = record.evidence.filter(isRecord).filter((item) => item.hulyProjectId === project.board.projectId && typeof item.quote === 'string' && item.quote && typeof item.hulyRevision === 'string' && item.hulyRevision && typeof item.sourceId === 'string')
      if (!evidence.length) { omitted++; continue }
      const revision = typeof provenance?.revision === 'string' ? provenance.revision : evidence[0].hulyRevision as string
      const first = evidence.find((item) => item.hulyRevision === revision)
      if (!first) { omitted++; continue }
      const coherentEvidence = evidence.filter((item) => item.hulyRevision === revision && item.sourceId === first.sourceId)
      const occurredAt = isRecord(record.facets) && typeof record.facets.occurredAt === 'string' ? record.facets.occurredAt : typeof first.occurredAt === 'string' ? first.occurredAt : undefined
      entries.push({ id: record.id, projectId: project.id, source: first.sourceId as string, revision, ...(typeof first.url === 'string' ? { url: first.url } : {}), ...(occurredAt ? { occurredAt } : {}), ...(coherentEvidence.length < record.evidence.length ? { truncated: true } : {}), text: coherentEvidence.map((item) => item.quote).join('\n'), kind: 'knowledge', status: record.kind === 'meeting' || isRecord(provenance?.meeting) ? 'historical' : 'current' })
    }
    return boundProjectContext(project.id, entries, this.config.budget, omitted)
  }
}

export function workflowProjectContext(project: ProjectBinding, state: WorkflowState): ProjectContextEvidence[] {
  const memory: ProjectContextEvidence[] = readMemory(state.memory ?? emptyMemory(),{projectId:project.id,now:new Date().toISOString()}).flatMap(({subject,claims})=>claims.map(claim=>({id:claim.id,projectId:project.id,source:claim.span.sourceId,revision:claim.span.revision,text:canonicalJson({subject:subject.title,status:claim.status,statement:claim.statement,sourceSpan:claim.span}),kind:'knowledge' as const,status:'current' as const})))
  const practices: ProjectContextEvidence[] = Object.values(state.lifecycle?.improvements ?? {}).filter(item=>item.projectId===project.id&&item.state==='adopted'&&!Object.values(state.lifecycle?.improvements??{}).some(other=>other.previousId===item.id&&other.state==='adopted')).map(item=>({id:item.id,projectId:project.id,source:'reviewed_project_practice',revision:item.approvedAt!,text:canonicalJson({proposal:item.proposal,evaluation:item.evaluation,approvedBy:item.approvedBy,sources:item.sources}),kind:'knowledge' as const,status:'current' as const}))
  const scopes: ProjectContextEvidence[] = Object.values(state.features).filter((feature) => feature.projectId === project.id && !['accepted', 'released', 'cancelled'].includes(feature.state)).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).map((feature) => ({
    id: `scope:${feature.id}:${feature.currentScopeHash}`, projectId: project.id, source: 'current_delivery_scope', revision: feature.currentScopeHash, text: canonicalJson({ featureId: feature.id, boardTaskId: feature.boardTaskId, state: feature.state, scope: feature.scopes.find((item) => item.hash === feature.currentScopeHash)?.scope }), kind: 'scope', status: 'current'
  }))
  const outcomes: ProjectContextEvidence[] = Object.values(state.outcomes ?? {}).filter((outcome) => outcome.projectId === project.id && ['accepted', 'released'].includes(outcome.kind)).sort((left, right) => right.occurredAt.localeCompare(left.occurredAt)).map((outcome) => {
    const feature = state.features[outcome.featureId]
    const current = feature?.currentScopeHash === outcome.scopeHash && (outcome.kind === 'accepted' ? feature.acceptances.some((item) => item.scopeHash === outcome.scopeHash && !item.invalidatedAt && item.codeRevision === outcome.codeRevision) : feature.releases.some((item) => item.scopeHash === outcome.scopeHash && !item.invalidatedAt && item.codeRevision === outcome.codeRevision))
    return { id: outcome.id, projectId: project.id, source: 'delivery_outcome_observation', revision: `${outcome.scopeHash}:${outcome.codeRevision ?? ''}`, text: canonicalJson({ kind: outcome.kind, featureId: outcome.featureId, codeRevision: outcome.codeRevision, actorId: outcome.actorId, occurredAt: outcome.occurredAt, details: outcome.details, sources: outcome.sources, status: current ? 'current' : 'historical' }), kind: 'outcome', status: current ? 'current' : 'historical' }
  })
  const company:ProjectContextEvidence[]=Object.values(state.lifecycle?.companyPractices??{}).filter(item=>item.state==='active').map(item=>({id:item.id,projectId:project.id,source:'reviewed_company_practice',revision:item.revision,text:canonicalJson({guidance:item.guidance,title:item.title,publishedBy:item.publishedBy}),kind:'knowledge',status:'current'}))
  const output: ProjectContextEvidence[] = [...memory,...practices,...company]
  for (let index = 0; index < Math.max(scopes.length, outcomes.length); index++) { if (scopes[index]) output.push(scopes[index]); if (outcomes[index]) output.push(outcomes[index]) }
  return output
}
