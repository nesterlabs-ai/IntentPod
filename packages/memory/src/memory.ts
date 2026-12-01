import { createHash } from 'node:crypto'
import { canonicalJson, DeliveryError, requiredText } from './primitives.js'

export type SourceKind = 'meeting' | 'document' | 'pull_request' | 'incident' | 'feedback' | 'analytics' | 'code' | 'verification' | 'operation'
export type ClaimStatus = 'current' | 'historical' | 'proposed' | 'contested' | 'superseded' | 'stale' | 'unresolved'
export interface SourceDocument {
  id: string; projectId: string; revision: string; kind: SourceKind; title: string; text: string
  owner: string; capturedAt: string; occurredAt: string; url?: string
  audience: 'project' | 'customer'; retainUntil?: string
  origin?: { connectorId: string; provider: string }
}
export interface SourceSpan { sourceId: string; revision: string; start: number; end: number; quote: string }
export interface ClaimDraft { subject: string; title: string; span: SourceSpan; status?: 'current' | 'historical' | 'proposed' | 'unresolved'; supersedes?: string[]; aliases?: string[]; facet?: string; context?: string; value?: string; contradicts?: string[] }
export interface MemoryClaim { id: string; subjectId: string; projectId: string; statement: string; title?:string; span: SourceSpan; sourceKey: string; status: ClaimStatus; observedStatus: ClaimDraft['status']; recordedAt: string; supersedes: string[]; aliases?: string[]; facet?: string; context?: string; value?: string; contradicts?: string[]; invalidatedAt?: string; reason?: string; transitions?:Array<{at:string;status:ClaimStatus;reason:string}> }
export interface MemorySubject { id: string; projectId: string; key: string; title: string; claimIds: string[] }
export interface MemoryState { sources: Record<string, SourceDocument>; subjects: Record<string, MemorySubject>; claims: Record<string, MemoryClaim>; expiredSources?: Record<string, string> }
export interface MemoryObservation { subject: MemorySubject; claims: MemoryClaim[] }
export const emptyMemory = (): MemoryState => ({ sources: {}, subjects: {}, claims: {} })
export const memoryHash = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex')
export const sourceKey = (source: Pick<SourceDocument, 'projectId' | 'id' | 'revision'>): string => memoryHash([source.projectId, source.id, source.revision])

/** Different details about one subject are not necessarily contradictory. */
export function claimsContradict(left: MemoryClaim, right: MemoryClaim): boolean {
  if (left.statement.normalize('NFKC').trim() === right.statement.normalize('NFKC').trim()) return false
  if (left.contradicts?.includes(right.id) || right.contradicts?.includes(left.id)) return true
  if ((left.context ?? 'general') !== (right.context ?? 'general')) return false
  if (left.facet && right.facet) return left.facet === right.facet && !!left.value && !!right.value && left.value.toLowerCase() !== right.value.toLowerCase()
  // Conservative polarity fallback for legacy claims without structured facets.
  // Richer contradictions are proposed explicitly by the grounded compiler.
  const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\b(excludes?|excluded)\b/g, 'not include').replace(/\b(includes?|included)\b/g, 'include').replace(/\bcannot\b/g, 'can not').replace(/\bcan't\b/g, 'can not').replace(/\bmay\s+not\b/g, 'not').replace(/\bdo(?:es)?\s+not\b/g, 'not')
  const a = normalize(left.statement), b = normalize(right.statement)
  if (/\b(?:not|never)\b/.test(a) === /\b(?:not|never)\b/.test(b)) return false
  const tokens = (text: string) => new Set((text.match(/[\p{L}\p{N}]+/gu) ?? []).filter(token => !['not','never','do','does','may','can','the','a','is','are'].includes(token)))
  const aa = tokens(a), bb = tokens(b), shared = [...aa].filter(token => bb.has(token)).length
  return shared >= 2 && shared / Math.max(aa.size, bb.size) >= 0.85
}

/** Recompute disputes after a source revision, withdrawal or authorized resolution. */
export function reconcileMemory(state: MemoryState, now: string): void {
  for (const subject of Object.values(state.subjects)) {
    const claims = subject.claimIds.map(id => state.claims[id]).filter(claim => claim && ['current', 'contested'].includes(claim.status) && !!state.sources[claim.sourceKey] && (!state.sources[claim.sourceKey].retainUntil || Date.parse(state.sources[claim.sourceKey].retainUntil!) > Date.parse(now)))
    for (const claim of claims) {
      const disputed = claims.some(other => other.id !== claim.id && state.sources[other.sourceKey].audience === state.sources[claim.sourceKey].audience && claimsContradict(claim, other))
      const status = disputed ? 'contested' : 'current'
      if (claim.status !== status) { claim.status = status; (claim.transitions ??= []).push({ at: now, status, reason: disputed ? 'conflicting retained evidence' : 'conflicting evidence no longer current' }) }
    }
  }
}

/** A failed provisional extraction can be retried without rewriting immutable evidence. */
export function replaceProvisionalClaims(state: MemoryState, source: SourceDocument, drafts: ClaimDraft[], now: string, permitSupersession = false): MemoryClaim[] {
  const key = sourceKey(source)
  for (const [id, claim] of Object.entries(state.claims)) if (claim.sourceKey === key && claim.status === 'unresolved') {
    delete state.claims[id]
    const subject = state.subjects[claim.subjectId]
    if (subject) { subject.claimIds = subject.claimIds.filter(value => value !== id); if (!subject.claimIds.length) delete state.subjects[subject.id] }
  }
  return updateMemory(state, source, drafts, now, permitSupersession)
}
export function validateSource(value: SourceDocument): SourceDocument {
  if (value.origin && (!/^[A-Za-z0-9_-]{1,80}$/.test(value.origin.connectorId) || !/^[a-z0-9_]{1,40}$/.test(value.origin.provider))) throw new DeliveryError('invalid_source', 'Source origin must identify a configured connector and provider.', 400)
  for (const field of ['id', 'projectId', 'revision', 'owner', 'title'] as const) requiredText(value?.[field], `source.${field}`, 500)
  requiredText(value.text, 'source.text', 500_000)
  if (!['meeting','document','pull_request','incident','feedback','analytics','code','verification','operation'].includes(value.kind) || !['project','customer'].includes(value.audience)) throw new DeliveryError('invalid_source', 'source kind and explicit audience are required', 400)
  for (const field of ['capturedAt', 'occurredAt'] as const) if (!Number.isFinite(Date.parse(value[field]))) throw new DeliveryError('invalid_source', `source.${field} must be a timestamp`, 400)
  if (value.retainUntil && !Number.isFinite(Date.parse(value.retainUntil))) throw new DeliveryError('invalid_source', 'source retention must be a timestamp', 400)
  if (value.url) { const url = new URL(value.url); if (url.protocol !== 'https:' || url.username || url.password) throw new DeliveryError('invalid_source', 'source URL must use HTTPS without credentials', 400) }
  return structuredClone(value)
}
export function validateSpan(source: SourceDocument, span: SourceSpan): SourceSpan {
  if (span?.sourceId !== source.id || span.revision !== source.revision || !Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start || span.end > source.text.length || span.end - span.start > 20_000 || source.text.slice(span.start, span.end) !== span.quote || !span.quote.trim()) throw new DeliveryError('ungrounded_span', 'a claim must read back exactly from its named source revision and offsets', 400)
  return structuredClone(span)
}

/** Statements are source spans. A model may choose the subject, never invent its facts. */
export function updateMemory(state: MemoryState, input: SourceDocument, drafts: ClaimDraft[], now: string, permitSupersession = false): MemoryClaim[] {
  let source = validateSource(input); const key = sourceKey(source)
  if (!Array.isArray(drafts) || !drafts.length || drafts.length > 200) throw new DeliveryError('invalid_claims', 'a source needs 1–200 bounded claims', 400)
  if (state.expiredSources?.[key]) throw new DeliveryError('source_expired', 'this retained revision has expired and cannot be replayed', 410)
  if(source.retainUntil && Date.parse(source.retainUntil)<=Date.parse(now))throw new DeliveryError('source_expired','source retention has expired',410)
  const previous = state.sources[key]
  if (previous && canonicalJson({...previous,capturedAt:'',retainUntil:undefined}) !== canonicalJson({...source,capturedAt:'',retainUntil:undefined})) throw new DeliveryError('source_revision_conflict', 'a source revision is immutable')
  if(previous)source=previous
  const clean = drafts.map(draft => {
    if (!/^[a-z0-9][a-z0-9._-]{0,159}$/.test(draft.subject)) throw new DeliveryError('invalid_subject', 'subject must be a stable safe key', 400)
    requiredText(draft.title, 'subject.title', 500)
    validateSpan(source, draft.span)
    if (draft.aliases && (!Array.isArray(draft.aliases) || draft.aliases.length > 20 || draft.aliases.some(alias => typeof alias !== 'string' || !alias.trim() || alias.length > 160 || !`${source.title} ${source.text}`.normalize('NFKC').toLowerCase().includes(alias.normalize('NFKC').toLowerCase())))) throw new DeliveryError('invalid_alias', 'Aliases must be bounded names found in the source.', 400)
    for (const field of ['facet', 'context', 'value'] as const) if (draft[field] !== undefined) requiredText(draft[field], `claim.${field}`, 500)
    if (draft.value && !draft.span.quote.normalize('NFKC').toLowerCase().includes(draft.value.normalize('NFKC').toLowerCase())) throw new DeliveryError('ungrounded_value', 'a claim value must occur in its source quote', 400)
    if (draft.contradicts && (!Array.isArray(draft.contradicts) || draft.contradicts.length > 100)) throw new DeliveryError('invalid_contradiction', 'Contradiction references must be bounded.', 400)
    for (const targetId of draft.contradicts ?? []) {
      const target = state.claims[targetId]
      if (!target || target.projectId !== source.projectId || state.sources[target.sourceKey]?.audience !== source.audience) throw new DeliveryError('invalid_contradiction', 'contradiction references must stay within the same authorized scope', 400)
    }
    if (draft.status && !['current','historical','proposed','unresolved'].includes(draft.status)) throw new DeliveryError('invalid_claim_status', 'invalid observed claim state', 400)
    if (draft.supersedes?.length && !permitSupersession) throw new DeliveryError('supersession_requires_authority', 'explicit authority is required to resolve prior claims', 403)
    return draft
  })
  state.sources[key] = source
  // Source event time orders revisions; a delayed poll must not roll current
  // knowledge back merely because it was captured later.
  const newer = Object.values(state.sources).some(item=>item.projectId===source.projectId&&item.id===source.id&&item.revision!==source.revision&&Date.parse(item.occurredAt)>Date.parse(source.occurredAt))
  for(const prior of Object.values(state.claims)){
    const priorSource=state.sources[prior.sourceKey]
    if(prior.projectId===source.projectId&&priorSource.id===source.id&&priorSource.revision!==source.revision&&Date.parse(priorSource.occurredAt)<Date.parse(source.occurredAt)&&!['superseded','stale'].includes(prior.status)){
      prior.status='stale';prior.invalidatedAt=now;prior.reason='source revision changed';(prior.transitions??=[]).push({at:now,status:'stale',reason:prior.reason})
    }
  }
  const result: MemoryClaim[] = []
  for (const draft of clean) {
    const subjectId = `subject:${memoryHash([source.projectId, draft.subject]).slice(0, 32)}`
    const id = `claim:${memoryHash([subjectId, key, draft.span.start, draft.span.end]).slice(0, 40)}`
    const existing = state.claims[id]
    if (existing) { if (canonicalJson(existing.supersedes) !== canonicalJson(draft.supersedes ?? []) || existing.observedStatus !== (draft.status ?? 'current')) throw new DeliveryError('claim_revision_conflict', 'a source claim cannot be rewritten in place'); result.push(existing); continue }
    const subject = state.subjects[subjectId] ?? { id: subjectId, projectId: source.projectId, key: draft.subject, title: draft.title, claimIds: [] }
    for (const priorId of draft.supersedes ?? []) {
      const prior = state.claims[priorId]
      if (!prior || prior.subjectId !== subjectId) throw new DeliveryError('invalid_supersession', 'superseded claims must belong to the same subject and project', 400)
      prior.status = 'superseded'; prior.invalidatedAt = now; prior.reason = `superseded by ${id}`;(prior.transitions??=[]).push({at:now,status:'superseded',reason:prior.reason})
    }
    const claim: MemoryClaim = { id, subjectId, projectId: source.projectId, statement: draft.span.quote, title:draft.title, span: structuredClone(draft.span), sourceKey: key, observedStatus: draft.status ?? 'current', status: newer ? 'stale' : draft.status ?? 'current', recordedAt: now, supersedes: draft.supersedes ?? [], ...(draft.aliases ? {aliases:[...draft.aliases]} : {}), ...(draft.facet ? {facet:draft.facet} : {}), ...(draft.context ? {context:draft.context} : {}), ...(draft.value ? {value:draft.value} : {}), ...(draft.contradicts?.length ? {contradicts:[...draft.contradicts]} : {}) }
    if(newer)claim.transitions=[{at:now,status:'stale',reason:'newer source revision already retained'}]
    for (const priorId of subject.claimIds) {
      const prior = state.claims[priorId]
      if (state.sources[prior.sourceKey]?.audience === source.audience && ['current','contested'].includes(claim.status) && ['current','contested'].includes(prior.status) && claimsContradict(prior, claim)) { prior.status = 'contested'; claim.status = 'contested';(prior.transitions??=[]).push({at:now,status:'contested',reason:`disagrees with ${id}`});(claim.transitions??=[]).push({at:now,status:'contested',reason:`disagrees with ${prior.id}`}) }
    }
    subject.claimIds.push(id); state.subjects[subjectId] = subject; state.claims[id] = claim; result.push(claim)
  }
  reconcileMemory(state, now)
  return result
}

export function readMemory(state: MemoryState, input: { projectId: string; at?: string; now: string; customer?: boolean; includeHistory?: boolean }): MemoryObservation[] {
  const at = input.at ? Date.parse(input.at) : Infinity
  if (input.at && !Number.isFinite(at)) throw new DeliveryError('invalid_time', 'at must be a timestamp', 400)
  return Object.values(state.subjects).filter(subject => subject.projectId === input.projectId).map(subject => ({ subject, claims: subject.claimIds.map(id => state.claims[id]).filter(claim => {
    const source = state.sources[claim.sourceKey]
    if(!source)return false
    return Date.parse(claim.recordedAt) <= at && Date.parse(source.occurredAt) <= at && (!source.retainUntil || Date.parse(source.retainUntil) > Date.parse(input.now)) && (!input.customer || source.audience === 'customer')
  }).map(claim => {if(!input.at)return claim;const copy={...claim,transitions:(claim.transitions??[]).filter(item=>Date.parse(item.at)<=at)};copy.status=copy.transitions.at(-1)?.status??claim.observedStatus??'current';if(claim.invalidatedAt&&Date.parse(claim.invalidatedAt)>at){delete copy.invalidatedAt;delete copy.reason}return copy}).filter(claim => input.includeHistory || !['superseded','stale','historical'].includes(claim.status)) })).filter(item => item.claims.length).map(item=>({...item,subject:{...item.subject,claimIds:item.claims.map(claim=>claim.id),...(input.customer?{key:item.subject.id,title:item.claims[0].title??item.subject.title}:{})}}))
}

/** Deterministic document sections are a safe fallback when classification is unavailable. */
export function sectionClaims(source: SourceDocument): ClaimDraft[] {
  const paragraphs = [...source.text.matchAll(/[^\n]+(?:\n(?!\n)[^\n]+)*/g)]
  const chunks=paragraphs.flatMap(match=>{const result:Array<{0:string;index:number}>=[];for(let offset=0;offset<match[0].length;offset+=20000)result.push({0:match[0].slice(offset,offset+20000),index:match.index!+offset});return result})
  if(chunks.length>200)throw new DeliveryError('source_sections_too_many','split sources containing more than 200 sections',413)
  let heading = source.title
  return chunks.flatMap((match, index) => {
    const text = match[0], start = match.index!
    const header = /^#{1,6}\s+([^\n]+)/.exec(text)
    if (header) heading = header[1]
    if (text.length > 20_000) throw new DeliveryError('source_section_too_large', 'split source sections larger than 20000 characters', 413)
    const normalized = heading.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 100)
    return [{ subject: `${normalized || 'section'}-${memoryHash([source.kind, heading]).slice(0, 12)}`, title: heading, span: { sourceId: source.id, revision: source.revision, start, end: start + text.length, quote: text }, status: source.kind === 'code' ? 'historical' as const : 'current' as const }]
  })
}

/** Retention removes source and derived text; tombstones prevent replay extending it. */
export function expireMemory(state:MemoryState,now:string):number {
  const keys=Object.entries(state.sources).filter(([,source])=>source.retainUntil&&Date.parse(source.retainUntil)<=Date.parse(now)).map(([key])=>key)
  for(const key of keys){delete state.sources[key];(state.expiredSources??={})[key]=now;for(const [id,claim]of Object.entries(state.claims))if(claim.sourceKey===key)delete state.claims[id]}
  for(const [id,subject]of Object.entries(state.subjects)){subject.claimIds=subject.claimIds.filter(id=>!!state.claims[id]);if(!subject.claimIds.length)delete state.subjects[id];else subject.title=state.claims[subject.claimIds[0]].title??subject.title}
  if(keys.length)reconcileMemory(state,now)
  return keys.length
}
