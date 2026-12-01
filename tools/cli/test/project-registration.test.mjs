import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'

test('overlapping CLI registrations keep both projects in private and runtime configuration',async t=>{
  const root=fileURLToPath(new URL('../../../',import.meta.url))
  const config=await mkdtemp(join(tmpdir(),'pod-registrations-'))
  t.after(()=>rm(config,{recursive:true,force:true}))
  const registered=new Map(),waiting=[]
  const server=http.createServer(async(req,res)=>{
    let raw=''
    for await(const part of req)raw+=part
    const project=JSON.parse(raw)
    registered.set(project.id,project)
    waiting.push(()=>{res.writeHead(200,{'content-type':'application/json'});res.end(raw)})
    if(waiting.length===2)for(const reply of waiting)reply()
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  await writeFile(join(config,'.env'),'COORDINATOR_PORT='+server.address().port+'\nCOORDINATOR_INTERNAL_TOKEN=disposable-test-token\n')
  await writeFile(join(config,'projects.json'),'{"projects":[]}')
  const link=(id,...extra)=>promisify(execFile)(process.execPath,[join(root,'tools/cli/nesterai.mjs'),'project','link','--source',root,'--config',config,'--board-provider','pod','--id',id,'--channel','portal:'+id,...extra],{timeout:20000})
  await Promise.all([link('alpha'),link('beta','--approval-mode','scope')])
  assert.equal(registered.get('alpha').approvalMode,'four_gates')
  assert.equal(registered.get('beta').approvalMode,'scope')
  for(const path of ['projects.json','runtime/projects.json']){
    const saved=JSON.parse(await readFile(join(config,path),'utf8'))
    assert.deepEqual(saved.projects.sort((a,b)=>a.id.localeCompare(b.id)),[registered.get('alpha'),registered.get('beta')])
  }
})
