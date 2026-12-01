import { describe, expect, it } from 'vitest'

import { buildExecutionPlan, isUtteranceUnderstanding, type UtteranceUnderstanding } from '../src/agents.js'

const compound: UtteranceUnderstanding = {
  socialActs: ['greeting'],
  tasks: [
    { kind: 'tracker', operation: 'read_status', operationMode: 'read', entityHints: ['Leadership'] },
    { kind: 'meeting', operation: 'read_decisions', operationMode: 'read', entityHints: ['Leadership'] }
  ],
  candidateEntities: [{ kind: 'project', value: 'Leadership' }],
  references: [],
  requestedShape: 'grouped',
  safetyCategory: 'safe',
  confidence: 0.98
}

describe('LLM understanding schema and bounded execution plan', () => {
  it('accepts a compound typed read plan and preserves independent specialist work', () => {
    expect(isUtteranceUnderstanding(compound)).toBe(true)
    const nodes = buildExecutionPlan(compound, ['leadership']).nodes
    expect(nodes.map(({ agent }) => agent))
      .toEqual(['SocialAgent', 'TrackerAgent', 'MeetingDecisionAgent'])
    expect(nodes.map(({ timeoutMs }) => timeoutMs)).toEqual([10_000, 10_000, 10_000])
    expect(buildExecutionPlan({
      ...compound, socialActs: [], tasks: [compound.tasks[0]!],
      candidateEntities: [{ kind: 'issue', value: 'Orbit' }]
    }, ['leadership']).nodes[0]?.timeoutMs).toBe(45_000)
  })

  it('rejects malformed, low-trust, or over-fanout model output before execution', () => {
    expect(isUtteranceUnderstanding({ ...compound, confidence: Number.NaN })).toBe(false)
    expect(isUtteranceUnderstanding({ ...compound, tasks: [...compound.tasks, compound.tasks[0], compound.tasks[0]] })).toBe(false)
    expect(isUtteranceUnderstanding({ ...compound, tasks: [{ ...compound.tasks[0], operationMode: 'write' }] })).toBe(false)
  })

  it('rejects unknown keys at every level of the closed model schema', () => {
    expect(isUtteranceUnderstanding({ ...compound, intent: 'tracker' })).toBe(false)
    expect(isUtteranceUnderstanding({ ...compound, tasks: [{ ...compound.tasks[0], intent: 'tracker' }] })).toBe(false)
    expect(isUtteranceUnderstanding({ ...compound, candidateEntities: [{ ...compound.candidateEntities[0], intent: 'project' }] })).toBe(false)
  })

  it('accepts bounded semantic constraints and rejects invented filter fields', () => {
    const task = compound.tasks[0]!
    expect(isUtteranceUnderstanding({
      ...compound,
      tasks: [{ ...task, constraints: {
        answerMode: 'briefing', trackerState: 'open', ownership: 'unassigned', due: 'overdue', lastDays: 7
      } }]
    })).toBe(true)
    expect(isUtteranceUnderstanding({
      ...compound, tasks: [{ ...task, constraints: { databaseQuery: 'select * from secrets' } }]
    })).toBe(false)
    expect(isUtteranceUnderstanding({
      ...compound, tasks: [{ ...task, constraints: { timeRange: 'today', onDate: '2026-09-08' } }]
    })).toBe(false)
    expect(isUtteranceUnderstanding({
      ...compound, tasks: [{ ...task, kind: 'portfolio', constraints: {
        portfolioMode: 'experience', industry: 'healthcare', technology: 'voice'
      } }]
    })).toBe(true)
    expect(isUtteranceUnderstanding({
      ...compound, tasks: [{ ...task, kind: 'portfolio', constraints: { industry: 'made-up-sector' } }]
    })).toBe(false)
    expect(isUtteranceUnderstanding({
      ...compound, tasks: [{ ...task, kind: 'clarify', constraints: { capability: 'transcript_upload' } }]
    })).toBe(true)
  })

  it('routes portfolio plans to the registry specialist without Tracker retrieval', () => {
    const portfolio: UtteranceUnderstanding = {
      socialActs: [], references: [], candidateEntities: [], safetyCategory: 'safe', confidence: 0.99,
      tasks: [{ kind: 'portfolio', operation: 'list_experience', operationMode: 'read', entityHints: [], constraints: {
        portfolioMode: 'experience', industry: 'healthcare'
      } }]
    }
    expect(buildExecutionPlan(portfolio, ['private-project']).nodes).toEqual([expect.objectContaining({
      agent: 'PortfolioAgent', retrieval: 'none'
    })])
  })

  it('accepts only closed trusted-time clock operations', () => {
    const clock: UtteranceUnderstanding = {
      socialActs: [], references: [], candidateEntities: [], safetyCategory: 'safe', confidence: 0.99,
      tasks: [{ kind: 'clock', operation: 'current_date', operationMode: 'read', entityHints: [], constraints: {} }]
    }
    expect(isUtteranceUnderstanding(clock)).toBe(true)
    expect(buildExecutionPlan(clock, ['private-project']).nodes).toEqual([expect.objectContaining({
      agent: 'ClockAgent', retrieval: 'none'
    })])
    expect(isUtteranceUnderstanding({
      ...clock, tasks: [{ ...clock.tasks[0]!, operation: 'current_weather' }]
    })).toBe(false)
  })

  it('does not contain a static semantic utterance classifier', async () => {
    const source = await import('node:fs/promises').then(({ readFile }) => readFile(new URL('../src/agents.ts', import.meta.url), 'utf8'))
    expect(source).not.toMatch(/taskPatterns|recogniseSafety|understandUtterance/)
  })
})
