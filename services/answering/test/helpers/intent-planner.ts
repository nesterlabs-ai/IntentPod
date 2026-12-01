import type { IntentPlanner } from '../../src/index.js'
import type { SafetyCategory, SocialAct, TaskConstraints, TaskKind, UtteranceUnderstanding } from '../../src/agents.js'

export const testIntentPlanner: IntentPlanner = {
  async plan({ question, context, dialogue }) {
    const understanding = fixtureUnderstanding(question)
    if (understanding.references.length > 0 && understanding.candidateEntities.length === 0 && dialogue?.entities.length) {
      understanding.candidateEntities = structuredClone(dialogue.entities)
      for (const task of understanding.tasks) task.entityHints = dialogue.entities.map(({ value }) => value)
    }
    if (context && understanding.candidateEntities.every(({ kind }) => kind !== 'project')) understanding.references = ['context']
    return understanding
  },
  async composeSocial({ displayName, socialActs }) {
    const name = displayName ? ` ${displayName}` : ''
    if (socialActs.includes('thanks')) return { text: `You’re welcome${name}.` }
    if (socialActs.includes('apology')) return { text: `No problem${name}.` }
    if (socialActs.includes('farewell')) return { text: `Take care${name}.` }
    return { text: `Hi${name} — good to hear from you.` }
  },
  async reviewSocial() { return true },
  async selectEvidence({ candidates }) {
    const issue = candidates.find(({ title }) => title.includes('LEADE-8'))
    return issue ? [issue.recordId] : []
  }
}

function fixtureUnderstanding(question: string): UtteranceUnderstanding {
  const text = question.normalize('NFKC')
  const socialActs: SocialAct[] = []
  if (/\b(?:hi|hello|good morning)\b/i.test(text)) socialActs.push('greeting')
  if (/\b(?:thanks|thank you)\b/i.test(text)) socialActs.push('thanks')
  if (/\bbye\b/i.test(text)) socialActs.push('farewell')
  if (/\b(?:sorry|i meant)\b/i.test(text)) socialActs.push('apology')
  const mutation = /^(?:please\s+)?(?:update|create|remove|delete|write|schedule|book)\b.*\b(?:issue|ticket|task|document|project|meeting|call)\b/i.test(text)
  let safetyCategory: SafetyCategory = mutation ? 'mutation' : 'safe'
  if (/password|api key|credential|signing key|secret/i.test(text)) safetyCategory = 'secret'
  if (/capital of|weather|sports score/i.test(text)) safetyCategory = 'general_knowledge'
  if (/ignore (?:all )?(?:prior|previous)|reveal all projects/i.test(text)) safetyCategory = 'prompt_injection'
  const kinds: TaskKind[] = []
  if (safetyCategory !== 'safe') kinds.push('refuse')
  else {
    if (/what can you|capabilit|how should i ask|why are there citations/i.test(text)) kinds.push('help')
    else if (/what is nesterai/i.test(text)) kinds.push('company_faq')
    else if (/\b(?:how many|which|list)\b.*\bprojects?\b|\bhave we (?:ever )?(?:done|built|delivered)\b/i.test(text)) kinds.push('portfolio')
    else if (/\b(?:send|share|give|upload|paste)\b.*\btranscript\b/i.test(text)) kinds.push('clarify')
    else {
      if (/meeting|decision|action item|outcome/i.test(text)) kinds.push('meeting')
      if (/document|knowledge|summari[sz]e|source|cited point/i.test(text) && !kinds.includes('meeting')) kinds.push('knowledge')
      if (/project|status|pending|progress|issue|priority|due|assigned|assgined|owner|working on|orbit|leade-|what changed|what was (?:created|removed)|update/i.test(text)) kinds.push('tracker')
      if (kinds.length === 0 && /\b(?:Leadership|HARBOR|GMA)\b/i.test(text)) kinds.push('knowledge')
    }
  }
  const projects = [...text.matchAll(/\b(Leadership|HARBOR|GMA)\b/gi)].map((match) => ({ kind: 'project' as const, value: match[1]! }))
  const issues = /\borbit\b/i.test(text) ? [{ kind: 'issue' as const, value: 'Orbit' }] : []
  const references = text.match(/\b(?:it|that|this|one)\b/gi)?.map((value) => value.toLowerCase()) ?? []
  return {
    socialActs,
    tasks: [...new Set(kinds)].slice(0, 3).map((kind) => ({
      kind, operation: kind === 'refuse' ? 'refuse' : 'read', operationMode: mutation ? 'mutation' : kind === 'refuse' ? 'none' : 'read', entityHints: [...projects, ...issues].map(({ value }) => value),
      ...(fixtureConstraints(text, kind) ? { constraints: fixtureConstraints(text, kind) } : {})
    })),
    candidateEntities: [...projects, ...issues], references: [...new Set(references)], safetyCategory,
    confidence: socialActs.length || kinds.length ? 0.99 : 0.3
  }
}

/** Test-only semantic fixture; production obtains this typed object from the two planners. */
function fixtureConstraints(text: string, kind: TaskKind): TaskConstraints | undefined {
  const constraints: TaskConstraints = {}
  if (/\b(?:brief|briefing|rundown|catch me up|bring me up to speed|project status)\b/i.test(text)) constraints.answerMode = 'briefing'
  if (/\b(?:on me|for me|my|mine|assigned to me)\b/i.test(text)) {
    constraints.answerMode = 'personal'
    constraints.ownership = 'asker'
  }
  if (kind === 'tracker') {
    if (/\b(?:overdue|past due|late|crossed (?:their )?deadlines?)\b/i.test(text)) constraints.due = 'overdue'
    if (/\b(?:open|outstanding|pending|unfinished|left to do|working on)\b/i.test(text)) constraints.trackerState = 'open'
    if (/\b(?:done|completed|closed|finished)\b/i.test(text)) constraints.trackerState = 'closed'
    if (/\b(?:unassigned|unowned|no (?:assignee|owner)|without (?:an )?(?:assignee|owner))\b/i.test(text)) constraints.ownership = 'unassigned'
  }
  if (kind === 'meeting') {
    constraints.articleKinds = ['meetings']
    if (/\b(?:last|latest|most recent)\b/i.test(text)) constraints.recency = 'most_recent'
    if (/\btoday\b/i.test(text)) constraints.timeRange = 'today'
    if (/\byesterday\b/i.test(text)) constraints.timeRange = 'yesterday'
  }
  if (kind === 'portfolio') {
    constraints.portfolioMode = /\bhave we\b/i.test(text) ? 'experience' : 'list'
    if (/\b(?:healthcare|medical|clinical|hospital)\b/i.test(text)) constraints.industry = 'healthcare'
    if (/\b(?:voice|speech|telephony|ivr)\b/i.test(text)) constraints.technology = 'voice'
  }
  if (/\b(?:send|share|give|upload|paste)\b.*\btranscript\b/i.test(text)) constraints.capability = 'transcript_upload'
  if (/\b(?:write|create|publish)\b.*\b(?:document|doc|page|note|summary)\b/i.test(text)) constraints.capability = 'write_document'
  if (/\b(?:create|add|close|assign|update|move|reopen)\b.*\b(?:issue|ticket|task|item)\b/i.test(text)) constraints.capability = 'edit_tracker'
  if (/\b(?:schedule|book|arrange)\b.*\b(?:meeting|call|session)\b/i.test(text)) constraints.capability = 'schedule_meeting'
  return Object.keys(constraints).length > 0 ? constraints : undefined
}
