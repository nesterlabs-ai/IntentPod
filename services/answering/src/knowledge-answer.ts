import type { AnswerGenerator } from './index.js'

export const MAX_KNOWLEDGE_CLAIMS = 40
export const MAX_KNOWLEDGE_ANSWER_CHARS = 20_000
export const MAX_KNOWLEDGE_EVIDENCE = 64
export const MAX_KNOWLEDGE_INPUT_CHARS = 160_000

export function failedKnowledgeAnswer(failure: NonNullable<Awaited<ReturnType<AnswerGenerator['generate']>>['failure']>) {
  const text = failure === 'evidence_limit'
    ? 'I found more relevant material than I can reliably summarize in one reply. Please narrow this to a workflow or topic so I can cover it properly.'
    : failure === 'timeout'
      ? 'I found relevant sources, but the answer took too long to generate. Please try again.'
      : 'I found relevant sources, but could not produce a verified summary. Please try again.'
  return { text, citationIds: [], failure }
}
