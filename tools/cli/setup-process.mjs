import {spawn} from 'node:child_process'
import {mkdir,open,readFile,stat} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const alive=pid=>{if(!Number.isSafeInteger(pid)||pid<1)return false;try{process.kill(pid,0);return true}catch(error){return error.code==='EPERM'}}
function consoleUrl(value){
  let url;try{url=new URL(value)}catch{throw new Error('The saved configuration link is invalid; inspect the private setup lock.')}
  if(url.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.username||url.password||url.pathname!=='/'||url.search||!/^#token=[A-Za-z0-9_-]{43}$/.test(url.hash))throw new Error('The saved configuration link is not a private loopback address.')
  return url
}
async function record(directory){
  let value;try{const file=join(directory,'.setup-server.lock');if((await stat(file)).size>16384)throw new Error('The setup lock is too large.');value=JSON.parse(await readFile(file,'utf8'))}catch(error){if(error.code==='ENOENT')return undefined;throw error}
  if(!alive(value.pid))return undefined
  return value
}
async function request(value,action){
  const url=consoleUrl(value.url),response=await fetch(new URL('/api/setup/'+action,url),{method:action==='shutdown'?'POST':'GET',redirect:'error',headers:{authorization:'Bearer '+url.hash.slice(7),'content-type':'application/json'},...(action==='shutdown'?{body:JSON.stringify({pid:value.pid,nonce:value.nonce})}:{}),signal:AbortSignal.timeout(3000)})
  const body=await response.json().catch(()=>({}))
  if(!response.ok)throw new Error(body.message??'The console identity could not be verified. An older foreground console may need to be closed from its original terminal.')
  return body
}
export async function inspectConsole(directory){
  const value=await record(directory)
  if(!value)return {running:false}
  if(!value.url)return {running:true,starting:true,pid:value.pid}
  const proof=await request(value,'instance')
  if(proof.kind!=='intentpod-console'||proof.pid!==value.pid||proof.nonce!==value.nonce)throw new Error('The listener does not match this installation’s setup lock.')
  return {...proof,running:true,url:consoleUrl(value.url).href,logFile:join(directory,'.setup-console.log')}
}
export async function stopConsole(directory){
  const current=await inspectConsole(directory)
  if(!current.running)return {running:false,stopped:false}
  if(current.starting)throw new Error('The console is still starting. Wait briefly before stopping it.')
  if(current.busy)throw new Error('A configuration operation is running. Wait for it to finish before stopping the console.')
  await request(current,'shutdown')
  for(let attempt=0;attempt<100;attempt++){const next=await record(directory);if(!next||next.nonce!==current.nonce)return {running:false,stopped:true};await delay(100)}
  throw new Error('The console is still shutting down. Check its status before retrying.')
}
export async function startBackgroundConsole({source,directory,port,explicitPort=false}){
  await mkdir(directory,{recursive:true,mode:0o700})
  const existing=await inspectConsole(directory)
  if(existing.running&&!existing.starting)return {...existing,existing:true}
  if(existing.starting){
    for(let attempt=0;attempt<100;attempt++){await delay(100);const current=await inspectConsole(directory);if(current.running&&!current.starting)return {...current,existing:true};if(!current.running)break}
    throw new Error('Another configuration process is starting. Check setup status before retrying.')
  }
  // The child runs from the persistent runtime, never a temporary npx cache.
  const log=await open(join(directory,'.setup-console.log'),'a',0o600)
  let child
  try{child=spawn(process.execPath,[join(source,'tools/cli/setup-process.mjs'),'serve',JSON.stringify({source,directory,port,explicitPort})],{cwd:source,detached:true,stdio:['ignore',log.fd,log.fd,'ipc'],windowsHide:true})}finally{await log.close()}
  const launched=await new Promise((resolveReady,reject)=>{
    const timer=setTimeout(()=>finish(new Error('Console startup did not verify in time. Check setup status and the private console log.')),15000)
    const finish=(error,value)=>{clearTimeout(timer);child.removeAllListeners('message');child.removeAllListeners('error');child.removeAllListeners('exit');try{if(child.connected)child.disconnect()}catch{}child.unref();error?reject(error):resolveReady(value)}
    child.once('error',()=>finish(new Error('The background console could not be started.')))
    child.once('exit',code=>finish(new Error('The background console exited before it was ready. Inspect .setup-console.log.')))
    child.once('message',message=>message?.ready?finish(undefined,message):finish(new Error(message?.message??'Console startup failed.')))
  })
  // Verify the persisted identity and authenticated listener before acknowledging.
  const current=await inspectConsole(directory)
  if(!current.running||current.pid!==launched.pid)throw new Error('The started console could not be reconciled with its installation.')
  return {...current,existing:launched.existing===true}
}
async function serve(input){
  const {startSetupServer}=await import(pathToFileURL(join(input.source,'apps/setup/server.mjs')).href)
  let server
  try{
    try{server=await startSetupServer({sourceRoot:input.source,configDirectory:input.directory,port:input.port,processMode:'background'})}
    catch(error){
      if(error.code==='setup_already_running'){let current;for(let i=0;i<100;i++){current=await inspectConsole(input.directory);if(current.running&&!current.starting)break;await delay(100)}if(!current?.running||current.starting)throw error;process.send?.({ready:true,pid:current.pid,existing:true});if(process.connected)process.disconnect();return}
      if(error.code!=='EADDRINUSE'||input.explicitPort)throw error
      server=await startSetupServer({sourceRoot:input.source,configDirectory:input.directory,port:0,processMode:'background'})
    }
    const stop=()=>void server.close().catch(()=>{process.exitCode=1})
    process.once('SIGTERM',stop);process.once('SIGINT',stop)
    console.log(JSON.stringify({event:'configuration_console_ready',pid:process.pid}))
    process.send?.({ready:true,pid:process.pid})
    if(process.connected)process.disconnect()
  }catch(error){process.send?.({ready:false,message:error.message});if(process.connected)process.disconnect();console.error(JSON.stringify({event:'configuration_console_failed',message:error.message}));process.exitCode=1}
}
if(process.argv[2]==='serve'&&process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  let input;try{input=JSON.parse(process.argv[3]);if(typeof input.source!=='string'||typeof input.directory!=='string'||!Number.isInteger(input.port)||input.port<0||input.port>65535)throw Error('Invalid console launch parameters')}catch{console.error('Invalid console launch parameters');process.exitCode=1}
  if(input)await serve(input)
}
