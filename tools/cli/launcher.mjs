import {appendFile,mkdir,readFile,writeFile,chmod,lstat,rename} from 'node:fs/promises'
import {join,delimiter,basename} from 'node:path'
import {homedir} from 'node:os'
import {randomBytes} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {startBackgroundConsole} from './setup-process.mjs'
const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'"
export async function registerCommand({source,directory,homeDirectory=homedir(),environment=process.env,platform=process.platform}){
  const bin=join(homeDirectory,'.local','bin'),command=join(bin,platform==='win32'?'intentpod.cmd':'intentpod')
  await mkdir(bin,{recursive:true})
  const marker=platform==='win32'?'rem IntentPod managed launcher':'# IntentPod managed launcher'
  let existing
  try{const info=await lstat(command);if(!info.isFile()||info.isSymbolicLink())throw new Error('An existing intentpod command was preserved: '+command);existing=await readFile(command,'utf8')}catch(error){if(error.code!=='ENOENT')throw error}
  if(existing&&!existing.includes(marker))throw new Error('An existing intentpod command was preserved: '+command)
  const cli=join(source,'tools/cli/intentpod.mjs')
  const script=platform==='win32'?'@echo off\r\n'+marker+'\r\n"'+process.execPath+'" "'+cli+'" --source "'+source+'" --config "'+directory+'" %*\r\n':'#!/bin/sh\n'+marker+'\nexec '+quote(process.execPath)+' '+quote(cli)+' --source '+quote(source)+' --config '+quote(directory)+' "$@"\n'
  const temporary=command+'.'+randomBytes(8).toString('hex')+'.tmp';await writeFile(temporary,script,{mode:0o755,flag:'wx'});await chmod(temporary,0o755);await rename(temporary,command)
  let profile,newTerminal=false
  if(!(environment.PATH??'').split(delimiter).includes(bin)){
    if(platform==='win32')newTerminal=true
    else{
      profile=join(homeDirectory,basename(environment.SHELL??(platform==='darwin'?'/bin/zsh':'/bin/bash'))==='zsh'?'.zshrc':'.bashrc')
      let original='';try{original=await readFile(profile,'utf8')}catch(error){if(error.code!=='ENOENT')throw error}
      const line='export PATH='+quote(bin)+':"$PATH"'
      if(!original.includes(line)){
        if(original){const backup=join(directory,'shell-profile-before-intentpod');try{await writeFile(backup,original,{mode:0o600,flag:'wx'})}catch(error){if(error.code!=='EEXIST')throw error}}
        await appendFile(profile,(original&&!original.endsWith('\n')?'\n':'')+'\n# IntentPod command\n'+line+'\n',{mode:0o644})
      }
      newTerminal=true
    }
  }
  const registration={command,profile,newTerminal,source,directory}
  await writeFile(join(directory,'command-registration.json'),JSON.stringify(registration,null,2)+'\n',{mode:0o600})
  return registration
}
export function chooseLaunchStage({env,setup,checks,settings=false}){
  if(settings)return 'settings'
  if(!setup.onboarding?.finishedAt||setup.runtime?.servicesHealthy!==true||checks.models?.status!=='connected')return 'setup'
  return 'workspace'
}
export async function launchPod({source,directory,settings=false,port=3710,explicitPort=false,onProgress=()=>{},fetchClient=fetch}){
  const {createConfigStore,currentChecks}=await import(pathToFileURL(join(source,'apps/setup/lib/config.mjs')).href)
  const store=createConfigStore({directory,sourceRoot:source})
  const console=await startBackgroundConsole({source,directory,port,explicitPort})
  const saved=await store.load(),stage=chooseLaunchStage({...saved,checks:currentChecks(saved.env,saved.setup),settings})
  const origin=new URL(console.url).origin,key=new URL(console.url).hash.slice(7)
  const login=await fetchClient(origin+'/api/setup/session',{method:'POST',headers:{origin,authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(5000)})
  if(!login.ok)throw new Error('The configuration console could not verify this launch.')
  const session=await login.json(),cookie=login.headers.get('set-cookie').split(';')[0]
  const api=async(path,body)=>{const response=await fetchClient(origin+'/api/setup'+path,{method:body===undefined?'GET':'POST',redirect:'error',headers:{origin,cookie,'x-csrf-token':session.csrfToken,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});const value=await response.json();if(!response.ok)throw new Error(value.message??'Pod startup could not finish. Open Settings to review it.');return value}
  if(stage==='workspace'){
    let healthy=false
    try{
      const status=await api('/services'),required=['coordinator','member-portal','workflow-postgres']
      if((saved.env.NESTERAI_CAPABILITIES??'knowledge,development').split(',').includes('development')&&!saved.env.HERMES_BRIDGE_URL)required.push('hermes','hermes-bridge')
      if(saved.env.NESTERAI_MODEL_GATEWAY_ENABLED==='true')required.push('model-gateway')
      const urls=['http://127.0.0.1:'+(saved.env.COORDINATOR_PORT??3500)+'/health','http://127.0.0.1:'+(saved.env.MEMBER_PORTAL_PORT??3510)+'/health']
      const probes=await Promise.all(urls.map(async url=>{const response=await fetchClient(url,{signal:AbortSignal.timeout(2000),redirect:'error'});return response.ok&&(await response.json()).status==='ok'}))
      healthy=status.available===true&&required.every(id=>status.services?.some(row=>row.id===id&&row.running===true))&&probes.every(Boolean)
    }catch{}
    if(!healthy){
      const state=await api('/state');let operation=state.operation
      if(!operation||!['running','queued'].includes(operation.status))operation=(await api('/resume',{})).operation
      let previous
      for(let i=0;i<1200;i++){
        if(operation.stage!==previous){previous=operation.stage;onProgress(operation.message??'Starting saved Pod services.')}
        if(operation.status==='succeeded')break
        if(['failed','interrupted'].includes(operation.status))throw new Error(operation.message??'Pod services need attention. Open intentpod --settings.')
        await new Promise(resolve=>setTimeout(resolve,1000));operation=(await api('/deploy/status')).operation
      }
      if(operation.status!=='succeeded')throw new Error('Pod startup is still running. Reopen intentpod --settings to view progress.')
    }
  }
  const url=new URL(console.url)
  if(stage==='workspace')url.searchParams.set('view','workspace')
  if(stage==='settings')url.searchParams.set('view','settings')
  return {stage,url:url.href,configurationUrl:console.url,pid:console.pid,mode:console.mode,existing:console.existing}
}
