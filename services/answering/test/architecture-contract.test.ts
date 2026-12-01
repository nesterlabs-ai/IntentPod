import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')

describe('conversational architecture contract', () => {
  it('keeps synthetic scenarios and the typed conversation architecture consistent', async () => {
    const matrix = JSON.parse(await readFile(join(root, 'services/answering/test/fixtures/conversation-scenarios.json'), 'utf8')) as {
      scenarios: Array<{ id: string; category: string; input: string; socialActs: string[]; tasks: string[]; expect: string }>
    }
    const implementation = await readFile(join(root, 'services/answering/src/agents.ts'), 'utf8').catch(() => '')
    const graph = await readFile(join(root, 'services/answering/src/conversational-graph.ts'), 'utf8').catch(() => '')
    const main = await readFile(join(root, 'services/answering/src/main.ts'), 'utf8').catch(() => '')

    const pkg = JSON.parse(await readFile(join(root, 'services/answering/package.json'), 'utf8'))
    expect(pkg.dependencies['@langchain/langgraph']).toBe('1.4.12')
    expect(new Set(matrix.scenarios.map(({ category }) => category))).toEqual(new Set('ABCDEFGHIJKL'))
    expect(matrix.scenarios.length).toBeGreaterThanOrEqual(80)
    expect(new Set(matrix.scenarios.map(({ id }) => id)).size).toBe(matrix.scenarios.length)
    for (const scenario of matrix.scenarios) {
      expect(scenario.input, scenario.id).not.toBe('')
      expect(scenario.socialActs, scenario.id).toBeInstanceOf(Array)
      expect(scenario.tasks, scenario.id).toBeInstanceOf(Array)
      expect(scenario.tasks.length, scenario.id).toBeLessThanOrEqual(3)
      expect(scenario.expect, scenario.id).not.toBe('')
    }
    expect(matrix.scenarios.find(({ id }) => id === 'LIVE2')?.input).toBe('who is assgined on Orbit')
    expect(implementation).toContain('export interface UtteranceUnderstanding')
    expect(implementation).toContain('socialActs: SocialAct[]')
    expect(implementation).toContain('tasks: UnderstoodTask[]')
    expect(implementation).toContain('MAX_SPECIALIST_CALLS = 3')
    expect(implementation).not.toMatch(/taskPatterns|recogniseSafety|understandUtterance/)
    const understandBoundary = graph.slice(graph.indexOf('const understandAndPlan'), graph.indexOf('const authorize'))
    const specialistRoutingBoundary = graph.slice(graph.indexOf('const routeSpecialists'), graph.indexOf('const social ='))
    expect(understandBoundary).toContain('dependencies.planner.plan')
    expect(understandBoundary).not.toMatch(/\.test\(|\.match\(|\.includes\(|toLowerCase\(|switch\s*\(/)
    expect(specialistRoutingBoundary).toContain('state.plan?.nodes')
    expect(specialistRoutingBoundary).toContain('new Send')
    expect(specialistRoutingBoundary).not.toMatch(/state\.request|question|\.test\(|\.match\(|\.includes\(/)
    expect(graph).toContain('new StateGraph')
    expect(graph).toContain('new Send')
    expect(graph).toContain(".addNode('ViewAgent'")
    expect(main).toContain("event: 'answering_graph_node', stage: event.stage, outcome: event.outcome")
    expect(main).toContain('Date.now, observeGraph')
    expect(graph).not.toMatch(/resolveQuestionShape\(|trackerFilter\(|whenFilter\(|recogniseCapability\(|resolveSpineQuestion\(/)
    expect(graph).not.toContain('MEET project status pending todo')
    expect(main).not.toContain('new CachingMembershipReader')
  })
})
