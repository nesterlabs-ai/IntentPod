import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const script = resolve(import.meta.dirname, '../../scripts/verify-readiness.mjs')
test('a failed runtime preflight retains evidence, strips provider credentials and never reports readiness', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'pod-readiness-failure-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const binaries = join(directory, 'bin'), output = join(directory, 'evidence'), observation = join(directory, 'environment.json')
  await mkdir(binaries)
  const credential = 'private-fixture-credential'
  await writeFile(join(binaries, 'docker'), `#!/usr/bin/env node\nimport('node:fs').then(fs=>{fs.writeFileSync(${JSON.stringify(observation)},JSON.stringify({credentialPresent:!!process.env.OPENAI_API_KEY,inheritedDatabase:process.env.DELIVERY_TEST_DATABASE_URL}));process.stderr.write('fixture runtime unavailable');process.exitCode=1})\n`, { mode: 0o755 })
  const result = spawnSync(process.execPath, [script, '--output', output], { encoding: 'utf8', env: { ...process.env, PATH: binaries + ':' + process.env.PATH, OPENAI_API_KEY: credential, DELIVERY_TEST_DATABASE_URL: 'postgresql://private-live-host' } })
  assert.equal(result.status, 1)
  const evidence = JSON.parse(await readFile(join(output, 'public-evidence.json'), 'utf8'))
  assert.equal(evidence.passed, false); assert.equal(evidence.liveAcceptance, false); assert.equal(evidence.published, false)
  assert.equal(evidence.checks[0].id, 'docker'); assert.equal(evidence.checks[0].passed, false)
  assert.equal(JSON.stringify(evidence).includes(directory), false); assert.equal(JSON.stringify(evidence).includes(credential), false)
  const observed = JSON.parse(await readFile(observation, 'utf8'))
  assert.equal(observed.credentialPresent, false); assert.equal(observed.inheritedDatabase, undefined)
  const previous = await readFile(join(output, 'readiness.json'), 'utf8')
  const repeated = spawnSync(process.execPath, [script, '--output', output], { encoding: 'utf8' })
  assert.notEqual(repeated.status, 0); assert.match(repeated.stderr, /empty directory/)
  assert.equal(await readFile(join(output, 'readiness.json'), 'utf8'), previous)
})
