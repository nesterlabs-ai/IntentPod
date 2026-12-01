import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import type { WikiArticle } from '@nester/wiki'

const run = promisify(execFile)

/**
 * Writes compiled articles into the knowledge-base repository and commits them.
 *
 * Commits are automatic by decision: a review gate on every meeting across every
 * project is reviewer load nobody would sustain, and an unreviewed article is
 * still better than knowledge that only exists in a transcript. Git is what makes
 * that safe — every version is recoverable, and a bad compile is a revert rather
 * than a loss.
 *
 * Only the files this call wrote are staged. A sweeping `git add -A` would carry
 * along whatever else happened to be in the working tree, which for an automated
 * writer is how unrelated edits get committed under a message that does not
 * describe them.
 */

export interface WikiStoreOptions {
  /** Absolute path to the knowledge-base repository root. */
  root: string
  author?: { name: string; email: string }
  /**
   * Push after each commit.
   *
   * Off unless asked for. A commit is local and recoverable; a push is
   * outward-facing and needs a credential on the host, so it is a separate
   * decision from committing rather than a consequence of it.
   */
  push?: boolean
  /** Remote to push to. Only used when push is enabled. */
  remote?: string
}

export interface WikiCommitResult {
  /** Repo-relative paths written, whether or not the content changed. */
  written: string[]
  /** Articles from the same source that this compile no longer produces. */
  removed: string[]
  /** Commit SHA, or undefined when nothing actually changed. */
  commit?: string
  message?: string
  /** Absent when pushing is disabled; false when it was attempted and failed. */
  pushed?: boolean
}

export interface PublishContext {
  /**
   * The exact value articles carry as `source:` in front matter.
   *
   * Kept separate from the human description below because they are different
   * strings and conflating them broke retirement silently: matching articles
   * against "meeting bot_x (2026-09-03 kickoff)" never found the ones written
   * with "source: bot_x", so every recompile added articles and retired none.
   */
  sourceId: string
  /** Readable description of where this compile came from, for the message. */
  source: string
  note?: string
}

const DEFAULT_AUTHOR = { name: 'NesterAI', email: 'nesterai@localhost' }

export class GitWikiStore {
  private readonly root: string
  private readonly author: { name: string; email: string }
  private readonly shouldPush: boolean
  private readonly remote: string

  constructor(options: WikiStoreOptions) {
    if (!isAbsolute(options.root)) throw new Error('knowledge base root must be an absolute path')
    this.root = resolve(options.root)
    this.author = options.author ?? DEFAULT_AUTHOR
    this.shouldPush = options.push === true
    this.remote = options.remote ?? 'origin'
  }

  private async git(...args: string[]): Promise<string> {
    const { stdout } = await run('git', ['-C', this.root, ...args], { maxBuffer: 8 * 1024 * 1024 })
    return stdout.trim()
  }

  /** Creates the repository if it is not one already. Safe to call repeatedly. */
  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true })
    try {
      await this.git('rev-parse', '--git-dir')
    } catch {
      await this.git('init', '--quiet')
    }
  }

  /**
   * Articles previously compiled from this source, so a recompile can retire the
   * ones it no longer produces.
   *
   * Without this a wiki accumulates every variant the model has ever written:
   * three runs over one meeting left six decision articles where the last run
   * produced four, and a reader cannot tell which two are stale. Recompiling a
   * meeting has to replace that meeting's articles, not add to them.
   */
  private async articlesFromSource(directory: string, source: string): Promise<string[]> {
    const found: string[] = []
    const walk = async (dir: string): Promise<void> => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch { return }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) { await walk(full); continue }
        if (!entry.name.endsWith('.md')) continue
        const head = (await readFile(full, 'utf8')).slice(0, 600)
        if (new RegExp(`^source: ${source.replace(/[.*+?^$()|[\]\\]/g, '\\$&')}\\s*$`, 'm').test(head)) {
          found.push(relative(this.root, full))
        }
      }
    }
    await walk(directory)
    return found
  }

  /**
   * Writes articles for one cell and commits exactly those files.
   *
   * A spine-scoped article lands outside the cell directory, which is the point:
   * a lesson belongs to the org, not to the project that happened to teach it.
   */
  async publish(cell: string, articles: readonly WikiArticle[], context: PublishContext): Promise<WikiCommitResult> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cell)) throw new Error('invalid cell name')
    await this.init()

    const written: string[] = []
    for (const article of articles) {
      // A path is joined and then checked to still sit under the repository, so
      // a compiled slug can never write outside the knowledge base.
      const target = resolve(this.root, article.scope === 'spine' ? '_spine' : cell, article.path)
      const within = relative(this.root, target)
      if (within.startsWith('..') || isAbsolute(within)) throw new Error(`article path escapes the knowledge base: ${article.path}`)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, article.body)
      written.push(within)
    }
    if (written.length === 0) return { written, removed: [] }

    // Retire anything this source produced before and no longer does. Scoped to
    // the source, so one meeting's recompile never touches another's articles.
    const kept = new Set(written)
    const stale = (await this.articlesFromSource(resolve(this.root, cell), context.sourceId))
      .filter((path) => !kept.has(path))
    for (const path of stale) await rm(resolve(this.root, path), { force: true })

    await this.git('add', '--', ...written, ...stale)
    const staged = await this.git('diff', '--cached', '--name-only')
    // Recompiling an unchanged meeting produces identical bytes. Committing that
    // would fill the history with noise that says nothing happened.
    if (staged === '') return { written, removed: [] }

    const changed = staged.split('\n').filter((line) => line !== '')
    const message = commitMessage(cell, changed, context, stale.length)
    await this.git(
      '-c', `user.name=${this.author.name}`, '-c', `user.email=${this.author.email}`,
      'commit', '--quiet', '--only', '--message', message, '--', ...written, ...stale
    )
    const commit = await this.git('rev-parse', 'HEAD')
    const pushed = await this.tryPush()
    return { written, removed: stale, commit, message, ...(pushed === undefined ? {} : { pushed }) }
  }

  /**
   * Pushes, and reports failure rather than raising it.
   *
   * A knowledge commit that cannot reach the remote is still a knowledge commit:
   * the article is written, versioned and recoverable, and the next successful
   * push carries it. Failing the ingest because a network call failed would
   * discard work that already succeeded.
   */
  private async tryPush(): Promise<boolean | undefined> {
    if (!this.shouldPush) return undefined
    try {
      await this.git('push', '--quiet', this.remote, 'HEAD')
      return true
    } catch {
      return false
    }
  }

  async head(): Promise<string | undefined> {
    try {
      return await this.git('rev-parse', 'HEAD')
    } catch {
      return undefined
    }
  }
}

function describe(paths: string[]): string {
  const counts = new Map<string, number>()
  for (const path of paths) {
    const kind = path.split('/').at(1) ?? 'files'
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([kind, count]) => `${count} ${kind}`)
    .join(', ')
}

/**
 * A message that says what changed and where it came from.
 *
 * The history is the audit trail for prose nobody reviewed before it landed, so
 * it has to name the source: a reader who doubts an article needs to reach the
 * meeting behind it without opening the file.
 */
export function commitMessage(cell: string, changed: string[], context: PublishContext, retired = 0): string {
  const spine = changed.filter((path) => path.startsWith('_spine/')).length
  const body = [
    `${cell}: ${describe(changed.filter((path) => !path.startsWith('_spine/')))}`.trim(),
    spine > 0 ? `spine: ${spine} article${spine === 1 ? '' : 's'}` : '',
    retired > 0 ? `retired ${retired} article${retired === 1 ? '' : 's'} this compile no longer produces` : ''
  ].filter((line) => line !== '' && !line.endsWith(': '))
  return [
    `Compile ${cell} from ${context.source}`,
    '',
    ...body,
    ...(context.note ? ['', context.note] : []),
    '',
    'Written by NesterAI. Every statement cites the source line it came from.'
  ].join('\n')
}

/**
 * Store configured from the environment, or undefined when no root is set.
 *
 * Absent configuration disables wiki writing entirely rather than defaulting to
 * a path: guessing where an organisation's knowledge lives is not a recoverable
 * mistake.
 */
export function wikiStoreFromEnv(env: NodeJS.ProcessEnv): GitWikiStore | undefined {
  const root = env.NESTERAI_KNOWLEDGE_BASE_ROOT
  if (root === undefined || !isAbsolute(root)) return undefined
  return new GitWikiStore({
    root: join(root),
    push: env.NESTERAI_KNOWLEDGE_BASE_PUSH === 'true',
    ...(env.NESTERAI_KNOWLEDGE_BASE_REMOTE ? { remote: env.NESTERAI_KNOWLEDGE_BASE_REMOTE } : {})
  })
}
