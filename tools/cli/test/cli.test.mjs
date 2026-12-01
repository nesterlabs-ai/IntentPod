import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const execute = promisify(execFile)
const cli = fileURLToPath(new URL('../intentpod.mjs', import.meta.url))
const source = fileURLToPath(new URL('../../../', import.meta.url))
const baseEnv = () => ({ PATH: process.env.PATH, LANG: 'C', NESTERAI_SOURCE_ROOT: source })
const runCli = (args, options = {}) => execute(process.execPath, [cli, ...args], { env: { ...baseEnv(), ...options.env }, cwd: options.cwd ?? source, timeout: 15_000, maxBuffer: 1_000_000 })
const parseEnv = (text) => Object.fromEntries(text.trim().split('\n').map((line) => { const index = line.indexOf('='); const raw = line.slice(index + 1); return [line.slice(0, index), raw.startsWith("'") ? raw.slice(1, -1).replace(/\\'/g, "'") : JSON.parse(raw)] }))
const absent = async (path) => { try { await access(path); return false } catch (error) { if (error.code === 'ENOENT') return true; throw error } }

test('guided setup is discoverable and rejects invalid listener ports before starting', async () => {
  const help = await runCli(['help'])
  assert.match(help.stdout, /intentpod setup/)
  assert.match(help.stdout, /--no-open/)
  for (const port of ['-1', '65536', 'hello']) {
    await assert.rejects(runCli(['setup', '--port', port, '--no-open']), /--port must be an integer/)
  }
})

test('guided launcher starts from a source bundle without installing dependencies first', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nester-guided-launch-'))
  const bundle = join(directory, 'source with spaces'), config = join(directory, 'private setup')
  await mkdir(join(bundle, 'deploy/self-hosted'), {recursive:true})
  await mkdir(join(bundle, 'apps/setup'), {recursive:true})
  await writeFile(join(bundle, 'deploy/self-hosted/compose.yml'), 'services: {}\n')
  await writeFile(join(bundle, 'apps/setup/server.mjs'), `export async function startSetupServer(options) {
    if (options.sourceRoot !== ${JSON.stringify(bundle)} || options.configDirectory !== ${JSON.stringify(config)} || options.port !== 3721) throw new Error('Incorrect setup options')
    return {url:'http://127.0.0.1:3721/#token=fixture-session',close:async()=>{}}
  }`)
  const result = await runCli(['setup', '--source', bundle, '--config', config, '--port', '3721', '--no-open', '--foreground'])
  assert.match(result.stdout, /Open IntentPod configuration: http:\/\/127\.0\.0\.1:3721\/#token=fixture-session/)
  assert.match(result.stdout, /deployed services keep running/)
  assert.equal(await absent(join(bundle, 'node_modules')), true)
})

test('reopening configuration reuses a private loopback console while an untrusted saved destination is rejected',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-reopen-console-')),bundle=join(directory,'source'),config=join(directory,'config')
 await mkdir(join(bundle,'deploy/self-hosted'),{recursive:true});await mkdir(join(bundle,'apps/setup'),{recursive:true});await mkdir(config)
 await writeFile(join(bundle,'deploy/self-hosted/compose.yml'),'services: {}\n')
 await writeFile(join(bundle,'apps/setup/server.mjs'),"export async function startSetupServer(){throw Object.assign(new Error('Already running'),{code:'setup_already_running'})}")
 const url='http://127.0.0.1:3721/#token='+'a'.repeat(43)
 await writeFile(join(config,'.setup-server.lock'),JSON.stringify({url}),{mode:0o600})
 const result=await runCli(['setup','--source',bundle,'--config',config,'--no-open','--foreground']);assert.ok(result.stdout.includes(url));assert.match(result.stdout,/already running/)
 await writeFile(join(config,'.setup-server.lock'),JSON.stringify({url:'https://external.example.test/#token='+'a'.repeat(43)}))
 await assert.rejects(runCli(['setup','--source',bundle,'--config',config,'--no-open','--foreground']),/Already running/)
})

test('prepare-only setup preserves literal credentials, private permissions, existing secrets and project state', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nester-cli-test-')), config = join(directory, 'installation with spaces')
  const secret = "fixture-$HOME-${MISSING}-$(touch PWNED)-'quoted'-`literal`"
  const first = await runCli(['init', '--prepare-only', '--config', config], { env: { OPENAI_API_KEY: secret, SARAH_MODEL: 'fixture-model' }, cwd: directory })
  const envText = await readFile(join(config, '.env'), 'utf8'), values = parseEnv(envText)
  assert.equal(values.OPENAI_API_KEY, secret)
  assert.equal(values.COORDINATOR_LLM_API_KEY, secret)
  assert.match(envText, /OPENAI_API_KEY='/)
  for (const filename of ['.env', 'projects.json']) assert.equal((await stat(join(config, filename))).mode & 0o777, 0o600)
  assert.equal(values.NESTERAI_RUNTIME_CONFIG_DIRECTORY,join(config,'runtime'))
  assert.equal((await stat(join(config,'runtime'))).mode & 0o777,0o755)
  assert.equal((await stat(join(config,'runtime/projects.json'))).mode & 0o777,0o644)
  assert.equal((await readFile(join(config,'runtime/projects.json'),'utf8')).includes(secret),false)
  assert.equal((await stat(config)).mode & 0o777, 0o700)
  assert.equal((await stat(join(config, 'repositories'))).mode & 0o777, 0o700)
  const registry = JSON.stringify({ projects: [{ id: 'existing-state-must-survive' }] })
  await writeFile(join(config, 'projects.json'), registry)
  const second = await runCli(['init', '--prepare-only', '--config', config], { env: { OPENAI_API_KEY: 'replacement-that-must-not-overwrite' }, cwd: directory })
  assert.equal(await readFile(join(config, '.env'), 'utf8'), envText)
  assert.equal(await readFile(join(config, 'projects.json'), 'utf8'), registry)
  assert.equal(await absent(join(directory, 'PWNED')), true)
  const output = first.stdout + first.stderr + second.stdout + second.stderr
  for (const value of [secret, values.COORDINATOR_INTERNAL_TOKEN, values.HERMES_BRIDGE_TOKEN, values.POSTGRES_PASSWORD, 'replacement-that-must-not-overwrite']) assert.equal(output.includes(value), false)
})

test('existing-Hermes setup chooses the real override file and passes Docker arguments without shell interpretation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nester-cli-compose-')), config = join(directory, 'config'), bin = join(directory, 'bin'), log = join(directory, 'docker-args.jsonl')
  await mkdir(bin)
  const docker = join(bin, 'docker')
  await writeFile(docker, `#!${process.execPath}\nrequire('node:fs').appendFileSync(process.env.NESTER_TEST_ARGV_LOG, JSON.stringify(process.argv.slice(2))+'\\n')\n`)
  await chmod(docker, 0o700)
  const env = { PATH: `${bin}:${process.env.PATH}`, NESTER_TEST_ARGV_LOG: log, HERMES_BRIDGE_URL: 'https://hermes.example/bridge', OPENAI_API_KEY: 'fixture-api-secret' }
  await runCli(['init', '--prepare-only', '--config', config], { env })
  const result = await runCli(['up', '--config', config, '--source', source], { env })
  const args = JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1))
  assert.equal(args[0], 'compose')
  assert.ok(args.includes(join(source, 'deploy/self-hosted/compose.existing-hermes.yml')))
  assert.equal(await absent(join(source, 'deploy/self-hosted/compose.existing-hermes.yml')), false)
  assert.equal(args.includes(join(source, 'deploy/self-hosted/compose.external-hermes.yml')), false)
  assert.ok(args.includes(join(config, '.env')))
  assert.deepEqual(args.slice(-4), ['up', '-d', '--build', '--wait'])
  assert.equal(JSON.stringify(args).includes('fixture-api-secret'), false)
  assert.equal((result.stdout + result.stderr).includes('fixture-api-secret'), false)
  const legacyText=(await readFile(join(config,'.env'),'utf8')).split('\n').filter(line=>!line.startsWith('NESTERAI_RUNTIME_CONFIG_DIRECTORY=')).join('\n')
  await writeFile(join(config,'.env'),legacyText)
  await runCli(['down','--config',config,'--source',source],{env})
  assert.equal(parseEnv(await readFile(join(config,'.env'),'utf8')).NESTERAI_RUNTIME_CONFIG_DIRECTORY,join(config,'runtime'))
  assert.equal(JSON.parse((await readFile(log,'utf8')).trim().split('\n').at(-1)).at(-1),'down')
})

test('project linking clones a local path containing shell metacharacters safely and preserves an idempotent registry', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'nester-cli-project-')), repository = join(directory, 'source $(touch PWNED)'), config = join(directory, 'config')
  await mkdir(repository)
  await execute('git', ['init', '--initial-branch=main', '--', repository], { env: baseEnv() })
  await writeFile(join(repository, 'feature.txt'), 'fixture behavior\n')
  await execute('git', ['-C', repository, 'add', 'feature.txt'], { env: baseEnv() })
  await execute('git', ['-C', repository, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture'], { env: baseEnv() })
  const requests = []
  let internalToken
  const server = createServer(async (request, response) => { let body = ''; for await (const part of request) body += String(part); assert.equal(request.url, '/v1/projects'); assert.equal(request.headers.authorization, `Bearer ${internalToken}`); const project = JSON.parse(body); requests.push(project); response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(project)) })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() }) })
  context.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) })
  const port = server.address().port
  await runCli(['init', '--prepare-only', '--config', config], { env: { COORDINATOR_PORT: String(port) } })
  internalToken = parseEnv(await readFile(join(config, '.env'), 'utf8')).COORDINATOR_INTERNAL_TOKEN
  const args = ['project', 'link', '--id', 'pilot', '--repository', repository, '--board-project', 'TEST', '--workspace', 'company', '--channel', 'C-PILOT', '--approvers', 'UOWNER', '--reviewers', 'UREVIEW', '--config', config]
  const result = await runCli(args, { cwd: directory })
  await runCli(args, { cwd: directory })
  const registry = JSON.parse(await readFile(join(config, 'projects.json'), 'utf8'))
  assert.equal(registry.projects.length, 1)
  assert.equal(requests.length, 2)
  assert.equal(registry.projects[0].repository.url, repository)
  assert.equal(registry.projects[0].repository.workspacePath, '/workspaces/pilot')
  assert.deepEqual(JSON.parse(await readFile(join(config,'runtime/projects.json'),'utf8')),registry)
  assert.match(registry.projects[0].repository.baseRevision, /^[a-f0-9]{40}$/)
  assert.equal(await readFile(join(config, 'repositories/pilot/feature.txt'), 'utf8'), 'fixture behavior\n')
  assert.equal(await absent(join(directory, 'PWNED')), true)
  assert.equal((await stat(join(config, 'projects.json'))).mode & 0o777, 0o600)
  assert.equal((result.stdout + result.stderr).includes(internalToken), false)
  await assert.rejects(runCli(args.map((value) => value === 'TEST' ? 'OTHER' : value), { cwd: directory }), /new --policy-revision/)
  await assert.rejects(runCli(args.map((value) => value === 'pilot' ? '../escape' : value), { cwd: directory }), /requires safe --id/)
  assert.equal(await absent(join(dirname(config), 'escape')), true)
})

test('multiline credential values are rejected without printing their contents', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nester-cli-invalid-')), sensitive = 'fixture-sensitive-first-line\nfixture-sensitive-second-line'
  try { await runCli(['init', '--prepare-only', '--config', directory], { env: { OPENAI_API_KEY: sensitive } }); assert.fail('multiline secret must be rejected') }
  catch (error) { assert.match(error.stderr, /OPENAI_API_KEY must be a single-line value/); assert.equal((error.stdout + error.stderr).includes(sensitive), false); assert.equal((error.stdout + error.stderr).includes('fixture-sensitive-first-line'), false) }
})

test('project linking persists the selected existing bot chat without inventing a member identity or static destination',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-cli-chat-')),repository=join(directory,'repository'),config=join(directory,'config'),requests=[]
 const server=createServer(async(request,response)=>{let raw='';for await(const chunk of request)raw+=chunk;requests.push(JSON.parse(raw));response.setHeader('content-type','application/json');response.end(raw)})
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(directory,{recursive:true,force:true})})
 await mkdir(repository);await execute('git',['init','--initial-branch=main',repository],{env:baseEnv()});await writeFile(join(repository,'README.md'),'Synthetic project\n');await execute('git',['-C',repository,'add','.'],{env:baseEnv()});await execute('git',['-C',repository,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','Initial fixture'],{env:baseEnv()})
 await runCli(['init','--prepare-only','--config',config],{env:{COORDINATOR_PORT:String(server.address().port)}})
 await appendFile(join(config,'.env'),"TELEGRAM_BOT_TOKEN='12345:"+'t'.repeat(32)+"'\nTELEGRAM_WEBHOOK_SECRET='"+'s'.repeat(40)+"'\nTELEGRAM_PRIVATE_CHATS='[\"101\"]'\n")
 const args=['project','link','--config',config,'--source',source,'--id','studio','--name','Studio','--repository',repository,'--board-provider','pod','--communication','telegram','--channel','telegram:studio','--telegram-chat','101','--live','true']
 const forged=[...args];forged[forged.indexOf('--telegram-chat')+1]='202';await assert.rejects(runCli(forged),/already connected/);assert.equal(requests.length,0)
 await runCli(args);const registry=JSON.parse(await readFile(join(config,'projects.json'),'utf8'))
 for(const key of ['memberIds','approverIds','reviewerIds','releaseApproverIds'])assert.deepEqual(registry.projects[0][key],[])
 assert.deepEqual(registry.projects[0].communication,{provider:'telegram',channelId:'telegram:studio',telegramChat:{botId:'12345',chatId:'101'}});assert.deepEqual(requests[0].communication,registry.projects[0].communication)
 assert.equal(parseEnv(await readFile(join(config,'.env'),'utf8')).TELEGRAM_NATIVE_ROUTES,undefined)
})

test('generic project linking and doctor use the saved MCP connection without requiring Huly',async context=>{
  const directory=await mkdtemp(join(tmpdir(),'nester-cli-mcp-')),repository=join(directory,'repo'),config=join(directory,'config'),bin=join(directory,'bin');await mkdir(repository);await mkdir(bin)
  await execute('git',['init','--initial-branch=main','--',repository],{env:baseEnv()});await writeFile(join(repository,'README.md'),'fixture\n');await execute('git',['-C',repository,'add','README.md'],{env:baseEnv()});await execute('git',['-C',repository,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','fixture'],{env:baseEnv()})
  const docker=join(bin,'docker');await writeFile(docker,'#!/bin/sh\nexit 0\n',{mode:0o755});const calls=[];let internalToken
  const server=createServer(async(req,res)=>{assert.equal(req.headers.authorization,`Bearer ${internalToken}`);let raw='';for await(const part of req)raw+=part;calls.push({path:req.url,body:raw?JSON.parse(raw):undefined});const result=req.url==='/v1/status'?{status:'ok'}:req.url==='/v1/connections'?{connections:[{id:'jira'}]}:req.url==='/v1/connections/jira/test'?{ready:true}:JSON.parse(raw);res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(result))})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));context.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
  await runCli(['init','--prepare-only','--config',config],{env:{COORDINATOR_PORT:String(server.address().port),SARAH_MODEL:'fixture-model'}});internalToken=parseEnv(await readFile(join(config,'.env'),'utf8')).COORDINATOR_INTERNAL_TOKEN
  const args=['project','link','--id','pilot','--repository',repository,'--connection','jira','--board-provider','mcp','--board-project','PAY','--workspace','acme','--communication','portal','--channel','portal:pilot','--approvers','member:owner@example.test','--reviewers','member:reviewer@example.test','--config',config]
  await runCli(args);const project=JSON.parse(await readFile(join(config,'projects.json'),'utf8')).projects[0];assert.equal(project.board.connectionId,'jira');assert.equal(project.board.provider,'mcp');assert.equal(calls.filter(call=>call.path==='/v1/projects').length,1)
  const doctor=await runCli(['doctor','--config',config],{env:{PATH:bin+':'+process.env.PATH}});const report=JSON.parse(doctor.stdout);assert.equal(report.coreReady,true);assert.equal(report.deliveryReady,true);assert.equal(report.checks.some(check=>check.name==='board:jira'&&check.ok),true);assert.doesNotMatch(doctor.stdout,/Configure Huly/)
  await runCli([...args,'--name','Updated','--policy-revision','2']);assert.equal(JSON.parse(await readFile(join(config,'projects.json'),'utf8')).projects[0].policyRevision,'2')
})
