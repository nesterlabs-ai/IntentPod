import { describe, expect, it, vi } from 'vitest'
import type { WikiArticleRead, WikiCell } from '@nester/wiki'

import { CellSelector } from '../src/cell-selector.js'

const article = (path: string, title: string, body = 'body'): WikiArticleRead =>
  ({ path, title, fields: { title, date: '2026-09-04' }, body })

const cell = (): WikiCell => ({
  cell: 'WEB',
  index: article('WEB/_index.md', 'WEB', '# WEB\n- decisions/orientation.md'),
  articles: [
    article('WEB/decisions/orientation.md', 'Orientation is Mondays'),
    article('WEB/meetings/2026-09-04-meeting.md', 'Intake walkthrough')
  ]
})

const reader = (value: WikiCell | undefined) =>
  ({ read: async () => value, cells: async () => ['WEB'], spine: async () => [] }) as unknown as ConstructorParameters<typeof CellSelector>[0]

const model = (reply: string) => ({ complete: vi.fn().mockResolvedValue(reply) })

describe('CellSelector', () => {
  it('returns the articles the model chose, whole', async () => {
    const selector = new CellSelector(reader(cell()), model('{"paths":["decisions/orientation.md"],"reason":"asks about orientation"}'))
    const records = await selector.select('WEB', 'p-web', 'when is orientation')

    expect(records).toHaveLength(1)
    expect(records![0]!.id).toBe('wiki:WEB/decisions/orientation.md')
    expect(records![0]!.text).toContain('body')
  })

  it('expands an inventory to all 22 process articles without returning the index', async () => {
    // "What user flows are there" named four of twenty-two process articles and
    // read as the complete set, because four of four and four of twenty-two
    // produced identical output. Scoping a build off that under-counts by 5x.
    const wide: WikiCell = {
      cell: 'WEB',
      index: article('WEB/_index.md', 'WEB', '# WEB'),
      articles: Array.from({ length: 22 }, (_, i) => article(`WEB/process/flow-${i}.md`, `Flow ${i}`))
    }
    const selector = new CellSelector(reader(wide),
      model('{"paths":["process/flow-0.md"],"includeKinds":["process"],"reason":"workflow inventory"}'))

    const records = await selector.select('WEB', 'p', 'what user flows are there')

    expect(records).toHaveLength(22)
    expect(new Set(records!.map(({ id }) => id)).size).toBe(22)
    expect(records!.every(({ id }) => id.includes('/process/'))).toBe(true)
  })

  it('does not caveat an answer that covered the whole cell', async () => {
    const two: WikiCell = {
      cell: 'WEB',
      index: article('WEB/_index.md', 'WEB', '# WEB'),
      articles: [article('WEB/process/a.md', 'A'), article('WEB/process/b.md', 'B')]
    }
    const selector = new CellSelector(reader(two),
      model('{"paths":["process/a.md","process/b.md"],"reason":"x"}'))

    const records = await selector.select('WEB', 'p', 'what user flows are there')

    expect(records![0]!.text).not.toContain('Coverage')
  })

  it('gives the model the index and the exact list of paths', async () => {
    const m = model('{"paths":[],"reason":"none"}')
    await new CellSelector(reader(cell()), m).select('WEB', 'p', 'anything')

    const [, user] = m.complete.mock.calls[0]!
    expect(user).toContain('# WEB')
    expect(user).toContain('- decisions/orientation.md')
    expect(user).toContain('- meetings/2026-09-04-meeting.md')
  })

  it('ignores a path the model invented rather than guessing at it', async () => {
    const logger = { info: vi.fn() }
    const selector = new CellSelector(reader(cell()), model('{"paths":["decisions/made-up.md"],"reason":"x"}'), logger)

    expect(await selector.select('WEB', 'p', 'q')).toBeUndefined()
    expect(logger.info).toHaveBeenCalledWith('cell_selected_nothing', expect.objectContaining({ invented: 1 }))
  })

  it('keeps the real paths when the model mixes real and invented', async () => {
    const selector = new CellSelector(reader(cell()), model('{"paths":["decisions/orientation.md","nope.md"],"reason":"x"}'))
    const records = await selector.select('WEB', 'p', 'q')

    expect(records!.map(({ id }) => id)).toEqual(['wiki:WEB/decisions/orientation.md'])
  })

  it('uses the index for selection without leaking navigation into answer evidence', async () => {
    const selector = new CellSelector(reader(cell()),
      model('{"paths":["decisions/orientation.md","meetings/2026-09-04-meeting.md"],"reason":"x"}'))
    const records = await selector.select('WEB', 'p', 'brief me')

    expect(records!.map(({ id }) => id)).toEqual([
      'wiki:WEB/decisions/orientation.md',
      'wiki:WEB/meetings/2026-09-04-meeting.md'
    ])
  })

  it('falls back rather than failing when the model returns unusable output', async () => {
    const logger = { info: vi.fn() }
    expect(await new CellSelector(reader(cell()), model('not json at all'), logger).select('WEB', 'p', 'q')).toBeUndefined()
    expect(logger.info).toHaveBeenCalledWith('cell_selection_failed', { cell: 'WEB' })
  })

  it('tolerates the comments a model writes into its JSON', async () => {
    const selector = new CellSelector(reader(cell()),
      model('{"paths":["decisions/orientation.md"], // the orientation one\n"reason":"x"}'))

    expect((await selector.select('WEB', 'p', 'q'))!).toHaveLength(1)
  })

  it('falls back when the project has no compiled cell', async () => {
    expect(await new CellSelector(reader(undefined), model('{}')).select('NONE', 'p', 'q')).toBeUndefined()
  })
})
