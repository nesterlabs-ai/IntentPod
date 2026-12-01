import { INDUSTRIES, TECHNOLOGIES, type Industry, type Technology } from '@nester/wiki'

/**
 * Questions about Nester rather than about one project.
 *
 * "How many healthcare projects have we done" is not a question the ExampleRetail
 * channel can answer, however it is scoped — it is a fact about the portfolio.
 * Routing it into a cell returns whatever that cell happens to contain, which is
 * a confidently wrong answer rather than a refusal.
 *
 * These are answered from the registry, which holds names, domains and dates and
 * no project content. That is what lets any employee ask them while the cells
 * stay closed to their members: learning that three healthcare projects exist
 * discloses nothing that was said in any of them.
 */

export interface SpineQuestion {
  /** 'portfolio' counts and lists projects; 'experience' asks what we have done before. */
  kind: 'portfolio' | 'experience'
  industry?: Industry
  tech?: Technology
  reason: string
}

const PORTFOLIO = new RegExp([
  '\\bhow many\\b.*\\bprojects?\\b',
  '\\bwhat\\b.*\\bprojects?\\b.*\\b(?:are (?:we )?(?:running|doing)|have we (?:done|built|delivered))\\b',
  '\\blist\\b.*\\bprojects?\\b',
  '\\bwhich (?:projects?|clients?)\\b',
  '\\ball (?:our|the) projects?\\b'
].join('|'), 'i')

const EXPERIENCE = new RegExp([
  '\\bhave we (?:ever )?(?:built|done|worked on|delivered|shipped)\\b',
  '\\bdid we (?:ever )?(?:build|do|work on)\\b',
  '\\bhave we (?:got|had) any\\b',
  '\\bany (?:prior|previous|earlier) (?:work|experience|projects?)\\b',
  '\\bhow did we (?:do|build|approach|handle) (?:this|that|it)\\b',
  '\\b(?:anything|something) like this\\b',
  '\\bbefore\\b.*\\b(?:built|done|delivered)\\b'
].join('|'), 'i')

/** Words a person uses for a domain, mapped onto the closed vocabulary. */
const INDUSTRY_WORDS: ReadonlyArray<readonly [RegExp, Industry]> = [
  [/\b(?:healthcare|health care|medical|clinical|hospitals?|patients?|senior care|elder care)\b/i, 'healthcare'],
  [/\b(?:fintech|financial|banking|payments?|lending)\b/i, 'fintech'],
  [/\b(?:retail|ecommerce|e-commerce|commerce)\b/i, 'retail'],
  [/\b(?:education|edtech|learning|schools?|universit(?:y|ies))\b/i, 'education'],
  [/\b(?:nonprofit|non-profit|ngo|charity)\b/i, 'nonprofit'],
  [/\b(?:logistics|supply chain|shipping|fleet)\b/i, 'logistics'],
  [/\b(?:media|publishing|content|streaming)\b/i, 'media'],
  [/\b(?:public sector|government|govt|municipal)\b/i, 'public-sector']
]

// A trailing s? throughout: people ask about "agents" and "mobile apps", and a
// word boundary after the singular silently misses every plural.
const TECH_WORDS: ReadonlyArray<readonly [RegExp, Technology]> = [
  [/\b(?:voice|speech|telephony|ivr|audio|asr|tts)\b/i, 'voice'],
  [/\b(?:web|websites?|landing pages?|frontend|front-end)\b/i, 'web'],
  [/\b(?:mobile|ios|android|apps?)\b/i, 'mobile'],
  [/\b(?:agents?|agentic|llms?|ai assistants?|chatbots?)\b/i, 'agents'],
  [/\b(?:data|analytics|pipelines?|warehouse|etl)\b/i, 'data'],
  [/\b(?:infra|infrastructure|devops|deployments?|kubernetes)\b/i, 'infra'],
  [/\b(?:design|branding|brand|visual|ux|ui)\b/i, 'design'],
  [/\b(?:integrations?|apis?|webhooks?)\b/i, 'integration']
]

function firstMatch<T>(question: string, pairs: ReadonlyArray<readonly [RegExp, T]>): T | undefined {
  return pairs.find(([pattern]) => pattern.test(question))?.[1]
}

export function resolveSpineQuestion(question: string): SpineQuestion | undefined {
  const industry = firstMatch(question, INDUSTRY_WORDS)
  const tech = firstMatch(question, TECH_WORDS)
  const isPortfolio = PORTFOLIO.test(question)
  const isExperience = EXPERIENCE.test(question)
  if (!isPortfolio && !isExperience) return undefined
  // An experience question with no domain named — "have we done this before" —
  // cannot be answered from the registry, which knows domains rather than
  // resemblance. Falling through leaves it to the cell, which at least holds
  // the "this" the asker is pointing at.
  if (isExperience && industry === undefined && tech === undefined) return undefined
  return {
    kind: isPortfolio ? 'portfolio' : 'experience',
    ...(industry ? { industry } : {}),
    ...(tech ? { tech } : {}),
    reason: isPortfolio ? 'asked what projects exist' : 'asked whether we have done this kind of work before'
  }
}

export const VOCABULARY = { INDUSTRIES, TECHNOLOGIES }
