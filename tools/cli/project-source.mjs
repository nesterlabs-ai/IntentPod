import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createHash,randomBytes} from 'node:crypto'
import {mkdir,readFile,writeFile,lstat,realpath,rename,rm,cp,access,open,unlink,readlink} from 'node:fs/promises'
import {join,resolve,relative,isAbsolute,parse,sep,dirname,basename} from 'node:path'
import {homedir} from 'node:os'
const execute=promisify(execFile)
const within=(root,path)=>{const rel=relative(root,path);return !rel||rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel)}
const exists=async path=>{try{await access(path);return true}catch(error){if(error.code==='ENOENT')return false;throw error}}
const owner=directory=>createHash('sha256').update(resolve(directory)).digest('hex')
export class ProjectSourceError extends Error{constructor(code,message){super(message);this.code=code}}
export function sourceMode(input){return input.sourceMode??(input.repository?.trim()?'git':input.folder?.trim()?'folder':'new')}
export function localFolder(value){if(typeof value!=='string'||!value.trim()||value.length>4096||/[\0\r\n]/.test(value))throw new ProjectSourceError('invalid_folder','Choose an existing folder on the Pod machine.');const path=value.trim().startsWith('~/')?join(homedir(),value.trim().slice(2)):value.trim();if(!isAbsolute(path))throw new ProjectSourceError('invalid_folder','Use an absolute folder path on the Pod machine, such as /Users/you/Projects/my-app.');return resolve(path)}
export async function git(args,{allowFailure=false,cwd,uid,gid}={}){
 try{return (await execute('git',['-c','core.hooksPath=/dev/null',...args],{cwd,uid,gid,env:process.env,timeout:300000,maxBuffer:1024*1024})).stdout.trim()}
 catch(error){if(allowFailure)return undefined;throw new ProjectSourceError('project_history_failed','Project history could not be prepared. Check folder permissions or Git repository access.')}
}
async function repositoryGit(path,env,args,options={}){
 if(process.platform==='linux' && process.getuid()===0){
  const cwd=join(path,'.git'),metadata=await lstat(cwd)
  if(metadata.isDirectory() && metadata.uid!==0){
   const uid=Number(env.NESTERAI_UID??10001),gid=Number(env.NESTERAI_GID??10001)
   if(metadata.uid!==uid || metadata.gid!==gid || gid<1)throw new ProjectSourceError('workspace_identity_conflict','The working repository has unexpected ownership.')
   // Git inherits the repository directory before dropping privileges. Its service
   // account can update metadata even when the installation parent is root-only.
   return git(['--git-dir=/proc/self/cwd',...args],{...options,cwd,uid,gid})
  }
 }
 return git(['-C',path,...args],options)
}
const exclusions=['.git','.hg','.svn','.nesterai','.data','node_modules','.venv','__pycache__','.ssh','.aws','.gnupg','.DS_Store']
function excluded(name){return exclusions.includes(name)||/^\.env(?:\.|$)/.test(name)&&!/^\.env\.(?:example|sample|template)$/.test(name)||/\.(?:pem|key|p12|pfx)$/.test(name)}
const defaultIgnores='.env\n.env.*\n!.env.example\n!.env.sample\n!.env.template\nnode_modules/\n.venv/\n__pycache__/\n.DS_Store\n*.pem\n*.key\n*.p12\n*.pfx\n'
async function localMarker(path){try{if(!(await lstat(join(path,'.git'))).isDirectory())throw new ProjectSourceError('workspace_record_invalid','The Git metadata needs inspection before this folder can be reused.');return JSON.parse(await readFile(join(path,'.git','intentpod-workspace.json'),'utf8'))}catch(error){if(error.code==='ENOENT')return;throw new ProjectSourceError('workspace_record_invalid','The existing Pod working folder needs inspection before it can be reused.')}}
/** Imports never edit their source. All writable agent code stays in the existing workspace bind. */
async function prepareSource({directory,env={},id,name,repository,folder,sourceMode:mode,branch,sourceRoot}){
 if(!/^[A-Za-z0-9_-]{1,80}$/.test(id))throw new ProjectSourceError('invalid_project','Choose a safe project reference.')
 const root=resolve(env.NESTERAI_REPOSITORIES_PATH??join(directory,'repositories'));await mkdir(root,{recursive:true,mode:0o700})
 const path=join(root,id),kind=mode??(repository?'git':folder?'folder':'new')
 if(!['new','folder','git'].includes(kind))throw new ProjectSourceError('invalid_project_source','Choose a new project, local files or an existing Git repository.')
 const requestedFolder=kind==='folder'?localFolder(folder):undefined
 let input
 if(kind==='folder'){
  try{
   input=await realpath(requestedFolder)
   if(!(await lstat(input)).isDirectory())throw new ProjectSourceError('folder_unavailable','Choose an existing project folder.')
  }catch(error){
   if(error.code!=='ENOENT')throw error
   const managed=await lstat(path).catch(err=>{if(err.code!=='ENOENT')throw err})
   const marker=managed?.isDirectory()?await localMarker(path):undefined
   if(!marker)throw new ProjectSourceError('folder_unavailable','That local folder is unavailable. Choose an existing folder on the Pod machine.')
   // Older imports recorded only the canonical path (for example /private/var on macOS).
   let parent=requestedFolder,tail=[]
   while(parent!==dirname(parent)){
    tail.unshift(basename(parent));parent=dirname(parent)
    try{input=join(await realpath(parent),...tail);break}catch(err){if(err.code!=='ENOENT')throw err}
   }
   if(marker.requestedFolder===requestedFolder)input=marker.source
  }
  const actualRoot=await realpath(root),actualConfig=await realpath(directory)
  if(input===parse(input).root||input===homedir()||within(input,actualRoot)||within(input,actualConfig)||sourceRoot&&within(input,await realpath(sourceRoot)))throw new ProjectSourceError('folder_scope_too_broad','Choose a dedicated project folder, rather than your home, Pod installation or workspace parent.')
 }
 const identity={version:1,installation:owner(directory),projectId:id,kind,source:kind==='git'?repository:input??''}
 if(await exists(path)){
  if(!(await lstat(path)).isDirectory())throw new ProjectSourceError('workspace_occupied','The project working path is occupied. Existing files were preserved.');
  const marker=await localMarker(path)
  if(marker){if(Object.keys(identity).some(key=>marker[key]!==identity[key]))throw new ProjectSourceError('workspace_identity_conflict','This working folder belongs to a different project source. Existing files were preserved.')}
  else if(kind!=='git'||!await exists(join(path,'.git')))throw new ProjectSourceError('workspace_occupied','The working folder already exists. Choose another project name or import its files into a new project.')
 }else{
  const stage=join(root,'.prepare-'+id+'-'+randomBytes(8).toString('hex'));let created=true
  try{
   if(kind==='git'){if(!repository?.trim())throw new ProjectSourceError('missing_repository','Choose an existing Git repository.');await git(['clone','--no-hardlinks',...(branch?['--branch',branch]:[]),'--',repository,stage]);created=true}
   else{
    await mkdir(stage,{mode:0o700});created=true
    if(input)await cp(input,stage,{recursive:true,dereference:false,verbatimSymlinks:true,filter:async file=>{
     if(file===input)return true
     if(relative(input,file).split(/[\\/]/).some(excluded))return false
     const info=await lstat(file);if(info.isSymbolicLink()){try{return !isAbsolute(await readlink(file))&&within(input,await realpath(file))}catch{return false}}return true
    }})
    if(!await exists(join(stage,'.gitignore')))await writeFile(join(stage,'.gitignore'),defaultIgnores,{flag:'wx'})
    if(kind==='new')await writeFile(join(stage,'README.md'),'# '+(name??id)+'\n\nCreated with IntentPod.\n',{flag:'wx'})
    await git(['init','--initial-branch='+ (branch??'main'),'--',stage])
    await git(['-C',stage,'add','--all','--','.'])
    await git(['-C',stage,'-c','user.name=IntentPod','-c','user.email=intentpod@localhost','commit','--no-gpg-sign','--allow-empty','-m',kind==='new'?'Create local project':'Import local project files'])
   }
   // The record is private Git metadata, not a file in the imported source or public history.
   const initialBranch=await git(['-C',stage,'symbolic-ref','--short','HEAD'],{allowFailure:true});if(!initialBranch)throw new ProjectSourceError('project_branch_required','Choose a named base branch for this repository.');
   const initialRevision=await git(['-C',stage,'rev-parse','--verify','--end-of-options',initialBranch+'^{commit}']);
   await writeFile(join(stage,'.git','intentpod-workspace.json'),JSON.stringify({...identity,requestedFolder,baseBranch:initialBranch,baseRevision:initialRevision})+'\n',{mode:0o600,flag:'wx'})
   if(await exists(path))throw new ProjectSourceError('workspace_occupied','Another operation prepared this project. Retry to read it back.')
   await rename(stage,path);created=false
  }finally{if(created)await rm(stage,{recursive:true,force:true})}
 }
 const marker=await localMarker(path);
 const baseBranch=branch??marker?.baseBranch??await repositoryGit(path,env,['symbolic-ref','--short','HEAD'],{allowFailure:true})
 if(!baseBranch)throw new ProjectSourceError('project_branch_required','Choose a named base branch for this repository.')
 const baseRevision=marker?.baseBranch===baseBranch?marker.baseRevision:await repositoryGit(path,env,['rev-parse','--verify','--end-of-options',baseBranch+'^{commit}'])
 return {url:kind==='git'?repository:path,baseBranch,baseRevision,workspacePath:'/workspaces/'+id,...(kind!=='git'?{localPath:path}:{})}
}
export async function prepareProjectSource(options){
 const {directory,env={},id}=options
 if(!/^[A-Za-z0-9_-]{1,80}$/.test(id))throw new ProjectSourceError('invalid_project','Choose a safe project reference.')
 const root=resolve(env.NESTERAI_REPOSITORIES_PATH??join(directory,'repositories'));await mkdir(root,{recursive:true,mode:0o700})
 const lock=join(root,'.prepare-'+id+'.lock'),nonce=randomBytes(16).toString('hex'),record=JSON.stringify({pid:process.pid,nonce});let file
 try{file=await open(lock,'wx',0o600)}catch(error){
  if(error.code!=='EEXIST')throw error
  const previous=await readFile(lock,'utf8');let alive=true
  try{process.kill(JSON.parse(previous).pid,0)}catch(error){alive=error.code!=='ESRCH'}
  if(alive)throw new ProjectSourceError('workspace_busy','This project folder is being prepared. Wait for that operation, then retry.')
  if(await readFile(lock,'utf8')!==previous)throw new ProjectSourceError('workspace_busy','Another project operation started. Retry shortly.')
  await unlink(lock);try{file=await open(lock,'wx',0o600)}catch{throw new ProjectSourceError('workspace_busy','Another project operation started. Retry shortly.')}
 }
 try{await file.writeFile(record);return await prepareSource(options)}finally{await file.close();if(await readFile(lock,'utf8').catch(()=>null)===record)await unlink(lock)}
}
export async function projectRemote({directory,env={},project,url}){
 const root=resolve(env.NESTERAI_REPOSITORIES_PATH??join(directory,'repositories')),path=join(root,project.id)
 if(!project.repository?.localPath||resolve(project.repository.localPath)!==path)throw new ProjectSourceError('local_project_required','Choose a local Pod project to connect a Git remote.')
 if(!(await lstat(path)).isDirectory())throw new ProjectSourceError('workspace_identity_conflict','The project working folder could not be verified.')
 const marker=await localMarker(path)
 if(!marker||marker.installation!==owner(directory)||marker.projectId!==project.id)throw new ProjectSourceError('workspace_identity_conflict','The project working folder could not be verified.')
 const current=await repositoryGit(path,env,['remote','get-url','origin'],{allowFailure:true})
 if(url!==undefined){
  let valid=false;try{const target=new URL(url);valid=['https:','ssh:'].includes(target.protocol)&&!target.password&&!target.search&&!target.hash&&(target.protocol==='ssh:'||!target.username)}catch{valid=/^git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+$/.test(url??'')}
  if(!valid||typeof url!=='string'||url.length>2000||/[\r\n\0]/.test(url))throw new ProjectSourceError('invalid_git_remote','Use a Git HTTPS or SSH address without embedded credentials.')
  if(current&&current!==url)throw new ProjectSourceError('git_remote_exists','Another Git remote is already connected. Existing settings were preserved; review it in the working folder before replacing it.')
  if(!current)await repositoryGit(path,env,['remote','add','--','origin',url])
 }
 const linked=await repositoryGit(path,env,['remote','get-url','origin'],{allowFailure:true})
 let publicUrl=null;if(linked){try{const target=new URL(linked);if(['https:','ssh:'].includes(target.protocol)&&!target.password&&!target.search&&!target.hash&&(target.protocol==='ssh:'||!target.username))publicUrl=linked}catch{if(/^git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+$/.test(linked))publicUrl=linked}}
 return {projectId:project.id,url:publicUrl,configured:!!linked,published:false,localPath:path}
}
