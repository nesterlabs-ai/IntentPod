import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile,execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createServer} from 'node:http'
import {inspectConsole,stopConsole} from '../setup-process.mjs'
const execute=promisify(execFile),source=resolve(import.meta.dirname,'../../..'),cli=join(source,'tools/cli/intentpod.mjs')
const env={PATH:process.env.PATH,LANG:'C'}
async function fixture(t){
 const directory=await mkdtemp(join(tmpdir(),'intentpod-console-'))
 t.after(async()=>{try{await stopConsole(directory)}catch{try{const owner=JSON.parse(await readFile(join(directory,'.setup-server.lock'),'utf8')),command=execFileSync('ps',['-p',String(owner.pid),'-o','command='],{encoding:'utf8'});if(command.includes(directory)&&command.includes('setup-process.mjs serve'))process.kill(owner.pid,'SIGTERM')}catch{}}await rm(directory,{recursive:true,force:true})})
 const run=async(args=[])=>execute(process.execPath,[cli,'setup',...args,'--source',source,'--config',directory,'--no-open'],{env,cwd:source,timeout:25000})
 return {directory,run}
}
async function signIn(url){
 const target=new URL(url),origin=target.origin,response=await fetch(origin+'/api/setup/session',{method:'POST',headers:{origin,authorization:'Bearer '+target.hash.slice(7)}})
 assert.equal(response.status,200);return {origin,cookie:response.headers.get('set-cookie').split(';')[0],csrfToken:(await response.json()).csrfToken,key:target.hash.slice(7)}
}
test('default installer exits while its private console survives, reopens once, preserves data and keeps its link across restart',async t=>{
 const f=await fixture(t),started=await f.run(['--port','0']);assert.match(started.stdout,/running in the background/);assert.match(started.stdout,/close this terminal/)
 const first=await inspectConsole(f.directory);assert.equal(first.mode,'background');assert.equal(first.running,true);assert.notEqual(first.pid,process.pid)
 assert.equal((await stat(join(f.directory,'.setup-access-key'))).mode&0o777,0o600);assert.equal((await stat(join(f.directory,'.setup-console.log'))).mode&0o777,0o600)
 const client=await signIn(first.url)
 const saved=await fetch(client.origin+'/api/setup/config',{method:'POST',headers:{origin:client.origin,cookie:client.cookie,'x-csrf-token':client.csrfToken,'content-type':'application/json'},body:JSON.stringify({fields:{NESTERAI_ASSISTANT_NAME:'Fixture assistant'}})});assert.equal(saved.status,200)
 for(let i=0;i<10;i++)await f.run(['status','--json'])
 assert.equal((await fetch(client.origin+'/api/setup/session',{headers:{cookie:client.cookie}})).status,200,'status probes cannot evict the operator session')
 const reopened=await f.run();assert.ok(reopened.stdout.includes(first.url));assert.equal((await inspectConsole(f.directory)).pid,first.pid)
 assert.equal((await fetch(client.origin+'/api/setup/instance')).status,401)
 const hostile=await fetch(client.origin+'/api/setup/shutdown',{method:'POST',headers:{authorization:'Bearer '+client.key,'content-type':'application/json',origin:'https://attacker.example.test'},body:JSON.stringify({pid:first.pid,nonce:first.nonce})});assert.equal(hostile.status,403)
 const wrong=await fetch(client.origin+'/api/setup/shutdown',{method:'POST',headers:{authorization:'Bearer '+client.key,'content-type':'application/json'},body:JSON.stringify({pid:first.pid,nonce:'wrong-instance'})});assert.equal(wrong.status,409)
 const before=await readFile(join(f.directory,'.env'))
 await f.run(['restart','--port',new URL(first.url).port])
 const next=await inspectConsole(f.directory);assert.equal(next.url,first.url);assert.notEqual(next.pid,first.pid);assert.deepEqual(await readFile(join(f.directory,'.env')),before)
 assert.equal((await fetch(client.origin+'/api/setup/session',{headers:{cookie:client.cookie}})).status,401,'restart does not preserve browser sessions')
 await signIn(next.url)
 const stopped=await f.run(['stop']);assert.match(stopped.stdout,/Deployed Pod services keep running/);assert.deepEqual(await inspectConsole(f.directory),{running:false})
 assert.equal(JSON.parse((await f.run(['status','--json'])).stdout).running,false)
},{timeout:60000})
test('two simultaneous launchers reconcile one console instead of leaving duplicate listeners',async t=>{
 const f=await fixture(t),results=await Promise.all([f.run(['--port','0']),f.run(['--port','0'])]),current=await inspectConsole(f.directory)
 assert.ok(results.every(result=>result.stdout.includes(current.url)));assert.equal(current.running,true)
},{timeout:40000})
test('concurrent launchers recover one console after its previous owner exits',async t=>{
 const f=await fixture(t)
 const {stdout}=await execute(process.execPath,['-p','process.pid'])
 await writeFile(join(f.directory,'.setup-server.lock'),JSON.stringify({pid:Number(stdout),nonce:'previous-owner'}),{mode:0o600})
 const launches=await Promise.all(Array.from({length:5},()=>f.run(['--port','0'])))
 const current=await inspectConsole(f.directory)
 assert.equal(current.running,true)
 assert.ok(launches.every(launch=>launch.stdout.includes(current.url)))
},{timeout:40000})
test('process controls refuse an untrusted saved URL and cannot stop an unrelated listener',async t=>{
 const f=await fixture(t),listener=createServer((_req,res)=>res.end('unrelated'))
 await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>listener.close(resolve)))
 const file=join(f.directory,'.setup-server.lock');await writeFile(file,JSON.stringify({pid:process.pid,nonce:'fake',url:'https://external.example.test/#token='+'a'.repeat(43)}))
 await assert.rejects(f.run(['stop']),/not a private loopback/);assert.ok(listener.listening)
 await writeFile(file,JSON.stringify({pid:process.pid,nonce:'fake',url:'http://127.0.0.1:'+listener.address().port+'/#token='+'a'.repeat(43)}))
 await assert.rejects(f.run(['stop']),/identity could not be verified|does not match/);assert.ok(listener.listening)
 await rm(file)
})
