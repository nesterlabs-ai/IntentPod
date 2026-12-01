import type { KnowledgeEvidence } from '@nester/knowledge'
import { MAX_KNOWLEDGE_CLAIMS, MAX_KNOWLEDGE_ANSWER_CHARS } from './knowledge-answer.js'

export interface GroundedFact {
  factId: string
  evidenceId: string
  field: 'project' | 'total_count' | 'pending_count' | 'status_count' | 'priority_count' | 'item_identifier' | 'item_title' | 'item_status' | 'item_priority' | 'item_assignee' | 'item_due_date' | 'triage_pending_count' | 'triage_status_count' | 'triage_stale_count' | 'triage_stale_after_days' | 'triage_oldest_age_days' | 'triage_measured_at'
  value: string | number
}

export interface GroundedClaim {
  evidenceIds: string[]
  factIds: string[]
  /** Present for a proposition grounded directly in cited declarative text. */
  text?: string
}

interface TrackerItem {
  identifier?: string
  title: string
  status: string
  priority: string
  assignee?: { state: 'assigned'; displayName: string } | { state: 'unassigned' } | { state: 'unresolved' }
  dueDate?: string
}
interface TrackerSummary {
  project: string
  evidenceId: string
  totalCount: number
  items: TrackerItem[]
  triageInbox?: {
    evidenceId: string
    items: TrackerItem[]
    measuredAt?: string
    staleAfterDays?: number
    staleCount?: number
    oldestPendingAgeDays?: number
  }
}

type EvidenceWithContext = KnowledgeEvidence & { title: string; text: string }

export function trackerSummary(evidence: EvidenceWithContext[]): TrackerSummary | undefined {
  const summaries: TrackerSummary[] = []
  for (const item of evidence) {
    if (item.trackerFacts) {
      summaries.push({
        project: item.trackerFacts.projectName,
        evidenceId: item.evidenceId,
        totalCount: item.trackerFacts.totalCount,
        items: item.trackerFacts.pendingItems.map((pending) => ({ ...pending })),
        ...(item.trackerFacts.triageInbox === undefined ? {} : { triageInbox: {
          evidenceId: item.evidenceId,
          items: item.trackerFacts.pendingItems.map((pending) => ({ ...pending })),
          ...item.trackerFacts.triageInbox
        } })
      })
      continue
    }
    const match = item.quote.match(/^Project (.+?) status — (\d+) total: [^.]+\. Currently in progress or todo: (.+)\.$/)
    if (!match?.[1] || !match[2] || !match[3]) continue
    const items = match[3].split('; ').map((entry) => {
      const parsed = entry.match(/^(.+) \(([^,]+), ([^)]+)\)$/)
      return parsed?.[1] && parsed[2] && parsed[3]
        ? { title: parsed[1], status: parsed[2], priority: parsed[3] }
        : undefined
    }).filter((value): value is TrackerItem => value !== undefined)
    if (items.length > 0) summaries.push({ project: match[1], evidenceId: item.evidenceId, totalCount: Number(match[2]), items })
  }
  const primary = summaries.find(({ project }) => normalize(project) !== 'meet') ?? summaries[0]
  if (!primary) return undefined
  const meet = summaries.find(({ triageInbox }) => triageInbox !== undefined)
  return { ...primary, ...(meet?.triageInbox === undefined ? {} : { triageInbox: meet.triageInbox }) }
}

export function extractGroundedFacts(evidence: EvidenceWithContext[]): GroundedFact[] {
  const summary = trackerSummary(evidence)
  return [
    ...(summary ? summaryFacts(summary) : []),
    ...trackerIssues(evidence).flatMap(issueFacts)
  ]
}

function summaryFacts(summary: TrackerSummary): GroundedFact[] {
  const facts: GroundedFact[] = [
    fact(summary, 'project', 'project', summary.project),
    fact(summary, 'total-count', 'total_count', summary.totalCount),
    fact(summary, 'pending-count', 'pending_count', summary.items.length)
  ]
  for (const [status, count] of counts(summary.items.map(({ status }) => status))) {
    facts.push(fact(summary, `status:${slug(status)}`, 'status_count', `${count}|${status}`))
  }
  for (const [priority, count] of counts(summary.items.map(({ priority }) => priority))) {
    facts.push(fact(summary, `priority:${slug(priority)}`, 'priority_count', `${count}|${priority}`))
  }
  summary.items.forEach((item, index) => {
    const prefix = `item:${index + 1}`
    if (item.identifier) facts.push(fact(summary, `${prefix}:identifier`, 'item_identifier', item.identifier))
    facts.push(fact(summary, `${prefix}:title`, 'item_title', item.title))
    facts.push(fact(summary, `${prefix}:status`, 'item_status', item.status))
    facts.push(fact(summary, `${prefix}:priority`, 'item_priority', item.priority))
    if (item.assignee) facts.push(fact(summary, `${prefix}:assignee`, 'item_assignee', item.assignee.state === 'assigned' ? item.assignee.displayName : item.assignee.state))
    if (item.dueDate) facts.push(fact(summary, `${prefix}:due-date`, 'item_due_date', item.dueDate))
  })
  if (summary.triageInbox) {
    facts.push(factForEvidence(summary.triageInbox.evidenceId, 'triage:pending-count', 'triage_pending_count', summary.triageInbox.items.length))
    for (const [status, count] of counts(summary.triageInbox.items.map(({ status }) => status))) {
      facts.push(factForEvidence(summary.triageInbox.evidenceId, `triage:status:${slug(status)}`, 'triage_status_count', `${count}|${status}`))
    }
    if (summary.triageInbox.measuredAt !== undefined && summary.triageInbox.staleAfterDays !== undefined
      && summary.triageInbox.staleCount !== undefined && summary.triageInbox.oldestPendingAgeDays !== undefined) {
      facts.push(factForEvidence(summary.triageInbox.evidenceId, 'triage:stale-count', 'triage_stale_count', summary.triageInbox.staleCount))
      facts.push(factForEvidence(summary.triageInbox.evidenceId, 'triage:stale-after-days', 'triage_stale_after_days', summary.triageInbox.staleAfterDays))
      facts.push(factForEvidence(summary.triageInbox.evidenceId, 'triage:oldest-age-days', 'triage_oldest_age_days', summary.triageInbox.oldestPendingAgeDays))
      facts.push(factForEvidence(summary.triageInbox.evidenceId, 'triage:measured-at', 'triage_measured_at', summary.triageInbox.measuredAt))
    }
  }
  return facts
}

export function deterministicGroundedAnswer(evidence: EvidenceWithContext[], _question = ''): { text: string; citationIds: string[]; claims?: GroundedClaim[] } {
  const summary = trackerSummary(evidence)
  const components: Array<{ text: string; evidenceIds: string[]; facts: GroundedFact[] }> = []
  if (summary) {
    const facts = summaryFacts(summary)
    components.push({
      text: renderTrackerSummary(summary),
      evidenceIds: [...new Set([summary.evidenceId, summary.triageInbox?.evidenceId].filter((value): value is string => value !== undefined))],
      facts
    })
  }
  for (const issue of trackerIssues(evidence)) {
    components.push({ text: renderTrackerIssue(issue), evidenceIds: [issue.evidenceId], facts: issueFacts(issue) })
  }
  if (components.length === 0) {
    return evidence.length > 0 ? {
      text: evidence.map(({ quote }) => quote).join('\n\n'),
      citationIds: [...new Set(evidence.map(({ evidenceId }) => evidenceId))]
    } : { text: '', citationIds: [] }
  }
  return {
    text: components.map(({ text }) => text).join('\n\n'),
    citationIds: [...new Set(components.flatMap(({ evidenceIds }) => evidenceIds))],
    claims: components.map(({ evidenceIds, facts }) => ({ evidenceIds, factIds: facts.map(({ factId }) => factId) }))
  }
}

export function validateStructuredClaims(text: string, claims: GroundedClaim[], facts: GroundedFact[]): boolean {
  if (!text.trim() || claims.length === 0 || facts.length === 0) return false
  const byFact = new Map(facts.map((fact) => [fact.factId, fact]))
  const referenced = new Set<string>()
  for (const claim of claims) {
    if (claim.evidenceIds.length === 0 || claim.factIds.length === 0) return false
    const evidenceIds = new Set(claim.evidenceIds)
    for (const factId of claim.factIds) {
      const fact = byFact.get(factId)
      if (!fact || !evidenceIds.has(fact.evidenceId)) return false
      referenced.add(factId)
    }
  }
  if (facts.some(({ factId }) => !referenced.has(factId))) return false
  return text === renderGroundedFacts(facts)
}

/**
 * Validates bounded abstractive synthesis over declarative source propositions.
 *
 * The model may select, reorder, and grammatically connect source vocabulary,
 * but it may not introduce a new content word, number, name, or polarity. Each
 * proposition is checked against only the evidence IDs it cites, then the final
 * answer is reconstructed from those propositions so no uncited tail survives.
 */
export function validateSourceGroundedClaims(
  text: string,
  claims: GroundedClaim[],
  evidence: EvidenceWithContext[]
): boolean {
  if (!text.trim() || text.length > MAX_KNOWLEDGE_ANSWER_CHARS || claims.length === 0 || claims.length > MAX_KNOWLEDGE_CLAIMS) return false
  const byId = new Map(evidence.map((item) => [item.evidenceId, item]))
  for (const claim of claims) {
    if (!claim.text || claim.text.length > 800 || claim.text.includes('\n') || claim.factIds.length !== 0
      || claim.evidenceIds.length === 0 || claim.evidenceIds.length > 3) return false
    const sources = claim.evidenceIds.map((id) => byId.get(id))
    if (sources.some((item) => item === undefined)) return false
    if (!sourceSupportsProposition(claim.text, sources as EvidenceWithContext[])) return false
  }
  return text === claims.map((claim) => claim.text).join('\n\n')
}

const SYNTHESIS_GRAMMAR = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'by', 'for', 'from', 'has', 'have', 'in', 'is', 'it',
  'of', 'on', 'or', 'that', 'the', 'their', 'them', 'there', 'these', 'they', 'this', 'those', 'to', 'was', 'were', 'with'
])
const SYNTHESIS_NEGATION = /\b(?:no|not|never|without|neither|nor|reject(?:ed|ion)?|declin(?:e|ed)|den(?:y|ied)|cancel(?:led|ed)?|defer(?:red|ral)?|won't|cannot|can't)\b/iu

function sourceSupportsProposition(proposition: string, evidence: EvidenceWithContext[]): boolean {
  const source = evidence.map(({ quote }) => quote).join(' ')
  if (SYNTHESIS_NEGATION.test(proposition) !== SYNTHESIS_NEGATION.test(source)) return false
  const wanted = rawSynthesisTokens(proposition).filter((token) => !SYNTHESIS_GRAMMAR.has(token)).map(synthesisStem)
  const present = new Set(synthesisTokens(source))
  return wanted.length >= 2 && wanted.every((token) => present.has(token))
}

function synthesisTokens(value: string): string[] {
  return rawSynthesisTokens(value).map(synthesisStem)
}

function rawSynthesisTokens(value: string): string[] {
  return value.normalize('NFKC').toLocaleLowerCase('en-US').match(/[\p{L}\p{N}]+/gu) ?? []
}

function synthesisStem(token: string): string {
  return token.replace(/(?:ing|edly|ed|es|s)$/u, '').replace(/e$/u, '')
}

function renderGroundedFacts(facts: GroundedFact[]): string {
  const components: string[] = []
  const summaryEvidenceId = facts.find(({ field }) => field === 'pending_count')?.evidenceId
  if (summaryEvidenceId) {
    const rendered = renderSummaryFromFacts(facts.filter(({ evidenceId, field }) => evidenceId === summaryEvidenceId || field.startsWith('triage_')))
    if (!rendered) return ''
    components.push(rendered)
  }
  const byEvidence = new Map<string, GroundedFact[]>()
  for (const fact of facts) {
    if (fact.evidenceId === summaryEvidenceId || fact.field.startsWith('triage_')) continue
    const group = byEvidence.get(fact.evidenceId) ?? []
    group.push(fact)
    byEvidence.set(fact.evidenceId, group)
  }
  for (const group of byEvidence.values()) {
    if (!group.some(({ field }) => field === 'item_identifier') || group.filter(({ field }) => field === 'item_title').length !== 1) return ''
    components.push(renderTrackerIssue(issueFromFacts(group)))
  }
  return components.join('\n\n')
}

function renderSummaryFromFacts(facts: GroundedFact[]): string | undefined {
  const project = facts.find(({ field }) => field === 'project')
  if (!project) return undefined
  const items = materializedItems(facts)
  const triageCount = facts.find(({ field }) => field === 'triage_pending_count')
  const triageStatuses = facts.filter(({ field }) => field === 'triage_status_count')
  const triageInbox = triageCount ? {
    evidenceId: triageCount.evidenceId,
    items: triageStatuses.flatMap(({ value }) => {
      const [count, status] = String(value).split('|')
      return Array.from({ length: Number(count) }, () => ({ title: '', status: status ?? '', priority: '' }))
    }),
    measuredAt: optionalFact(facts, 'triage_measured_at'),
    staleAfterDays: optionalNumberFact(facts, 'triage_stale_after_days'),
    staleCount: optionalNumberFact(facts, 'triage_stale_count'),
    oldestPendingAgeDays: optionalNumberFact(facts, 'triage_oldest_age_days')
  } : undefined
  return renderTrackerSummary({
    project: String(project.value), evidenceId: facts[0]?.evidenceId ?? '',
    totalCount: Number(facts.find(({ field }) => field === 'total_count')?.value ?? items.length), items,
    ...(triageInbox === undefined ? {} : { triageInbox })
  })
}

function materializedItems(facts: GroundedFact[]): TrackerItem[] {
  const values = new Map(facts.map(({ factId, value }) => [factId, String(value)]))
  return facts.filter(({ field }) => field === 'item_title').map(({ factId, value }) => {
    const prefix = factId.replace(/:title$/, '')
    const assignee = values.get(`${prefix}:assignee`)
    return {
      ...(values.get(`${prefix}:identifier`) ? { identifier: values.get(`${prefix}:identifier`) } : {}),
      title: String(value), status: values.get(`${prefix}:status`) ?? '', priority: values.get(`${prefix}:priority`) ?? '',
      ...(assignee ? { assignee: assignee === 'unassigned' ? { state: 'unassigned' as const } : assignee === 'unresolved' ? { state: 'unresolved' as const } : { state: 'assigned' as const, displayName: assignee } } : {}),
      ...(values.get(`${prefix}:due-date`) ? { dueDate: values.get(`${prefix}:due-date`) } : {})
    }
  })
}

interface TrackerIssue extends TrackerItem {
  project: string
  evidenceId: string
  identifier: string
  assignee: { state: 'assigned'; displayName: string } | { state: 'unassigned' } | { state: 'unresolved' }
}

function trackerIssues(evidence: EvidenceWithContext[]): TrackerIssue[] {
  return evidence.flatMap((item) => item.trackerIssueFacts
    ? [{ ...item.trackerIssueFacts, evidenceId: item.evidenceId, project: item.trackerIssueFacts.projectName }]
    : [])
}

function issueFacts(issue: TrackerIssue): GroundedFact[] {
  const summary: TrackerSummary = { project: issue.project, evidenceId: issue.evidenceId, totalCount: 1, items: [issue] }
  return [
    fact(summary, 'project', 'project', issue.project),
    fact(summary, 'item:1:identifier', 'item_identifier', issue.identifier),
    fact(summary, 'item:1:title', 'item_title', issue.title),
    fact(summary, 'item:1:status', 'item_status', issue.status),
    fact(summary, 'item:1:priority', 'item_priority', issue.priority),
    fact(summary, 'item:1:assignee', 'item_assignee', issue.assignee.state === 'assigned' ? issue.assignee.displayName : issue.assignee.state),
    ...(issue.dueDate ? [fact(summary, 'item:1:due-date', 'item_due_date', issue.dueDate)] : [])
  ]
}

function issueFromFacts(facts: GroundedFact[]): TrackerIssue {
  const value = (field: GroundedFact['field']): string => String(facts.find((item) => item.field === field)?.value ?? '')
  const assignee = value('item_assignee')
  const dueDate = value('item_due_date')
  return {
    project: value('project'), evidenceId: facts[0]?.evidenceId ?? '', identifier: value('item_identifier'), title: value('item_title'),
    status: value('item_status'), priority: value('item_priority'),
    assignee: assignee === 'unassigned' ? { state: 'unassigned' } : assignee === 'unresolved' ? { state: 'unresolved' } : { state: 'assigned', displayName: assignee },
    ...(dueDate ? { dueDate } : {})
  }
}

function renderTrackerIssue(issue: TrackerIssue): string {
  const owner = issue.assignee.state === 'assigned' ? `${issue.assignee.displayName} is assigned to`
    : issue.assignee.state === 'unassigned' ? 'No one is assigned to' : 'The assignee is unavailable for'
  const due = issue.dueDate ? `, due ${issue.dueDate}` : ''
  return `${owner} ${displayTitle(issue.title)} (${issue.status}, ${issue.priority}${due}).`
}

function renderTrackerSummary(summary: TrackerSummary): string {
  const statuses = counts(summary.items.map(({ status }) => status))
  const priorities = counts(summary.items.map(({ priority }) => priority))
  const statusSummary = joinCounts(statuses)
  const prioritySummary = priorities.map(([priority, count]) => `${countWord(count, true)} ${count === 1 ? 'is' : 'are'} ${priority}`).join('; ')
  const groups = statuses.map(([status]) => {
    const bullets = summary.items.filter((item) => item.status === status)
      .map((item) => `• ${displayTitle(item.title)} — ${item.priority}`).join('\n')
    return `*${status}*\n${bullets}`
  }).join('\n\n')
  const hygiene = summary.triageInbox
    ? `\n\nMEET triage hygiene: ${countWord(summary.triageInbox.items.length)} pending inbox ${summary.triageInbox.items.length === 1 ? 'item' : 'items'}${summary.triageInbox.items.length === 0 ? '' : `: ${joinCounts(counts(summary.triageInbox.items.map(({ status }) => status)))}`}.${renderStaleness(summary.triageInbox)} MEET is a manual triage inbox; this read-only answer does not assign owners or change statuses.`
    : ''
  return `${summary.project} has ${countWord(summary.items.length)} pending ${summary.items.length === 1 ? 'item' : 'items'}: ${statusSummary}. ${capitalize(prioritySummary)}.\n\n${groups}${hygiene}\n\nI can also summarize the cited project knowledge if useful.`
}

function displayTitle(value: string): string { return value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() }

function fact(summary: TrackerSummary, suffix: string, field: GroundedFact['field'], value: string | number): GroundedFact {
  return { factId: `${summary.evidenceId}:${suffix}`, evidenceId: summary.evidenceId, field, value }
}

function factForEvidence(evidenceId: string, suffix: string, field: GroundedFact['field'], value: string | number): GroundedFact {
  return { factId: `${evidenceId}:${suffix}`, evidenceId, field, value }
}

function optionalFact(facts: GroundedFact[], field: GroundedFact['field']): string | undefined {
  const value = facts.find((fact) => fact.field === field)?.value
  return value === undefined ? undefined : String(value)
}

function optionalNumberFact(facts: GroundedFact[], field: GroundedFact['field']): number | undefined {
  const value = facts.find((fact) => fact.field === field)?.value
  return value === undefined ? undefined : Number(value)
}

function renderStaleness(triage: NonNullable<TrackerSummary['triageInbox']>): string {
  if (triage.measuredAt === undefined || triage.staleAfterDays === undefined || triage.staleCount === undefined || triage.oldestPendingAgeDays === undefined) return ''
  if (triage.items.length === 0) return ` No pending item is stale at the ${triage.staleAfterDays}-day threshold as of ${triage.measuredAt}.`
  return ` ${countWord(triage.staleCount, true)} ${triage.staleCount === 1 ? 'has' : 'have'} had no update for at least ${triage.staleAfterDays} days; the oldest pending update is ${triage.oldestPendingAgeDays} full days old as of ${triage.measuredAt}.`
}

function counts(values: string[]): Array<[string, number]> {
  const result = new Map<string, number>()
  for (const value of values) result.set(value, (result.get(value) ?? 0) + 1)
  return [...result]
}

function joinCounts(values: Array<[string, number]>): string {
  const parts = values.map(([label, count]) => `${countWord(count)} ${label}`)
  return parts.length < 2 ? parts[0] ?? 'no grouped work' : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
}

function countWord(value: number, sentence = false): string {
  const word = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][value] ?? String(value)
  return sentence ? capitalize(word) : word
}

function capitalize(value: string): string { return value.charAt(0).toUpperCase() + value.slice(1) }
function slug(value: string): string { return value.toLocaleLowerCase('en-US').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') }
function normalize(value: string): string { return value.normalize('NFKC').trim().toLocaleLowerCase('en-US') }
