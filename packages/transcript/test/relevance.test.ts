import { describe, expect, it, vi } from 'vitest'
import type { WikiCell, WikiCellReader } from '@nester/wiki'

import { confirmationPrompt, createRelevanceChecker, relevanceSample } from '../src/relevance.js'

const cell = (articles = 2): WikiCell => ({
  cell: 'WEB',
  index: { path: 'WEB/_index.md', title: 'WEB', fields: {}, body: '# WEB\nHR management for an old-age home.' },
  articles: Array.from({ length: articles }, (_, n) => ({
    path: `WEB/process/p${n}.md`, title: `Process ${n}`, fields: {}, body: 'intake and onboarding'
  }))
})

const reader = (value: WikiCell | undefined): WikiCellReader =>
  ({ read: async () => value, cells: async () => ['WEB'], spine: async () => [] }) as unknown as WikiCellReader
const model = (reply: string) => ({ complete: vi.fn().mockResolvedValue(reply) })

describe('relevance', () => {
  it('accepts a transcript the project recognises', async () => {
    const checker = createRelevanceChecker(reader(cell()), model('{"related":true,"reason":"about hiring intake"}'))

    expect(await checker.check('WEB', 'Sam: orientation is Monday')).toMatchObject({ related: true })
  })

  it('flags one that plainly belongs elsewhere, and names where', async () => {
    const checker = createRelevanceChecker(reader(cell()),
      model('{"related":false,"reason":"it is about a D2C website launch","suggests":"RETL"}'))
    const verdict = await checker.check('WEB', 'Jamie: the landing page stays in stealth', ['RETL'])

    expect(verdict).toMatchObject({ related: false, suggests: 'RETL' })
    expect(confirmationPrompt('WEB', verdict)?.next).toContain('looks more like RETL')
  })

  it('ignores a suggested project that does not exist', async () => {
    const checker = createRelevanceChecker(reader(cell()),
      model('{"related":false,"reason":"different client","suggests":"MADE-UP"}'))

    expect((await checker.check('WEB', 'x', ['RETL'])).related).toBe(false)
    expect(JSON.stringify(confirmationPrompt('WEB', await checker.check('WEB', 'x', ['RETL'])))).not.toContain('MADE-UP')
  })

  it('accepts anything into a cell with nothing to compare against', async () => {
    // Asking someone to confirm every transcript into a brand new project is
    // noise, and the check has no basis to judge on.
    const checker = createRelevanceChecker(reader(cell(0)), model('{"related":false,"reason":"x"}'))

    expect(await checker.check('WEB', 'anything')).toMatchObject({ related: true })
  })

  it('asks rather than blocks when the check itself fails', async () => {
    const checker = createRelevanceChecker(reader(cell()), model('not json'))
    const verdict = await checker.check('WEB', 'x')

    expect(verdict.related).toBe('unknown')
    expect(confirmationPrompt('WEB', verdict)?.next).toContain('Reply `yes`')
  })

  it('says nothing when the transcript belongs here', async () => {
    expect(confirmationPrompt('WEB', { related: true, reason: 'x' })).toBeUndefined()
  })

  it('sends an opening rather than the whole transcript', () => {
    expect(relevanceSample('x'.repeat(9000)).length).toBeLessThan(4100)
  })
})
