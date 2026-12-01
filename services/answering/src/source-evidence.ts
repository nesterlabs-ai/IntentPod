import type { KnowledgeEvidence } from '@nester/knowledge'

export type SanitizedSourceEvidence = KnowledgeEvidence & { title: string; text: string }

const CONTROL_MODALS = new Set(['must', 'need', 'needs', 'shall', 'should'])
const INTERROGATIVES = new Set(['how', 'what', 'when', 'where', 'which', 'who', 'why'])

export function sanitizeSourceEvidence(value: SanitizedSourceEvidence): SanitizedSourceEvidence | undefined {
  if (value.trackerIssueFacts) {
    const text = renderTrackerIssueFacts(value.trackerIssueFacts)
    return { ...value, text, quote: text }
  }
  if (value.trackerFacts) {
    const text = renderTrackerFacts(value.trackerFacts, value.quote)
    return { ...value, text, quote: text }
  }
  if (value.semanticRole === 'declarative') {
    const quote = value.quote.trim()
    return quote ? { ...value, text: quote, quote } : undefined
  }
  return undefined
}

export function isStructurallySafeConversationText(value: string): boolean {
  const clauses = sourceClauses(value).map((clause) => clause.trim())
  return clauses.length > 0 && clauses.every((clause) => {
    const tokens = words(clause)
    if (tokens.length === 0 || tokens[0] === 'you' || tokens[0] === 'your') return false
    if (clause.endsWith('?') && INTERROGATIVES.has(tokens[0]!)) return true
    return tokens.length <= 4 && !tokens.includes('and') && !tokens.includes('to')
      && !tokens.some((token) => CONTROL_MODALS.has(token))
  })
}

function sourceClauses(value: string): string[] {
  return value.match(/[^.!?;\n]+[.!?;]?/g) ?? []
}

function words(value: string): string[] {
  return value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

function renderTrackerFacts(facts: NonNullable<KnowledgeEvidence['trackerFacts']>, quote: string): string {
  const pending = facts.pendingItems.length === 0 ? 'No current non-done issues.'
    : `Currently in progress or todo: ${facts.pendingItems.map(({ title, status, priority }) => `${title} (${status}, ${priority})`).join('; ')}.`
  const triage = facts.triageInbox
    ? ` Triage hygiene measured ${facts.triageInbox.measuredAt}: ${facts.triageInbox.staleCount} of ${facts.pendingItems.length} pending items have had no update for at least ${facts.triageInbox.staleAfterDays} days; oldest pending age ${facts.triageInbox.oldestPendingAgeDays} full days.`
    : ''
  const fallback = `Project ${facts.projectName} status — ${facts.totalCount} total. ${pending}${triage}`
  const prefix = `Project ${facts.projectName} status — ${facts.totalCount} total`
  const statusCounts = facts.totalCount === 0 ? '' : '(?:: \\d+ [^,.;]+(?:, \\d+ [^,.;]+)*)?'
  return new RegExp(`^${escapeRegExp(prefix)}${statusCounts}\\. ${escapeRegExp(pending + triage)}$`, 'u').test(quote)
    ? quote : fallback
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function renderTrackerIssueFacts(facts: NonNullable<KnowledgeEvidence['trackerIssueFacts']>): string {
  const assignee = facts.assignee.state === 'assigned' ? ` Assigned to ${facts.assignee.displayName}.`
    : facts.assignee.state === 'unassigned' ? ' Unassigned.' : ' Assignee unresolved.'
  const dueDate = facts.dueDate ? ` Due: ${facts.dueDate}.` : ''
  return `${facts.projectName} issue ${facts.identifier}: ${facts.title}. Status: ${facts.status}. Priority: ${facts.priority}.${assignee}${dueDate}`
}
