import { describe, expect, it } from 'vitest'

import {
  applyReconciliations, learningArticles, reconcileLearnings, renderLearning, renderLearningRecord,
  type Learning, type LearningCandidate
} from '../src/learning-reconciler.js'

const evidence = (cell: string, observedAt = '2026-09-04T00:00:00.000Z') => ({
  cell, source: 'meetings/2026-09-04-retro.md', quote: 'we moved off it, latency halved', observedAt
})

const candidate = (over: Partial<LearningCandidate> = {}): LearningCandidate => ({
  slug: 'pipecat-for-voice', title: 'Pipecat for real-time voice',
  lesson: 'Use pipecat for real-time voice pipelines rather than building transport yourself.',
  domain: 'voice', outcome: 'Latency dropped from 900ms to 400ms after switching.',
  evidence: evidence('VOICE1'), ...over
})

const learning = (over: Partial<Learning> = {}): Learning => ({
  slug: 'pipecat-for-voice', title: 'Pipecat for real-time voice',
  lesson: 'Use pipecat for real-time voice pipelines rather than building transport yourself.',
  domain: 'voice', outcome: 'Latency dropped after switching.', confidence: 'provisional',
  learnedIn: ['VOICE1'], evidence: [evidence('VOICE1')], status: 'current', ...over
})

describe('reconcileLearnings', () => {
  it('records a new lesson as provisional however certain one project sounded', () => {
    const [decision] = reconcileLearnings([candidate()], [])

    expect(decision).toMatchObject({ action: 'create' })
    expect(decision!.action === 'create' && decision.learning.confidence).toBe('provisional')
  })

  it('promotes to proven when a second, independent cell reports the same lesson', () => {
    const [decision] = reconcileLearnings([candidate({ evidence: evidence('VOICE2') })], [learning()])

    expect(decision).toMatchObject({ action: 'reinforce', cell: 'VOICE2', confidence: 'proven' })
  })

  it('matches the same lesson worded differently, rather than duplicating it', () => {
    const reworded = candidate({
      slug: 'use-pipecat', evidence: evidence('VOICE2'),
      lesson: 'Rather than building voice transport yourself, use pipecat for realtime pipelines.'
    })

    expect(reconcileLearnings([reworded], [learning()])[0]).toMatchObject({ action: 'reinforce' })
  })

  it('does not promote when the same cell reports twice', () => {
    expect(reconcileLearnings([candidate()], [learning()])[0]).toMatchObject({ action: 'skip' })
  })

  it('keeps an unrelated lesson in the same domain separate', () => {
    const other = candidate({
      slug: 'warm-tts-cache', lesson: 'Pre-warm the text to speech cache before a demo.',
      outcome: 'First response time fell below one second.', evidence: evidence('VOICE2')
    })

    expect(reconcileLearnings([other], [learning()])[0]).toMatchObject({ action: 'create' })
  })

  it('supersedes what a project explicitly moved away from, keeping both', () => {
    const older = learning({ slug: 'build-own-transport', lesson: 'Build the voice transport layer in house for control.' })
    const moved = candidate({ contradicts: 'build-own-transport', evidence: evidence('VOICE2') })
    const decisions = reconcileLearnings([moved], [older])

    expect(decisions).toEqual([
      expect.objectContaining({ action: 'create' }),
      expect.objectContaining({ action: 'supersede', slug: 'build-own-transport', by: 'pipecat-for-voice' })
    ])
    const after = applyReconciliations([older], decisions)
    expect(after.find((l) => l.slug === 'build-own-transport')).toMatchObject({
      status: 'superseded', supersededBy: 'pipecat-for-voice'
    })
  })

  it('keeps a contested lesson contested rather than averaging it away', () => {
    const disputed = learning({ confidence: 'contested' })

    expect(reconcileLearnings([candidate({ evidence: evidence('VOICE3') })], [disputed])[0])
      .toMatchObject({ confidence: 'contested' })
  })

  it('does not reinforce from a superseded learning', () => {
    const retired = learning({ status: 'superseded' })

    expect(reconcileLearnings([candidate({ evidence: evidence('VOICE2') })], [retired])[0])
      .toMatchObject({ action: 'create' })
  })

  it('accumulates cells across applications', () => {
    let state = applyReconciliations([], reconcileLearnings([candidate()], []))
    state = applyReconciliations(state, reconcileLearnings([candidate({ evidence: evidence('VOICE2') })], state))
    state = applyReconciliations(state, reconcileLearnings([candidate({ evidence: evidence('VOICE3') })], state))

    expect(state[0]).toMatchObject({ learnedIn: ['VOICE1', 'VOICE2', 'VOICE3'], confidence: 'proven' })
  })
})

describe('renderLearning', () => {
  it('warns that a single-project lesson is only a lead', () => {
    expect(renderLearning(learning())).toContain('**Provisional.**')
  })

  it('says a contested lesson probably hides an unnamed condition', () => {
    expect(renderLearning(learning({ confidence: 'contested' }))).toContain('nobody has named yet')
  })

  it('states the concept without naming where it was learned', () => {
    // Which project reported a lesson, and what it said, identifies the use case
    // as surely as a client name. Everyone at the company reads this article.
    const rendered = renderLearning(learning({
      confidence: 'proven', learnedIn: ['VOICE1', 'VOICE2'],
      evidence: [evidence('VOICE1', '2026-07-02T00:00:00.000Z'), evidence('VOICE2')]
    }))

    expect(rendered).toContain('reported_by_projects: 2')
    expect(rendered).toContain('first_learned: 2026-07-02')
    expect(rendered).toContain('Latency dropped after switching.')
    for (const hidden of ['VOICE1', 'VOICE2', 'learned_in', 'Reported by', 'meetings/2026-09-04-retro.md', 'latency halved']) expect(rendered).not.toContain(hidden)
    expect(rendered).not.toContain('Provisional')
  })
})

describe('renderLearningRecord', () => {
  it('keeps only its own project\'s evidence, inside that project', () => {
    const shared = learning({
      confidence: 'proven', learnedIn: ['VOICE1', 'VOICE2'],
      evidence: [evidence('VOICE1'), { ...evidence('VOICE2'), quote: 'the second clinic saw the same drop' }]
    })
    const record = renderLearningRecord(shared, 'VOICE1')

    expect(record).toContain('type: learning-record')
    expect(record).toContain('spine_learning: voice/pipecat-for-voice')
    expect(record).toContain('we moved off it, latency halved')
    expect(record).not.toContain('the second clinic')
    expect(record).not.toContain('VOICE2')
  })

  it('publishes one spine article and one record per reporting cell', () => {
    const { spine, records } = learningArticles(learning({ learnedIn: ['VOICE1', 'VOICE2'], evidence: [evidence('VOICE1'), evidence('VOICE2')] }))

    expect(spine).toMatchObject({ path: 'learnings/voice/pipecat-for-voice.md', scope: 'spine' })
    expect(records.map(({ cell, article }) => [cell, article.path, article.scope])).toEqual([
      ['VOICE1', 'learnings/pipecat-for-voice.md', 'cell'], ['VOICE2', 'learnings/pipecat-for-voice.md', 'cell']
    ])
    expect(records[1]!.article.body).not.toContain('VOICE1')
  })
})
