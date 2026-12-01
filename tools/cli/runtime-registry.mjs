import { createHash, randomBytes } from 'node:crypto'
import { chmod, chown, lstat, mkdir, readFile, readdir, rm, rename, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { join, resolve } from 'node:path'

// Each process writes only its own ticket. A crashed writer never owns a permanent lock.
export async function withDirectoryWriter(queue, action) {
  await mkdir(queue, {recursive:true, mode:0o700})
  const writer = process.pid + '-' + randomBytes(12).toString('hex')
  const entry = join(queue, writer)
  await mkdir(entry, {mode:0o700})
  async function contenders() {
    const active = []
    for (const name of await readdir(queue)) {
      if (!/^\d+-[a-f0-9]{24}$/.test(name) || name === writer) continue
      try {
        process.kill(Number(name.split('-')[0]), 0)
        const [number] = await readdir(join(queue, name))
        active.push({name, ticket:Number(number ?? 0)})
      } catch (error) {
        if (error.code === 'ESRCH') await rm(join(queue,name), {recursive:true,force:true})
        else if (error.code !== 'ENOENT') throw error
      }
    }
    return active
  }
  try {
    const ticket = 1 + Math.max(0, ...(await contenders()).map(item => item.ticket))
    await mkdir(join(entry, String(ticket)))
    const deadline = Date.now() + 60000
    while ((await contenders()).some(item => item.ticket < ticket || item.ticket === ticket && item.name < writer)) {
      if (Date.now() > deadline) throw new Error('Another configuration operation is still running. Retry shortly.')
      await delay(15)
    }
    return await action()
  } finally {
    await rm(entry, {recursive:true, force:true})
  }
}

export function publishRuntimeRegistry(directory) {
  return withDirectoryWriter(join(directory, '.registry-writers'), () => publishUnlocked(directory))
}

export function updateProjectRegistry(directory, id, update) {
  return withDirectoryWriter(join(directory, '.registry-writers'), async () => {
    const path = join(directory, 'projects.json')
    const registry = JSON.parse(await readFile(path, 'utf8'))
    const index = registry.projects.findIndex(project => project.id === id)
    const project = await update(registry.projects[index])
    if (project?.id !== id) throw new Error('The saved project has a different identity.')
    if (index === -1) registry.projects.push(project)
    else registry.projects[index] = project
    const temporary = path + '.' + randomBytes(12).toString('hex') + '.tmp'
    await writeFile(temporary, JSON.stringify(registry,null,2) + '\n', {mode:0o600,flag:'wx'})
    await rename(temporary, path)
    await publishUnlocked(directory)
    return project
  })
}

async function publishUnlocked(directory) {
  const registry=JSON.parse(await readFile(join(directory,'projects.json'),'utf8'))
  if (!Array.isArray(registry.projects)) throw new Error('The project registry must contain a projects array')
  for (const project of registry.projects) {
    const repository=project.repository?.url
    if (typeof repository==='string' && /^[a-z][a-z\d+.-]*:\/\//i.test(repository)) {
      const url=new URL(repository)
      if (url.password || url.protocol!=='ssh:'&&url.username || url.search || url.hash) throw new Error('Use Git credential storage rather than credentials embedded in a repository URL')
    }
  }
  const runtimeDirectory=resolve(directory,'runtime')
  await mkdir(runtimeDirectory,{recursive:true,mode:0o755});await chmod(runtimeDirectory,0o755)
  const temporary=join(runtimeDirectory,`.projects-${randomBytes(8).toString('hex')}.tmp`)
  await writeFile(temporary,JSON.stringify(registry,null,2)+'\n',{mode:0o644,flag:'wx'})
  await chmod(temporary,0o644)
  await rename(temporary,join(runtimeDirectory,'projects.json'))
  let envText='';try{envText=await readFile(join(directory,'.env'),'utf8')}catch(error){if(error.code!=='ENOENT')throw error}
  // Members receive a configuration revision, never model or bridge credentials.
  const proofTemporary=join(runtimeDirectory,`.first-use-${randomBytes(8).toString('hex')}.tmp`)
  await writeFile(proofTemporary,JSON.stringify({revision:createHash('sha256').update(envText).digest('hex')})+'\n',{mode:0o644,flag:'wx'})
  await rename(proofTemporary,join(runtimeDirectory,'first-use.json'))
  const match=/^LIVE_MEETING_BINDINGS=(.*)$/m.exec(envText)
  if(match){let value=match[1];if(value.startsWith("'"))value=value.slice(1,-1).replace(/\\'/g,"'");else if(value.startsWith('"'))value=JSON.parse(value);const config=JSON.parse(value);if(!Array.isArray(config.bindings)||!config.identities)throw new Error('Live meeting configuration requires bindings and verified identities');const temporary=join(runtimeDirectory,`.meetings-${randomBytes(8).toString('hex')}.tmp`);await writeFile(temporary,JSON.stringify(config,null,2)+'\n',{mode:0o644,flag:'wx'});await rename(temporary,join(runtimeDirectory,'live-meetings.json'))}
  const modelEnv=Object.fromEntries(envText.split('\n').flatMap(line=>{const m=/^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);if(!m)return [];let v=m[2];if(v.startsWith("'"))v=v.slice(1,-1).replace(/\\'/g,"'");else if(v.startsWith('"'))v=JSON.parse(v);return [[m[1],v]]})),modelDirectory=resolve(directory,'model-auth');await mkdir(modelDirectory,{recursive:true,mode:0o700});if(process.getuid?.()===0){const uid=Number(modelEnv.NESTERAI_UID??10001),gid=Number(modelEnv.NESTERAI_GID??10001);if(!Number.isInteger(uid)||!Number.isInteger(gid)||uid<1||gid<1)throw new Error('Model credential ownership requires a non-root service identity');await chown(modelDirectory,uid,gid)}const modelFile=join(modelDirectory,'models.json'),modelTemporary=modelFile+'.'+randomBytes(8).toString('hex')+'.tmp';await writeFile(modelTemporary,JSON.stringify({shared:modelEnv.NESTERAI_MODELS_SHARED==='true',sharedFrom:modelEnv.NESTERAI_MODELS_SHARED_FROM??'sarah',sarah:{authMode:modelEnv.SARAH_AUTH_MODE??'api_key',model:modelEnv.SARAH_MODEL??''},nesterai:{authMode:modelEnv.COORDINATOR_AUTH_MODE??'api_key',model:modelEnv.COORDINATOR_LLM_MODEL??''}}),{mode:0o600,flag:'wx'});if(process.getuid?.()===0){const owner=await lstat(modelDirectory);await chown(modelTemporary,owner.uid,owner.gid)}await rename(modelTemporary,modelFile)
  const privateChatIds=JSON.parse(modelEnv.TELEGRAM_PRIVATE_CHATS||'[]')
  const assistantName=modelEnv.NESTERAI_ASSISTANT_NAME?.trim()||'NesterAI'
  if(assistantName.length>60||/[\p{C}<>{}]/u.test(assistantName))throw new Error('Invalid assistant display name')
  const assistantTemporary=join(runtimeDirectory,`.assistant-${randomBytes(8).toString('hex')}.tmp`)
  await writeFile(assistantTemporary,JSON.stringify({name:assistantName})+'\n',{mode:0o644,flag:'wx'})
  await rename(assistantTemporary,join(runtimeDirectory,'assistant.json'))
  if(!Array.isArray(privateChatIds)||privateChatIds.length>100||privateChatIds.some(id=>typeof id!=='string'||!/^[1-9][0-9]{0,15}$/.test(id)))throw new Error('Invalid private Telegram chat configuration')
  const chatTemporary=join(runtimeDirectory,`.telegram-chats-${randomBytes(8).toString('hex')}.tmp`)
  const projectIdentities=[]
  for(const route of Object.values(JSON.parse(modelEnv.TELEGRAM_NATIVE_ROUTES||'{}'))){if(!route||typeof route.projectId!=='string'||!route.actors||typeof route.actors!=='object')throw new Error('Invalid Telegram project identity mapping');for(const [chatId,email]of Object.entries(route.actors)){if(!/^[1-9][0-9]{0,15}$/.test(chatId)||typeof email!=='string'||!/^\S+@\S+\.\S+$/.test(email))throw new Error('Invalid Telegram project identity mapping');projectIdentities.push({chatId,actorId:'member:'+email.toLowerCase(),projectIds:[route.projectId]})}}
  await writeFile(chatTemporary,JSON.stringify({botId:(modelEnv.TELEGRAM_BOT_TOKEN||'').split(':')[0],allowedChats:privateChatIds,projectIdentities})+'\n',{mode:0o644,flag:'wx'})
  await rename(chatTemporary,join(runtimeDirectory,'telegram-private-chats.json'))
  return runtimeDirectory
}

export async function prepareRepositoryPermissions(path,env) {
  if (process.getuid?.()!==0) return
  const uid=Number(env.NESTERAI_UID??10001),gid=Number(env.NESTERAI_GID??10001)
  if (!Number.isInteger(uid)||!Number.isInteger(gid)||uid<1||gid<1) throw new Error('Managed repository ownership must use a non-root service identity')
  const visit=async current=>{
    const info=await lstat(current)
    // Repository symlinks can point outside the installation; never follow them for ownership changes.
    if (info.isSymbolicLink() || !info.isDirectory() && info.nlink>1) return
    if (info.isDirectory()) for (const entry of await readdir(current)) await visit(join(current,entry))
    await chown(current,uid,gid)
  }
  await visit(path)
}

export async function publishConsoleAddress(directory,origin){
  const url=new URL(origin)
  if(url.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new Error('Console discovery requires a private loopback origin')
  const runtime=resolve(directory,'runtime');await mkdir(runtime,{recursive:true,mode:0o755})
  const temporary=join(runtime,'.console-'+randomBytes(8).toString('hex')+'.tmp')
  await writeFile(temporary,JSON.stringify({origin:url.origin,configurationUrl:url.origin+'/?view=settings',workspaceUrl:url.origin+'/?view=workspace'})+'\n',{mode:0o644,flag:'wx'})
  await rename(temporary,join(runtime,'console.json'))
}
