import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,rm,stat} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {createServer} from 'node:http'
import {startSetupServer} from '../server.mjs'
import {createSetupState,renderSetupHtml} from '../public/app.js'
import {registerProject} from '../public/mcp.js'
import {validateProjectInput} from '../lib/deploy.mjs'
import {projectSourcePayload} from '../public/project-source.js'
test('a name is sufficient for new local files; switching source modes excludes inactive inputs',async()=>{
 const model=createSetupState();Object.assign(model.projectDraft,{name:'Studio',id:'studio'})
 const created=await registerProject(model,{operation:async()=>{},request:async()=>({projects:[{id:'studio'}]})});assert.equal(created.draft.sourceMode,'new');assert.equal(created.draft.repository,undefined);assert.equal(validateProjectInput(created.draft).sourceMode,'new')
 assert.deepEqual(projectSourcePayload({sourceExplicit:true,sourceMode:'new',repository:'stale.git',folder:'/stale'}),{sourceMode:'new'})
 assert.deepEqual(projectSourcePayload({sourceExplicit:true,sourceMode:'folder',repository:'stale.git',folder:'/project'}),{sourceMode:'folder',folder:'/project'})
 assert.throws(()=>projectSourcePayload({sourceExplicit:true,sourceMode:'git',repository:''}),/Enter the Git repository/)
 assert.throws(()=>validateProjectInput({...created.draft,sourceMode:'folder',folder:'relative'}),/absolute folder/)
 model.step=3;model.ui.page='new-project';model.live={available:true};model.checks.models={status:'connected'};model.serviceStatus={services:['hermes','hermes-bridge'].map(id=>({id,running:true}))};const html=renderSetupHtml(model);assert.match(html,/Start a new project/);assert.doesNotMatch(html,/id="project-repository"/);assert.match(html,/GitHub is optional/)
})
test('authenticated HTTP and real CLI prepare new and imported projects without Git URLs, and remote connection never publishes',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-local-http-')),config=join(directory,'config'),folder=join(directory,'existing files'),requests=[];await mkdir(folder);await writeFile(join(folder,'app.txt'),'original')
 let expectedToken
 const upstream=createServer(async(request,response)=>{assert.equal(request.headers.authorization,'Bearer '+expectedToken);let raw='';for await(const chunk of request)raw+=chunk;requests.push(JSON.parse(raw));response.setHeader('content-type','application/json');response.end(raw)})
 await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve))
 const server=await startSetupServer({sourceRoot:resolve(import.meta.dirname,'../../..'),configDirectory:config,port:0});t.after(async()=>{await server.close();upstream.closeAllConnections();await new Promise(resolve=>upstream.close(resolve));await rm(directory,{recursive:true,force:true})})
 await server.store.saveEnvPatch({COORDINATOR_PORT:String(upstream.address().port)});expectedToken=(await server.store.load()).env.COORDINATOR_INTERNAL_TOKEN
 const origin=new URL(server.url).origin,login=await fetch(origin+'/api/setup/session',{method:'POST',headers:{origin,authorization:'Bearer '+new URL(server.url).hash.slice(7)}}),session=await login.json(),cookie=login.headers.get('set-cookie').split(';')[0],api=async(path,body,csrf=true)=>{const response=await fetch(origin+'/api/setup'+path,{method:body===undefined?'GET':'POST',headers:{cookie,origin,'content-type':'application/json',...(csrf?{'x-csrf-token':session.csrfToken}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});return{status:response.status,body:await response.json()}}
 const complete=async result=>{assert.equal(result.status,202);let operation=result.body.operation;for(let i=0;i<200&&!['succeeded','failed','interrupted'].includes(operation.status);i++){await new Promise(resolve=>setTimeout(resolve,25));operation=(await api('/deploy/status')).body.operation}assert.equal(operation.status,'succeeded',operation.message);return operation.result}
 const project={name:'Studio',boardProvider:'pod',communicationProvider:'portal',channelId:'portal:studio'}
 await complete(await api('/project',{...project,id:'studio'}));await complete(await api('/project',{...project,id:'imported',sourceMode:'folder',folder}))
 const registry=JSON.parse(await readFile(join(config,'projects.json'),'utf8'));assert.equal(registry.projects.length,2);assert.equal(requests.length,2)
 for(const p of registry.projects){assert.equal(p.repository.url,p.repository.localPath);assert.equal(p.repository.workspacePath,'/workspaces/'+p.id);assert.deepEqual(p.memberIds,[]);assert.match(p.repository.baseRevision,/^[a-f0-9]{40}$/)}
 assert.equal(await readFile(join(config,'repositories/imported/app.txt'),'utf8'),'original');assert.equal(await readFile(join(folder,'app.txt'),'utf8'),'original')
 assert.equal((await api('/projects/studio/remote',{url:'https://git.example.test/studio.git'},false)).status,403)
 const gitConfig=join(config,'repositories/studio/.git/config')
 const originalOwner=await stat(gitConfig)
 const before=await readFile(join(config,'projects.json'),'utf8'),remote=await complete(await api('/projects/studio/remote',{url:'https://git.example.test/studio.git'}));assert.equal(remote.published,false);assert.equal((await api('/projects/studio/remote')).body.url,'https://git.example.test/studio.git');assert.equal(await readFile(join(config,'projects.json'),'utf8'),before)
 const ownerAfterUpdate=await stat(gitConfig)
 assert.deepEqual([ownerAfterUpdate.uid,ownerAfterUpdate.gid],[originalOwner.uid,originalOwner.gid])
 const state=(await api('/state')).body;assert.equal(state.projects[0].repository.localPath,registry.projects[0].repository.localPath);assert.equal(state.installation.workspaceDirectory,join(config,'repositories'))
 const failed=await api('/project',{...project,id:'missing',sourceMode:'folder',folder:join(directory,'absent')});let operation=failed.body.operation;for(let i=0;i<200&&!['succeeded','failed'].includes(operation.status);i++){await new Promise(resolve=>setTimeout(resolve,25));operation=(await api('/deploy/status')).body.operation}assert.equal(operation.errorCode,'folder_unavailable');assert.match(operation.message,/folder is unavailable/)
})
