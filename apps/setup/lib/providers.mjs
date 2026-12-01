import {localRecorderSettings} from './provider-settings.mjs'
import { lstat, mkdir, readFile, chmod } from 'node:fs/promises'
import { join,resolve } from 'node:path'
import { SetupError, writePrivate } from './config.mjs'

const PROVIDERS=new Set(['attendee','huly'])
const shellQuote=value=>`'${value.replace(/'/g,"'\\''")}'`
export function assertProvider(provider){if(!PROVIDERS.has(provider))throw new SetupError('unsupported_provider','Choose Attendee or Huly.',404)}
export function providerSupported(provider,platform=process.platform){return provider==='huly'?platform==='linux':['linux','darwin'].includes(platform)}
async function privateDirectory(path){
 try{const value=await lstat(path);if(value.isSymbolicLink()||!value.isDirectory())throw new SetupError('invalid_provider_directory','Provider setup needs a private directory on this installation.',409)}catch(error){if(error.code!=='ENOENT')throw error;await mkdir(path,{mode:0o700})}
 await chmod(path,0o700)
}
export async function providerState({directory,store,platform=process.platform,sourceRoot=resolve(import.meta.dirname,'../../..')}){
 const {setup}=await store.load(),root=join(directory,'providers'),recorder=await localRecorderSettings(directory)
 return {platform,providers:Object.fromEntries([...PROVIDERS].map(provider=>{
  const path=join(root,provider)
  return [provider,{...(provider==='attendee'?{settings:{bucket:recorder.env.AWS_RECORDING_STORAGE_BUCKET_NAME??'',region:recorder.env.AWS_DEFAULT_REGION??'us-east-1',credentialsSaved:Boolean(recorder.env.AWS_ACCESS_KEY_ID&&recorder.env.AWS_SECRET_ACCESS_KEY),complete:recorder.complete},startedAt:recorder.fingerprint&&setup.providerPreparations?.attendee?.settingsFingerprint===recorder.fingerprint?setup.providerPreparations.attendee.startedAt??null:null}:{}),localSupported:providerSupported(provider,platform),preparedAt:setup.providerPreparations?.[provider]?.preparedAt??null,environmentPath:join(path,provider==='attendee'?'source/.env':'mcp.env'),startCommand:`env NESTERAI_PROVIDER_DIRECTORY=${shellQuote(root)} bash ${shellQuote(join(sourceRoot,'deploy/providers',`${provider}.sh`))} start`}]
 }))}
}
export async function prepareProvider({provider,sourceRoot,directory,store,manager,platform=process.platform,dockerCommand='docker'}){
 assertProvider(provider)
 if(!providerSupported(provider,platform))throw new SetupError('provider_host_unsupported',provider==='huly'?'Huly setup requires a Linux host. Use the server / cloud guide.':'Use macOS or Linux for local recorder preparation.',409)
 // Read only an allowlisted repository script. Client input cannot choose a command,
 // source revision, installation path, environment or provider URL.
 const script=await readFile(join(sourceRoot,'deploy/providers',`${provider}.sh`),'utf8')
 return manager.start(`provider-${provider}`,async context=>{
  await context.step('requirements','Checking Docker and Git on the Pod host.')
  const requireTool=async(command,args,message)=>{try{await context.execute(command,args,{timeoutMs:15000})}catch{throw new SetupError('provider_requirement_missing',message,409)}}
  await requireTool('git',['--version'],'Install Git on the Pod host, then retry service preparation.')
  await requireTool(dockerCommand,['info','--format','{{.ServerVersion}}'],'Start Docker on the Pod host and check that your user can run docker info, then retry.')
  await requireTool(dockerCommand,['compose','version','--short'],'Install the Docker Compose plugin on the Pod host, then retry.')
  if(provider==='huly'){
   await requireTool('openssl',['version'],'Install OpenSSL on this Linux host, then retry Huly preparation.')
   await requireTool('envsubst',['--version'],'Install envsubst (gettext) on this Linux host, then retry Huly preparation.')
  }
  await context.step('requirements','Docker and Git are available.','complete')
  const root=join(directory,'providers'),path=join(root,provider)
  await privateDirectory(root);await privateDirectory(path)
  // Refuse symlinked targets before writing the resumable local script.
  try{const value=await lstat(join(path,'setup.sh'));if(value.isSymbolicLink()||!value.isFile())throw new SetupError('invalid_provider_directory','Provider script path needs inspection.',409)}catch(error){if(error.code!=='ENOENT')throw error}
  await writePrivate(join(path,'setup.sh'),script)
  await context.step('prepare',provider==='attendee'?'Downloading the recorder and building Docker images. This may take several minutes.':'Preparing Huly source and private MCP settings.')
  const env=Object.fromEntries(['PATH','HOME','TMPDIR','TEMP','TMP','DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG','SSH_AUTH_SOCK'].filter(key=>process.env[key]).map(key=>[key,process.env[key]]))
  env.NESTERAI_PROVIDER_DIRECTORY=root
  await context.execute('bash',[join(path,'setup.sh'),'prepare'],{cwd:directory,env,timeoutMs:1800000})
  const {setup}=await store.load()
  await store.saveSetupPatch({providerPreparations:{...setup.providerPreparations,[provider]:{preparedAt:new Date().toISOString()}}})
  await context.step('prepare','Preparation finished. Follow the remaining service setup steps before connecting it.','complete')
  return {provider,prepared:true,message:'Service files are prepared. Complete the storage/account steps, start the service, then connect it here.'}
 },[['requirements','Check this host'],['prepare',provider==='attendee'?'Prepare Docker recorder':'Prepare Huly + MCP']])
}
