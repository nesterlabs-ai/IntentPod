import { access, readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const excluded = new Set(['.git', '.data', '.nesterai', '.worktrees', 'node_modules', 'dist', '.idea', '.claude', '.codex', '.agents', '__pycache__'])
async function markdownFiles(root, path = '') {
  const files = []
  for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
    if (excluded.has(entry.name) || entry.isSymbolicLink()) continue
    const relative = join(path, entry.name)
    if (entry.isDirectory()) files.push(...await markdownFiles(root, relative))
    else if (entry.name.endsWith('.md')) files.push(relative)
  }
  return files
}
export async function checkDocs(root) {
  root = resolve(root)
  const files = await markdownFiles(root), broken = []
  for (const path of files) {
    const content = (await readFile(join(root, path), 'utf8')).replace(/^\s*```[^\n]*\n[\s\S]*?^\s*```\s*$/gm, '')
    for (const [, raw] of content.matchAll(/\[[^\]\n]*\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g)) {
      const target = raw.replace(/^<|>$/g, '').split('#')[0]
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue
      try { await access(resolve(root, dirname(path), decodeURIComponent(target))) }
      catch { broken.push({ file: path, target }) }
    }
  }
  return { files: files.length, broken }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await checkDocs(process.argv[2] ?? '.')
  console.log(JSON.stringify(result, null, 2))
  if (result.broken.length) process.exitCode = 1
}
