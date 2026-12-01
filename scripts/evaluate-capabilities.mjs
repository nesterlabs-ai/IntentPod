import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { request as httpRequest } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startSetupServer } from '../apps/setup/server.mjs'
import { composeArguments } from '../apps/setup/lib/deploy.mjs'

const execute = promisify(execFile), sourceRoot = fileURLToPath(new URL('../', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'pod-capability-install-'))
const output = resolve(process.argv[2] ?? '.data/evidence/capabilities-docker.json')
const report = { kind: 'capability-installations', startedAt: new Date().toISOString(), stages: [], externalSystems: 'Synthetic identities and sources. No external model, tracker, repository, meeting or messaging accounts are used.' }
let setup, compose, dockerEnv, started = false
try {
  setup = await startSetupServer({ sourceRoot, configDirectory: join(directory, 'installation'), port: 0 })
  const sessionResponse = await fetch(setup.origin + '/api/setup/session', { method: 'POST', headers: { origin: setup.origin, authorization: `Bearer ${new URL(setup.url).hash.slice(7)}` } })
  assert.equal(sessionResponse.status, 200)
  const { csrfToken } = await sessionResponse.json(), cookie = sessionResponse.headers.get('set-cookie').split(';')[0]
  const operator = async (path, body) => {
    const response = await fetch(setup.origin + '/api/setup' + path, { method: body === undefined ? 'GET' : 'POST', headers: { origin: setup.origin, cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const result = await response.json(); assert.ok(response.ok, `Setup ${path}: ${response.status} ${result.error ?? ''}`); return result
  }
  const operation = async path => {
    let { operation } = await operator(path, {})
    const deadline = Date.now() + 45 * 60 * 1000
    while (['running', 'queued'].includes(operation.status)) {
      if (Date.now() > deadline) throw new Error('Capability deployment exceeded deadline')
      await new Promise(resolve => setTimeout(resolve, 500))
      operation = (await operator('/deploy/status')).operation
    }
    assert.equal(operation.status, 'succeeded', operation.message)
  }
  await operator('/config', { fields: { NESTERAI_CAPABILITIES: 'meetings', MEMBER_PORTAL_PUBLIC_URL: 'https://members.example.test', SARAH_MODEL: 'fixture-model' } })
  let { env } = await setup.store.load()
  dockerEnv = { ...process.env }
  for (const key of Object.keys(dockerEnv)) if (key in env || /^(COMPOSE_|NESTERAI_|COORDINATOR_|HERMES_|SARAH_|HULY_|SLACK_|ATTENDEE_|OPENAI_|ANTHROPIC_|ANSWERING_|KNOWLEDGE_|MEETING_)/.test(key)) delete dockerEnv[key]
  const docker = args => execute('docker', args, { cwd: sourceRoot, env: dockerEnv, timeout: 120000, maxBuffer: 200000 })
  const pod = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${env.COORDINATOR_PORT}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${env.COORDINATOR_INTERNAL_TOKEN}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    assert.ok(response.ok, `Pod ${path}: ${response.status}`); return response.json()
  }
  let memberCookie, memberCsrf
  const member = (path, body) => new Promise((resolve, reject) => {
    const origin = new URL(env.MEMBER_PORTAL_PUBLIC_URL).origin
    const request = httpRequest(`http://127.0.0.1:${env.MEMBER_PORTAL_PORT}/api/member${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { host: new URL(origin).host, origin, 'content-type': 'application/json', ...(memberCookie ? { cookie: memberCookie, 'x-csrf-token': memberCsrf } : {}) } }, response => {
      const chunks = []; let size = 0
      response.on('data', chunk => { size += chunk.length; if (size > 1000000) request.destroy(new Error('Member response limit')); else chunks.push(chunk) })
      response.on('end', () => { try { resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(Buffer.concat(chunks).toString()) }) } catch (error) { reject(error) } })
    })
    request.on('error', reject); request.setTimeout(15000, () => request.destroy(new Error('Member request timeout'))); request.end(body === undefined ? undefined : JSON.stringify(body))
  })
  for (const capabilities of ['meetings', 'knowledge', 'meetings,knowledge', 'meetings,knowledge,development', 'knowledge']) {
    await operator('/config', { fields: { NESTERAI_CAPABILITIES: capabilities } })
    env = (await setup.store.load()).env
    compose = composeArguments(sourceRoot, setup.store.directory, env, 'core'); started = true
    await operation('/deploy')
    const running = (await docker([...compose, 'ps', '--services', '--status', 'running'])).stdout.trim().split('\n').sort()
    const expected = ['coordinator', 'member-portal', 'workflow-postgres', ...(capabilities.includes('development') ? ['hermes', 'hermes-bridge'] : [])].sort()
    assert.deepEqual(running, expected)
    if (!memberCookie) {
      await operator('/spaces', { id: 'handbook', name: 'Handbook', members: [{ email: 'member@example.test', role: 'owner' }] })
      const invited = await operator('/members/invitations', { email: 'member@example.test', projectIds: ['handbook'], expiresInHours: 24 })
      const token = new URLSearchParams(new URL(invited.inviteUrl).hash.slice(1)).get('invite')
      const session = await member('/session', { token }); assert.equal(session.status, 200)
      memberCookie = session.headers['set-cookie'][0].split(';')[0]; memberCsrf = session.body.csrfToken
    }
    const state = await member('/state'); assert.equal(state.status, 200); assert.equal(state.body.projects[0].kind, 'space')
    assert.equal(state.body.projects[0].capabilities.development, false)
    assert.equal(state.body.projects[0].capabilities.knowledge, capabilities.includes('knowledge'))
    assert.equal(state.body.projects[0].capabilities.transcript, capabilities.includes('meetings'))
    const transcript = await member('/transcripts', { projectId: 'handbook', title: 'Planning notes', transcript: 'The support team agreed to answer refund requests within thirty days.', nonce: 'same-meeting' })
    assert.equal(transcript.status, capabilities.includes('meetings') ? 202 : 403)
    const document = await member('/memory/sources', { projectId: 'handbook', nonce: 'same-policy', source: { id: 'refund-policy', revision: '1', kind: 'document', audience: 'project', title: 'Refund policy', text: 'Refunds require a receipt within thirty days of purchase.', occurredAt: '2026-01-01T00:00:00Z' } })
    assert.equal(document.status, capabilities.includes('knowledge') ? 202 : 403)
    const answer = await member('/projects/handbook/answer', { question: 'What does the refund policy require?' })
    assert.equal(answer.status, capabilities.includes('knowledge') ? 200 : 403)
    if (capabilities.includes('knowledge')) { assert.equal(answer.body.status, 'answered'); assert.ok(answer.body.citations.length) }
    const view = await member('/projects/handbook/features'); assert.equal(view.status, 200); assert.ok(view.body.memory.length)
    assert.ok(view.body.wiki.pages.length);assert.ok(view.body.knowledgeJobs.every(job=>job.status==='completed'))
    if(capabilities==='knowledge'&&report.stages.length===1){const page=view.body.wiki.pages[0];const edited=await member('/projects/handbook/wiki/edit',{pageId:page.id,expectedRevision:page.revision,sections:page.sections.map((section,index)=>({heading:index===0?'Reviewed policy':section.heading,claimIds:section.claims.map(claim=>claim.id)}))});assert.equal(edited.status,200);assert.equal((await member('/projects/handbook/features')).body.wiki.pages[0].sections[0].heading,'Reviewed policy')}
    assert.equal((await pod('/v1/projects')).projects.some(item => item.repository || item.board), false)
    assert.equal((await pod('/v1/status')).features, 0)
    report.stages.push({ capabilities: capabilities.split(','), runningServices: running, retainedSubjects: view.body.memory.length, memberAccess: true })
  }
  await docker([...compose, 'restart', 'coordinator', 'member-portal'])
  let restored = false
  for (let attempt = 0; attempt < 60; attempt++) {
    try { const result = await member('/projects/handbook/features'); restored = result.status === 200 && result.body.memory.length >= 2 } catch {}
    if (restored) break
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  assert.equal(restored, true, 'Space membership, session and source knowledge survive restart and capability changes')
  const spaces = await pod('/v1/spaces'), space = spaces.spaces[0]
  await operator('/spaces', { ...space, expectedRevision: space.revision, members: [{ email: 'other@example.test', role: 'owner' }] })
  assert.equal((await member('/state')).body.projects.length, 0)
  assert.equal((await member('/projects/handbook/features')).status, 403)
  report.passed = true
} catch (error) { report.passed = false; report.error = error.message; process.exitCode = 1 }
finally {
  if (started && compose) try { await execute('docker', [...compose, '--profile', 'development', '--profile', 'meetings', 'down', '--volumes', '--remove-orphans'], { cwd: sourceRoot, env: dockerEnv, timeout: 120000, maxBuffer: 200000 }) } catch { report.cleanupRequired = true; process.exitCode = 1 }
  await setup?.close(); await rm(directory, { recursive: true, force: true })
  report.finishedAt = new Date().toISOString(); await mkdir(resolve(output, '..'), { recursive: true }); await writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
}
console.log(JSON.stringify({ passed: report.passed, stages: report.stages.length, report: output, error: report.error }))
