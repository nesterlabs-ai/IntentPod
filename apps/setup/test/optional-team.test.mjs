import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {createServer} from 'node:http'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {startSetupServer} from '../server.mjs'
const execute=promisify(execFile)

test('the authenticated project creation HTTP path and real CLI accept no people, and deferred staffing requires CSRF',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-optional-team-')),repository=join(directory,'repository'),config=join(directory,'config'),requests=[]
 let expectedToken
 const upstream=createServer(async(request,response)=>{assert.equal(request.headers.authorization,'Bearer '+expectedToken);let raw='';for await(const chunk of request)raw+=chunk;const body=JSON.parse(raw);requests.push({path:request.url,body});response.setHeader('content-type','application/json');response.end(JSON.stringify(request.url.endsWith('/setup-team')?{...requests[0].body,memberIds:body.memberIds,policyRevision:'setup-reviewed'}:body))})
 await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve))
 const server=await startSetupServer({sourceRoot:resolve(import.meta.dirname,'../../..'),configDirectory:config,port:0})
 t.after(async()=>{await server.close();upstream.closeAllConnections();await new Promise(resolve=>upstream.close(resolve));await rm(directory,{recursive:true,force:true})})
 await mkdir(repository);await execute('git',['init','--initial-branch=main',repository]);await writeFile(join(repository,'README.md'),'Synthetic project\n');await execute('git',['-C',repository,'add','.']);await execute('git',['-C',repository,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','Initial fixture'])
 await server.store.saveEnvPatch({COORDINATOR_PORT:String(upstream.address().port)});expectedToken=(await server.store.load()).env.COORDINATOR_INTERNAL_TOKEN
 const origin=new URL(server.url).origin,login=await fetch(origin+'/api/setup/session',{method:'POST',headers:{origin,authorization:'Bearer '+new URL(server.url).hash.slice(7)}}),session=await login.json(),cookie=login.headers.get('set-cookie').split(';')[0],api=async(path,body,csrf=true)=>{const response=await fetch(origin+'/api/setup'+path,{method:body===undefined?'GET':'POST',headers:{cookie,origin,'content-type':'application/json',...(csrf?{'x-csrf-token':session.csrfToken}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});return {response,body:await response.json()}}
 const result=await api('/project',{id:'studio',name:'Studio',boardProvider:'pod',repository,communicationProvider:'portal',channelId:'portal:studio'})
 assert.equal(result.response.status,202)
 let operation=result.body.operation
 for(let i=0;i<200&&!['succeeded','failed','interrupted'].includes(operation.status);i++){await new Promise(resolve=>setTimeout(resolve,25));operation=(await api('/deploy/status')).body.operation}
 assert.equal(operation.status,'succeeded',operation.message)
 const project=JSON.parse(await readFile(join(config,'projects.json'),'utf8')).projects[0];for(const role of ['memberIds','approverIds','reviewerIds','releaseApproverIds'])assert.deepEqual(project[role],[])
 const body={eventId:'initial-members',expectedPolicyRevision:'1',memberIds:['member:owner@example.test'],approverIds:[],reviewerIds:[],releaseApproverIds:[]}
 assert.equal((await api('/projects/studio/setup-team',body,false)).response.status,403);assert.equal(requests.length,1)
 assert.equal((await api('/projects/studio/setup-team',body)).response.status,200);assert.equal(requests.length,2)
 const saved=JSON.parse(await readFile(join(config,'projects.json'),'utf8')).projects[0];assert.deepEqual(saved.memberIds,body.memberIds);assert.equal(saved.policyRevision,'setup-reviewed')
})
