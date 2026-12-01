import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createConfigStore,checkFingerprint} from '../lib/config.mjs'
import {startSetupServer} from '../server.mjs'
async function fixture(t){const directory=await mkdtemp(join(tmpdir(),'nester-dual-model-'));t.after(()=>rm(directory,{recursive:true,force:true}));const store=createConfigStore({directory,sourceRoot:process.cwd()});await store.initialize();return{store,directory}}
test('private config shares stored credentials only explicitly, and switching away from subscription removes its service token',async t=>{
 const {store,directory}=await fixture(t)
 await store.update({fields:{NESTERAI_MODELS_SHARED:'false',SARAH_MODEL_PROVIDER:'openai',SARAH_AUTH_MODE:'api_key',SARAH_MODEL:'s-model',COORDINATOR_LLM_PROVIDER:'anthropic',COORDINATOR_AUTH_MODE:'api_key',COORDINATOR_LLM_MODEL:'n-model'},secrets:{OPENAI_API_KEY:'fixture-sarah-key',COORDINATOR_PROVIDER_API_KEY:'fixture-nester-key'}})
 let env=(await store.load()).env;assert.equal(env.COORDINATOR_LLM_API_KEY,'fixture-nester-key');assert.equal(env.COORDINATOR_LLM_MODEL,'n-model')
 const previous=checkFingerprint(env,'models');await store.update({secrets:{COORDINATOR_PROVIDER_API_KEY:'fixture-new-key'}});assert.notEqual(checkFingerprint((await store.load()).env,'models'),previous)
 await store.update({fields:{NESTERAI_MODELS_SHARED:'true'}});env=(await store.load()).env;assert.equal(env.COORDINATOR_LLM_API_KEY,'fixture-sarah-key');assert.equal(env.COORDINATOR_LLM_MODEL,'s-model');assert.equal(env.COORDINATOR_LLM_PROVIDER,'openai')
 await store.update({fields:{SARAH_AUTH_MODE:'chatgpt_subscription'}});env=(await store.load()).env;assert.equal(env.COORDINATOR_LLM_API_KEY,env.COORDINATOR_MODEL_GATEWAY_TOKEN);assert.equal(env.SARAH_PROVIDER,'custom');assert.equal(env.COORDINATOR_LLM_BASE_URL,'http://model-gateway:3420/nesterai/v1');assert.ok(env.NESTERAI_COMPOSE_PROFILES.split(',').includes('models'))
 const runtime=JSON.parse(await readFile(join(directory,'model-auth/models.json'),'utf8'));assert.equal(runtime.shared,true);assert.equal(runtime.sarah.authMode,'chatgpt_subscription');assert.doesNotMatch(JSON.stringify(runtime),/fixture-sarah-key/)
 await store.update({fields:{SARAH_AUTH_MODE:'api_key',SARAH_PROVIDER:'openai',SARAH_BASE_URL:'https://api.openai.com/v1'}});env=(await store.load()).env;assert.equal(env.COORDINATOR_LLM_API_KEY,'fixture-sarah-key');assert.equal(env.NESTERAI_MODEL_GATEWAY_ENABLED,'false');assert.ok(!env.NESTERAI_COMPOSE_PROFILES.split(',').includes('models'))
 assert.doesNotMatch(JSON.stringify(await store.publicState()),/fixture-sarah-key|fixture-new-key/)
})
test('subscription HTTP routes require setup session, CSRF and live state; callbacks never expose credentials',async t=>{
 const {directory}=await fixture(t),server=await startSetupServer({sourceRoot:process.cwd(),configDirectory:directory,port:0,modelFetchClient:()=>{throw new Error('No network calls expected')}});t.after(()=>server.close())
 const launch=new URL(server.url),origin=launch.origin,token=new URLSearchParams(launch.hash.slice(1)).get('token')
 assert.equal((await fetch(origin+'/api/setup/models/subscriptions')).status,401)
 const session=await fetch(origin+'/api/setup/session',{method:'POST',headers:{origin,authorization:'Bearer '+token}}),csrf=(await session.json()).csrfToken,cookie=session.headers.get('set-cookie').split(';')[0]
 const path=origin+'/api/setup/models/subscriptions/start',headers={cookie,origin,'content-type':'application/json'}
 assert.equal((await fetch(path,{method:'POST',headers,body:JSON.stringify({agent:'sarah'})})).status,403)
 const start=await fetch(path,{method:'POST',headers:{...headers,'x-csrf-token':csrf},body:JSON.stringify({agent:'sarah'})});assert.equal(start.status,200);const authorization=new URL((await start.json()).authorizationUrl);assert.equal(authorization.searchParams.get('redirect_uri'),origin+'/auth/callback')
 for(const state of ['guessed',authorization.searchParams.get('state')]){const result=await fetch(origin+'/auth/callback?'+new URLSearchParams({state,error:'access_denied'}),{redirect:'manual'});assert.equal(result.status,303);assert.equal(result.headers.get('location'),'/?model-signin=failed#models')}
 const result=await fetch(origin+'/api/setup/models/subscriptions',{headers:{cookie}});assert.deepEqual(await result.json(),{accounts:[],active:{}})
 assert.equal((await fetch(origin+'/model-settings.js')).status,200);assert.equal((await fetch(origin+'/model-auth/accounts.json')).status,404)
})
test('NesterAI-owned sharing derives Sarah provider, saved key and model while separate edits stay independent',async t=>{
 const {store,directory}=await fixture(t)
 await store.update({fields:{NESTERAI_MODELS_SHARED:'false',COORDINATOR_LLM_PROVIDER:'anthropic',COORDINATOR_AUTH_MODE:'api_key',COORDINATOR_LLM_BASE_URL:'https://api.anthropic.com/v1',COORDINATOR_LLM_MODEL:'nester-claude',SARAH_MODEL_PROVIDER:'openai',SARAH_AUTH_MODE:'api_key',SARAH_MODEL:'old-sarah'},secrets:{COORDINATOR_PROVIDER_API_KEY:'fixture-nester-claude-key',OPENAI_API_KEY:'fixture-original-sarah-key'}})
 await store.update({fields:{NESTERAI_MODELS_SHARED:'true',NESTERAI_MODELS_SHARED_FROM:'nesterai'}})
 let env=(await store.load()).env
 assert.equal(env.COORDINATOR_LLM_MODEL,'nester-claude');assert.equal(env.SARAH_MODEL,'nester-claude');assert.equal(env.SARAH_MODEL_PROVIDER,'anthropic');assert.equal(env.SARAH_PROVIDER,'anthropic');assert.equal(env.ANTHROPIC_API_KEY,'fixture-nester-claude-key')
 await store.update({secrets:{COORDINATOR_PROVIDER_API_KEY:'fixture-rotated-nester-key'}});assert.equal((await store.load()).env.ANTHROPIC_API_KEY,'fixture-rotated-nester-key')
 const runtime=JSON.parse(await readFile(join(directory,'model-auth/models.json'),'utf8'));assert.equal(runtime.sharedFrom,'nesterai')
 await store.update({fields:{NESTERAI_MODELS_SHARED:'false',SARAH_MODEL:'separate-sarah-model'},secrets:{ANTHROPIC_API_KEY:'fixture-private-sarah-key'}})
 env=(await store.load()).env;assert.equal(env.COORDINATOR_LLM_MODEL,'nester-claude');assert.equal(env.COORDINATOR_PROVIDER_API_KEY,'fixture-rotated-nester-key');assert.equal(env.SARAH_MODEL,'separate-sarah-model');assert.equal(env.ANTHROPIC_API_KEY,'fixture-private-sarah-key')
 assert.doesNotMatch(JSON.stringify(await store.publicState()),/fixture-nester-claude-key|fixture-private-sarah-key|fixture-rotated-nester-key/)
})
test('NesterAI subscription sharing gives Sarah the private gateway route and never copies the gateway token into a provider credential',async t=>{
 const {store,directory}=await fixture(t)
 await store.update({fields:{NESTERAI_MODELS_SHARED:'true',NESTERAI_MODELS_SHARED_FROM:'nesterai',COORDINATOR_LLM_PROVIDER:'openai',COORDINATOR_AUTH_MODE:'chatgpt_subscription',COORDINATOR_LLM_MODEL:'plan-model'}})
 let env=(await store.load()).env;assert.equal(env.SARAH_AUTH_MODE,'chatgpt_subscription');assert.equal(env.SARAH_BASE_URL,'http://model-gateway:3420/sarah/v1');assert.equal(env.SARAH_MODEL,'plan-model');assert.equal(env.COORDINATOR_LLM_BASE_URL,'http://model-gateway:3420/nesterai/v1');assert.equal(env.COORDINATOR_LLM_API_KEY,env.COORDINATOR_MODEL_GATEWAY_TOKEN)
 const runtime=JSON.parse(await readFile(join(directory,'model-auth/models.json'),'utf8'));assert.equal(runtime.sharedFrom,'nesterai');assert.equal(runtime.nesterai.authMode,'chatgpt_subscription')
 await store.update({fields:{COORDINATOR_AUTH_MODE:'api_key',COORDINATOR_LLM_BASE_URL:'https://api.openai.com/v1'}})
 env=(await store.load()).env;assert.equal(env.OPENAI_API_KEY,'');assert.equal(env.COORDINATOR_LLM_API_KEY,'');assert.equal(env.SARAH_AUTH_MODE,'api_key');assert.equal(env.SARAH_PROVIDER,'openai');assert.equal(env.NESTERAI_MODEL_GATEWAY_ENABLED,'false')
})

test('switching NesterAI to Claude never reuses the key saved for another provider',async t=>{
 const {store}=await fixture(t)
 await store.update({fields:{NESTERAI_MODELS_SHARED:'true',NESTERAI_MODELS_SHARED_FROM:'nesterai',COORDINATOR_LLM_PROVIDER:'openai',COORDINATOR_AUTH_MODE:'api_key',COORDINATOR_LLM_BASE_URL:'https://api.openai.com/v1',COORDINATOR_LLM_MODEL:'openai-model'},secrets:{COORDINATOR_PROVIDER_API_KEY:'fixture-openai-key'}})
 let env=(await store.load()).env;assert.equal(env.OPENAI_API_KEY,'fixture-openai-key')
 await store.update({fields:{COORDINATOR_LLM_PROVIDER:'anthropic',COORDINATOR_LLM_BASE_URL:'https://api.anthropic.com/v1',COORDINATOR_LLM_MODEL:'claude-model'}})
 env=(await store.load()).env
 assert.equal(env.COORDINATOR_PROVIDER_API_KEY,'');assert.equal(env.COORDINATOR_LLM_API_KEY,'');assert.equal(env.ANTHROPIC_API_KEY??'','');assert.equal(env.SARAH_PROVIDER,'anthropic')
 await store.update({fields:{COORDINATOR_LLM_PROVIDER:'anthropic'},secrets:{COORDINATOR_PROVIDER_API_KEY:'fixture-claude-key'}})
 env=(await store.load()).env
 assert.equal(env.COORDINATOR_LLM_API_KEY,'fixture-claude-key');assert.equal(env.ANTHROPIC_API_KEY,'fixture-claude-key')
 await store.update({fields:{COORDINATOR_LLM_MODEL:'claude-other'}})
 assert.equal((await store.load()).env.COORDINATOR_LLM_API_KEY,'fixture-claude-key','unrelated edits keep the key saved for the same provider')
})
