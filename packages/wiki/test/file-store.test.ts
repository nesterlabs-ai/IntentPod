import { mkdtemp, readFile, readdir, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { FileWikiStore, type WikiArticle } from '../src/index.js'

const article = (path: string, body = 'x'): WikiArticle =>
  ({ path, title: path, scope: 'cell', body: `---\nsource: bot_x\n---\n${body}` })

describe('FileWikiStore retirement', () => {
  let root: string
  let store: FileWikiStore

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-'))
    store = new FileWikiStore({ root })
  })

  const names = async (dir: string): Promise<string[]> => {
    try { return (await readdir(join(root, 'WEB', dir))).sort() } catch { return [] }
  }

  it('replaces articles within a directory the compile produced', async () => {
    await store.write('WEB', [article('decisions/a.md'), article('decisions/b.md')], 'bot_x')
    await store.write('WEB', [article('decisions/a.md')], 'bot_x')

    expect(await names('decisions')).toEqual(['a.md'])
  })

  it('leaves a directory alone when the compile produced nothing for it', async () => {
    // A thinner run destroyed five decisions this way. A run that produces no
    // decisions says nothing about decisions.
    await store.write('WEB', [article('decisions/a.md'), article('decisions/b.md'), article('meetings/m.md')], 'bot_x')
    const result = await store.write('WEB', [article('meetings/m.md')], 'bot_x')

    expect(await names('decisions')).toEqual(['a.md', 'b.md'])
    expect(result.removed).toEqual([])
  })

  it('never touches another sourceid', async () => {
    await store.write('WEB', [article('decisions/kickoff.md')], 'bot_kickoff')
    await store.write('WEB', [article('decisions/review.md')], 'bot_review')

    expect(await names('decisions')).toEqual(['kickoff.md', 'review.md'])
  })

  it('writes a cell index derived from every article present', async () => {
    await store.write('WEB', [article('decisions/a.md'), article('meetings/m.md')], 'bot_x')

    const index = (await readdir(join(root, 'WEB'))).filter((n) => n === '_index.md')
    expect(index).toEqual(['_index.md'])
  })

  it('maps the current-state articles, not only the meetings that produced them', async () => {
    // The index named four directories while articles were compiled into seven,
    // so a SampleWebustine cell holding 42 articles advertised 7 and a reader
    // opening the map first could not tell the other 35 were there.
    await store.write('WEB', [
      article('meetings/m.md'), article('process/new-hire-entry.md'),
      article('components/employee-database.md'), article('constraints/i-9-deadline.md'),
      article('open-questions/termination-codes.md')
    ], 'bot_x')

    const index = await readFile(join(root, 'WEB', '_index.md'), 'utf8')
    expect(index).toContain('## How this works today')
    expect(index).toContain('process/new-hire-entry.md')
    expect(index).toContain('## Components')
    expect(index).toContain('## Constraints')
    expect(index).toContain('## Open questions')
    expect(index).toContain('articles: 5')
  })

  it('refuses a path that escapes the knowledge base', async () => {
    await expect(store.write('WEB', [article('../../escape.md')], 'bot_x'))
      .rejects.toThrow('escapes the knowledge base')
  })
})
