import { createEvidenceId } from './provenance.js'
import { parseInstant } from './time.js'

interface GoldenCorpus {
  version: string
  thresholds: { summaryKeywordRecall: number; actionItemRecall: number; evidenceCoverage: number }
  fixtures: Array<{
    id: string
    source: 'zoom' | 'slack' | 'huly'
    meeting: { id: string; start: string; end: string; utterances: Array<{ speaker: string; ts: string; text: string }> }
    expected: { summary: string; summaryKeywords: string[]; actionItems: Array<{ description: string; evidenceIds: string[] }> }
    candidate: { summary: string; actionItems: Array<{ description: string; evidenceIds: string[] }> }
  }>
}

const SECRET_PATTERN = /(?:api[_-]?key|password|secret|bearer\s+|token)["'\s:=]+[A-Za-z0-9_\-./+=]{8,}/gi

export function evaluateGoldenCorpus(value: unknown) {
  const corpus = value as GoldenCorpus
  if (!corpus || corpus.version !== '1' || !Array.isArray(corpus.fixtures)) throw new Error('Unsupported golden corpus')
  const secretFindings: string[] = []
  const invalidEvidence: string[] = []
  let summaryHits = 0
  let summaryTotal = 0
  let actionHits = 0
  let actionTotal = 0
  let linked = 0

  for (const fixture of corpus.fixtures) {
    parseInstant(fixture.meeting.start)
    parseInstant(fixture.meeting.end)
    const serialized = JSON.stringify(fixture)
    if (SECRET_PATTERN.test(serialized)) secretFindings.push(fixture.id)
    SECRET_PATTERN.lastIndex = 0
    const evidence = new Set(fixture.meeting.utterances.map((utterance, index) => {
      parseInstant(utterance.ts)
      return createEvidenceId({ source: fixture.source, meetingId: fixture.meeting.id, utteranceIndex: index, occurredAt: utterance.ts })
    }))
    const summary = fixture.candidate.summary.toLowerCase()
    for (const keyword of fixture.expected.summaryKeywords) {
      summaryTotal += 1
      if (summary.includes(keyword.toLowerCase())) summaryHits += 1
    }
    const candidateItems = new Map(fixture.candidate.actionItems.map((item) => [normalize(item.description), item]))
    for (const item of fixture.expected.actionItems) {
      actionTotal += 1
      const candidate = candidateItems.get(normalize(item.description))
      if (candidate) actionHits += 1
      if (candidate?.evidenceIds.some((id) => item.evidenceIds.includes(id) && evidence.has(id))) linked += 1
      for (const id of candidate?.evidenceIds ?? []) if (!evidence.has(id)) invalidEvidence.push(`${fixture.id}:${id}`)
    }
  }
  const metrics = {
    summaryKeywordRecall: summaryTotal ? summaryHits / summaryTotal : 0,
    actionItemRecall: actionTotal ? actionHits / actionTotal : 0,
    evidenceCoverage: actionTotal ? linked / actionTotal : 0
  }
  const passed = secretFindings.length === 0 && invalidEvidence.length === 0 &&
    metrics.summaryKeywordRecall >= corpus.thresholds.summaryKeywordRecall &&
    metrics.actionItemRecall >= corpus.thresholds.actionItemRecall &&
    metrics.evidenceCoverage >= corpus.thresholds.evidenceCoverage
  return { fixtureCount: corpus.fixtures.length, thresholds: corpus.thresholds, metrics, secretFindings, invalidEvidence, passed }
}

function normalize(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ')
}