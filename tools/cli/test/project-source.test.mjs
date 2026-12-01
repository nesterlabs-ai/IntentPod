import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {prepareProjectSource,projectRemote,git} from '../project-source.mjs'
async function fixture(t){const root=await mkdtemp(join(tmpdir(),'pod-local-project-')),directory=join(root,'config');await mkdir(directory);t.after(()=>rm(root,{recursive:true,force:true}));return{root,directory,id:'studio',name:'Studio'}}
test('new projects need no remote and retain their initial baseline across retries and later commits',async t=>{
 const options=await fixture(t),repository=await prepareProjectSource(options)
 assert.equal(repository.url,repository.localPath);assert.equal(repository.workspacePath,'/workspaces/studio');assert.equal(repository.baseBranch,'main');assert.match(repository.baseRevision,/^[a-f0-9]{40}$/)
 await writeFile(join(repository.localPath,'added.txt'),'later work');await git(['-C',repository.localPath,'add','.']);await git(['-C',repository.localPath,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','Later work'])
 assert.deepEqual(await prepareProjectSource(options),repository)
 const linked=await projectRemote({...options,project:{id:options.id,repository},url:'https://git.example.test/studio.git'});assert.equal(linked.published,false);assert.equal((await projectRemote({...options,project:{id:options.id,repository}})).url,linked.url)
 assert.deepEqual(await projectRemote({...options,project:{id:options.id,repository},url:linked.url}),linked)
 await assert.rejects(projectRemote({...options,project:{id:options.id,repository},url:'https://other.example.test/other.git'}),{code:'git_remote_exists'})
 await assert.rejects(projectRemote({...options,project:{id:options.id,repository},url:'https://user:secret@git.example.test/a.git'}),{code:'invalid_git_remote'})
})
test('local imports preserve originals, exclude common credentials and external links, and use the configured workspace root',async t=>{
 const options=await fixture(t),folder=join(options.root,'files with spaces $(literal)'),external=join(options.root,'external.txt'),managed=join(options.root,'managed');await mkdir(folder);await writeFile(join(folder,'app.js'),'original');await writeFile(join(folder,'.env'),'SECRET=fixture');await writeFile(join(folder,'.env.example'),'SECRET=example');await writeFile(external,'outside');await symlink(external,join(folder,'outside-link'));await symlink('app.js',join(folder,'inside-link'));await mkdir(join(folder,'node_modules'));await writeFile(join(folder,'node_modules','generated'),'ignored')
 const input={...options,env:{NESTERAI_REPOSITORIES_PATH:managed},sourceMode:'folder',folder},repository=await prepareProjectSource(input)
 assert.equal(repository.localPath,join(managed,'studio'));assert.equal(await readFile(join(repository.localPath,'app.js'),'utf8'),'original');assert.equal(await readFile(join(repository.localPath,'inside-link'),'utf8'),'original');assert.equal(await readFile(join(repository.localPath,'.env.example'),'utf8'),'SECRET=example')
 for(const file of ['.env','node_modules','outside-link'])await assert.rejects(readFile(join(repository.localPath,file)),{code:'ENOENT'})
 await writeFile(join(repository.localPath,'app.js'),'changed');assert.equal(await readFile(join(folder,'app.js'),'utf8'),'original');assert.deepEqual(await prepareProjectSource(input),repository)
 await assert.rejects(prepareProjectSource({...input,sourceMode:'new'}),{code:'workspace_identity_conflict'})
 assert.deepEqual((await readdir(managed)).sort(),['studio'])
})
test('unsafe imports, occupied folders and concurrent operations preserve existing files',async t=>{
 const options=await fixture(t)
 await assert.rejects(prepareProjectSource({...options,sourceMode:'folder',folder:options.root}),{code:'folder_scope_too_broad'})
 await assert.rejects(prepareProjectSource({...options,sourceMode:'folder',folder:join(options.root,'absent')}),{code:'folder_unavailable'})
 const path=join(options.directory,'repositories','studio');await mkdir(path);await writeFile(join(path,'keep'),'untouched')
 await assert.rejects(prepareProjectSource(options),{code:'workspace_occupied'});assert.equal(await readFile(join(path,'keep'),'utf8'),'untouched')
 await writeFile(join(options.directory,'repositories','.prepare-other.lock'),JSON.stringify({pid:process.pid,nonce:'fixture'}));await assert.rejects(prepareProjectSource({...options,id:'other'}),{code:'workspace_busy'})
})
test('connecting Git preserves existing history and failed clones leave no partial workspace',async t=>{
 const options=await fixture(t),source=await prepareProjectSource({...options,id:'original'}),repository=await prepareProjectSource({...options,sourceMode:'git',repository:source.localPath})
 assert.equal(repository.baseRevision,source.baseRevision);assert.equal(repository.localPath,undefined);assert.equal(repository.url,source.localPath)
 await assert.rejects(prepareProjectSource({...options,id:'broken',sourceMode:'git',repository:join(options.root,'absent')}),{code:'project_history_failed'})
 assert.deepEqual((await readdir(join(options.directory,'repositories'))).sort(),['original','studio'])
})
test('retrying an import after the original was moved reuses only its own working copy',async t=>{
 const options=await fixture(t),folder=join(options.root,'import')
 await mkdir(folder)
 await writeFile(join(folder,'note.txt'),'saved')
 const input={...options,sourceMode:'folder',folder},saved=await prepareProjectSource(input)
 await rm(folder,{recursive:true})
 assert.deepEqual(await prepareProjectSource(input),saved)
 assert.equal(await readFile(join(saved.localPath,'note.txt'),'utf8'),'saved')
 await assert.rejects(prepareProjectSource({...input,folder:folder+'-other'}),{code:'workspace_identity_conflict'})
})
test('cloning a chosen branch checks out its own files and pins its revision',async t=>{
 const options=await fixture(t),original=await prepareProjectSource({...options,id:'original'})
 const path=original.localPath
 await git(['-C',path,'checkout','-b','release'])
 await writeFile(join(path,'release.txt'),'release')
 await git(['-C',path,'add','.'])
 await git(['-C',path,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','Release'])
 const revision=await git(['-C',path,'rev-parse','HEAD'])
 await git(['-C',path,'checkout','main'])
 const selected=await prepareProjectSource({...options,sourceMode:'git',repository:path,branch:'release'})
 assert.equal(selected.baseRevision,revision)
 assert.equal(await git(['-C',join(options.directory,'repositories',options.id),'symbolic-ref','--short','HEAD']),'release')
})
