import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createServer} from 'node:http'
import {registerCommand,chooseLaunchStage,launchPod} from '../launcher.mjs'
import {stopConsole} from '../setup-process.mjs'
const execute=promisify(execFile),source=resolve(import.meta.dirname,'../../..')
test('installation stage controls navigation without treating it as service or action authorization',()=>{
 const ready={env:{},setup:{onboarding:{finishedAt:'fixture'},runtime:{servicesHealthy:true}},checks:{models:{status:'connected'}}}
 assert.equal(chooseLaunchStage(ready),'workspace')
 assert.equal(chooseLaunchStage({...ready,settings:true}),'settings')
 assert.equal(chooseLaunchStage({...ready,checks:{models:{status:'incomplete'}}}),'setup')
 assert.equal(chooseLaunchStage({...ready,setup:{...ready.setup,onboarding:{stage:'coding'}}}),'setup')
 assert.equal(chooseLaunchStage({...ready,setup:{...ready.setup,runtime:{servicesHealthy:false}}}),'setup')
})
test('installer registers one safe command bound to the saved installation and preserves unrelated shell configuration',async t=>{
 const root=await mkdtemp(join(tmpdir(),'pod-register-')),home=join(root,'home'),directory=join(root,"my pod $literal's")
 await mkdir(home);await mkdir(directory);await writeFile(join(home,'.zshrc'),'# existing shell configuration\n')
 t.after(()=>rm(root,{recursive:true,force:true}))
 const options={source,directory,homeDirectory:home,environment:{PATH:'/usr/bin',SHELL:'/bin/zsh'},platform:'darwin'}
 const first=await registerCommand(options),before=await readFile(join(home,'.zshrc'),'utf8')
 assert.ok(before.startsWith('# existing shell configuration\n'));assert.equal(before.split('# IntentPod command').length,2)
 await registerCommand(options);assert.equal(await readFile(join(home,'.zshrc'),'utf8'),before)
 const result=await execute(first.command,['setup','status','--json'],{env:{PATH:process.env.PATH},cwd:tmpdir()});assert.equal(JSON.parse(result.stdout).running,false)
 await writeFile(first.command,'#!/bin/sh\n# unrelated program\n');await assert.rejects(registerCommand(options),/existing intentpod command was preserved/)
})
test('one entry resumes an unfinished installation and Settings opens without starting unrelated services',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-launcher-'));t.after(async()=>{await stopConsole(directory);await rm(directory,{recursive:true,force:true})})
 const initial=await launchPod({source,directory,port:0,explicitPort:true})
 assert.equal(initial.stage,'setup');assert.equal(new URL(initial.url).search,'')
 const origin=new URL(initial.url).origin,login=await fetch(origin+'/api/setup/session',{method:'POST',headers:{origin,authorization:'Bearer '+new URL(initial.url).hash.slice(7)}}),session=await login.json(),cookie=login.headers.get('set-cookie').split(';')[0]
 const state=await(await fetch(origin+'/api/setup/state',{headers:{cookie}})).json()
 assert.equal(state.onboarding.stage,'knowledge')
 const settings=await launchPod({source,directory,settings:true})
 assert.equal(settings.stage,'settings');assert.equal(settings.pid,initial.pid);assert.equal(new URL(settings.url).searchParams.get('view'),'settings')
 const discovery=JSON.parse(await readFile(join(directory,'runtime/console.json'),'utf8'));assert.equal(discovery.origin,origin);assert.equal(JSON.stringify(discovery).includes('#token'),false)
})

test('a completed installation opens the project workspace and starts saved services only when their health is missing',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-ready-launch-'));t.after(async()=>{await stopConsole(directory);await rm(directory,{recursive:true,force:true})})
 await launchPod({source,directory,port:0,explicitPort:true})
 const {createConfigStore}=await import('../../../apps/setup/lib/config.mjs'),store=createConfigStore({directory,sourceRoot:source})
 await store.saveSetupPatch({onboarding:{stage:'complete',finishedAt:new Date().toISOString()},runtime:{servicesHealthy:true},checks:{models:{status:'connected'}}})
 let healthy=true,resumes=0
 const fetchClient=async(url,init)=>{
  const pathname=new URL(url).pathname
  if(pathname==='/api/setup/services')return Response.json({available:true,services:['coordinator','member-portal','workflow-postgres','hermes','hermes-bridge'].map(id=>({id,running:healthy}))})
  if(pathname==='/health')return Response.json({status:healthy?'ok':'unavailable'},{status:healthy?200:503})
  if(pathname==='/api/setup/resume'){resumes++;return Response.json({operation:{status:'succeeded',stage:'complete'}})}
  return fetch(url,init)
 }
 const before=await readFile(join(directory,'.env')),first=await launchPod({source,directory,fetchClient});assert.equal(first.stage,'workspace');assert.equal(new URL(first.url).searchParams.get('view'),'workspace');assert.equal(resumes,0)
 healthy=false;await launchPod({source,directory,fetchClient});assert.equal(resumes,1);assert.deepEqual(await readFile(join(directory,'.env')),before)
})
