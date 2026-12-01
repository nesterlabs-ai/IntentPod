import { describe, expect, it } from 'vitest'

import { createSpineAnswerer } from '../src/spine-answer.js'

describe('spine answerer', () => {
  it('exposes only current typed learning articles and can narrow by domain', async () => {
    const reader = {
      spine: async () => [
        {
          path: '_spine/learnings/voice/stream-early.md', title: 'Stream early',
          fields: { type: 'learning', domain: 'voice', status: 'current', first_learned: '2026-08-01' },
          body: 'Streaming audio early reduced perceived latency.'
        },
        {
          path: '_spine/learnings/voice/old.md', title: 'Old approach',
          fields: { type: 'learning', domain: 'voice', status: 'superseded' }, body: 'Old approach.'
        },
        {
          path: '_spine/notes/not-a-learning.md', title: 'Private-looking note',
          fields: { type: 'note' }, body: 'Not a reviewed learning.'
        }
      ],
      cells: async () => [],
      read: async () => undefined
    }
    const evidence = await createSpineAnswerer(reader as never).learningEvidence({ technology: 'voice' })
    expect(evidence).toEqual([expect.objectContaining({
      evidenceId: 'wiki:_spine/learnings/voice/stream-early.md',
      displayLabel: 'Company learning — Stream early',
      semanticRole: 'declarative'
    })])
  })
})
