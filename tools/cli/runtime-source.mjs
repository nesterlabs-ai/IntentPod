import { createHash, randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const ownPackageRoot=dirname(fileURLToPath(import.meta.url))
const digest=content=>createHash('sha256').update(content).digest('hex')
const fail=message=>{throw new Error(`Bundled IntentPod runtime: ${message}`)}
const info=async path=>{try{return await lstat(path)}catch(error){if(error.code==='ENOENT')return undefined;throw error}}
const safeId=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(value)&&!value.includes('..')
const safePath=value=>typeof value==='string'&&value.length<=1000&&!/[\\:\0\r\n]/.test(value)&&!value.startsWith('/')&&value.split('/').every(part=>part&&part!=='.'&&part!=='..')
const validMode=(stat,expected,transport=false)=>transport?Boolean(stat.mode&0o400)&&((stat.mode&0o777)&~expected)===0:(stat.mode&0o777)===expected

export async function packageMetadata(packageRoot=ownPackageRoot){
  const raw=await readFile(join(packageRoot,'package.json'),'utf8');if(Buffer.byteLength(raw)>128*1024)fail('package metadata is too large.')
  let value;try{value=JSON.parse(raw)}catch{fail('package metadata is invalid.')}
  if(!safeId(value.version))fail('package version is invalid.')
  return value
}
async function bundled(packageRoot){return Boolean(await info(join(packageRoot,'runtime')))}
export async function resolveConfigDirectory({flags={},env=process.env,cwd=process.cwd(),homeDirectory=homedir(),packageRoot=ownPackageRoot}={}){
  if(flags.config!==undefined){if(typeof flags.config!=='string'||!flags.config.trim())throw new Error('--config must name an installation directory');return resolve(cwd,flags.config)}
  if(env.NESTERAI_CONFIG_DIR)return resolve(cwd,env.NESTERAI_CONFIG_DIR)
  return await bundled(packageRoot)?join(homeDirectory,'.nesterai'):resolve(cwd,'.nesterai')
}
async function manifestAt(directory,metadata){
  const manifestPath=join(directory,'release-manifest.json'),stat=await info(manifestPath)
  if(!stat?.isFile()||stat.isSymbolicLink()||stat.size>4*1024*1024||!validMode(stat,0o644,true))fail('release-manifest.json is missing or invalid.')
  const bytes=await readFile(manifestPath)
  if(!/^[a-f0-9]{64}$/.test(metadata.nesteraiRuntime?.manifestSha256)||digest(bytes)!==metadata.nesteraiRuntime.manifestSha256)fail('the release manifest does not match package metadata.')
  let manifest;try{manifest=JSON.parse(bytes)}catch{fail('release-manifest.json is invalid JSON.')}
  if(!manifest||manifest.formatVersion!==undefined&&manifest.formatVersion!==1)fail('the release manifest format is unsupported.')
  if(!manifest||manifest.version!==metadata.version||!safeId(manifest.version)||!/^[a-f0-9]{64}$/.test(manifest.buildId)||!Array.isArray(manifest.files)||!manifest.files.length||manifest.files.length>30000)fail('release identity does not match this package.')
  if(metadata.nesteraiRuntime?.buildId!==manifest.buildId)fail('the release build does not match package metadata.')
  const paths=new Set(),casePaths=new Set()
  for(const file of manifest.files){
    if(!file||!safePath(file.path)||file.path==='release-manifest.json'||paths.has(file.path)||casePaths.has(file.path.toLowerCase())||!/^[a-f0-9]{64}$/.test(file.sha256)||!Number.isSafeInteger(file.bytes)||file.bytes<0||file.bytes>100*1024*1024||![0o644,0o755].includes(file.mode))fail('the release inventory contains an unsafe path, duplicate, size, hash or mode.')
    paths.add(file.path);casePaths.add(file.path.toLowerCase())
  }
  if(digest(JSON.stringify(manifest.files))!==manifest.buildId)fail('the release inventory does not match its build ID.')
  if(!paths.has('deploy/self-hosted/compose.yml')||!paths.has('package.json')||!paths.has('apps/setup/server.mjs'))fail('the bundled release is missing required setup sources.')
  return {manifest,bytes,paths}
}
async function verifyTree(directory,release,{generated=false,transport=false}={}){
  const rootInfo=await info(directory);if(!rootInfo?.isDirectory()||rootInfo.isSymbolicLink())fail('the source directory must be a real directory.')
  const entries=new Map(release.manifest.files.map(entry=>[entry.path,entry]))
  const directories=new Set([''])
  for(const path of entries.keys()){const parts=path.split('/');parts.pop();while(parts.length){directories.add(parts.join('/'));parts.pop()}}
  const seen=new Set();let manifestSeen=false
  const walk=async(path='')=>{
    for(const name of await readdir(join(directory,path))){
      const relative=path?`${path}/${name}`:name,stat=await lstat(join(directory,relative))
      if(generated&&['node_modules','dist','__pycache__'].includes(name)&&stat.isDirectory()&&!stat.isSymbolicLink())continue
      if(generated&&relative.endsWith('.tsbuildinfo')&&stat.isFile()&&!stat.isSymbolicLink())continue
      if(stat.isSymbolicLink())fail(`symbolic links are not allowed in managed sources (${relative}).`)
      if(stat.isDirectory()){if(!directories.has(relative))fail(`unexpected source directory (${relative}).`);await walk(relative);continue}
      if(!stat.isFile())fail(`nonregular source input (${relative}).`)
      if(relative==='release-manifest.json'){
        if(!validMode(stat,0o644,transport)||!Buffer.from(await readFile(join(directory,relative))).equals(release.bytes))fail('the materialized manifest was modified.')
        manifestSeen=true
        continue
      }
      // npm renames shipped .gitignore files, while its extraction umask may
      // restrict permissions. Restore only a digest-verified canonical source.
      const alias=relative.replace(/(^|\/)\.npmignore$/,'$1.gitignore')
      const canonical=transport&&alias!==relative&&entries.has(alias)&&!entries.has(relative)&&!await info(join(directory,alias))?alias:relative
      const expected=entries.get(canonical)
      if(!expected)fail(`unexpected source file (${relative}).`)
      if(stat.size!==expected.bytes||!validMode(stat,expected.mode,transport)||digest(await readFile(join(directory,relative)))!==expected.sha256)fail(`managed source was modified or corrupted (${relative}). Use a new config directory or restore the original file; it will not be overwritten.`)
      seen.add(canonical)
    }
  }
  await walk()
  if(!manifestSeen||seen.size!==entries.size)fail('a managed source file is missing. Existing sources will not be overwritten.')
  return directory
}

export async function materializeRuntime({configDirectory,packageRoot=ownPackageRoot,metadata}={}){
  if(!configDirectory)throw new Error('A persistent installation directory is required')
  metadata??=await packageMetadata(packageRoot)
  const runtime=join(packageRoot,'runtime'),release=await manifestAt(runtime,metadata)
  await verifyTree(runtime,release,{transport:true})
  await mkdir(configDirectory,{recursive:true,mode:0o700})
  const config=await realpath(configDirectory),sources=join(config,'source')
  const packagePath=await realpath(packageRoot)
  if(config===packagePath||config.startsWith(packagePath+'/'))fail('the installation directory must be outside the installed npm package.')
  await mkdir(sources,{recursive:true,mode:0o700})
  const sourceInfo=await lstat(sources);if(sourceInfo.isSymbolicLink()||!sourceInfo.isDirectory())fail('the installation source directory is not a real directory.')
  const identity=`${release.manifest.version}-${release.manifest.buildId}`,target=join(sources,identity)
  if(await info(target))return verifyTree(target,release,{generated:true})
  const lockPath=join(sources,`.${identity}.lock`);let lock
  for(let attempt=0;attempt<300;attempt++){
    try{lock=await open(lockPath,'wx',0o600);break}catch(error){if(error.code!=='EEXIST')throw error;if(await info(target))return verifyTree(target,release,{generated:true});await delay(100)}
  }
  if(!lock)fail('another process is materializing this release. Retry after it completes; inspect a stale source lock if its process has stopped.')
  const stage=join(sources,`.${identity}-${randomBytes(8).toString('hex')}.tmp`)
  try{
    await lock.writeFile(JSON.stringify({pid:process.pid,createdAt:new Date().toISOString()}))
    if(await info(target))return verifyTree(target,release,{generated:true})
    await mkdir(stage,{mode:0o700})
    for(const entry of release.manifest.files){
      let input=join(runtime,entry.path)
      if(!await info(input)&&/(^|\/)\.gitignore$/.test(entry.path))input=join(runtime,entry.path.replace(/\.gitignore$/,'.npmignore'))
      const bytes=await readFile(input)
      if(bytes.length!==entry.bytes||digest(bytes)!==entry.sha256)fail('a bundled file changed while it was being copied.')
      const destination=join(stage,entry.path);await mkdir(dirname(destination),{recursive:true,mode:0o755});await writeFile(destination,bytes,{mode:entry.mode,flag:'wx'});await chmod(destination,entry.mode)
    }
    await writeFile(join(stage,'release-manifest.json'),release.bytes,{mode:0o644,flag:'wx'});await chmod(join(stage,'release-manifest.json'),0o644)
    await verifyTree(stage,release)
    if(await info(target))return verifyTree(target,release,{generated:true})
    await rename(stage,target)
    return target
  }finally{await rm(stage,{recursive:true,force:true});await lock.close();await unlink(lockPath)}
}

export async function resolveRuntimeSource({flags={},configDirectory,env=process.env,packageRoot=ownPackageRoot}={}){
  const explicit=flags.source??env.NESTERAI_SOURCE_ROOT
  if(explicit!==undefined){
    if(typeof explicit!=='string'||!explicit.trim())throw new Error('--source must name an existing source distribution')
    const root=resolve(explicit),actual=await realpath(root).catch(()=>root),installed=await bundled(packageRoot),packagePath=await realpath(packageRoot)
    if(installed&&(actual===packagePath||actual.startsWith(packagePath+'/')))throw new Error('Use an external source checkout, or omit --source to materialize the bundled runtime outside the npm cache')
    if(!(await info(join(root,'deploy/self-hosted/compose.yml')))?.isFile())throw new Error('IntentPod source distribution not found at the explicit --source or NESTERAI_SOURCE_ROOT path')
    return root
  }
  if(await bundled(packageRoot))return materializeRuntime({configDirectory,packageRoot})
  const checkout=resolve(packageRoot,'../..')
  if((await info(join(checkout,'deploy/self-hosted/compose.yml')))?.isFile())return checkout
  throw new Error('This package has no bundled IntentPod runtime. Install intentpod, or supply --source /path/to/intentpod')
}
