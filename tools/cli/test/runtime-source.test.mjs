import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { materializeRuntime,resolveConfigDirectory,resolveRuntimeSource } from '../runtime-source.mjs'

const execute=promisify(execFile),hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const cliRoot=fileURLToPath(new URL('../',import.meta.url))
async function fixture(context,{version='0.1.0',text='fixture runtime'}={}){
  const root=await mkdtemp(join(tmpdir(),'nester-runtime-')),packageRoot=join(root,'npm-cache','node_modules','@nesterai','pod'),runtime=join(packageRoot,'runtime'),config=join(root,'installation')
  context.after(()=>rm(root,{recursive:true,force:true}));await mkdir(runtime,{recursive:true})
  const contents={
    'package.json':JSON.stringify({name:'fixture-runtime',version,type:'module'}),
    'deploy/self-hosted/compose.yml':'services: {}\n',
    'apps/setup/server.mjs':`import {writeFile} from 'node:fs/promises';import {join} from 'node:path';export async function startSetupServer(options){await writeFile(join(options.configDirectory,'launch.json'),JSON.stringify(options));return {url:'http://127.0.0.1:3721/#token=fixture-session',close:async()=>{}}}`,
    'README.md':text,'install.sh':'#!/bin/sh\nexit 0\n',
    '.gitignore':'node_modules/\ndist/\n','apps/setup/.gitignore':'dist/\n'
  }
  const files=[]
  for(const [path,content]of Object.entries(contents)){const destination=join(runtime,path),mode=path.endsWith('.sh')?0o755:0o644;await mkdir(dirname(destination),{recursive:true});await writeFile(destination,content,{mode});await chmod(destination,mode);files.push({path,sha256:hash(content),bytes:Buffer.byteLength(content),mode})}
  files.sort((a,b)=>a.path.localeCompare(b.path));const manifest={formatVersion:1,version,buildId:hash(JSON.stringify(files)),files},metadata={name:'intentpod',version,type:'module',bin:{nesterai:'./nesterai.mjs'}}
  const saveManifest=async()=>{const bytes=JSON.stringify(manifest,null,2)+'\n';await writeFile(join(runtime,'release-manifest.json'),bytes,{mode:0o644});await chmod(join(runtime,'release-manifest.json'),0o644);metadata.nesteraiRuntime={buildId:manifest.buildId,manifestSha256:hash(bytes)};await writeFile(join(packageRoot,'package.json'),JSON.stringify(metadata,null,2)+'\n')}
  await saveManifest()
  for(const name of ['nesterai.mjs','runtime-source.mjs','runtime-registry.mjs','compose-policy.mjs','setup-process.mjs','launcher.mjs','project-source.mjs'])await writeFile(join(packageRoot,name),await readFile(join(cliRoot,name)),{mode:name==='nesterai.mjs'?0o755:0o644})
  return{root,packageRoot,runtime,config,manifest,metadata,saveManifest}
}
test('published setup needs no source flag and its verified sources outlive the npm package cache',async context=>{
  const f=await fixture(context);const output=await execute(process.execPath,[join(f.packageRoot,'nesterai.mjs'),'setup','--config',f.config,'--no-open','--foreground'],{env:{PATH:process.env.PATH},timeout:15000})
  assert.match(output.stdout,/Open IntentPod configuration/);const launch=JSON.parse(await readFile(join(f.config,'launch.json'),'utf8'));assert.equal(launch.configDirectory,f.config);assert.ok(launch.sourceRoot.startsWith(join(await realpath(f.config),'source')));assert.equal(launch.sourceRoot.includes('npm-cache'),false)
  await rm(join(f.root,'npm-cache'),{recursive:true,force:true});assert.equal(typeof(await import(pathToFileURL(join(launch.sourceRoot,'apps/setup/server.mjs')).href)).startSetupServer,'function');assert.equal(await readFile(join(launch.sourceRoot,'README.md'),'utf8'),'fixture runtime')
})
test('published configuration is stable across working directories while source commands retain the relative default',async context=>{
  const f=await fixture(context),home=join(f.root,'operator-home'),cwd=join(f.root,'one');const one=await resolveConfigDirectory({packageRoot:f.packageRoot,homeDirectory:home,cwd,env:{}}),two=await resolveConfigDirectory({packageRoot:f.packageRoot,homeDirectory:home,cwd:join(f.root,'two'),env:{}});assert.equal(one,join(home,'.nesterai'));assert.equal(two,one)
  assert.equal(await resolveConfigDirectory({packageRoot:cliRoot,homeDirectory:home,cwd,env:{}}),join(cwd,'.nesterai'));assert.equal(await resolveConfigDirectory({packageRoot:f.packageRoot,cwd,env:{NESTERAI_CONFIG_DIR:'custom'}}),join(cwd,'custom'));assert.equal(await resolveConfigDirectory({packageRoot:f.packageRoot,cwd,env:{NESTERAI_CONFIG_DIR:'ignored'},flags:{config:'explicit'}}),join(cwd,'explicit'))
})
test('version reads package metadata without bootstrapping or requiring any source resolution',async context=>{
  const f=await fixture(context,{version:'0.2.3'});const bin=join(f.root,'nesterai');await symlink(join(f.packageRoot,'nesterai.mjs'),bin);const result=await execute(process.execPath,[bin,'--version'],{env:{PATH:process.env.PATH}});assert.equal(result.stdout.trim(),'0.2.3');assert.equal((await readdir(f.root)).includes('installation'),false)
})
test('managed local edits, missing files and extra source files are refused without overwriting work',async context=>{
  const f=await fixture(context);const source=await materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config});await writeFile(join(source,'README.md'),'operator changes');await assert.rejects(materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config}),/modified or corrupted/);assert.equal(await readFile(join(source,'README.md'),'utf8'),'operator changes')
  await writeFile(join(source,'README.md'),'fixture runtime');await rm(join(source,'install.sh'));await assert.rejects(materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config}),/missing/);await writeFile(join(source,'install.sh'),'#!/bin/sh\nexit 0\n',{mode:0o755});await chmod(join(source,'install.sh'),0o755);await writeFile(join(source,'extra-source.mjs'),'operator code');await assert.rejects(materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config}),/unexpected source file/)
})
test('bundled hashes, exact inventory, modes and symlinks are checked before materialization',async context=>{
  for(const mutation of ['content','mode','extra','missing','symlink']){
    const f=await fixture(context);if(mutation==='content')await writeFile(join(f.runtime,'README.md'),'corrupt');if(mutation==='mode')await chmod(join(f.runtime,'README.md'),0o664);if(mutation==='extra')await writeFile(join(f.runtime,'unknown.mjs'),'extra');if(mutation==='missing')await rm(join(f.runtime,'README.md'));if(mutation==='symlink'){await rm(join(f.runtime,'README.md'));await symlink(join(f.runtime,'package.json'),join(f.runtime,'README.md'))}
    await assert.rejects(materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config}),/Bundled IntentPod runtime:/)
  }
})
test('the manifest rejects metadata mismatches, traversal, duplicate paths, wrong versions and incorrect build hashes',async context=>{
  for(const mutation of ['metadata','traversal','duplicate','version','build']){
    const f=await fixture(context)
    if(mutation==='metadata')await writeFile(join(f.runtime,'release-manifest.json'),'{}')
    else{if(mutation==='traversal')f.manifest.files[0].path='../escape';if(mutation==='duplicate')f.manifest.files.push({...f.manifest.files[0]});if(mutation==='version')f.manifest.version='0.2.0';f.manifest.buildId=mutation==='build'?'0'.repeat(64):hash(JSON.stringify(f.manifest.files));await f.saveManifest()}
    await assert.rejects(materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config}),/Bundled IntentPod runtime:/)
  }
})
test('concurrent launches reuse one atomic source and permit dependency and compiler outputs under managed parents',async context=>{
  const f=await fixture(context),paths=await Promise.all(Array.from({length:4},()=>materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config})));assert.equal(new Set(paths).size,1);const source=paths[0]
  await mkdir(join(source,'node_modules','fixture'),{recursive:true});await symlink(join(source,'tools'),join(source,'node_modules','fixture','workspace'));await mkdir(join(source,'apps','setup','dist'));await writeFile(join(source,'apps','setup','dist','compiled.js'),'generated');await writeFile(join(source,'compiler.tsbuildinfo'),'generated');assert.equal(await materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config}),source);assert.equal((await readdir(join(f.config,'source'))).filter(name=>!name.startsWith('.')).length,1)
  await rm(join(source,'release-manifest.json'));await assert.rejects(materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config}),/missing/)
})
test('separate release versions and builds coexist in one persistent installation directory',async context=>{
  const one=await fixture(context),two=await fixture(context,{version:'0.2.0',text:'next version'}),three=await fixture(context,{text:'another build'});const first=await materializeRuntime({packageRoot:one.packageRoot,configDirectory:one.config}),next=await materializeRuntime({packageRoot:two.packageRoot,configDirectory:one.config}),other=await materializeRuntime({packageRoot:three.packageRoot,configDirectory:one.config});assert.equal(new Set([first,next,other]).size,3);assert.equal(await readFile(join(first,'README.md'),'utf8'),'fixture runtime');assert.equal(await readFile(join(next,'README.md'),'utf8'),'next version')
})
test('explicit sources override bundles, checkouts resolve naturally and builds inside the installed package are refused',async context=>{
  const f=await fixture(context),external=join(f.root,'external-source');await mkdir(join(external,'deploy','self-hosted'),{recursive:true});await writeFile(join(external,'deploy','self-hosted','compose.yml'),'services: {}')
  assert.equal(await resolveRuntimeSource({packageRoot:f.packageRoot,configDirectory:f.config,flags:{source:external},env:{NESTERAI_SOURCE_ROOT:'ignored'}}),external);assert.equal(await resolveRuntimeSource({packageRoot:f.packageRoot,configDirectory:f.config,env:{NESTERAI_SOURCE_ROOT:external}}),external);assert.equal(await resolveRuntimeSource({packageRoot:cliRoot,env:{}}),resolve(cliRoot,'../..'));await assert.rejects(resolveRuntimeSource({packageRoot:f.packageRoot,configDirectory:f.config,flags:{source:f.runtime},env:{}}),/outside the npm cache/)
})
test('npm-renamed ignore files restore digest-verified canonical names without modifying the installed package',async context=>{
  const f=await fixture(context)
  for(const prefix of ['', 'apps/setup/'])await rename(join(f.runtime,prefix+'.gitignore'),join(f.runtime,prefix+'.npmignore'))
  const source=await materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config})
  for(const prefix of ['', 'apps/setup/']){
    const original=await readFile(join(f.runtime,prefix+'.npmignore'),'utf8');assert.equal(await readFile(join(source,prefix+'.gitignore'),'utf8'),original);assert.equal((await readdir(join(source,prefix))).includes('.npmignore'),false);assert.equal((await readdir(join(f.runtime,prefix))).includes('.gitignore'),false)
  }
})
test('an altered npm ignore alias is refused instead of becoming trusted source',async context=>{
  const f=await fixture(context);await rename(join(f.runtime,'.gitignore'),join(f.runtime,'.npmignore'));await writeFile(join(f.runtime,'.npmignore'),'tampered ignore content');await assert.rejects(materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config}),/modified or corrupted/)
})
test('undeclared npm ignore files are refused when the canonical ignore file is also present',async context=>{
  const f=await fixture(context);await writeFile(join(f.runtime,'.npmignore'),await readFile(join(f.runtime,'.gitignore')));await assert.rejects(materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config}),/unexpected source file/)
})
test('restrictive npm extraction modes are accepted and restored while existing managed sources remain strict',async context=>{
  const f=await fixture(context)
  for(const entry of f.manifest.files)await chmod(join(f.runtime,entry.path),entry.mode&0o700)
  await chmod(join(f.runtime,'release-manifest.json'),0o600)
  const source=await materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config})
  for(const entry of f.manifest.files){assert.equal((await stat(join(source,entry.path))).mode&0o777,entry.mode);assert.equal((await stat(join(f.runtime,entry.path))).mode&0o777,entry.mode&0o700)}
  assert.equal((await stat(join(source,'release-manifest.json'))).mode&0o777,0o644);assert.equal((await stat(join(f.runtime,'release-manifest.json'))).mode&0o777,0o600)
  await chmod(join(source,'README.md'),0o600);await assert.rejects(materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config}),/modified or corrupted/);assert.equal((await stat(join(source,'README.md'))).mode&0o777,0o600)
})
test('npm transport never introduces undeclared execute or writable permission bits',async context=>{
  for(const [path,mode]of [['README.md',0o744],['README.md',0o664],['README.md',0o646],['install.sh',0o777],['release-manifest.json',0o744]]){const f=await fixture(context);await chmod(join(f.runtime,path),mode);await assert.rejects(materializeRuntime({packageRoot:f.packageRoot,configDirectory:f.config}),/Bundled IntentPod runtime:/)}
})
