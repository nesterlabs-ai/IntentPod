import {access} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {runProcess} from './deploy.mjs'
import {validatedBaseUrl,fetchJson} from './integrations.mjs'

export async function inspectHermes({manager,run=runProcess}){
 const services=await manager.services()
 let cliFound=false,homeFound=false
 try{await run('hermes',['--version'],{timeoutMs:8000});cliFound=true}catch{}
 try{await access(join(homedir(),'.hermes'));homeFound=true}catch{}
 const managed=services.services.some(row=>row.id==='hermes'&&row.running),managedBridge=services.services.some(row=>row.id==='hermes-bridge'&&row.running)
 const message=managed&&managedBridge?`Hermes and its Pod bridge are already running in Docker.${cliFound?' A separate Hermes command was also found on this host. Choose the installation you want to use below.':''}`:managed?'Pod’s Hermes container is running, but its bridge is not ready. Apply coding-agent settings to finish the connection.':cliFound?'Hermes was found on this host. A Pod bridge is required to connect that installation.':'No Hermes command was found on this host. Pod can install its managed runtime in Docker.'
 return {checkedAt:new Date().toISOString(),managed,managedBridge,cliFound,homeFound,message}
}
export async function probeHermes(env,{fetchClient=fetch}={}){
 try{
  const base=validatedBaseUrl(env.HERMES_BRIDGE_URL),credential=env.HERMES_EXTERNAL_BRIDGE_TOKEN||env.HERMES_BRIDGE_TOKEN
  if(!base||!credential)return {kind:'hermes',status:'incomplete',message:'Enter the existing Pod bridge address and its private key.'}
  const value=await fetchJson(`${base.href.replace(/\/$/,'')}/v1/setup`,{headers:{authorization:`Bearer ${credential}`}},{fetchClient})
  if(value.schemaVersion!==1||value.runtime!=='hermes'||value.prepareProject!==true)throw new Error('incompatible')
  return {kind:'hermes',status:'connected',message:'Existing Hermes bridge verified. Apply coding-agent settings to link NesterAI. Project setup will verify repository access.'}
 }catch{return {kind:'hermes',status:'error',message:'Hermes could not be verified. Use a reachable HTTPS Pod bridge, or loopback HTTP for a local check.'}}
}
