import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packageNpm, verifyRuntime } from './package-npm.mjs'

const source = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('npm run verify:readiness -- [--output DIR]\nRuns disposable PostgreSQL, workspace/interface checks, real Docker setup and Hermes isolation, package installation and cold Node 22/Linux source checks. Requires running Docker, Git, Python 3, Node 22+ and network access for locked dependencies. Uses synthetic fixtures; no model accounts, publication or production migration.')
  process.exit(0)
}
if (args.length && (args.length !== 2 || args[0] !== '--output' || !args[1])) throw new Error('Usage: verify-readiness.mjs [--output DIR]')
const output = resolve(args[1] ?? join(source, '.data/readiness', new Date().toISOString().replaceAll(':', '-')))
await mkdir(output, { recursive: true, mode: 0o700 })
if ((await readdir(output)).length) throw new Error('Readiness output must be an empty directory; keep prior runs as historical evidence')
const env = { ...process.env }
for (const key of Object.keys(env)) if (/^(?:NESTERAI_|COORDINATOR_|HERMES_|SARAH_|HULY_|SLACK_|TELEGRAM_|WHATSAPP_|ATTENDEE_|ANSWERING_|KNOWLEDGE_|MEETING_|TRANSCRIPT_|CALENDAR_|GOOGLE_|OPENAI_|OPENROUTER_|ANTHROPIC_|DEEPSEEK_|COMPOSE_|WORKFLOW_TEST_DATABASE_URL$|DELIVERY_TEST_DATABASE_URL$|DATABASE_URL$|PG(?:HOST|PORT|USER|PASSWORD|DATABASE|SERVICE|SERVICEFILE|PASSFILE)$|NPM_TOKEN$|NODE_AUTH_TOKEN$)/.test(key)) delete env[key]
const suffix = randomBytes(8).toString('hex'), databaseName = `intentpod-check-${suffix}`
const password = randomBytes(24).toString('hex')
const image = `intentpod-worker:${suffix}`
let databaseCreated = false, active
const report = { formatVersion: 1, kind: 'pod-local-readiness', packageName: 'intentpod', startedAt: new Date().toISOString(), passed: false, checks: [], liveAcceptance: false, productionDeployment: false, published: false }
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
async function execute(binary, argv, { cwd = source, environment = env, log, timeout = 1_200_000 } = {}) {
  return await new Promise((resolveResult, reject) => {
    const file = log ? createWriteStream(join(output, log), { mode: 0o600 }) : undefined
    const child = spawn(binary, argv, { cwd, env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
    active = child
    let text = '', timer
    const collect = chunk => { file?.write(chunk); text = (text + chunk).slice(-100000) }
    child.stdout.on('data', collect); child.stderr.on('data', collect)
    child.once('error', error => { clearTimeout(timer); file?.end(); reject(error) })
    child.once('close', code => {
      clearTimeout(timer); if (active === child) active = undefined
      const finished = () => {
        if (code === 0) resolveResult(text)
        else reject(new Error(`${binary} failed (${code}); inspect ${log ?? 'local runtime diagnostics'}`))
      }
      if (file) file.end(finished); else finished()
    })
    timer = setTimeout(() => child.kill('SIGTERM'), timeout); timer.unref()
  })
}
async function check(id, action) {
  console.log(`Checking ${id}…`)
  const entry = { id, startedAt: new Date().toISOString(), passed: false }
  report.checks.push(entry)
  try { const evidence = await action(); Object.assign(entry, evidence ?? {}, { passed: true, finishedAt: new Date().toISOString() }) }
  catch (error) { entry.finishedAt = new Date().toISOString(); throw error }
  await writeFile(join(output, 'readiness.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
}
const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms))
let metadata
try {
  await check('docker', () => execute('docker', ['info', '--format', '{{.ServerVersion}}'], { log: 'docker.log', timeout: 15000 }).then(() => ({})))
  await check('source-test-prerequisites', async () => {
    assert.ok(Number(process.versions.node.split('.')[0]) >= 22, 'Node.js 22 or newer is required')
    await execute('git', ['--version']); await execute('python3', ['--version'])
  })
  await check('disposable-postgres', async () => {
    await execute('docker', ['run', '--detach', '--rm', '--name', databaseName, '--publish', '127.0.0.1::5432', '--env', 'POSTGRES_USER=nesterai', '--env', `POSTGRES_PASSWORD=${password}`, '--env', 'POSTGRES_DB=nesterai', 'postgres:17-bookworm'])
    databaseCreated = true
    let ready = false
    for (let attempt = 0; attempt < 60; attempt++) {
      try { await execute('docker', ['exec', databaseName, 'pg_isready', '-U', 'nesterai']); ready = true; break } catch { await delay(500) }
    }
    assert.ok(ready, 'Disposable PostgreSQL did not become ready')
    const port = (await execute('docker', ['port', databaseName, '5432/tcp'])).trim().match(/^127\.0\.0\.1:(\d+)$/)?.[1]
    assert.ok(port, 'Disposable PostgreSQL did not bind exclusively to loopback')
    const database = `postgresql://nesterai:${password}@127.0.0.1:${port}/nesterai`
    for (const key of ['NESTERAI_TEST_POSTGRES_URL', 'WORKFLOW_TEST_DATABASE_URL', 'DELIVERY_TEST_DATABASE_URL']) env[key] = database
    return { databaseChecks: true }
  })
  await check('forced-build', () => execute(npm, ['run', 'build', '--', '--force'], { log: 'build.log' }).then(() => ({})))
  await check('workspace', async () => {
    const log = await execute(npm, ['test'], { log: 'workspace.log' })
    const counts = /Tests\s+(\d+) passed(?: \| (\d+) skipped)?/.exec(log)
    assert.ok(counts, 'Workspace test totals are missing'); assert.equal(Number(counts[2] ?? 0), 0, 'Readiness requires every database test')
    return { passedTests: Number(counts[1]), skippedTests: 0 }
  })
  await check('interfaces-and-distribution', async () => {
    const files = []
    for (const path of ['apps/setup/test', 'apps/member-portal/test', 'tools/cli/test', 'tools/brand/test', 'tools/distribution', 'apps/model-gateway/test']) for (const name of (await readdir(join(source, path))).sort()) if (name.endsWith('.test.mjs')) files.push(join(path, name))
    const log = await execute(process.execPath, ['--test', ...files], { log: 'interfaces.log' })
    return { passedTests: Number(/(?:# |ℹ )pass (\d+)/.exec(log)?.[1] ?? 0) }
  })
  for (const evaluator of ['v3', 'mcp', 'members']) await check(`${evaluator}-http`, async () => {
    const path = join(output, `${evaluator}.json`)
    await execute(process.execPath, [`scripts/evaluate-${evaluator}.mjs`, path], { log: `${evaluator}.log` })
    const result = JSON.parse(await readFile(path, 'utf8')); assert.equal(result.passed, true)
    if (evaluator === 'v3') report.syntheticDeliveryProof = result.proof
    return { stages: result.stages.length }
  })
  await check('guided-docker-setup', async () => {
    const path = join(output, 'setup.json')
    await execute(process.execPath, ['scripts/evaluate-setup.mjs', path], { log: 'setup.log', timeout: 2_700_000 })
    assert.equal(JSON.parse(await readFile(path, 'utf8')).passed, true)
  })
  await check('capability-installations', async () => {
    const path=join(output,'capabilities.json')
    await execute(process.execPath,['scripts/evaluate-capabilities.mjs',path],{log:'capabilities.log',timeout:2_700_000})
    const result=JSON.parse(await readFile(path,'utf8'));assert.equal(result.passed,true);return {stages:result.stages.length}
  })
  await check('private-workers-and-independent-verification', async () => {
    await execute(process.execPath, ['scripts/evaluate-isolation.mjs', '--build', '--output', join(output, 'isolation.json')], { environment: { ...env, NESTERAI_EXECUTION_IMAGE: image }, log: 'isolation.log' })
    assert.equal(JSON.parse(await readFile(join(output, 'isolation.json'), 'utf8')).passed, true)
  })
  await check('installed-linux-hermes', () => execute('docker', ['run', '--rm', '--entrypoint', 'python3', image, '/opt/nesterai-hermes/tests/run_tests.py', '--hermes-command', '["hermes"]'], { log: 'hermes.log' }).then(() => ({})))
  await check('production-audit', async () => {
    // npm returns 1 for findings; the report, rather than that code, decides this gate.
    await execute(npm, ['audit', '--omit=dev', '--json'], { log: 'audit.json' }).catch(() => {})
    const audit = JSON.parse(await readFile(join(output, 'audit.json'), 'utf8'))
    assert.ok(!audit.error && audit.metadata?.vulnerabilities, 'The npm advisory registry must return a complete audit')
    assert.equal(audit.metadata.vulnerabilities.high, 0); assert.equal(audit.metadata.vulnerabilities.critical, 0)
    return { findings: audit.metadata.vulnerabilities }
  })
  await check('frozen-package', async () => {
    metadata = await packageNpm({ source, output: join(output, 'distribution') })
    report.version = metadata.version; report.buildId = metadata.buildId; report.sha256 = metadata.sha256
    return { publishDryRun: metadata.publishDryRun }
  })
  await check('installed-package', async () => {
    await execute(process.execPath, ['scripts/evaluate-install.mjs', join(output, 'distribution/npm-package.json'), join(output, 'install.json')], { log: 'install.log' })
    const installation = JSON.parse(await readFile(join(output, 'install.json'), 'utf8'))
    assert.equal(installation.passed, true); assert.equal(installation.buildId, metadata.buildId)
    return { stages: installation.stages.length }
  })
  await check('cold-node22-linux-public-source', async () => {
    const database = `postgresql://nesterai:${password}@127.0.0.1:5432/nesterai`
    const checkout = join(dirname(metadata.sourceArchive), `intentpod-${metadata.version}`)
    const verificationImage = `intentpod-verification:${suffix}`
    await execute('docker', ['build', '--file', 'deploy/self-hosted/Dockerfile.verify', '--tag', verificationImage, '.'], { log: 'verification-image.log' })
    await execute('docker', ['run', '--rm', '--network', `container:${databaseName}`, '--volume', `${checkout}:/source`, '--workdir', '/source', ...['NESTERAI_TEST_POSTGRES_URL', 'WORKFLOW_TEST_DATABASE_URL', 'DELIVERY_TEST_DATABASE_URL'].flatMap(key => ['--env', `${key}=${database}`]), verificationImage], { log: 'public-source.log' })
  })
  await check('candidate-integrity', async () => {
    assert.equal((await verifyRuntime(metadata.runtimeDirectory)).buildId, metadata.buildId)
    const bytes = await readFile(metadata.tarball)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), metadata.sha256)
  })
  report.passed = true
} catch (error) {
  report.error = error.message; process.exitCode = 1
} finally {
  active?.kill('SIGTERM')
  if (databaseCreated) await execute('docker', ['rm', '--force', databaseName]).catch(() => { report.cleanupRequired = true })
  report.finishedAt = new Date().toISOString()
  await writeFile(join(output, 'readiness.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  const publicEvidence = { ...report, error: report.error ? 'A required check failed; inspect the private run logs.' : undefined }
  await writeFile(join(output, 'public-evidence.json'), JSON.stringify(publicEvidence, null, 2) + '\n')
  console.log(JSON.stringify({ passed: report.passed, report: join(output, 'readiness.json'), publicEvidence: join(output, 'public-evidence.json'), ...(metadata ? { tarball: metadata.tarball, sha256: metadata.sha256 } : {}), error: report.error }))
}
