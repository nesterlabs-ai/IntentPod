import { readFile, readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'

import { readCellDeclarations, type CellDeclaration } from './declarations.js'

/**
 * Reads a whole cell so a question can be answered from it in one pass.
 *
 * This is the half of the design that chunking replaced. An article is already a
 * distilled, self-contained statement with its own citation, so it is carried
 * whole rather than cut into fragments and reassembled per query — nothing has
 * to be stitched back together, and no answer depends on two pieces happening to
 * score well at the same time.
 *
 * A cell is small by construction. Two projects' worth of articles is a few
 * thousand tokens, which is why the index can be read first and articles opened
 * only as the question needs them.
 */

export interface WikiArticleRead {
  /** Path within the knowledge base, e.g. "WEB/decisions/orientation.md". */
  path: string
  title: string
  /** Front matter, so a caller can filter on type, outcome, date or status. */
  fields: Record<string, string>
  /** The article, whole. */
  body: string
}

export interface WikiCell {
  cell: string
  /** The index a reader opens first; undefined when the cell has none yet. */
  index?: WikiArticleRead
  articles: WikiArticleRead[]
}

const FRONT_MATTER = /^---\n([\s\S]*?)\n---\n?/

function parse(path: string, raw: string): WikiArticleRead {
  const head = FRONT_MATTER.exec(raw)
  const fields = Object.fromEntries((head?.[1] ?? '').split('\n')
    .filter((line) => line.includes(':'))
    .map((line) => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()]))
  return {
    path,
    title: fields.title ?? path.split('/').at(-1)!.replace(/\.md$/, ''),
    fields,
    body: head ? raw.slice(head[0].length) : raw
  }
}

export class WikiCellReader {
  private readonly root: string

  constructor(root: string) {
    if (!isAbsolute(root)) throw new Error('knowledge base root must be an absolute path')
    this.root = resolve(root)
  }

  /** Cells present in the knowledge base, excluding the spine. */
  async cells(): Promise<string[]> {
    try {
      return (await readdir(this.root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
        .map(({ name }) => name).sort()
    } catch { return [] }
  }

  async read(cell: string): Promise<WikiCell | undefined> {
    const base = resolve(this.root, cell)
    // A cell name is a project identifier, never a path fragment.
    if (relative(this.root, base) !== cell) throw new Error('invalid cell name')
    const paths = await this.markdownUnder(base)
    if (paths.length === 0) return undefined

    const articles: WikiArticleRead[] = []
    let index: WikiArticleRead | undefined
    for (const path of paths) {
      const article = parse(relative(this.root, path).split('\\').join('/'), await readFile(path, 'utf8'))
      if (article.path.endsWith('/_index.md')) index = article
      else articles.push(article)
    }
    return { cell, ...(index ? { index } : {}), articles }
  }

  /** What each cell declares about itself, including the names a shared lesson must never carry. */
  async declarations(): Promise<Map<string, CellDeclaration>> {
    return readCellDeclarations(this.root)
  }

  /** Spine articles, which belong to no single cell. */
  async spine(): Promise<WikiArticleRead[]> {
    const base = resolve(this.root, '_spine')
    const paths = await this.markdownUnder(base)
    return Promise.all(paths.map(async (path) =>
      parse(relative(this.root, path).split('\\').join('/'), await readFile(path, 'utf8'))))
  }

  private async markdownUnder(dir: string): Promise<string[]> {
    const found: string[] = []
    const walk = async (current: string): Promise<void> => {
      let entries
      try {
        entries = await readdir(current, { withFileTypes: true })
      } catch { return }
      for (const entry of entries) {
        const full = join(current, entry.name)
        if (entry.isDirectory()) await walk(full)
        else if (entry.name.endsWith('.md')) found.push(full)
      }
    }
    await walk(dir)
    return found.sort()
  }
}

export function wikiCellReaderFromEnv(env: NodeJS.ProcessEnv): WikiCellReader | undefined {
  const root = env.NESTERAI_KNOWLEDGE_BASE_ROOT
  return root !== undefined && isAbsolute(root) ? new WikiCellReader(root) : undefined
}
