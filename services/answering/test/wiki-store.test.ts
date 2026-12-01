import { execFile } from 'node:child_process'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { beforeEach, describe, expect, it } from 'vitest'

import { GitWikiStore, wikiStoreFromEnv } from '../src/wiki-store.js'
import type { WikiArticle } from '@nester/wiki'

const run = promisify(execFile)
const git = async (root: string, ...args: string[]): Promise<string> =>
  (await run('git', ['-C', root, ...args])).stdout.trim()

const article = (path: string, body = 'body', scope: WikiArticle['scope'] = 'cell'): WikiArticle =>
  ({ path, title: path, body, scope })

describe('GitWikiStore', () => {
  let root: string
  let store: GitWikiStore

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-'))
    store = new GitWikiStore({ root, author: { name: 'NesterAI', email: 'ai@example.test' } })
  })

  it('creates the repository and commits what it wrote', async () => {
    const result = await store.publish('RETL', [article('decisions/stealth.md')], { sourceId: 'bot_x', source: 'meeting bot_x' })

    expect(result.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(result.written).toEqual(['RETL/decisions/stealth.md'])
    expect(await readFile(join(root, 'RETL/decisions/stealth.md'), 'utf8')).toBe('body')
    expect(await git(root, 'log', '-1', '--pretty=%an <%ae>')).toBe('NesterAI <ai@example.test>')
  })

  it('names the source in the message so an unreviewed article can be traced', async () => {
    const result = await store.publish('RETL', [article('decisions/a.md')], { sourceId: 'bot_x', source: 'meeting bot_x' })

    expect(result.message).toContain('Compile RETL from meeting bot_x')
    expect(result.message).toContain('1 decisions')
  })

  it('files a spine article outside the cell', async () => {
    const result = await store.publish('RETL', [article('learnings/voice/pipecat.md', 'lesson', 'spine')], { sourceId: 'bot_s', source: 'meeting s' })

    expect(result.written).toEqual(['_spine/learnings/voice/pipecat.md'])
    expect(result.message).toContain('spine: 1 article')
  })

  it('makes no commit when a recompile produces identical bytes', async () => {
    await store.publish('RETL', [article('decisions/a.md')], { sourceId: 'bot_s', source: 'meeting s' })
    const before = await store.head()
    const second = await store.publish('RETL', [article('decisions/a.md')], { sourceId: 'bot_s', source: 'meeting s' })

    expect(second.commit).toBeUndefined()
    expect(await store.head()).toBe(before)
  })

  it('commits again when the content actually changes', async () => {
    await store.publish('RETL', [article('decisions/a.md', 'first')], { sourceId: 'bot_s', source: 'meeting s' })
    const second = await store.publish('RETL', [article('decisions/a.md', 'revised')], { sourceId: 'bot_s', source: 'meeting s' })

    expect(second.commit).toBeDefined()
    expect(await git(root, 'log', '--oneline')).toContain('Compile RETL')
  })

  it('leaves unrelated working-tree changes uncommitted', async () => {
    // An automated writer must never sweep up edits it did not make.
    await store.publish('RETL', [article('decisions/a.md')], { sourceId: 'bot_s', source: 'meeting s' })
    await run('sh', ['-c', `echo scratch > ${join(root, 'unrelated.txt')}`])
    await store.publish('RETL', [article('decisions/b.md')], { sourceId: 'bot_s', source: 'meeting s' })

    expect(await git(root, 'status', '--porcelain')).toContain('unrelated.txt')
    expect(await git(root, 'log', '-1', '--name-only', '--pretty=')).not.toContain('unrelated.txt')
  })

  it('retires articles the recompile no longer produces', async () => {
    // Three runs over one meeting had left six decision articles where the last
    // run produced four, with no way to tell which two were stale.
    const withSource = (slug: string) => article(`decisions/${slug}.md`, `---\nsource: bot_x\n---\n# ${slug}`)
    await store.publish('RETL', [withSource('a'), withSource('b'), withSource('c')], { sourceId: 'bot_x', source: 'meeting bot_x' })
    const result = await store.publish('RETL', [withSource('a')], { sourceId: 'bot_x', source: 'meeting bot_x' })

    expect(result.removed.sort()).toEqual(['RETL/decisions/b.md', 'RETL/decisions/c.md'])
    expect(result.message).toContain('retired 2 articles')
    expect(await git(root, 'ls-files', 'RETL/decisions')).toBe('RETL/decisions/a.md')
  })

  it('matches retirement on the front-matter id, not the readable description', async () => {
    // Conflating the two silently disabled retirement: articles written with
    // "source: bot_x" were searched for under "meeting bot_x (kickoff)".
    const withSource = (slug: string) => article(`decisions/${slug}.md`, `---\nsource: bot_x\n---\n# ${slug}`)
    await store.publish('RETL', [withSource('a'), withSource('b')],
      { sourceId: 'bot_x', source: 'meeting bot_x (2026-09-03 kickoff)' })
    const result = await store.publish('RETL', [withSource('a')],
      { sourceId: 'bot_x', source: 'meeting bot_x (2026-09-03 kickoff)' })

    expect(result.removed).toEqual(['RETL/decisions/b.md'])
  })

  it('never retires an article compiled from a different source', async () => {
    const from = (slug: string, source: string) => article(`decisions/${slug}.md`, `---\nsource: ${source}\n---\n#`)
    await store.publish('RETL', [from('kickoff', 'bot_x')], { sourceId: 'bot_x', source: 'meeting bot_x' })
    const result = await store.publish('RETL', [from('review', 'bot_y')], { sourceId: 'bot_y', source: 'meeting bot_y' })

    expect(result.removed).toEqual([])
    expect(await git(root, 'ls-files', 'RETL/decisions')).toContain('kickoff.md')
  })

  it('refuses an article path that escapes the knowledge base', async () => {
    await expect(store.publish('RETL', [article('../../etc/passwd')], { sourceId: 'bot_s', source: 'meeting s' }))
      .rejects.toThrow('escapes the knowledge base')
  })

  it('refuses a cell name that is not a plain identifier', async () => {
    await expect(store.publish('../evil', [article('a.md')], { sourceId: 'bot_s', source: 'meeting s' })).rejects.toThrow('invalid cell name')
  })

  it('is safe to publish into an existing repository', async () => {
    await store.publish('RETL', [article('decisions/a.md')], { sourceId: 'bot_s', source: 'meeting s' })
    const store2 = new GitWikiStore({ root })

    expect((await store2.publish('GMA', [article('decisions/b.md')], { sourceId: 'bot_s', source: 'meeting s' })).commit).toBeDefined()
    expect((await git(root, 'log', '--oneline')).split('\n')).toHaveLength(2)
  })

  it('does not push unless asked', async () => {
    const result = await store.publish('RETL', [article('decisions/a.md')], { sourceId: 'bot_s', source: 'meeting s' })

    expect(result.pushed).toBeUndefined()
  })

  it('reports a failed push without losing the commit', async () => {
    // The article is written, versioned and recoverable; the next successful
    // push carries it. Failing here would discard work that already succeeded.
    const pushing = new GitWikiStore({ root, push: true, remote: 'nowhere' })
    const result = await pushing.publish('RETL', [article('decisions/a.md')], { sourceId: 'bot_s', source: 'meeting s' })

    expect(result.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(result.pushed).toBe(false)
    expect(await git(root, 'log', '--oneline')).toContain('Compile RETL')
  })

  it('pushes to a reachable remote', async () => {
    const bare = await mkdtemp(join(tmpdir(), 'kb-remote-'))
    await run('git', ['init', '--bare', '--quiet', bare])
    await store.publish('RETL', [article('decisions/a.md')], { sourceId: 'bot_s', source: 'meeting s' })
    await git(root, 'remote', 'add', 'origin', bare)
    const pushing = new GitWikiStore({ root, push: true })
    const result = await pushing.publish('RETL', [article('decisions/b.md')], { sourceId: 'bot_s', source: 'meeting s' })

    expect(result.pushed).toBe(true)
    expect(await git(bare, 'log', '--oneline')).toContain('Compile RETL')
  })

  it('is disabled entirely when no root is configured, rather than guessing one', () => {
    expect(wikiStoreFromEnv({})).toBeUndefined()
    expect(wikiStoreFromEnv({ NESTERAI_KNOWLEDGE_BASE_ROOT: 'relative/path' })).toBeUndefined()
    expect(wikiStoreFromEnv({ NESTERAI_KNOWLEDGE_BASE_ROOT: root })).toBeInstanceOf(GitWikiStore)
  })

  it('rejects a relative root rather than guessing where the repo is', () => {
    expect(() => new GitWikiStore({ root: 'knowledge-base' })).toThrow('absolute path')
  })
})
