import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { readCellDeclarations } from './declarations.js'
import type { CellRegistry } from './cell-registry.js'

/**
 * Client articles in the spine, generated from the declarations.
 *
 * A client outlives the engagement that introduced it. Holding it in the spine
 * rather than inside a cell is what lets a second project for the same client
 * start from what is already known instead of restating it — the difference
 * between knowledge that compounds and knowledge that fragments per project.
 *
 * Generated, because the first of these was hand-written and immediately became
 * the only one: one client had an article and the other did not, for no reason a
 * reader could see.
 *
 * Deliberately thin. It records who the client is and which engagements exist,
 * and links to the cells rather than summarising them, so it stays readable by
 * anyone at Nester while the engagements remain closed to their members.
 */

export function clientSlug(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
}

export async function writeClientArticles(root: string, registry: CellRegistry): Promise<string[]> {
  const declarations = await readCellDeclarations(root)
  const byClient = new Map<string, { name: string; cells: string[] }>()
  for (const [cell, declaration] of declarations) {
    if (declaration.client === undefined || declaration.client === '') continue
    const slug = clientSlug(declaration.client)
    const entry = byClient.get(slug) ?? { name: declaration.client, cells: [] }
    entry.cells.push(cell)
    byClient.set(slug, entry)
  }

  const written: string[] = []
  for (const [slug, { name, cells }] of byClient) {
    const engagements = cells.sort().map((cell) => {
      const registered = registry.cells.find((entry) => entry.cell === cell)
      const domains = registered ? [...registered.industry, ...registered.tech].join(', ') : ''
      const span = registered?.lastSeen ? `, most recent activity ${registered.lastSeen}` : ''
      return `- [${registered?.name ?? cell}](../../${cell}/_index.md) — ${cell}${domains ? `; ${domains}` : ''}${span}`
    })
    const body = [
      `---\ntitle: ${name}\ntype: client\nengagements: ${cells.length}\n---\n`,
      `# ${name}\n`,
      'Held in the spine so a later engagement links to what is already known',
      'rather than restating it.\n',
      `## Engagements\n\n${engagements.join('\n')}\n`,
      'Engagement contents are readable by their project members; this page is not.\n'
    ].join('\n')
    const path = `_spine/clients/${slug}.md`
    const target = resolve(root, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, body)
    written.push(path)
  }
  return written.sort()
}
