import type { Learning, WikiArticle } from '@nester/wiki'

export {
  applyReconciliations, reconcileLearnings,
  type Learning, type LearningCandidate, type LearningConfidence, type LearningEvidence, type LearningOption, type Reconciliation
} from '@nester/wiki'

/**
 * Renders a learning as its spine article, which everyone at the company can read.
 *
 * It carries the concept and never where it was learned: no reporting project,
 * no source path and no quote. Those identify the use case as surely as a client
 * name would. Each contributing project keeps its own evidence in a record inside
 * its cell (renderLearningRecord), readable only by that project's members.
 */
export function renderLearning(learning: Learning): string {
  const note = learning.confidence === 'provisional'
    ? '> **Provisional.** One project has reported this. Treat it as a lead until a second engagement confirms it.\n'
    : learning.confidence === 'contested'
      ? '> **Contested.** Projects have reached opposite conclusions. There is probably a condition here nobody has named yet — read both before relying on either.\n'
      : ''
  const first = learning.evidence.map((item) => item.observedAt.slice(0, 10)).filter((date) => /^\d{4}-\d{2}-\d{2}$/u.test(date)).sort()[0]
  return [
    '---',
    `title: ${learning.title}`,
    'type: learning',
    `domain: ${learning.domain}`,
    `confidence: ${learning.confidence}`,
    `status: ${learning.status}`,
    `reported_by_projects: ${learning.learnedIn.length}`,
    ...(first ? [`first_learned: ${first}`] : []),
    ...(learning.supersededBy ? [`superseded_by: ${learning.supersededBy}`] : []),
    ...(learning.replaces ? [`replaces: ${learning.replaces}`] : []),
    '---',
    '',
    `# ${learning.title}`,
    '',
    learning.lesson,
    '',
    note,
    '## What happened',
    '',
    learning.outcome,
    ...(learning.options?.length ? ['## Options considered', '', ...learning.options.map((option) => `- **${OPTION_LABEL[option.outcome]}:** ${option.name}. ${option.reason}`)] : []),
    ...(learning.tradeoffs?.length ? ['## Trade-offs', '', ...learning.tradeoffs.map((item) => `- ${item}`)] : []),
    ''
  ].filter((line) => line !== '').join('\n')
}

const OPTION_LABEL = { chosen: 'Chosen', rejected: 'Rejected', tried: 'Tried' } as const

/** Where a learning's spine article lives, relative to the spine. */
export function learningPath(learning: Pick<Learning, 'domain' | 'slug'>): string {
  return `learnings/${learning.domain}/${learning.slug}.md`
}

/**
 * Renders one project's evidence for a learning, kept inside that project's cell.
 *
 * Membership of the cell governs who reads it, exactly as for the rest of the
 * project, so a member can trace a company lesson back to what their project
 * saw without anyone else learning that the project contributed to it.
 */
export function renderLearningRecord(learning: Learning, cell: string): string {
  const evidence = learning.evidence.filter((item) => item.cell === cell)
  return [
    '---',
    `title: ${learning.title}`,
    'type: learning-record',
    `spine_learning: ${learning.domain}/${learning.slug}`,
    '---',
    '',
    `# ${learning.title}`,
    '',
    `This project contributed to the company lesson [[_spine/${learningPath(learning).replace(/\.md$/u, '')}]]. The lesson is readable by everyone at the company. This record, like the rest of the project, is readable only by its members.`,
    '',
    '## Evidence from this project',
    '',
    ...evidence.map((item) => `- ${item.source} (${item.observedAt.slice(0, 10)})\n  > ${item.quote}`),
    ''
  ].join('\n')
}

/**
 * The articles to publish for a learning: one in the spine, and one record in
 * each cell that reported it. A record is written only to its own cell.
 */
export function learningArticles(learning: Learning): { spine: WikiArticle; records: Array<{ cell: string; article: WikiArticle }> } {
  return {
    spine: { path: learningPath(learning), title: learning.title, body: renderLearning(learning), scope: 'spine' },
    records: learning.learnedIn.map((cell) => ({
      cell,
      article: { path: `learnings/${learning.slug}.md`, title: learning.title, body: renderLearningRecord(learning, cell), scope: 'cell' as const }
    }))
  }
}
