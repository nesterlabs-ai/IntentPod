import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { readCellDeclarations } from './declarations.js'
import { ARTICLE_KINDS } from './meeting-kinds.js'
import type { WikiArticle } from './wiki-compiler.js'

/**
 * Writes compiled articles into a checked-out knowledge base. Files only.
 *
 * The service containers carry neither git nor ssh and run on a read-only root
 * filesystem, so committing cannot happen here — and should not. Keeping the
 * deploy key out of the container means a compromised service can write articles
 * but cannot rewrite published history. The host commits what it finds.
 */

export interface FileWikiStoreOptions {
  /** Absolute path to the checked-out knowledge base. */
  root: string
}

export interface WikiWriteResult {
  written: string[]
  removed: string[]
}

/** Headings match the ones compileMeeting writes, so a cell reads the same way whole or per meeting. */
const SECTION_HEADING: Readonly<Record<typeof ARTICLE_KINDS[number], string>> = {
  decisions: 'Decisions',
  process: 'How this works today',
  components: 'Components',
  constraints: 'Constraints',
  deliverables: 'Deliverables',
  milestones: 'Milestones',
  'open-questions': 'Open questions'
}

export class FileWikiStore {
  private readonly root: string

  constructor(options: FileWikiStoreOptions) {
    if (!isAbsolute(options.root)) throw new Error('knowledge base root must be an absolute path')
    this.root = resolve(options.root)
  }

  getRoot(): string { return this.root }

  /**
   * Writes one cell's articles and retires what this source no longer produces.
   *
   * Retirement is keyed on the `source:` each article records, so recompiling a
   * meeting replaces that meeting's articles instead of accumulating a new
   * variant beside every previous run.
   */
  async write(cell: string, articles: readonly WikiArticle[], sourceId: string): Promise<WikiWriteResult> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cell)) throw new Error('invalid cell name')
    const written: string[] = []
    for (const article of articles) {
      const target = resolve(this.root, article.scope === 'spine' ? '_spine' : cell, article.path)
      const within = relative(this.root, target)
      // A compiled slug must never write outside the knowledge base.
      if (within.startsWith('..') || isAbsolute(within)) throw new Error(`article path escapes the knowledge base: ${article.path}`)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, article.body)
      written.push(within)
    }
    if (written.length === 0) return { written, removed: [] }

    const kept = new Set(written)
    // Retire only within the directories this compile actually produced.
    //
    // Model output varies run to run. A weaker recompile of one meeting wrote a
    // single article and deleted five decisions and a deliverable from the run
    // before it — good work destroyed because the newer run happened to be
    // thinner. A run that produces no decisions now says nothing about
    // decisions, rather than asserting there are none.
    const producedIn = new Set(written.map((path) => path.split('/').slice(0, 2).join('/')))
    const stale = (await this.articlesFromSource(resolve(this.root, cell), sourceId))
      .filter((path) => !kept.has(path) && producedIn.has(path.split('/').slice(0, 2).join('/')))
    for (const path of stale) await rm(resolve(this.root, path), { force: true })
    const index = await this.writeIndex(cell)
    return { written: [...written, index], removed: stale }
  }

  /**
   * Rebuilds the cell's index from the articles on disk.
   *
   * The index is what a reader opens first, so it must describe the cell as it
   * actually is rather than as this compile left it — it is derived from every
   * article present, not from the batch just written, and generated rather than
   * compiled so it can never drift from what it maps.
   */
  async writeIndex(cell: string): Promise<string> {
    // Derived from ARTICLE_KINDS rather than listed here, because listing them
    // is what went wrong: process, components, constraints and open-questions
    // were compiled to disk and indexed for retrieval, but the index named only
    // four directories, so it advertised 7 articles in a cell holding 42 and a
    // reader opening the map first could not tell the other 35 existed.
    // Meetings last: the distilled current state is what a question usually
    // wants, and the event log is what it falls back to.
    const sections: Array<[string, string]> = [
      ...ARTICLE_KINDS.map((kind) => [kind, SECTION_HEADING[kind]] as [string, string]),
      ['meetings', 'Meetings']
    ]
    const parts: string[] = []
    let total = 0
    for (const [dir, heading] of sections) {
      const entries = await this.readFrontMatter(resolve(this.root, cell, dir), `${dir}`)
      if (entries.length === 0) continue
      total += entries.length
      parts.push(`## ${heading}\n\n${entries.map((entry) => {
        const detail = [entry.outcome && `\`${entry.outcome}\``, entry.owner, entry.due
          && `${entry.due}${entry.due_source === 'inferred' ? ' *(inferred)*' : ''}`]
          .filter((value) => value !== undefined && value !== '').join(' — ')
        return `- [${entry.title}](${entry.path})${detail ? ` — ${detail}` : ''}`
      }).join('\n')}`)
    }
    // Declared in the spine and copied here, so the index is self-describing
    // without becoming a second place the classification can drift.
    const declared = (await readCellDeclarations(this.root)).get(cell)
    const body = [
      [
        '---', `title: ${cell}`, 'type: project-index', `project: ${cell}`,
        ...(declared?.name ? [`name: ${declared.name}`] : []),
        ...(declared && declared.industry.length > 0 ? [`industry: ${declared.industry.join(', ')}`] : []),
        ...(declared && declared.tech.length > 0 ? [`tech: ${declared.tech.join(', ')}`] : []),
        `articles: ${total}`, '---', ''
      ].join('\n'),
      `# ${cell}\n`,
      '**Read this first.** It maps every article in this cell; open only what the question needs.\n',
      'Issue status is not held here — Tracker is its system of record and is read live. This holds what was decided and why.\n',
      ...parts,
      '\n## Related\n\n- Cross-project learnings: [[_spine/learnings]]\n'
    ].join('\n')
    const target = resolve(this.root, cell, '_index.md')
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, body)
    return relative(this.root, target)
  }

  private async readFrontMatter(dir: string, prefix: string): Promise<Array<Record<string, string> & { path: string }>> {
    let names: string[]
    try {
      names = (await readdir(dir)).filter((name) => name.endsWith('.md')).sort()
    } catch { return [] }
    const out: Array<Record<string, string> & { path: string }> = []
    for (const name of names) {
      const head = /^---\n([\s\S]*?)\n---/.exec(await readFile(join(dir, name), 'utf8'))
      const fields = Object.fromEntries((head?.[1] ?? '').split('\n')
        .filter((line) => line.includes(':'))
        .map((line) => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()]))
      out.push({ ...fields, title: fields.title ?? name.replace(/\.md$/, ''), path: `${prefix}/${name}` })
    }
    return out
  }

  private async articlesFromSource(directory: string, sourceId: string): Promise<string[]> {
    const found: string[] = []
    const pattern = new RegExp(`^source: ${sourceId.replace(/[.*+?^$()|[\]\\]/g, '\\$&')}\\s*$`, 'm')
    const walk = async (dir: string): Promise<void> => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch { return }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) { await walk(full); continue }
        if (!entry.name.endsWith('.md')) continue
        if (pattern.test((await readFile(full, 'utf8')).slice(0, 600))) found.push(relative(this.root, full))
      }
    }
    await walk(directory)
    return found
  }
}

/** Store from configuration, or undefined when no root is set. */
export function fileWikiStoreFromEnv(env: NodeJS.ProcessEnv): FileWikiStore | undefined {
  const root = env.NESTERAI_KNOWLEDGE_BASE_ROOT
  // Absent configuration disables wiki writing rather than defaulting to a path.
  return root !== undefined && isAbsolute(root) ? new FileWikiStore({ root }) : undefined
}
