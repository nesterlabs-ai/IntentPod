import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {inspectHermes,probeHermes} from '../lib/hermes.mjs'
test('discovery distinguishes the host CLI from the two running Pod services',async()=>{
 const result=await inspectHermes({manager:{services:async()=>({services:[{id:'hermes',running:true},{id:'hermes-bridge',running:false}]})},run:async(file,args)=>{assert.equal(file,'hermes');assert.deepEqual(args,['--version']);return{stdout:'private command output'}}})
 assert.equal(result.cliFound,true);assert.equal(result.managed,true);assert.equal(result.managedBridge,false)
 assert.equal(JSON.stringify(result).includes('private command output'),false)
 assert.match(result.message,/bridge is not ready/)
})
test('existing Hermes probing authenticates a read-only contract and rejects generic health, redirects and raw diagnostics',async t=>{
 const credential='fixture-bridge-private-key',calls=[];let mode='good'
 const server=createServer((req,res)=>{calls.push({method:req.method,path:req.url,authorization:req.headers.authorization});if(mode==='redirect'){res.writeHead(302,{location:'/other'}).end();return}res.writeHead(mode==='error'?403:200,{'content-type':'application/json'}).end(JSON.stringify(mode==='good'?{schemaVersion:1,runtime:'hermes',prepareProject:true}:mode==='large'?{details:'x'.repeat(3*1024*1024)}:{status:'ok',private:credential}))})
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve))})
 const env={HERMES_BRIDGE_URL:`http://127.0.0.1:${server.address().port}`,HERMES_EXTERNAL_BRIDGE_TOKEN:credential,HERMES_BRIDGE_TOKEN:'different-internal-key'}
 assert.equal((await probeHermes(env)).status,'connected');assert.deepEqual(calls[0],{method:'GET',path:'/v1/setup',authorization:`Bearer ${credential}`})
 for(mode of ['health','redirect','error','large']){const result=await probeHermes(env);assert.equal(result.status,'error');assert.equal(JSON.stringify(result).includes(credential),false)}
 assert.equal(calls.some(call=>call.path==='/other'),false)
 assert.equal((await probeHermes({...env,HERMES_BRIDGE_URL:'http://remote.example.test'})).status,'error')
})
