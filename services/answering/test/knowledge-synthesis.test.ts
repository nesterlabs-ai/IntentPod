import { describe, expect, it, vi } from 'vitest'
import { DerivedKnowledgeIndex } from '@nester/knowledge'
import { OpenAICompatibleAnswerGenerator } from '../src/model-runtime.js'
import { AnsweringService, type IntentPlanner } from '../src/index.js'
import { attestKnowledge, parseKnowledgeSections, validateVerifiedKnowledge, renderKnowledgeText, knowledgeReviewApproved, type KnowledgeSection } from '../src/knowledge-synthesis.js'
import { renderGroupedKnowledgeAnswer } from '../src/view-renderer.js'

const env = { DEEPSEEK_API_KEY: 'test', ANSWERING_LLM_BASE_URL: 'https://api.deepseek.com/v1', ANSWERING_LLM_MODEL: 'test', ANSWERING_LLM_RETRIES: '1' }
const source = (evidenceId: string, quote: string) => ({ evidenceId, sourceId: `wiki:project/${evidenceId}.md`, title: evidenceId,
  text: quote, quote, occurredAt: '2026-09-15T00:00:00.000Z', semanticRole: 'declarative' as const })
const evidence = [source('director', 'Tom forwards applications to the director. The director authorizes scheduling.'),
  source('interview', 'Tom arranges interviews after approval. Managers interview candidates and make offers.'),
  source('audit', 'Sam wants an audit capability; it does not exist yet.'),
  source('systems', 'Access and scheduling are separate. Emergency contacts are copied manually.')]
const sections: KnowledgeSection[] = [
  { title: 'Recruitment and hiring', kind: 'workflow', summary: 'Director approval leads to interview scheduling, manager interviews and offers.', evidenceIds: ['director', 'interview'] },
  { title: 'Administrative audit access', kind: 'proposal', summary: 'Sam requested an audit capability that is not yet available.', evidenceIds: ['audit'] },
  { title: 'Separate HR systems', kind: 'technical', summary: 'Emergency contacts require manual transfer between separate systems.', evidenceIds: ['systems'] }
]
const approval = (items = sections) => ({ sections: items.map((_, index) => ({ id: `section-${index + 1}`, supported: true })), coverageComplete: true })
const reply = (value: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }))

describe('question-led semantic composition', () => {
  it('merges related source articles, reviews all sections, then renders grouped headings and citations', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(reply({ sections })).mockResolvedValueOnce(reply(approval()))
    const generator = OpenAICompatibleAnswerGenerator.fromEnv(env, fetch as unknown as typeof globalThis.fetch)!
    const planner: IntentPlanner = { plan: async () => ({ socialActs: [], candidateEntities: [], references: [], safetyCategory: 'safe', confidence: 1,
      tasks: [{ kind: 'knowledge', operation: 'read', operationMode: 'read', entityHints: [], constraints: {} }] }), planView: vi.fn() }
    const records = evidence.map((item) => ({ id: item.sourceId, projectId: 'p', allowedPrincipals: ['project:p'], kind: 'document' as const, title: item.title, text: item.quote, evidence: [item] }))
    const index = new DerivedKnowledgeIndex()
    index.upsert(records)
    const service = new AnsweringService(index, { resolve: async () => ({ subject: 'user', principals: ['project:p'], projectIds: ['p'] }) },
      generator, planner, undefined, undefined, undefined, undefined, undefined, async () => records)
    const result = await service.answer({ token: 'test', question: 'What user flows exist?' })
    expect(result.status).toBe('answered')
    if (result.status !== 'answered') throw new Error(result.answer)
    expect(result.answer).toContain('Recruitment and hiring')
    expect(result.answer).toContain('Proposals')
    expect(result.citations).toHaveLength(4)
    expect(result.view?.blocks?.filter(({ type }) => type === 'header')).toHaveLength(3)
    expect(fetch).toHaveBeenCalledTimes(2)
    const reviewInput = JSON.parse(JSON.parse(String(fetch.mock.calls[1]![1].body)).messages[1].content)
    expect(reviewInput.evidence).toHaveLength(4)
    expect(reviewInput.sections[0].evidenceIds).toEqual(['director', 'interview'])
    expect(planner.planView).not.toHaveBeenCalled()
  })

  it.each([
    ['discovery', 'What did discovery establish?', 'answer', 'Existing behavior', 'Contact details are entered manually.'],
    ['standup', 'Summarize the standup.', 'action', 'Next step', 'Ava will run the integration test.'],
    ['status meeting', 'What status was reported in the meeting?', 'risk', 'Reported blocker', 'The integration test was blocked by unavailable credentials.'],
    ['decisions', 'What did we decide?', 'decision', 'Selected approach', 'The team agreed to retain the existing database.'],
    ['open questions', 'What remains unresolved?', 'open_question', 'Ownership', 'Ownership of the integration remains unresolved.']
  ] as const)('supports %s questions without forcing workflow categories', async (_case, question, kind, title, summary) => {
    const items: KnowledgeSection[] = [{ title, kind, summary, evidenceIds: ['source'] }]
    const fetch = vi.fn().mockResolvedValueOnce(reply({ sections: items })).mockResolvedValueOnce(reply(approval(items)))
    const generator = OpenAICompatibleAnswerGenerator.fromEnv(env, fetch as unknown as typeof globalThis.fetch)!
    const result = await generator.generate({ question, systemPolicy: '', evidence: [source('source', summary)] })
    expect(result.failure).toBeUndefined()
    expect(result.knowledge?.sections[0]?.kind).toBe(kind)
    expect(result.text).not.toContain('Documented workflows')
    expect(validateVerifiedKnowledge(question, result.text, result.knowledge!, [source('source', summary)])).toBe(true)
  })

  it.each([
    { ...approval(), coverageComplete: false },
    { ...approval(), sections: approval().sections.map((x, i) => ({ ...x, supported: i !== 1 })) },
    { ...approval(), sections: [approval().sections[0], approval().sections[0], approval().sections[2]] },
    { sections: [], coverageComplete: true }
  ])('fails closed on unsupported, incomplete or malformed independent review', async (review) => {
    const fetch = vi.fn().mockResolvedValueOnce(reply({ sections })).mockResolvedValueOnce(reply(review))
    const result = await OpenAICompatibleAnswerGenerator.fromEnv(env, fetch as unknown as typeof globalThis.fetch)!
      .generate({ question: 'All flows?', systemPolicy: '', evidence })
    expect(result.failure).toBe('validation')
    expect(result.citationIds).toEqual([])
    expect(result.text).not.toContain('Director approval')
  })

  it('binds the review to the question, text, source content, section titles and categories', () => {
    const question = 'What are the flows?'
    const verified = attestKnowledge(question, sections, evidence, approval())
    const text = renderKnowledgeText(sections)
    expect(validateVerifiedKnowledge(question, text, verified, evidence)).toBe(true)
    expect(validateVerifiedKnowledge('Another question', text, verified, evidence)).toBe(false)
    expect(validateVerifiedKnowledge(question, `${text} Invented.`, verified, evidence)).toBe(false)
    expect(validateVerifiedKnowledge(question, text, verified, evidence.map((x) => ({ ...x, quote: 'Changed source.' })))).toBe(false)
    expect(validateVerifiedKnowledge(question, text, verified, evidence.map((x) => ({ ...x, occurredAt: '2026-09-16T00:00:00.000Z' })))).toBe(false)
    const altered = { ...verified, sections: sections.map((section) => section.kind === 'proposal' ? { ...section, kind: 'workflow' as const } : section) }
    expect(validateVerifiedKnowledge(question, renderKnowledgeText(altered.sections), altered, evidence)).toBe(false)
    expect(validateVerifiedKnowledge(question, text, { ...verified, verification: '0'.repeat(64) }, evidence)).toBe(false)
    expect(knowledgeReviewApproved(approval(), sections)).toBe(true)
  })

  it('rejects invented citations before requesting semantic review', () => {
    expect(parseKnowledgeSections({ sections: [{ ...sections[0], evidenceIds: ['invented'] }] }, evidence)).toBeUndefined()
  })

  it('allows equivalent numerical wording while requiring semantic review of numerical claims', async () => {
    const items: KnowledgeSection[] = [{ title: 'Reporting effort', kind: 'answer', summary: 'Reporting takes 15 minutes.', evidenceIds: ['source'] }]
    const fetch = vi.fn().mockResolvedValueOnce(reply({ sections: items })).mockResolvedValueOnce(reply(approval(items)))
    const result = await OpenAICompatibleAnswerGenerator.fromEnv(env, fetch as unknown as typeof globalThis.fetch)!
      .generate({ question: 'How long does reporting take?', systemPolicy: '', evidence: [source('source', 'Reporting takes fifteen minutes.')] })
    expect(result.failure).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(2)
    fetch.mockResolvedValueOnce(reply({ sections: [{ ...items[0], summary: 'Reporting takes 14 minutes.' }] }))
      .mockResolvedValueOnce(reply({ sections: [{ id: 'section-1', supported: false }], coverageComplete: true }))
    const rejected = await OpenAICompatibleAnswerGenerator.fromEnv(env, fetch as unknown as typeof globalThis.fetch)!
      .generate({ question: 'How long does reporting take?', systemPolicy: '', evidence: [source('source', 'Reporting takes fifteen minutes.')] })
    expect(rejected.failure).toBe('validation')
  })

  it.each([true, false])('permits one evidence-based revision and requires its independent approval (%s)', async (approved) => {
    const draft = sections.map((item, index) => index === 1 ? { ...item, kind: 'workflow' as const } : item)
    const rejection = { sections: draft.map((_, index) => ({ id: `section-${index + 1}`, supported: index !== 1,
      reason: index === 1 ? 'Audit access is requested, not an existing workflow.' : 'Supported.' })), coverageComplete: true, coverageIssues: [] }
    const fetch = vi.fn().mockResolvedValueOnce(reply({ sections: draft })).mockResolvedValueOnce(reply(rejection))
      .mockResolvedValueOnce(reply({ sections })).mockResolvedValueOnce(reply(approved ? approval() : rejection))
    const result = await OpenAICompatibleAnswerGenerator.fromEnv(env, fetch as unknown as typeof globalThis.fetch)!
      .generate({ question: 'All flows?', systemPolicy: '', evidence })
    expect(fetch).toHaveBeenCalledTimes(4)
    const revisionInput = JSON.parse(JSON.parse(String(fetch.mock.calls[2]![1].body)).messages[1].content)
    expect(revisionInput.evidence).toHaveLength(4)
    expect(revisionInput.reviewFeedback[0]).toContain('requested')
    if (approved) expect(result.knowledge?.sections[1]?.kind).toBe('proposal')
    else expect(result.failure).toBe('validation')
  })

  it('keeps composition and review inside the original synthesis deadline', async () => {
    vi.useFakeTimers()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms)
      return controller.signal
    })
    try {
      const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>((resolve) => setTimeout(() => resolve(reply({ sections })), 80)))
        .mockImplementationOnce((_url, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
        }))
      const result = OpenAICompatibleAnswerGenerator.fromEnv({ ...env, ANSWERING_LLM_TIMEOUT_MS: '100' }, fetch as unknown as typeof globalThis.fetch)!
        .generate({ question: 'All flows?', systemPolicy: '', evidence })
      await vi.advanceTimersByTimeAsync(100)
      expect((await result).failure).toBe('timeout')
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      timeout.mockRestore()
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('preserves all grouped citations and a complete plain-text fallback', () => {
    const sources = Array.from({ length: 12 }, (_, i) => source(`ev-${i}`, 'Known fact.'))
    const items: KnowledgeSection[] = [{ title: 'Grouped workflow', kind: 'workflow', summary: 'Known fact.', evidenceIds: sources.map(({ evidenceId }) => evidenceId) }]
    const text = renderKnowledgeText(items)
    const rendered = renderGroupedKnowledgeAnswer(text, items, sources)
    expect(rendered?.fallbackText).toBe(text)
    expect(rendered?.blocks?.filter(({ type }) => type === 'context')).toHaveLength(2)
    expect(renderGroupedKnowledgeAnswer('Changed facts.', items, sources)).toBeUndefined()
  })
})
