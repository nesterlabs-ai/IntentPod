import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createTelegramCallbackProxy,startTelegramNgrok} from '../lib/callback-tunnel.mjs'
import {startSetupServer} from '../server.mjs'
const secret='s'.repeat(32)

test('the public proxy forwards only authenticated-shape Telegram POSTs with raw bytes and no private headers',async t=>{
 const received=[];const upstream=createServer((req,res)=>{const chunks=[];req.on('data',part=>chunks.push(part));req.on('end',()=>{received.push({path:req.url,headers:req.headers,body:Buffer.concat(chunks).toString()});res.writeHead(200,{'content-type':'application/json'}).end('{"ok":true}')})});await new Promise(r=>upstream.listen(0,'127.0.0.1',r));const proxy=await createTelegramCallbackProxy({coordinatorPort:upstream.address().port});t.after(async()=>{await proxy.close();await new Promise(r=>upstream.close(r))})
 for(const path of ['/','/v1/projects','/api/setup/state','/health','/webhooks/telegram?extra=1','/webhooks/%74elegram','//webhooks/telegram'])assert.equal((await fetch(proxy.origin+path,{method:'POST'})).status,404,path)
 assert.equal((await fetch(proxy.origin+'/webhooks/telegram')).status,404)
 assert.equal((await fetch(proxy.origin+'/webhooks/telegram',{method:'POST',body:'{}'})).status,403)
 const body=' { "update_id": 1 }\n';const response=await fetch(proxy.origin+'/webhooks/telegram',{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':secret,authorization:'Bearer fixture-private-token',cookie:'fixture-private-cookie',origin:'https://untrusted.example.test'},body})
 assert.equal(response.status,200);assert.equal(received.length,1);assert.equal(received[0].body,body);assert.equal(received[0].headers.authorization,undefined);assert.equal(received[0].headers.cookie,undefined);assert.equal(received[0].headers.origin,undefined);assert.equal(received[0].headers['x-telegram-bot-api-secret-token'],secret)
 assert.equal((await fetch(proxy.origin+'/webhooks/telegram',{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':secret},body:'x'.repeat(262145)})).status,413);assert.equal(received.length,1)
})
test('ngrok receives only the guarded proxy, inspection is disabled and provider credentials are not inherited',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'intentpod-ngrok-fixture-'));t.after(()=>rm(directory,{recursive:true,force:true}));const config=join(directory,'ngrok.yml');await writeFile(config,'version: "3"\nagent:\n  authtoken: fixture-ngrok-token\n',{mode:0o600});let spawned,killed=false
 const child=new EventEmitter();child.stderr=new PassThrough();child.kill=()=>{killed=true;child.emit('exit',0)}
 const tunnel=await startTelegramNgrok({directory,coordinatorPort:3500,configPath:config,env:{PATH:process.env.PATH,HOME:directory,OPENAI_API_KEY:'fixture-private-model-key',TELEGRAM_BOT_TOKEN:'fixture-private-bot-token'},spawnClient:(command,args,options)=>{spawned={command,args,options};return child},fetchClient:async url=>String(url).endsWith('/health')?Response.json({status:'ok'}):Response.json({tunnels:[{proto:'https',config:{addr:spawned.args[1]},public_url:'https://callback.example.test'}]})})
 assert.equal(tunnel.origin,'https://callback.example.test');assert.ok(spawned.args.includes('--inspect=false'));assert.ok(spawned.args.includes('--log=false'));assert.equal(spawned.options.env.OPENAI_API_KEY,undefined);assert.equal(spawned.options.env.TELEGRAM_BOT_TOKEN,undefined);assert.notEqual(spawned.args[1],'http://127.0.0.1:3500');assert.equal((await fetch(spawned.args[1]+'/v1/projects')).status,404);assert.equal(JSON.stringify(tunnel.status()).includes('fixture-ngrok-token'),false)
 await tunnel.close();assert.equal(killed,true);assert.equal(tunnel.status().active,false)
})
test('setup creates private callback security without rotating a saved secret, and tunnel mutations require session and CSRF',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'intentpod-tunnel-http-'));let starts=0,closes=0;const server=await startSetupServer({sourceRoot:resolve(import.meta.dirname,'../../..'),configDirectory:directory,port:0,callbackTunnelFactory:async()=>{starts++;return{origin:'https://callback.example.test',status:()=>({active:true,temporary:true,origin:'https://callback.example.test'}),close:async()=>{closes++}}}});t.after(async()=>{await server.close();await rm(directory,{recursive:true,force:true})})
 const origin=server.origin,url=origin+'/api/setup';assert.equal((await fetch(url+'/communications/telegram/tunnel/start',{method:'POST',body:'{}'})).status,401)
 const sessionResponse=await fetch(url+'/session',{method:'POST',headers:{origin,authorization:'Bearer '+new URLSearchParams(new URL(server.url).hash.slice(1)).get('token')}});const session=await sessionResponse.json(),cookie=sessionResponse.headers.get('set-cookie').split(';')[0]
 const call=(path,body={},csrf=true)=>fetch(url+path,{method:'POST',headers:{origin,cookie,'content-type':'application/json',...(csrf?{'x-csrf-token':session.csrfToken}:{})},body:JSON.stringify(body)})
 assert.equal((await call('/communications/telegram/tunnel/start',{},false)).status,403);assert.equal(starts,0)
 assert.equal((await call('/config',{secrets:{TELEGRAM_BOT_TOKEN:'12345:'+'t'.repeat(32)}})).status,200);const first=(await server.store.load()).env.TELEGRAM_WEBHOOK_SECRET;assert.match(first,/^[a-f0-9]{64}$/)
 assert.equal((await call('/communications/telegram/secret')).status,200);assert.equal((await server.store.load()).env.TELEGRAM_WEBHOOK_SECRET,first)
 assert.equal((await call('/communications/telegram/tunnel/start',{port:3710})).status,400);assert.equal(starts,0)
 assert.equal((await call('/communications/telegram/tunnel/start')).status,200);assert.equal(starts,1);assert.equal((await server.store.load()).env.COORDINATOR_PUBLIC_URL,'https://callback.example.test');assert.equal((await readFile(join(directory,'.env'),'utf8')).includes(first),true)
 await server.store.saveEnvPatch({COORDINATOR_PUBLIC_URL:'https://replacement.example.test'});assert.equal((await call('/communications/telegram/tunnel/stop')).status,200);assert.equal(closes,1);assert.equal((await server.store.load()).env.COORDINATOR_PUBLIC_URL,'https://replacement.example.test');assert.equal((await call('/communications/telegram/tunnel/start')).status,409)
})
