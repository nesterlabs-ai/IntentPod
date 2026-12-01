import { describe, expect, it, vi } from 'vitest'
import { DerivedKnowledgeIndex } from '@nester/knowledge'
import { AnsweringService, type IntentPlanner } from '../src/index.js'
import { OpenAICompatibleAnswerGenerator } from '../src/model-runtime.js'
import { articleRecord } from '../src/wiki-sync.js'
import { failedKnowledgeAnswer } from '../src/knowledge-answer.js'
import { renderKnowledgeAnswer } from '../src/view-renderer.js'
import { ExtractiveAnswerGenerator } from '../src/runtime.js'

const env = { DEEPSEEK_API_KEY: 'test', ANSWERING_LLM_BASE_URL: 'https://api.deepseek.com/v1', ANSWERING_LLM_MODEL: 'test', ANSWERING_LLM_RETRIES: '1' }
const records = Array.from({ length: 22 }, (_, i) => articleRecord({
  path: `WEB/process/flow-${i}.md`, title: `Flow ${i}`,
  fields: { observed: '2026-09-15' },
  body: `Employee onboarding stage ${i} requires paperwork. ${'Supporting context. '.repeat(70)}`
}, 'web'))
const evidence = records.map((record) => ({ ...record.evidence[0]!, title: record.title, text: record.text }))
const propositions = evidence.map((item, i) => ({ text: `Employee onboarding stage ${i} requires paperwork.`, evidenceIds: [item.evidenceId] }))
const response = () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ propositions }) } }] }))

describe('knowledge inventories from retrieval through presentation', () => {
  it('preserves source text beyond 4000 characters and never dumps wiki text when synthesis is unavailable', async () => {
    const record = articleRecord({ path: 'WEB/process/long.md', title: 'Long process', fields: {}, body: `${'Context. '.repeat(500)}Final exception.` }, 'web')
    expect(record.evidence[0]!.quote).toContain('Final exception.')
    await expect(new ExtractiveAnswerGenerator().generate({ question: 'Flows?', systemPolicy: '', evidence }))
      .resolves.toEqual(failedKnowledgeAnswer('provider'))
  })
  it('sends all 22 sources as intact JSON and renders all verified flows with citations', async () => {
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body))
      const sourceInput = JSON.parse(request.messages[1].content)
      expect(request.messages[1].content.length).toBeGreaterThan(16_000)
      expect(sourceInput.evidence).toHaveLength(22)
      expect(sourceInput.evidence.at(-1).evidenceId).toBe(evidence.at(-1)!.evidenceId)
      return response()
    }) as unknown as typeof globalThis.fetch
    const generator = OpenAICompatibleAnswerGenerator.fromEnv(env, fetch)!
    const planner: IntentPlanner = { plan: async () => ({
      socialActs: [], candidateEntities: [], references: [], safetyCategory: 'safe', confidence: 1,
      tasks: [{ kind: 'knowledge', operation: 'read_project_knowledge', operationMode: 'read', entityHints: [], constraints: { articleKinds: ['process'] } }]
    }), planView: vi.fn() }
    const index = new DerivedKnowledgeIndex()
    index.upsert(records)
    const service = new AnsweringService(index,
      { resolve: async () => ({ subject: 'ava', principals: ['project:web'], projectIds: ['web'] }) },
      generator, planner, undefined, undefined, undefined, undefined, undefined, async () => records)
    const result = await service.answer({ token: 'test', question: 'What all user flows are there in SampleWebustine?' })
    expect(result.status).toBe('answered')
    if (result.status !== 'answered') throw new Error(result.answer)
    expect(result.citations).toHaveLength(22)
    expect(result.view?.blocks).toHaveLength(22)
    expect(JSON.stringify(result.view?.blocks)).toContain('*22. Flow 21*')
    expect(JSON.stringify(result.view?.blocks)).toContain('Knowledge base — Flow 21')
    expect(result.answer).not.toContain('Supporting context')
    expect(planner.planView).not.toHaveBeenCalled()
  })

  it('returns an explicit unsupported reply on synthesis failure, without citations or raw evidence', async () => {
    const generator = OpenAICompatibleAnswerGenerator.fromEnv(env, vi.fn(async () => { throw new DOMException('timeout', 'TimeoutError') }) as unknown as typeof fetch)!
    const index = new DerivedKnowledgeIndex()
    index.upsert(records)
    const planner: IntentPlanner = { plan: async () => ({ socialActs: [], candidateEntities: [], references: [], safetyCategory: 'safe', confidence: 1,
      tasks: [{ kind: 'knowledge', operation: 'read', operationMode: 'read', entityHints: [], constraints: {} }] }), planView: vi.fn() }
    const service = new AnsweringService(index, { resolve: async () => ({ subject: 'ava', principals: ['project:web'], projectIds: ['web'] }) },
      generator, planner, undefined, undefined, undefined, undefined, undefined, async () => records)
    await expect(service.answer({ token: 'test', question: 'What are the flows?' })).resolves.toEqual({
      status: 'unsupported', answer: failedKnowledgeAnswer('timeout').text, citations: []
    })
    expect(planner.planView).not.toHaveBeenCalled()
  })

  it('reports an evidence budget limit rather than silently dropping later sources', async () => {
    const fetch = vi.fn()
    const generator = OpenAICompatibleAnswerGenerator.fromEnv(env, fetch as unknown as typeof globalThis.fetch)!
    await expect(generator.generate({ question: 'All flows?', systemPolicy: '', evidence: Array.from({ length: 65 }, (_, i) => ({ ...evidence[0]!, evidenceId: `ev-${i}` })) }))
      .resolves.toEqual(failedKnowledgeAnswer('evidence_limit'))
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not render uncited or altered prose and escapes Slack mentions', () => {
    const claims = [{ text: 'Employee <@U1> submits paperwork.', evidenceIds: [evidence[0]!.evidenceId], factIds: [] }]
    const titles = new Map([[evidence[0]!.evidenceId, 'New hire']])
    const rendered = renderKnowledgeAnswer(claims[0]!.text, claims, evidence, titles)
    expect(JSON.stringify(rendered?.blocks)).toContain('&lt;@U1&gt;')
    expect(renderKnowledgeAnswer('Extra uncited facts.', claims, evidence, titles)).toBeUndefined()
    expect(renderKnowledgeAnswer(claims[0]!.text, claims, [], titles)).toBeUndefined()
  })
})
