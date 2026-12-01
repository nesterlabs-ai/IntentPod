import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,rm,stat,symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {saveRecorderSettings,localRecorderSettings,startLocalRecorder} from '../lib/provider-settings.mjs'
import {providerState} from '../lib/providers.mjs'
import {parseEnv} from '../lib/config.mjs'
test('recorder storage uses fixed private fields, preserves generated secrets and never returns credentials',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-recorder-settings-'));t.after(()=>rm(directory,{recursive:true,force:true}))
 const folder=join(directory,'providers/attendee/source');await mkdir(folder,{recursive:true});await writeFile(join(folder,'.env'),"DJANGO_SECRET_KEY='preserve-generated-key'\nAWS_DEFAULT_REGION=us-east-1\n",{mode:0o600})
 const body={AWS_RECORDING_STORAGE_BUCKET_NAME:'fixture-recordings',AWS_DEFAULT_REGION:'us-east-1',AWS_ACCESS_KEY_ID:'fixture-private-access',AWS_SECRET_ACCESS_KEY:"fixture-private-$(do-not-run)'value"}
 assert.equal((await saveRecorderSettings({directory,body})).complete,true)
 await saveRecorderSettings({directory,body:{AWS_ACCESS_KEY_ID:'',AWS_SECRET_ACCESS_KEY:''}})
 const env=parseEnv(await readFile(join(folder,'.env'),'utf8'));assert.equal(env.DJANGO_SECRET_KEY,'preserve-generated-key');assert.equal(env.AWS_SECRET_ACCESS_KEY,body.AWS_SECRET_ACCESS_KEY);assert.equal((await stat(join(folder,'.env'))).mode&0o777,0o600)
 const metadata=await providerState({directory,store:{load:async()=>({setup:{}})}});assert.equal(JSON.stringify(metadata).includes('fixture-private'),false);assert.equal(metadata.providers.attendee.settings.complete,true)
 await assert.rejects(saveRecorderSettings({directory,body:{command:'echo unsafe'}}),{code:'invalid_provider_settings'})
 const path=join(folder,'.env');await rm(path);await symlink(join(directory,'outside'),path)
 await assert.rejects(localRecorderSettings(directory),{code:'invalid_provider_directory'})
})
test('recorder startup runs only the reviewed script, checks health, and retains no success receipt after failure',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-recorder-start-'));t.after(()=>rm(directory,{recursive:true,force:true}))
 const folder=join(directory,'providers/attendee/source');await mkdir(folder,{recursive:true});await writeFile(join(folder,'.env'),'AWS_RECORDING_STORAGE_BUCKET_NAME=fixture-bucket\nAWS_DEFAULT_REGION=us-east-1\nAWS_ACCESS_KEY_ID=private-id\nAWS_SECRET_ACCESS_KEY=private-key\n')
 let saved={},healthy=false;const calls=[],store={load:async()=>({setup:saved}),saveSetupPatch:async patch=>{saved={...saved,...patch}}},manager={start:async(type,run)=>run({step:async()=>{},execute:async(file,args,options)=>calls.push({file,args,options})})}
 const options={sourceRoot:'/reviewed/pod',directory,store,manager,fetchClient:async()=>new Response('',{status:healthy?200:503})}
 await assert.rejects(startLocalRecorder(options),{code:'provider_unhealthy'});assert.equal(saved.providerPreparations,undefined)
 healthy=true;assert.equal((await startLocalRecorder(options)).connectionVerified,false);assert.ok(saved.providerPreparations.attendee.startedAt)
 assert.deepEqual(calls[0].args,['/reviewed/pod/deploy/providers/attendee.sh','start']);assert.equal(JSON.stringify(calls).includes('private-key'),false)
})
