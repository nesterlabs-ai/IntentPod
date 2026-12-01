import {lstat,readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {parseEnv,serializeEnv,writePrivate,SetupError} from './config.mjs'
const fields=['AWS_RECORDING_STORAGE_BUCKET_NAME','AWS_DEFAULT_REGION','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY']
async function settingsPath(directory){
 let path=directory
 for(const part of ['providers','attendee','source','.env']){path=join(path,part);const stat=await lstat(path);if(stat.isSymbolicLink()||(part==='.env'?!stat.isFile():!stat.isDirectory()))throw new SetupError('invalid_provider_directory','Prepare the recorder in this installation before saving its settings.',409)}
 return path
}
const fingerprint=env=>createHash('sha256').update(JSON.stringify(fields.map(key=>env[key]??''))).digest('hex')
export async function localRecorderSettings(directory){
 try{const path=await settingsPath(directory),env=parseEnv(await readFile(path,'utf8'));return {path,env,complete:fields.every(key=>Boolean(env[key])),fingerprint:fingerprint(env)}}catch(error){if(error instanceof SetupError)throw error;return {complete:false,env:{},fingerprint:null}}
}
export async function saveRecorderSettings({directory,body}){
 if(!body||Object.keys(body).some(key=>!fields.includes(key))||Object.values(body).some(value=>typeof value!=='string'||value.length>4096||/[\r\n\0]/.test(value)))throw new SetupError('invalid_provider_settings','Enter the recorder storage fields shown in this form.')
 const current=await localRecorderSettings(directory);if(!current.path)throw new SetupError('provider_not_prepared','Prepare the recorder before saving storage settings.',409)
 const env={...current.env};for(const[key,value]of Object.entries(body))if(value.trim())env[key]=value.trim()
 if(env.AWS_RECORDING_STORAGE_BUCKET_NAME&&!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.AWS_RECORDING_STORAGE_BUCKET_NAME)||env.AWS_DEFAULT_REGION&&!/^[a-z0-9-]{3,40}$/.test(env.AWS_DEFAULT_REGION))throw new SetupError('invalid_provider_settings','Enter a valid bucket name and AWS region.')
 if(!fields.every(key=>Boolean(env[key])))throw new SetupError('provider_settings_required','Enter the bucket, region and both recording-storage credentials.')
 await writePrivate(current.path,serializeEnv(env));return {saved:true,complete:fields.every(key=>Boolean(env[key]))}
}
export async function startLocalRecorder({sourceRoot,directory,store,manager,fetchClient=fetch}){
 const settings=await localRecorderSettings(directory);if(!settings.complete)throw new SetupError('provider_settings_required','Save the recorder’s recording-storage settings before starting it.',409)
 return manager.start('provider-attendee-start',async context=>{
  // Run the reviewed installer, rather than a writable saved copy or browser command.
  await context.step('start','Starting recorder containers and applying migrations.')
  const env=Object.fromEntries(['PATH','HOME','TMPDIR','DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG','SSH_AUTH_SOCK'].filter(key=>process.env[key]).map(key=>[key,process.env[key]]));env.NESTERAI_PROVIDER_DIRECTORY=join(directory,'providers')
  try{await context.execute('bash',[join(sourceRoot,'deploy/providers/attendee.sh'),'start'],{cwd:directory,env,timeoutMs:600000})}catch{throw new SetupError('provider_start_failed','Recorder startup failed. Check Docker and the saved storage settings, then retry.',502)}
  await context.step('start','Recorder containers started.','complete');await context.step('health','Checking the local recorder dashboard.')
  try{const response=await fetchClient('http://127.0.0.1:8000/',{redirect:'manual',signal:AbortSignal.timeout(15000)});await response.body?.cancel();if(response.status<200||response.status>=400)throw new Error()}catch{throw new SetupError('provider_unhealthy','The recorder started but its dashboard is not reachable. Check its container status before retrying.',502)}
  const {setup}=await store.load();await store.saveSetupPatch({providerPreparations:{...setup.providerPreparations,attendee:{...setup.providerPreparations?.attendee,startedAt:new Date().toISOString(),settingsFingerprint:settings.fingerprint}}})
  await context.step('health','Local dashboard is reachable. Create the recorder account and project key, then test API and callback configuration.','complete')
  return {provider:'attendee',serviceRunning:true,connectionVerified:false}
 },[['start','Start recorder'],['health','Check local service']])
}
