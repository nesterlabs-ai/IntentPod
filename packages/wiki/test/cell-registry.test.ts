import { describe, expect, it } from 'vitest'

import { buildCellRegistry, renderRegistry, selectCells, type CellRegistry } from '../src/index.js'
import type { WikiArticleRead, WikiCell, WikiCellReader } from '../src/index.js'

const article = (path: string, fields: Record<string, string> = {}): WikiArticleRead =>
  ({ path, title: fields.title ?? path, fields, body: 'body' })

const reader = (cells: Record<string, WikiCell>): WikiCellReader => ({
  cells: async () => Object.keys(cells).sort(),
  read: async (cell: string) => cells[cell],
  spine: async () => []
}) as unknown as WikiCellReader

const now = () => '2026-09-05T00:00:00.000Z'

const fixture = () => reader({
  RETL: {
    cell: 'RETL',
    index: article('RETL/_index.md', { title: 'RETL', name: 'ExampleRetail D2C', industry: 'healthcare', tech: 'web, design' }),
    articles: [article('RETL/meetings/2026-09-03-meeting.md', { date: '2026-09-03' }),
               article('RETL/decisions/stealth.md', { decided: '2026-09-03' })]
  },
  VOICE1: {
    cell: 'VOICE1',
    index: article('VOICE1/_index.md', { title: 'VOICE1', name: 'Clinic Voice Intake', industry: 'healthcare', tech: 'voice, agents' }),
    articles: [article('VOICE1/meetings/2026-07-01-meeting.md', { date: '2026-07-01' })]
  },
  NOTAG: { cell: 'NOTAG', index: article('NOTAG/_index.md', { title: 'NOTAG', industry: 'health', tech: 'blockchain' }), articles: [] }
})

describe('cell registry', () => {
  it('counts projects by industry without opening a cell', async () => {
    const registry = await buildCellRegistry(fixture(), now)

    expect(selectCells(registry, { industry: 'healthcare' }).map(({ cell }) => cell)).toEqual(['RETL', 'VOICE1'])
  })

  it('cuts the same cells by technology, since a project is both', async () => {
    const registry = await buildCellRegistry(fixture(), now)

    expect(selectCells(registry, { tech: 'voice' }).map(({ cell }) => cell)).toEqual(['VOICE1'])
    expect(selectCells(registry, { tech: 'design' }).map(({ cell }) => cell)).toEqual(['RETL'])
  })

  it('combines both axes for "healthcare voice"', async () => {
    const registry = await buildCellRegistry(fixture(), now)

    expect(selectCells(registry, { industry: 'healthcare', tech: 'voice' }).map(({ cell }) => cell)).toEqual(['VOICE1'])
  })

  it('orders by most recent activity, so "our last healthcare project" is first', async () => {
    const registry = await buildCellRegistry(fixture(), now)

    expect(selectCells(registry, { industry: 'healthcare' })[0]!.cell).toBe('RETL')
  })

  it('drops unrecognised terms but reports them, so a typo cannot create an empty domain', async () => {
    const registry = await buildCellRegistry(fixture(), now)
    const notag = registry.cells.find(({ cell }) => cell === 'NOTAG')!

    expect(notag.industry).toEqual([])
    expect(notag.unrecognised.sort()).toEqual(['blockchain', 'health'])
  })

  it('renders names and domains but no project content', async () => {
    const registry = await buildCellRegistry(fixture(), now)
    const rendered = renderRegistry(registry, selectCells(registry, { industry: 'healthcare' }))

    // Readable by anyone at Nester: what exists, not what was said in it.
    expect(rendered).toContain('ExampleRetail D2C')
    expect(rendered).toContain('healthcare')
    expect(rendered).not.toContain('stealth')
  })

  it('says so plainly when nothing matches', async () => {
    const registry = await buildCellRegistry(fixture(), now)

    expect(renderRegistry(registry, selectCells(registry, { industry: 'fintech' }))).toBe('No projects match.')
  })
})

describe('declarations', () => {
  it('parses the hand-written spine file, comments and all', async () => {
    const { parseDeclarations } = await import('../src/index.js')
    const parsed = parseDeclarations([
      '# what each project is',
      'RETL:',
      '  name: ExampleRetail D2C Website Launch',
      '  industry: healthcare',
      '  tech: web, design',
      '',
      'WEB:',
      '  # an old-age home',
      '  name: SampleWebustine HRMS',
      '  industry: healthcare',
      '  tech: web, data'
    ].join('\n'))

    expect(parsed.get('RETL')).toEqual({
      name: 'ExampleRetail D2C Website Launch', industry: ['healthcare'], tech: ['web', 'design']
    })
    expect(parsed.get('WEB')!.tech).toEqual(['web', 'data'])
  })

  it('drops a declared term outside the vocabulary rather than inventing a domain', async () => {
    const { parseDeclarations } = await import('../src/index.js')
    const parsed = parseDeclarations(['X:', '  industry: health', '  tech: blockchain, web'].join('\n'))

    expect(parsed.get('X')).toMatchObject({ industry: [], tech: ['web'] })
  })

  it('accepts bracketed lists and quoted names', async () => {
    const { parseDeclarations } = await import('../src/index.js')
    const parsed = parseDeclarations(['Y:', '  name: "Clinic Voice"', '  industry: [healthcare]', '  tech: [voice, agents]'].join('\n'))

    expect(parsed.get('Y')).toEqual({ name: 'Clinic Voice', industry: ['healthcare'], tech: ['voice', 'agents'] })
  })
})

describe('client articles', () => {
  it('generates one per declared client, listing its engagements', async () => {
    const { writeClientArticles, buildCellRegistry, clientSlug } = await import('../src/index.js')
    const { mkdtemp, mkdir, writeFile, readFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    const root = await mkdtemp(join(tmpdir(), 'kb-'))
    await mkdir(join(root, '_spine'), { recursive: true })
    await writeFile(join(root, '_spine/cells.yaml'), [
      'A1:', '  name: First Engagement', '  client: Acme Health', '  industry: healthcare', '  tech: web',
      'A2:', '  name: Second Engagement', '  client: Acme Health', '  industry: healthcare', '  tech: voice',
      'INT:', '  name: Internal Tooling', '  industry: internal', '  tech: infra'
    ].join('\n'))

    const registry = await buildCellRegistry(
      { cells: async () => [], read: async () => undefined, spine: async () => [] } as never,
      () => '2026-09-05T00:00:00.000Z'
    )
    const written = await writeClientArticles(root, registry)

    // One article per client, not per engagement — that is what lets a second
    // project start from what the first already established.
    expect(written).toEqual([`_spine/clients/${clientSlug('Acme Health')}.md`])
    const body = await readFile(join(root, written[0]!), 'utf8')
    expect(body).toContain('engagements: 2')
    expect(body).toContain('A1')
    expect(body).toContain('A2')
  })

  it('writes nothing for internal work with no client', async () => {
    const { writeClientArticles, buildCellRegistry } = await import('../src/index.js')
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    const root = await mkdtemp(join(tmpdir(), 'kb-'))
    await mkdir(join(root, '_spine'), { recursive: true })
    await writeFile(join(root, '_spine/cells.yaml'), ['INT:', '  name: Internal', '  industry: internal'].join('\n'))
    const registry = await buildCellRegistry(
      { cells: async () => [], read: async () => undefined, spine: async () => [] } as never,
      () => '2026-09-05T00:00:00.000Z'
    )

    expect(await writeClientArticles(root, registry)).toEqual([])
  })
})
