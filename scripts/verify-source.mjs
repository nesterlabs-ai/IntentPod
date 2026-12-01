import { spawnSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const input = resolve(process.argv[2] ?? '.')
const metadata = input.endsWith('.json') ? JSON.parse(await readFile(input, 'utf8')) : undefined
const source = metadata ? join(dirname(metadata.sourceArchive), `intentpod-${metadata.version}`) : input
for (const key of ['NESTERAI_TEST_POSTGRES_URL', 'WORKFLOW_TEST_DATABASE_URL', 'DELIVERY_TEST_DATABASE_URL']) {
  if (!process.env[key]) throw new Error(`${key} must point to a disposable PostgreSQL database; use npm run verify:readiness for automatic provisioning`)
}
const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
for (const workflow of ['ci.yml', 'publish.yml']) {
  const content = await readFile(join(source, '.github/workflows', workflow), 'utf8')
  for (const [, name] of content.matchAll(/\bnpm run ([\w:-]+)/g)) {
    if (!pkg.scripts[name]) throw new Error(`${workflow} calls missing public script ${name}`)
  }
}
function run(binary, args) {
  const result = spawnSync(binary, args, { cwd: source, stdio: 'inherit' })
  if (result.error || result.status !== 0) throw new Error(`Public source verification failed: ${binary} ${args.join(' ')}`)
}
run('git', ['--version'])
run('python3', ['--version'])
run('npm', ['ci', '--ignore-scripts', '--no-fund', '--no-audit'])
run('npm', ['run', 'build', '--', '--force'])
run('npm', ['test'])
const paths = []
for (const directory of ['apps/setup/test', 'apps/member-portal/test', 'tools/cli/test', 'tools/brand/test', 'tools/distribution', 'apps/model-gateway/test']) {
  for (const name of (await readdir(join(source, directory))).sort()) if (name.endsWith('.test.mjs')) paths.push(join(directory, name))
}
run(process.execPath, ['--test', ...paths])
for (const evaluator of ['v3', 'mcp', 'members']) run(process.execPath, [`scripts/evaluate-${evaluator}.mjs`])
console.log(JSON.stringify({ passed: true, kind: 'cold-public-source', databaseChecks: true }))
