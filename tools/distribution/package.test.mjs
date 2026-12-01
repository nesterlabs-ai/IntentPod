import assert from 'node:assert/strict'
import { before, after, test } from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { packageNpm, readPackageTarball, verifyRuntime } from '../../scripts/package-npm.mjs'
import { checkDocs } from '../../scripts/check-docs.mjs'

const repository=resolve(dirname(fileURLToPath(import.meta.url)),'../..')
let directory,metadata,entries,manifest,repacked,canary
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex')
before(async()=>{
  directory=await mkdtemp(join(tmpdir(),'nesterai-npm-distribution-'))
  metadata=await packageNpm({source:repository,output:join(directory,'initial')})
  entries=readPackageTarball(await readFile(metadata.tarball))
  manifest=JSON.parse(entries.get('package/runtime/release-manifest.json').bytes)
  const source=join(directory,'initial/source',`intentpod-${metadata.version}`)
  canary=`private-canary-${randomBytes(24).toString('hex')}`
  for(const path of ['.env','.npmrc','.data/private.json','services/coordinator/.env.private','services/coordinator/.npmrc','services/coordinator/node_modules/private.json','services/coordinator/dist/private.js','tools/cli/.npmrc']){await mkdir(dirname(join(source,path)),{recursive:true});await writeFile(join(source,path),canary)}
  repacked=await packageNpm({source,output:join(directory,'reproduced')})
},{timeout:180000})
after(async()=>{if(directory)await rm(directory,{recursive:true,force:true})})

test('one publishable npm artifact includes the complete source runtime and dependency-free native CLI',async()=>{
  const pkg=JSON.parse(entries.get('package/package.json').bytes)
  assert.equal(pkg.name,'intentpod');assert.equal(pkg.version,metadata.version);assert.equal(pkg.private,undefined)
  assert.equal(pkg.bin.intentpod,'./intentpod.mjs');assert.equal(pkg.bin.nesterai,'./nesterai.mjs');assert.equal(pkg.dependencies,undefined);assert.equal(pkg.optionalDependencies,undefined);assert.equal(pkg.devDependencies,undefined);assert.equal(pkg.scripts,undefined)
  assert.deepEqual(pkg.nesteraiRuntime,{buildId:manifest.buildId,manifestSha256:sha256(entries.get('package/runtime/release-manifest.json').bytes)})
  assert.equal(metadata.publishDryRun,true)
  for(const path of ['intentpod.mjs','nesterai.mjs','compose-policy.mjs','runtime-registry.mjs','runtime-source.mjs','setup-process.mjs','launcher.mjs','project-source.mjs','LICENSE','THIRD_PARTY_NOTICES.md','README.md'])assert.ok(entries.has(`package/${path}`),`Missing public package entry ${path}`)
  assert.equal(sha256(await readFile(metadata.tarball)),metadata.sha256)
  assert.match(await readFile(`${metadata.tarball}.sha256`,'utf8'),new RegExp(`^${metadata.sha256}  `))
  assert.deepEqual(JSON.parse(await readFile(join(directory,'initial/npm-package.json'),'utf8')),metadata)
})
test('actual npm tarball matches every runtime manifest byte and mode without credentials or operational state',()=>{
  assert.equal(manifest.formatVersion,1);assert.equal(sha256(JSON.stringify(manifest.files)),manifest.buildId)
  const runtimeFiles=[...entries.keys()].filter(path=>path.startsWith('package/runtime/'))
  assert.equal(runtimeFiles.length,manifest.files.length+1)
  for(const item of manifest.files){const entry=entries.get(`package/runtime/${item.path}`);assert.ok(entry,`Missing runtime source ${item.path}`);assert.equal(entry.bytes.length,item.bytes);assert.equal(sha256(entry.bytes),item.sha256);assert.equal(entry.mode,item.mode);assert.ok([0o644,0o755].includes(entry.mode))}
  for(const [path,entry]of entries){assert.ok(!path.split('/').some(part=>['.git','.data','.nesterai','.npmrc','node_modules','dist','__pycache__'].includes(part)),`Private path: ${path}`);assert.ok(!path.split('/').some(part=>part.startsWith('.env')&&!part.endsWith('.example')),`Private env: ${path}`);assert.ok(!entry.bytes.includes(Buffer.from(canary)));assert.ok(!/-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/.test(entry.bytes.toString('utf8')))}
})
test('packed source contains every Docker build input and guided runtime entry point',()=>{
  for(const path of ['.gitignore','package.json','package-lock.json','tsconfig.base.json','vitest.workspace.ts','install.sh','apps/setup/server.mjs','apps/setup/public/index.html','apps/member-portal/server.mjs','services/coordinator/src/main.ts','deploy/self-hosted/compose.yml','deploy/self-hosted/compose.slack.yml','deploy/providers/huly.sh','deploy/providers/attendee.sh','integrations/hermes/bridge.py','scripts/package-npm.mjs','scripts/package-release.mjs','.github/workflows/ci.yml','.github/workflows/publish.yml'])assert.ok(entries.has(`package/runtime/${path}`),`Missing executable source input ${path}`)
  const ignore=entries.get('package/runtime/.gitignore').bytes.toString('utf8');for(const required of ['.nesterai/','.env','node_modules/','.data/'])assert.ok(ignore.includes(required),`Public checkout must ignore ${required}`)
  for(const item of manifest.files.filter(item=>item.path.endsWith('/Dockerfile')||item.path.includes('/Dockerfile.'))){const dockerfile=entries.get(`package/runtime/${item.path}`).bytes.toString('utf8');for(const match of dockerfile.matchAll(/^COPY\s+(.+)$/gm)){if(/--from(?:=|\s)/.test(match[1]))continue;const inputs=match[1].trim().split(/\s+/).filter(token=>!token.startsWith('--')).slice(0,-1);for(const input of inputs){const path=input.replace(/^\.\//,'');assert.ok(manifest.files.some(item=>item.path===path||item.path.startsWith(path+'/')),`${item.path} requires missing ${input}`)}}}
})
test('rebuilding the npm artifact from sanitized source is byte reproducible and ignores injected local files',async()=>{
  assert.equal(repacked.buildId,metadata.buildId);assert.equal(repacked.sha256,metadata.sha256);assert.deepEqual(await readFile(repacked.tarball),await readFile(metadata.tarball))
  assert.deepEqual(await verifyRuntime(repacked.runtimeDirectory),manifest)
})
test('the actual packed CLI reports its version without installing dependencies',()=>{
  const result=spawnSync(process.execPath,[join(metadata.packageDirectory,'intentpod.mjs'),'--version'],{encoding:'utf8',cwd:tmpdir()})
  assert.equal(result.status,0);assert.match(result.stdout,new RegExp(metadata.version.replaceAll('.','\\.')))
})
test('public documentation links resolve and the snapshot includes the full product regression suite',async()=>{
  const source=join(directory,'initial/source',`intentpod-${metadata.version}`)
  assert.deepEqual((await checkDocs(source)).broken,[])
  assert.equal(await readFile(join(source,'README.md'),'utf8'),await readFile(join(repository,'README.md'),'utf8'))
  for(const path of ['README.agents.md','AGENTS.md','VISION.md','docs/README.md','docs/ARCHITECTURE.md','docs/STATUS.md','docs/OPERATIONS.md','services/answering/test/answering-service.test.ts','services/meeting-ingest/test/service.test.ts','packages/huly/test/huly-writer.test.ts'])assert.ok(entries.has(`package/runtime/${path}`),`Missing public source ${path}`)
  for(const item of manifest.files)assert.ok(!/^(?:attendee\/|spikes\/|\.worktrees\/|deploy\/(?:nesterai|attendee)\/|TASK-|SPEC-)|(?:IMPLEMENTATION-GAPS|V3-IMPLEMENTATION|HULY-DOC-MIRROR|scratch-arch)/.test(item.path),`Private legacy source in public artifact: ${item.path}`)
})
test('the public source can run its model gateway checks and every npm command used by its workflows',async()=>{
  const source=join(directory,'initial/source',`intentpod-${metadata.version}`)
  const pkg=JSON.parse(await readFile(join(source,'package.json'),'utf8'))
  for(const workflow of ['ci.yml','publish.yml']){
    const content=await readFile(join(source,'.github/workflows',workflow),'utf8')
    for(const [,name] of content.matchAll(/\bnpm run ([\w:-]+)/g))assert.equal(typeof pkg.scripts[name],'string',`${workflow} calls missing exported script ${name}`)
  }
  const result=spawnSync('npm',['run','test:model-gateway'],{cwd:source,encoding:'utf8',timeout:30000})
  assert.equal(result.status,0,`Public checkout gateway checks failed: ${result.stdout}\n${result.stderr}`)
})
test('the actual npm-installed package materializes its canonical runtime outside the package cache without source overrides',async()=>{
  const prefix=join(directory,'installed-prefix'),configDirectory=join(directory,'installed-config')
  const result=spawnSync('npm',['install','--global','--prefix',prefix,'--offline','--ignore-scripts','--no-audit','--no-fund',metadata.tarball],{encoding:'utf8',env:{...process.env,npm_config_cache:join(directory,'install-cache'),npm_config_userconfig:join(directory,'unused-user-npmrc'),npm_config_globalconfig:join(directory,'unused-global-npmrc')}})
  assert.equal(result.status,0,`Isolated npm install failed: ${result.stderr}`)
  const packageRoot=join(prefix,'lib/node_modules/intentpod'),runtime=join(packageRoot,'runtime')
  const snapshot=async(root,path='')=>{const files=[];for(const name of(await readdir(join(root,path))).sort()){const relative=path?`${path}/${name}`:name,info=await lstat(join(root,relative));assert.equal(info.isSymbolicLink(),false);if(info.isDirectory())files.push(...await snapshot(root,relative));else files.push({path:relative,mode:info.mode&0o777,sha256:sha256(await readFile(join(root,relative)))})}return files}
  const before=await snapshot(runtime)
  const installed=await import(pathToFileURL(join(packageRoot,'runtime-source.mjs')).href)
  const source=await installed.materializeRuntime({packageRoot,configDirectory})
  assert.equal(source,join(await realpath(configDirectory),'source',`${metadata.version}-${metadata.buildId}`))
  assert.notEqual(source,runtime)
  assert.equal(await readFile(join(source,'.gitignore'),'utf8'),entries.get('package/runtime/.gitignore').bytes.toString('utf8'))
  await assert.rejects(readFile(join(source,'.npmignore')),error=>error.code==='ENOENT')
  assert.equal(await installed.resolveRuntimeSource({flags:{},env:{},packageRoot,configDirectory}),source)
  assert.deepEqual(await snapshot(runtime),before)
  assert.equal((await lstat(source)).mode&0o777,0o700)
},{timeout:30000})
test('runtime verification rejects modified source bytes instead of trusting a saved manifest',async()=>{
  const path=join(repacked.runtimeDirectory,'apps/setup/server.mjs'),original=await readFile(path)
  await writeFile(path,Buffer.concat([original,Buffer.from('\n// modified\n')]))
  await assert.rejects(verifyRuntime(repacked.runtimeDirectory),/digest mismatch/)
  await writeFile(path,original);await chmod(path,0o644)
})
