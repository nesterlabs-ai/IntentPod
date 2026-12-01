import assert from 'node:assert/strict'
import {spawn,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,mkdir,readFile,writeFile,readdir,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve,dirname} from 'node:path'
import {randomBytes} from 'node:crypto'
import {inspectConsole,stopConsole} from '../tools/cli/setup-process.mjs'

const execute=promisify(execFile),input=resolve(process.argv[2]??'.data/npm/npm-package.json')
const metadata=input.endsWith('.json')?JSON.parse(await readFile(input,'utf8')):null
const tarball=metadata?resolve(metadata.tarball):input
const directory=await mkdtemp(join(tmpdir(),'nesterai-published-install-'))
const prefix=join(directory,'global'),cache=join(directory,'npm-cache'),config=join(directory,'installation'),working=join(directory,'empty-working-directory'),npmrc=join(directory,'npmrc')
await mkdir(working);await writeFile(npmrc,'')
const npm=process.platform==='win32'?'npm.cmd':'npm'
const cleanEnv={...process.env}
for(const key of Object.keys(cleanEnv))if(/^(NESTERAI_|COORDINATOR_|HULY_|HERMES_|SARAH_|SLACK_|TELEGRAM_|WHATSAPP_|ATTENDEE_|GOOGLE_|CALENDAR_|ANSWERING_|KNOWLEDGE_|MEETING_|TRANSCRIPT_|PROJECT_CONFIRMATION_)/.test(key))delete cleanEnv[key]
const npmOptions=['--userconfig',npmrc,'--cache',cache,'--ignore-scripts','--no-audit','--no-fund']
const report={kind:'single-package-install-evaluation',startedAt:new Date().toISOString(),stages:[],externalSystems:'Only npm package dependencies are downloaded. No model, project board, meeting, messaging or production deployment calls.'}
let processHandle,preparedSource
const stopLauncher=async()=>{
  const active=processHandle;if(!active)return;processHandle=undefined
  if(active.exitCode!==null)return
  const done=new Promise(resolve=>active.once('exit',resolve))
  if(process.platform==='win32')active.kill('SIGTERM');else try{process.kill(-active.pid,'SIGTERM')}catch{}
  const timer=setTimeout(()=>{if(active.exitCode===null){if(process.platform==='win32')active.kill('SIGKILL');else try{process.kill(-active.pid,'SIGKILL')}catch{}}},10000);timer.unref()
  await done;clearTimeout(timer)
}
const launch=async()=>{
  let stdout='',stderr=''
  const child=spawn(npm,['exec','--yes',...npmOptions,'--package',tarball,'--','intentpod','--config',config,'--port','0','--no-open'],{cwd:working,env:cleanEnv,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']})
  processHandle=child
  const url=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Published setup did not start within its bootstrap deadline')),30000);timer.unref()
    child.stdout.on('data',chunk=>{stdout=(stdout+chunk).slice(-20000);const match=stdout.match(/Open IntentPod: (http:\/\/127\.0\.0\.1:[0-9]+\/#token=[^\s]+)/);if(match){clearTimeout(timer);resolve(match[1])}})
    child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-20000)})
    child.once('error',()=>{clearTimeout(timer);reject(new Error('Published CLI could not be launched'))})
    child.once('exit',code=>{clearTimeout(timer);const diagnostic=stderr.split('\n').find(line=>line.startsWith('IntentPod:'))??'inspect local installer diagnostics';reject(new Error(`Published setup exited before opening (${code}); ${diagnostic}`))})
  })
  const launcherExit=child.exitCode===null?await new Promise((resolveExit,reject)=>{const timer=setTimeout(()=>reject(new Error('The installer must exit after its background console starts')),15000);child.once('exit',code=>{clearTimeout(timer);resolveExit(code)})}):child.exitCode
  assert.equal(launcherExit,0);processHandle=undefined
  const origin=new URL(url).origin,token=new URL(url).hash.slice(7)
  const response=await fetch(origin+'/api/setup/session',{method:'POST',headers:{origin,authorization:`Bearer ${token}`}});assert.equal(response.status,200)
  const session=await response.json(),cookie=response.headers.get('set-cookie').split(';')[0]
  const request=async(path,body)=>{
    const response=await fetch(origin+'/api/setup'+path,{method:body===undefined?'GET':'POST',headers:{origin,cookie,'x-csrf-token':session.csrfToken,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})})
    const value=await response.json();assert.ok(response.ok,`Published setup ${path} failed: ${response.status}`);return value
  }
  const page=await fetch(origin);assert.equal(page.status,200)
  assert.match(await page.text(),/href="\/brand\/theme\.css"/)
  for(const [asset,mime] of [['theme.css','text/css'],['wordmark.svg','image/svg+xml'],['trace.svg','image/svg+xml'],['favicon.svg','image/svg+xml'],['instrument-sans.woff2','font/woff2'],['ibm-plex-mono-400.woff2','font/woff2'],['dm-sans.ttf','font/ttf'],['inter.woff2','font/woff2'],['jakarta.woff2','font/woff2'],['OFL.txt','text/plain']]){
    const response=await fetch(`${origin}/brand/${asset}`);assert.equal(response.status,200,asset)
    assert.ok(response.headers.get('content-type').startsWith(mime));assert.ok((await response.arrayBuffer()).byteLength>0)
  }
  return {request,url}
}
try{
  await execute(npm,['install','--global','--prefix',prefix,'--offline',...npmOptions,tarball],{cwd:working,env:cleanEnv,timeout:60000,maxBuffer:500000})
  const root=(await execute(npm,['root','--global','--prefix',prefix,'--userconfig',npmrc],{cwd:working,env:cleanEnv})).stdout.trim()
  const packageDirectory=join(root,'intentpod'),pkg=JSON.parse(await readFile(join(packageDirectory,'package.json'),'utf8'))
  assert.equal(pkg.name,'intentpod');assert.equal(pkg.dependencies===undefined||Object.keys(pkg.dependencies).length===0,true);assert.equal(pkg.scripts?.postinstall,undefined)
  const bin=process.platform==='win32'?join(prefix,'intentpod.cmd'):join(prefix,'bin','intentpod')
  const version=(await execute(bin,['--version'],{cwd:working,env:cleanEnv})).stdout.trim();assert.equal(version,pkg.version)
  report.packageName=pkg.name;report.version=pkg.version
  report.stages.push('one tarball installs the global CLI with the entire runtime and no install scripts or separate packages')
  let setup=await launch()
  let state=await setup.request('/state');assert.equal(state.config.profile,'core');assert.deepEqual(state.projects,[])
  const copies=await readdir(join(config,'source'));assert.equal(copies.length,1)
  preparedSource=join(config,'source',copies[0])
  const manifest=JSON.parse(await readFile(join(preparedSource,'release-manifest.json'),'utf8'))
  report.buildId=manifest.buildId
  assert.ok((await stat(join(preparedSource,'deploy/self-hosted/compose.yml'))).isFile())
  report.stages.push('npx launches the real browser setup from an empty working directory without --source or Git clone')
  report.stages.push('the installed setup serves its bundled brand stylesheet, original wordmark, favicon, self-hosted font and font license without external asset requests')
  const secret='fixture-'+randomBytes(24).toString('hex')
  await setup.request('/config',{fields:{SARAH_MODEL:'fixture-model'},secrets:{OPENAI_API_KEY:secret}})
  const originalConsole=await inspectConsole(config)
  await stopLauncher()
  await rm(cache,{recursive:true,force:true})
  assert.ok((await stat(join(preparedSource,'apps/setup/server.mjs'))).isFile())
  const retainedState=await setup.request('/state');assert.equal(retainedState.config.fields.SARAH_MODEL,'fixture-model')
  setup=await launch();state=await setup.request('/state');assert.equal((await inspectConsole(config)).pid,originalConsole.pid)
  assert.equal(state.config.fields.SARAH_MODEL,'fixture-model');assert.equal(state.config.secrets.OPENAI_API_KEY,true)
  assert.equal(JSON.stringify(state).includes(secret),false)
  assert.deepEqual(await readdir(join(config,'source')),copies)
  report.stages.push('installer exit and deleting the npx cache preserve the same background console')
  report.stages.push('deleting the npx cache preserves the installed runtime, saved model configuration and private credentials')
  let operation=(await setup.request('/prepare',{})).operation
  const deadline=Date.now()+600000
  while(!['succeeded','failed','interrupted'].includes(operation.status)){assert.ok(Date.now()<deadline,'Runtime preparation exceeded its deadline');await new Promise(resolve=>setTimeout(resolve,100));operation=(await setup.request('/deploy/status')).operation}
  assert.equal(operation.status,'succeeded',operation.message)
  assert.ok((await stat(join(preparedSource,'services/coordinator/dist/src/main.js'))).isFile())
  assert.ok((await stat(join(preparedSource,'node_modules'))).isDirectory())
  await assert.rejects(()=>stat(join(packageDirectory,'runtime/node_modules')),error=>error.code==='ENOENT')
  report.stages.push('the real Prepare action installs dependencies and cold-builds the full runtime in persistent configuration, leaving the npm package unchanged')
  report.preparedSource=preparedSource
  report.passed=true;report.finishedAt=new Date().toISOString()
}finally{await stopLauncher();await stopConsole(config)}
const output=resolve(process.argv[3]??'.data/evidence/single-package-install.json');await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({passed:report.passed,report:output,stages:report.stages.length,preparedSource}))
