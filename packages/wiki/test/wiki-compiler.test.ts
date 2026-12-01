import { describe, expect, it, vi } from 'vitest'

import { compileMeeting, type CompileInput } from '../src/index.js'

function input(...lines: string[]): CompileInput {
  return {
    cell: 'ACME', projectName: 'Acme launch', meetingId: 'meeting-1',
    topic: 'Project kickoff', date: '2026-09-08',
    utterances: lines.map((text, index) => ({ speaker: index % 2 === 0 ? 'Ava' : 'Ben', ts: String(index), text }))
  }
}

function response(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    kind: 'kickoff', summary: [], decisions: [], deliverables: [], milestones: [], 'open-questions': [], people: [],
    ...overrides
  })
}

function model(value: string) {
  return { complete: vi.fn().mockResolvedValue(value) }
}

describe('compiled wiki truth boundary', () => {
  it('drops both legacy and cited summaries that have no transcript support', async () => {
    for (const summary of [
      'The CEO approved a ten million dollar acquisition.',
      [{ statement: 'The CEO approved a ten million dollar acquisition.', utterance: 0 }]
    ]) {
      const articles = await compileMeeting(input('Hello everyone.'), model(response({ summary })))
      const meeting = articles.find(({ path }) => path.includes('/2026-09-08-meeting.md'))!

      expect(meeting.body).not.toContain('CEO')
      expect(meeting.body).not.toContain('acquisition')
      expect(meeting.body).not.toContain('## Summary')
    }
  })

  it('keeps each grounded summary proposition with the source quote', async () => {
    const articles = await compileMeeting(
      input('We approved Vendor Alpha for the billing integration.'),
      model(response({ summary: [{ statement: 'Vendor Alpha was approved for the billing integration.', utterance: 0 }] }))
    )
    const meeting = articles.find(({ path }) => path.includes('/2026-09-08-meeting.md'))!

    expect(meeting.body).toContain('## Summary')
    expect(meeting.body).toContain('Vendor Alpha was approved for the billing integration.')
    expect(meeting.body).toContain('> We approved Vendor Alpha for the billing integration.')
  })

  it('rejects an affirmative decision when the cited transcript says the opposite', async () => {
    const articles = await compileMeeting(
      input('We did not approve Vendor Alpha for the billing integration.'),
      model(response({ decisions: [{
        slug: 'vendor-alpha', title: 'Vendor Alpha integration',
        statement: 'Vendor Alpha was approved for the billing integration.', outcome: 'approved', utterance: 0
      }] }))
    )

    expect(articles.map(({ path }) => path)).not.toContain('decisions/vendor-alpha.md')
    expect(articles.at(-1)!.body).not.toContain('[Vendor Alpha integration]')
  })

  it('accepts a rejection only when the cited source supports that outcome', async () => {
    const articles = await compileMeeting(
      input('We did not approve Vendor Alpha for the billing integration.'),
      model(response({ decisions: [{
        slug: 'vendor-alpha', title: 'Vendor Alpha integration',
        statement: 'Vendor Alpha was rejected for the billing integration.', outcome: 'rejected', utterance: 0
      }] }))
    )
    const decision = articles.find(({ path }) => path === 'decisions/vendor-alpha.md')

    expect(decision?.body).toContain('outcome: rejected')
    expect(decision?.body).toContain('> We did not approve Vendor Alpha for the billing integration.')
  })

  it('drops a model-invented owner even when the deliverable itself was stated', async () => {
    const articles = await compileMeeting(
      input('The design brief will be produced next.'),
      model(response({ deliverables: [{
        slug: 'design-brief', title: 'Design brief', statement: 'The design brief will be produced next.',
        owner: 'Ada Lovelace', utterance: 0
      }] }))
    )

    expect(articles.map(({ path }) => path)).not.toContain('deliverables/design-brief.md')
  })

  it('requires both the milestone day and month to be stated', async () => {
    const milestone = {
      slug: 'pilot-launch', title: 'Pilot launch', statement: 'The pilot launch is scheduled.',
      date: '2026-09-23', utterance: 0
    }
    const rejected = await compileMeeting(input('The pilot launch is scheduled for September.'), model(response({ milestones: [milestone] })))
    const accepted = await compileMeeting(input('The pilot launch is scheduled for September 23.'), model(response({ milestones: [milestone] })))

    expect(rejected.map(({ path }) => path)).not.toContain('milestones/pilot-launch.md')
    expect(accepted.find(({ path }) => path === 'milestones/pilot-launch.md')?.body).toContain('due_source: stated')
  })
})
