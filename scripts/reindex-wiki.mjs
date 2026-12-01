import { isAbsolute } from 'node:path'
import { FileWikiStore, WikiCellReader } from '../packages/wiki/dist/src/index.js'

// Existing cells need their navigation maps refreshed without recompiling
// validated article content or waiting for another meeting to arrive.
const args = process.argv.slice(2)
if (args.length !== 2 || args[0] !== '--root' || !isAbsolute(args[1])) {
  throw new Error('Usage: node scripts/reindex-wiki.mjs --root /absolute/knowledge-base')
}
const reader = new WikiCellReader(args[1])
const store = new FileWikiStore({ root: args[1] })
const cells = await reader.cells()
for (const cell of cells) await store.writeIndex(cell)
console.log(JSON.stringify({ event: 'wiki_indexes_rebuilt', cells: cells.length }))
