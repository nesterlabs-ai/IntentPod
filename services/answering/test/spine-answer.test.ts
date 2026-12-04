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
      read: async () => undefined,
      declarations: async () => new Map()
    }
    const evidence = await createSpineAnswerer(reader as never).learningEvidence({ technology: 'voice' })
    expect(evidence).toEqual([expect.objectContaining({
      evidenceId: 'wiki:_spine/learnings/voice/stream-early.md',
      displayLabel: 'Company learning — Stream early',
      semanticRole: 'declarative'
    })])
  })

  it('serves only the lesson, never who reported it, and withholds a lesson naming a declared project', async () => {
    const declarations = new Map([
      ['WEB', { name: 'WEB', industry: [], tech: [] }],
      ['DOCS', { name: 'Supplier Intake', client: 'Acme Health', industry: [], tech: [], repositories: ['acme/intake-scanner'] }]
    ])
    const article = (slug: string, body: string) => ({
      path: `_spine/learnings/data/${slug}.md`, title: slug, fields: { type: 'learning', domain: 'data', status: 'current' }, body
    })
    const reader = {
      spine: async () => [
        // Rendered before records moved into cells: the reporting section must not be served.
        article('pdf-tables', 'Use pdfplumber for text PDFs and cloud OCR only for scanned pages.\n\n## What happened\n\nCloud OCR on every page cost too much.\n\n## Reported by\n\n- **DOCS** (2026-08-01), meetings/kickoff.md\n  > the invoice scans broke tables'),
        article('client-named', 'For Acme Health, check totals after extraction.'),
        article('product-named', 'The Supplier Intake flow needed a manual review step.'),
        article('repository-named', 'Split OCR out of intake-scanner early.'),
        article('ordinary-words', 'Web uploads need a size limit; health checks should cover the OCR worker.')
      ],
      cells: async () => [], read: async () => undefined, declarations: async () => declarations
    }
    const evidence = await createSpineAnswerer(reader as never).learningEvidence()

    expect(evidence.map(({ title }) => title)).toEqual(['pdf-tables', 'ordinary-words'])
    expect(evidence[0]!.text).toContain('Cloud OCR on every page cost too much.')
    for (const hidden of ['Reported by', 'DOCS', 'meetings/kickoff.md', 'invoice scans']) expect(evidence[0]!.text).not.toContain(hidden)
  })
})
