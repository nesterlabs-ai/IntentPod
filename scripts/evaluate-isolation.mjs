import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,mkdir,readFile,readdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {randomBytes} from 'node:crypto'
const execute=promisify(execFile),source=resolve(import.meta.dirname,'..'),directory=await mkdtemp(join(tmpdir(),'nesterai-isolation-')),network='nesterai-isolation-fixture-'+randomBytes(8).toString('hex'),controller=network+'-controller',image=process.env.NESTERAI_EXECUTION_IMAGE??'nesterai-isolated-worker:local'
const outputIndex=process.argv.indexOf('--output'),output=resolve(outputIndex===-1?join(source,'.data/evidence/isolation.json'):process.argv[outputIndex+1]??'')
if(outputIndex!==-1&&(!process.argv[outputIndex+1]||process.argv[outputIndex+1].startsWith('--')))throw new Error('--output requires a JSON report path')
const docker=(args,timeout=120000)=>execute('docker',args,{cwd:source,timeout,maxBuffer:2*1024*1024})
await mkdir(join(directory,'workspaces'));await mkdir(join(directory,'runtime'));let networkCreated=false
try{
 if(process.argv.includes('--build'))await docker(['build','-f','deploy/self-hosted/Dockerfile.hermes','-t',image,'.'],1200000)
 await docker(['image','inspect',image]);await docker(['network','create','--internal',network]);networkCreated=true
 const result=await docker(['run','--rm','--user','0','--name',controller,'--network',network,'--entrypoint','python3','--mount','type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock','--mount',`type=bind,source=${join(directory,'workspaces')},target=/workspaces`,'--mount',`type=bind,source=${join(directory,'runtime')},target=/etc/nesterai`,'--mount',`type=bind,source=${source},target=/source,readonly`,'-e',`NESTERAI_EXECUTION_IMAGE=${image}`,'-e',`NESTERAI_CONTROL_NETWORK=${network}`,image,'/source/scripts/fixtures/isolation-check.py'])
 const report=JSON.parse(result.stdout);assert.equal(report.passed,true);await mkdir(resolve(output,'..'),{recursive:true});await writeFile(output,JSON.stringify({...report,kind:'real-docker-pinned-hermes-isolation',liveAcceptance:false,finishedAt:new Date().toISOString()},null,2)+'\n');console.log(JSON.stringify(report))
}finally{
 await docker(['rm','--force',controller]).catch(()=>{})
 // Only names retained in this fixture's private journals are eligible for cleanup.
 for(const run of await readdir(join(directory,'workspaces')).catch(()=>[]))for(const file of await readdir(join(directory,'workspaces',run,'supervisor')).catch(()=>[])){
  if(!file.endsWith('.json'))continue
  const record=JSON.parse(await readFile(join(directory,'workspaces',run,'supervisor',file),'utf8'))
  for(const name of [record.worker,record.broker,record.kind==='runner'?record.name:null])if(typeof name==='string'&&/^nesterai-(run|egress|check|eval)-[a-f0-9]{32}$/.test(name))await docker(['rm','--force',name]).catch(()=>{})
  if(typeof record.network==='string'&&/^nesterai-net-[a-f0-9]{32}$/.test(record.network))await docker(['network','rm',record.network]).catch(()=>{})
 }
 if(networkCreated)await docker(['network','rm',network]).catch(()=>{})
 // Containers can create root-owned files on Linux; use a fixture-only helper mount.
 await docker(['run','--rm','--user','0','--network','none','--entrypoint','python3','--mount',`type=bind,source=${directory},target=/fixture`,image,'-c',"import shutil;from pathlib import Path;[shutil.rmtree(p) if p.is_dir() and not p.is_symlink() else p.unlink() for p in Path('/fixture').iterdir()]"]).catch(()=>{})
 await rm(directory,{recursive:true,force:true})
}
