import { buildCellRegistry, findIdentifyingLeaks, renderRegistry, selectCells, type Industry, type Technology, type WikiCellReader } from '@nester/wiki'
import type { KnowledgeEvidence } from '@nester/knowledge'

import { resolveSpineQuestion, type SpineQuestion } from './spine-questions.js'

/**
 * Answers questions about Nester's portfolio, outside any single project.
 *
 * The auth split is the whole point. A cell answers to its members because a
 * meeting is confidential; the registry answers to any employee because the
 * existence of a project, the industry it served and when it ran are facts about
 * Nester rather than about a client. Someone can learn three healthcare projects
 * exist and still be unable to read any of them.
 *
 * So this deliberately runs before channel scoping. "How many healthcare
 * projects have we done" asked in the ExampleRetail channel is not an ExampleRetail
 * question, and narrowing it to that cell would answer a portfolio question from
 * one project's notes.
 */

export interface SpineAnswer {
  answer: string
  /** Cells the answer drew on, so a member can follow up inside one. */
  cells: string[]
}

export interface SpineAnswerer {
  /** Production path: the independent intent planners supply this closed plan. */
  answerPlan(question: SpineQuestion): Promise<SpineAnswer>
  /** Legacy adapter retained for callers/tests; the Slack graph does not use it. */
  answer(question: string): Promise<SpineAnswer | undefined>
  /** Deidentified, reviewed organisational lessons available to any resolved employee. */
  learningEvidence(filter?: { industry?: Industry; technology?: Technology }): Promise<Array<KnowledgeEvidence & { title: string; text: string }>>
}

/** Sections of a spine learning that state the concept. Anything else, such as who reported it, is not served. */
const PUBLIC_SECTIONS = new Set(['what happened', 'options considered', 'trade-offs'])

/**
 * The part of a learning everyone may read: the lesson, its confidence note and
 * what happened. Earlier renderings listed each reporting project with a quote
 * under "Reported by"; that section, and any other, is dropped here.
 */
export function publicLearningBody(body: string): string {
  const [preamble = '', ...sections] = body.split(/^## /mu)
  const kept = sections.filter((section) => PUBLIC_SECTIONS.has((section.split('\n')[0] ?? '').trim().toLowerCase()))
  return [preamble.trimEnd(), ...kept.map((section) => `## ${section.trimEnd()}`)].filter((part) => part !== '').join('\n\n')
}

function describe(spine: SpineQuestion): string {
  const parts = [spine.industry, spine.tech].filter((value) => value !== undefined)
  return parts.length > 0 ? parts.join(' ') : 'all'
}

export function createSpineAnswerer(reader: WikiCellReader): SpineAnswerer {
  const answerPlan = async (spine: SpineQuestion): Promise<SpineAnswer> => {
    const registry = await buildCellRegistry(reader)
    const matching = selectCells(registry, {
      ...(spine.industry ? { industry: spine.industry } : {}),
      ...(spine.tech ? { tech: spine.tech } : {})
    })

    if (matching.length === 0) {
      // Saying none rather than saying nothing: "we have not done fintech
      // work" is an answer, and a useful one.
      const unclassified = registry.cells.filter(({ industry, tech }) => industry.length === 0 && tech.length === 0)
      const caveat = unclassified.length > 0
        ? ` ${unclassified.length} project${unclassified.length === 1 ? ' is' : 's are'} not yet classified, so this may be incomplete.`
        : ''
      return { answer: `No ${describe(spine)} projects are recorded.${caveat}`, cells: [] }
    }

    const heading = spine.kind === 'portfolio'
      ? `${matching.length} ${describe(spine)} project${matching.length === 1 ? '' : 's'}:`
      : `Yes — ${matching.length} ${describe(spine)} project${matching.length === 1 ? '' : 's'} to draw on:`
    // Names, domains and dates only. No article content crosses into an
    // answer a non-member can read.
    return {
      answer: `${heading}\n${renderRegistry(registry, matching)}`,
      cells: matching.map(({ cell }) => cell)
    }
  }
  return {
    answerPlan,
    async learningEvidence(filter = {}) {
      const wanted = new Set<string>()
      if (filter.industry) wanted.add(filter.industry)
      if (filter.technology) wanted.add(filter.technology)
      const declared = [...(await reader.declarations()).entries()]
      // Whole names only. Derivation already refused a lesson using any word of
      // its own client's name; applying that to every client here would drop
      // every lesson that says "health" because one client is called Acme Health.
      const terms = {
        clients: [], people: [], cells: [],
        projects: declared.flatMap(([cell, item]) => [...(item.client ? [item.client] : []), ...(item.name !== cell ? [item.name] : [])]),
        repositories: declared.flatMap(([, item]) => item.repositories ?? [])
      }
      // Project codes are matched exactly as written, so a WEB project does not hide every lesson about the web.
      const codes = declared.map(([cell]) => new RegExp(`(?<![\\p{L}\\p{N}])${cell.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\p{L}\\p{N}])`, 'u'))
      return (await reader.spine())
        .filter(({ fields, path }) => (fields.type === 'learning' || path.includes('/learnings/'))
          && fields.status !== 'superseded'
          && (wanted.size === 0 || wanted.has(fields.domain ?? '')))
        .map((article) => ({ article, text: `${article.title}\n\n${publicLearningBody(article.body)}`.trim().slice(0, 4_000) }))
        // Checked again as it is served, against every project's declared names:
        // a lesson written before the check existed, or edited by hand, must not
        // reach a reader who cannot open the project it names.
        .filter(({ text }) => findIdentifyingLeaks(text, terms).length === 0 && !codes.some((code) => code.test(text)))
        .slice(0, 8)
        .map(({ article, text }) => {
          const date = article.fields.first_learned
          return {
            evidenceId: `wiki:${article.path}`, sourceId: `wiki:${article.path}`,
            occurredAt: date && /^\d{4}-\d{2}-\d{2}$/u.test(date) ? `${date}T00:00:00.000Z` : new Date(0).toISOString(),
            quote: text, title: article.title, text, semanticRole: 'declarative' as const,
            displayLabel: `Company learning — ${article.title}`
          }
        })
    },
    async answer(question: string): Promise<SpineAnswer | undefined> {
      const spine = resolveSpineQuestion(question)
      if (spine === undefined) return undefined
      return answerPlan(spine)
    }
  }
}
