import type { KnowledgeEvidence } from '@nester/knowledge'

import type { GroundedFact, GroundedClaim } from './grounding.js'
import type { SlackViewPlan, SlackVisualSpec } from './index.js'
import { MAX_KNOWLEDGE_CLAIMS, MAX_KNOWLEDGE_ANSWER_CHARS } from './knowledge-answer.js'
import { KNOWLEDGE_SECTION_LABELS, renderKnowledgeText, type KnowledgeSection } from './knowledge-synthesis.js'

export function renderGroupedKnowledgeAnswer(answer: string, sections: KnowledgeSection[], citations: KnowledgeEvidence[]): SlackViewPlan | undefined {
  if (answer !== renderKnowledgeText(sections) || sections.length === 0 || sections.length > 20
    || sections.some(({ evidenceIds }) => evidenceIds.some((id) => !citations.some(({ evidenceId }) => id === evidenceId)))) return undefined
  const blocks: Array<Record<string, unknown>> = []
  for (const kind of Object.keys(KNOWLEDGE_SECTION_LABELS) as Array<KnowledgeSection['kind']>) {
    const group = sections.filter((section) => section.kind === kind)
    if (group.length === 0) continue
    blocks.push({ type: 'header', text: { type: 'plain_text', text: KNOWLEDGE_SECTION_LABELS[kind] } })
    group.forEach((section, index) => {
      const title = escapeSlack(section.title).replaceAll('*', '∗').replaceAll('`', "'")
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*${index + 1}. ${title}*\n${escapeSlack(section.summary)}` } })
      // A grouped workflow can span many sources. Keep every citation, without
      // making one large context element exceed Slack's text limits.
      for (let i = 0; i < section.evidenceIds.length; i += 10) {
        blocks.push({ type: 'context', elements: section.evidenceIds.slice(i, i + 10).map((id) => ({ type: 'mrkdwn', text: sourceContext(citations, id) })) })
      }
    })
  }
  if (blocks.length > 50) return undefined
  return { mode: 'blocks', fallbackText: answer, blocks }
}

/** Only the already-validated propositions are rendered; no presentation model can add facts. */
export function renderKnowledgeAnswer(
  answer: string,
  claims: GroundedClaim[],
  citations: KnowledgeEvidence[],
  titles: ReadonlyMap<string, string>
): SlackViewPlan | undefined {
  if (claims.length === 0 || claims.length > MAX_KNOWLEDGE_CLAIMS || answer.length > MAX_KNOWLEDGE_ANSWER_CHARS
    || claims.some(({ text, factIds, evidenceIds }) => !text || factIds.length > 0 || evidenceIds.length === 0
      || evidenceIds.some((id) => !citations.some(({ evidenceId }) => evidenceId === id)))
    || answer !== claims.map(({ text }) => text).join('\n\n')) return undefined

  const blocks = claims.map((claim, index) => {
    const title = titles.get(claim.evidenceIds[0]!)
    const heading = title ? `*${index + 1}. ${escapeSlack(truncate(title, 120)).replaceAll('*', '∗').replaceAll('`', "'").replace(/[\r\n]/g, ' ')}*\n` : ''
    return { type: 'section', text: { type: 'mrkdwn', text: `${heading}${escapeSlack(claim.text!)}\n\n${sourcesContext(citations, claim.evidenceIds)}` } }
  })
  if (blocks.some(({ text }) => text.text.length > 2_500) || JSON.stringify(blocks).length > 100_000) return undefined
  return { mode: 'blocks', fallbackText: answer, blocks }
}

const STATUS_ICONS: Record<string, string> = { 'In Progress': '🔵', Todo: '⚪', Done: '✅' }
const PRIORITY_ICONS: Record<string, string> = { Urgent: '🔴', High: '🟠' }

export function renderVisualPlan(
  plan: SlackViewPlan,
  facts: GroundedFact[],
  citations: KnowledgeEvidence[]
): SlackViewPlan | undefined {
  if (plan.mode !== 'blocks' || !isVisualSpec(plan.visualSpec)) return undefined
  if (!validFactSet(facts)) return undefined
  const blocks = plan.visualSpec.template === 'project_status'
    ? renderCompoundStatus(facts, citations)
    : plan.visualSpec.template === 'issue_detail' ? renderCompoundIssue(facts, citations)
      : renderProjectComparison(facts, citations)
  return blocks && validRenderedBlocks(blocks) ? { mode: 'blocks', fallbackText: plan.fallbackText, blocks } : undefined
}

function renderCompoundStatus(facts: GroundedFact[], citations: KnowledgeEvidence[]): Array<Record<string, unknown>> | undefined {
  const status = renderProjectStatus(facts, citations)
  if (!status) return undefined
  const issueGroups = factGroups(facts).filter(isIssueFactGroup)
  const issueBlocks = issueGroups.flatMap((group) => renderIssueDetail(group, citations) ?? [])
  return issueGroups.length === 0 || issueBlocks.length > 0 ? [...status, ...issueBlocks] : undefined
}

function renderCompoundIssue(facts: GroundedFact[], citations: KnowledgeEvidence[]): Array<Record<string, unknown>> | undefined {
  const issueGroups = factGroups(facts).filter(isIssueFactGroup)
  const issueBlocks = issueGroups.flatMap((group) => renderIssueDetail(group, citations) ?? [])
  if (issueGroups.length === 0 || issueBlocks.length === 0) return undefined
  const status = facts.some(({ field }) => field === 'pending_count') ? renderProjectStatus(facts, citations) : []
  return status === undefined ? undefined : [...issueBlocks, ...status]
}

function factGroups(facts: GroundedFact[]): GroundedFact[][] {
  return [...new Set(facts.map(({ evidenceId }) => evidenceId))]
    .map((evidenceId) => facts.filter((fact) => fact.evidenceId === evidenceId))
}

function isIssueFactGroup(facts: GroundedFact[]): boolean {
  return !facts.some(({ field }) => field === 'pending_count')
    && facts.filter(({ field }) => field === 'item_identifier').length === 1
    && facts.filter(({ field }) => field === 'item_title').length === 1
}

function renderProjectComparison(facts: GroundedFact[], citations: KnowledgeEvidence[]): Array<Record<string, unknown>> | undefined {
  const groups = [...new Set(facts.map(({ evidenceId }) => evidenceId))].map((evidenceId) => facts.filter((fact) => fact.evidenceId === evidenceId))
  if (groups.length < 2 || groups.length > 8) return undefined
  const rows = groups.map((group) => {
    const project = factValue(group, 'project')
    const total = factNumber(group, 'total_count')
    const pending = factNumber(group, 'pending_count')
    return project && total !== undefined && pending !== undefined && total > 0 && total >= pending
      ? `${escapeSlack(truncate(project, 80))} | ${total - pending}/${total} | ${pending}` : undefined
  })
  if (rows.some((row) => row === undefined)) return undefined
  return [
    { type: 'header', text: { type: 'plain_text', text: 'Project Comparison', emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: '*Project* | *Complete* | *Open*' } },
    { type: 'section', text: { type: 'mrkdwn', text: rows.join('\n') } },
    { type: 'divider' },
    { type: 'context', elements: [{ type: 'mrkdwn', text: sourcesContext(citations, groups.map((group) => group[0]!.evidenceId)) }] }
  ]
}

function renderIssueDetail(facts: GroundedFact[], citations: KnowledgeEvidence[]): Array<Record<string, unknown>> | undefined {
  const evidenceIds = [...new Set(facts.map(({ evidenceId }) => evidenceId))]
  if (evidenceIds.length !== 1 || facts.filter(({ field }) => field === 'item_title').length !== 1) return undefined
  const evidenceId = evidenceIds[0]!
  const identifier = factValue(facts, 'item_identifier')
  const title = factValue(facts, 'item_title')
  const status = factValue(facts, 'item_status')
  const priority = factValue(facts, 'item_priority')
  const assignee = factValue(facts, 'item_assignee')
  const dueDate = factValue(facts, 'item_due_date')
  if (!identifier || !title || !status || !priority || !assignee) return undefined
  const fields = [
    { type: 'mrkdwn', text: `*Status*\n${STATUS_ICONS[status] ?? ''} ${escapeSlack(truncate(status, 80))}`.replace('\n ', '\n') },
    { type: 'mrkdwn', text: `*Priority*\n${PRIORITY_ICONS[priority] ?? ''} ${escapeSlack(truncate(priority, 80))}`.replace('\n ', '\n') },
    { type: 'mrkdwn', text: `*Assignee*\n${escapeSlack(truncate(assignee, 160))}` },
    ...(dueDate ? [{ type: 'mrkdwn', text: `*Due*\n${escapeSlack(truncate(dueDate, 80))}` }] : [])
  ]
  return [
    { type: 'header', text: { type: 'plain_text', text: truncate(`${identifier} — Issue`, 150), emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: `*${escapeSlack(truncate(title, 240))}*` } },
    { type: 'section', fields },
    { type: 'divider' },
    { type: 'context', elements: [{ type: 'mrkdwn', text: sourceContext(citations, evidenceId) }] }
  ]
}

function renderProjectStatus(facts: GroundedFact[], citations: KnowledgeEvidence[]): Array<Record<string, unknown>> | undefined {
  const summaryEvidenceId = facts.find(({ field }) => field === 'pending_count')?.evidenceId
  if (!summaryEvidenceId) return undefined
  facts = facts.filter(({ evidenceId }) => evidenceId === summaryEvidenceId)
  const projectFact = facts.find(({ field }) => field === 'project')
  const project = projectFact === undefined ? undefined : String(projectFact.value)
  const total = factNumber(facts, 'total_count')
  const pending = factNumber(facts, 'pending_count')
  if (!project || total === undefined || pending === undefined || total < pending || total <= 0) return undefined
  const items = materializeItems(facts)
  if (items.length !== pending || items.length === 0) return undefined
  const groups = [...new Set(items.map(({ status }) => status))]
  if (groups.length === 0 || groups.length > 8) return undefined
  const done = total - pending
  const urgent = items.filter(({ priority }) => priority === 'Urgent').length
  const progressWidth = 10
  const filled = Math.round((done / total) * progressWidth)
  const progress = `${'█'.repeat(filled)}${'░'.repeat(progressWidth - filled)}`
  const source = sourceContext(citations, projectFact!.evidenceId)
  const blocks: Array<Record<string, unknown>> = [
    { type: 'header', text: { type: 'plain_text', text: truncate(`${project} — Project Update`, 150), emoji: true } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: freshness(citations, projectFact!.evidenceId) }] },
    { type: 'section', text: { type: 'mrkdwn', text: `*Overall progress*\n${progress}  *${done}/${total} complete* (${Math.round((done / total) * 100)}%)` } },
    { type: 'section', fields: [
      metric('Done', done), metric('In Progress', count(items, 'status', 'In Progress')),
      metric('Todo', count(items, 'status', 'Todo')), metric('Urgent', urgent)
    ] }
  ]
  for (const status of groups) {
    const rows = items.filter((item) => item.status === status)
      .map((item) => `${STATUS_ICONS[status] ?? '•'} ${item.identifier ? `*${escapeSlack(item.identifier)}* — ` : ''}${escapeSlack(item.title)}${item.priority ? ` · ${PRIORITY_ICONS[item.priority] ?? ''} ${escapeSlack(item.priority)}` : ''}`.replace(/ ·  /, ' · '))
    const text = `*${escapeSlack(status)}*\n${rows.join('\n')}`
    if (text.length > 2_500) return undefined
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text } })
  }
  blocks.push({ type: 'divider' }, { type: 'context', elements: [{ type: 'mrkdwn', text: source }] })
  return blocks.length <= 20 && JSON.stringify(blocks).length <= 40_000 ? blocks : undefined
}

function materializeItems(facts: GroundedFact[]): Array<{ identifier?: string; title: string; status: string; priority: string }> {
  const byId = new Map(facts.map(({ factId, value }) => [factId, String(value)]))
  return facts.filter(({ field }) => field === 'item_title').map(({ factId, value }) => {
    const prefix = factId.replace(/:title$/, '')
    return {
      ...(byId.get(`${prefix}:identifier`) ? { identifier: byId.get(`${prefix}:identifier`) } : {}),
      title: String(value), status: byId.get(`${prefix}:status`) ?? '', priority: byId.get(`${prefix}:priority`) ?? ''
    }
  }).filter(({ title, status }) => title.length > 0 && status.length > 0)
}

function sourceContext(citations: KnowledgeEvidence[], evidenceId?: string): string {
  const citation = evidenceId ? citations.find((item) => item.evidenceId === evidenceId) : citations[0]
  if (!citation) return 'Source: authorised Huly data'
  const label = escapeSlack(truncate(citation.displayLabel || 'Space', 100))
  const url = safeCitationUrl(citation)
  return `Source: ${url ? `<${url}|${label}>` : label}`
}

function sourcesContext(citations: KnowledgeEvidence[], evidenceIds: string[]): string {
  return `Sources: ${evidenceIds.slice(0, 8).map((evidenceId) => sourceContext(citations, evidenceId).replace(/^Source: /, '')).join(' · ')}`
}

function safeCitationUrl(citation: KnowledgeEvidence): string | undefined {
  if (!citation.url || !citation.sourceId.startsWith('huly:') || /[<>|\u0000-\u0020]/.test(citation.url)) return undefined
  try {
    const url = new URL(citation.url)
    return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : undefined
  } catch { return undefined }
}

function freshness(citations: KnowledgeEvidence[], evidenceId: string): string {
  const occurredAt = citations.find((item) => item.evidenceId === evidenceId)?.occurredAt
  if (!occurredAt || Number.isNaN(Date.parse(occurredAt))) return 'Latest authorised Huly snapshot'
  return `As of ${new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(occurredAt))}`
}

function metric(label: string, value: number): Record<string, string> {
  return { type: 'mrkdwn', text: `*${label}*\n${value}` }
}
function count(items: Array<Record<string, string>>, field: string, value: string): number {
  return items.filter((item) => item[field] === value).length
}
function factValue(facts: GroundedFact[], field: GroundedFact['field']): string | undefined {
  const value = facts.find((fact) => fact.field === field)?.value
  return value === undefined ? undefined : String(value)
}
function factNumber(facts: GroundedFact[], field: GroundedFact['field']): number | undefined {
  const value = facts.find((fact) => fact.field === field)?.value
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
function isVisualSpec(value: unknown): value is SlackVisualSpec {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === 1
    && ['project_status', 'issue_detail', 'project_comparison'].includes(String((value as Record<string, unknown>).template))
}
function validFactSet(facts: GroundedFact[]): boolean {
  if (facts.length === 0 || new Set(facts.map(({ factId }) => factId)).size !== facts.length) return false
  const singleton = new Set<GroundedFact['field']>(['project', 'total_count', 'pending_count'])
  const counts = new Map<string, number>()
  for (const fact of facts) {
    if (!singleton.has(fact.field)) continue
    const key = `${fact.evidenceId}:${fact.field}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return [...counts.values()].every((count) => count === 1)
}
function validRenderedBlocks(blocks: Array<Record<string, unknown>>): boolean {
  if (blocks.length < 4 || blocks.length > 20 || JSON.stringify(blocks).length > 40_000) return false
  return blocks.every((block) => {
    if (block.type === 'divider') return Object.keys(block).length === 1
    if (block.type === 'header') {
      const text = block.text as Record<string, unknown> | undefined
      return Object.keys(block).length === 2 && text?.type === 'plain_text' && typeof text.text === 'string' && text.text.length <= 150
    }
    if (block.type === 'section') {
      const text = block.text as Record<string, unknown> | undefined
      const fields = block.fields as Array<Record<string, unknown>> | undefined
      return Object.keys(block).every((key) => ['type', 'text', 'fields'].includes(key))
        && ((typeof text?.text === 'string' && text.type === 'mrkdwn' && text.text.length <= 2_500)
          || (Array.isArray(fields) && fields.length > 0 && fields.length <= 10
            && fields.every((field) => field.type === 'mrkdwn' && typeof field.text === 'string' && field.text.length <= 200)))
    }
    if (block.type === 'context') {
      const elements = block.elements as Array<Record<string, unknown>> | undefined
      return Object.keys(block).length === 2 && Array.isArray(elements) && elements.length > 0 && elements.length <= 10
        && elements.every((element) => element.type === 'mrkdwn' && typeof element.text === 'string' && element.text.length <= 300)
    }
    return false
  })
}
function truncate(value: string, limit: number): string { return value.length <= limit ? value : `${value.slice(0, limit - 1)}…` }
function escapeSlack(value: string): string { return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') }
