import { readFile } from 'node:fs/promises'

import { createEvidenceId, evaluateGoldenCorpus } from '../packages/core/dist/src/index.js'
import { MeetingSummarizer } from '../services/meeting-ingest/dist/src/index.js'

const source = JSON.parse(await readFile(new URL('../evaluation/golden/v1/corpus.json', import.meta.url), 'utf8'))
const corpus = structuredClone(source)
const pipelineFindings = []

for (const fixture of corpus.fixtures) {
  let calls = 0
  const summarizer = new MeetingSummarizer(
    { apiKey: 'evaluation-only', baseUrl: 'https://evaluation.invalid', model: 'recorded-output' },
    async (_url, init) => {
      calls += 1
      if (init?.method !== 'POST' || !String(init.body).includes(fixture.meeting.topic)) {
        throw new Error(`evaluation did not send ${fixture.id} through the production model boundary`)
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(fixture.modelOutput) } }] }), {
        status: 200, headers: { 'content-type': 'application/json' }
      })
    }
  )
  const analysis = await summarizer.summarize(fixture.meeting)
  if (calls !== 1) pipelineFindings.push(`${fixture.id}:model_boundary_calls=${calls}`)
  if (fixture.expected.boundary) {
    for (const [field, actual] of Object.entries({
      claimCount: analysis.claims.length,
      actionItemCount: analysis.actionItems.length,
      droppedClaims: analysis.droppedClaims ?? 0,
      droppedActionItems: analysis.droppedActionItems ?? 0
    })) {
      if (fixture.expected.boundary[field] !== actual) {
        pipelineFindings.push(`${fixture.id}:${field}=${actual}`)
      }
    }
  }
  fixture.candidate = {
    summary: analysis.summary,
    actionItems: analysis.actionItems.map((item) => ({
      description: item.description,
      evidenceIds: item.source.kind === 'transcript'
        ? [createEvidenceId({
          source: fixture.source,
          meetingId: fixture.meeting.id,
          utteranceIndex: item.source.utterance,
          occurredAt: fixture.meeting.utterances[item.source.utterance].ts
        })]
        : []
    }))
  }
  delete fixture.modelOutput
}

const result = evaluateGoldenCorpus(corpus)
const output = {
  mode: 'recorded-model-output-through-production-boundary',
  ...result,
  pipelineFindings,
  passed: result.passed && pipelineFindings.length === 0
}
console.log(JSON.stringify(output, null, 2))
if (!output.passed) process.exitCode = 1
