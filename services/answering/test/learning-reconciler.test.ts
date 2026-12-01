import { describe, expect, it } from 'vitest'

import {
  applyReconciliations, reconcileLearnings, renderLearning,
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

  it('carries every reporting cell and its quote', () => {
    const rendered = renderLearning(learning({
      confidence: 'proven', learnedIn: ['VOICE1', 'VOICE2'], evidence: [evidence('VOICE1'), evidence('VOICE2')]
    }))

    expect(rendered).toContain('learned_in: VOICE1, VOICE2')
    expect(rendered).toContain('**VOICE2**')
    expect(rendered).not.toContain('Provisional')
  })
})
