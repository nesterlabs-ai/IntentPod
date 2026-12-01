import { readFile } from 'node:fs/promises'

import { describe, expect, it } from 'vitest'

import { createEvidenceId, evaluateGoldenCorpus, parseInstant } from '../src/index.js'

const corpus = JSON.parse(await readFile(new URL('../../../evaluation/golden/v1/corpus.json', import.meta.url), 'utf8'))

function evaluatedCorpus() {
  const evaluated = structuredClone(corpus)
  for (const fixture of evaluated.fixtures) {
    fixture.candidate = {
      summary: fixture.modelOutput.summary,
      actionItems: fixture.modelOutput.actionItems.map((item: { description: string; utterance: number }) => ({
        description: item.description,
        evidenceIds: [createEvidenceId({
          source: fixture.source, meetingId: fixture.meeting.id,
          utteranceIndex: item.utterance, occurredAt: fixture.meeting.utterances[item.utterance].ts
        })]
      }))
    }
    delete fixture.modelOutput
  }
  return evaluated
}

describe('timestamp and provenance contracts', () => {
  it('accepts only explicit-offset ISO instants and normalizes them to UTC', () => {
    expect(parseInstant('2026-08-12T14:30:08+05:30')).toBe('2026-08-12T09:00:08.000Z')
    expect(() => parseInstant('2026-08-12T09:00:08')).toThrow('explicit UTC or numeric offset')
    expect(() => parseInstant('not-a-time')).toThrow('valid ISO-8601')
    expect(() => parseInstant('2026-02-30T09:00:00Z')).toThrow('valid ISO-8601')
    expect(() => parseInstant('2026-08-12T24:00:00Z')).toThrow('valid ISO-8601')
  })

  it('creates stable evidence identifiers from source, meeting, utterance, and instant', () => {
    expect(createEvidenceId({
      source: 'zoom', meetingId: 'golden-planning-001', utteranceIndex: 1,
      occurredAt: '2026-08-12T09:00:15.000Z'
    })).toBe('ev_9a841907fd8a1a9e')
  })
})

describe('golden evaluation corpus', () => {
  it('is versioned, sanitized, evidence-linked, and above regression thresholds', () => {
    expect(corpus.fixtures.every((fixture: { candidate?: unknown }) => fixture.candidate === undefined)).toBe(true)
    const result = evaluateGoldenCorpus(evaluatedCorpus())
    expect(result.fixtureCount).toBeGreaterThanOrEqual(2)
    expect(result.secretFindings).toEqual([])
    expect(result.invalidEvidence).toEqual([])
    expect(result.metrics.summaryKeywordRecall).toBeGreaterThanOrEqual(result.thresholds.summaryKeywordRecall)
    expect(result.metrics.actionItemRecall).toBeGreaterThanOrEqual(result.thresholds.actionItemRecall)
    expect(result.metrics.evidenceCoverage).toBe(1)
    expect(result.passed).toBe(true)
  })

  it('fails when candidate analysis drifts from the golden expectations', () => {
    const drifted = evaluatedCorpus()
    drifted.fixtures[0].candidate.summary = 'Unrelated output.'
    drifted.fixtures[0].candidate.actionItems = []
    const result = evaluateGoldenCorpus(drifted)
    expect(result.metrics.summaryKeywordRecall).toBeLessThan(result.thresholds.summaryKeywordRecall)
    expect(result.metrics.actionItemRecall).toBeLessThan(result.thresholds.actionItemRecall)
    expect(result.passed).toBe(false)
  })
})
