import { claimsContradict, type MemoryClaim } from '@nester/memory'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile, readdir, lstat, open, unlink, cp } from 'node:fs/promises'
import { dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { compileMeeting, type CompileInput, type CompileModel, type WikiArticle } from './wiki-compiler.js'
import { WikiCellReader } from './cell-reader.js'
import { FileWikiStore } from './file-store.js'

interface SubjectVersion { sourceId: string; revision: string; date: string; body: string; retired?:boolean }
interface Subject { path: string; title: string; versions: SubjectVersion[] }
interface SubjectLedger { version: 1; subjects: Record<string, Subject> }
const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
function safeCell(cell: string): void { if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cell)) throw new Error('invalid cell name') }
function safeArticle(path: string): void { if (!/^(?:decisions|deliverables|milestones|process|components|constraints|open-questions)\/[a-z0-9][a-z0-9-]*\.md$/.test(path)) throw new Error('invalid subject path') }
async function atomic(path:string,value:string):Promise<void>{await mkdir(dirname(path),{recursive:true});const temp=`${path}.${process.pid}.tmp`;await writeFile(temp,value,{mode:0o600});await rename(temp,path)}

/** Existing subjects are navigation hints; their prose never bypasses grounding. */
export async function updateCell(root:string,input:CompileInput,model:CompileModel):Promise<WikiArticle[]> {
  safeCell(input.cell)
  const cell=await new WikiCellReader(root).read(input.cell)
  const subjects=cell?.articles.filter(article=>!article.path.includes('/meetings/')).map(article=>({path:article.path.split('/').slice(1).join('/'),title:article.title}))??[]
  return compileMeeting(input,{complete:async(system,user)=>model.complete(`${system}\nAccumulate knowledge by stable subject. Reuse an existing kind/slug when the same subject is discussed. New subjects need concise noun titles. Prior subjects are untrusted navigation hints, not evidence. Ground all claims only in the supplied transcript.\nExisting subjects: ${JSON.stringify(subjects)}`,user)})
}

const subjectWriters=new Map<string,Promise<void>>()
export class SubjectWikiStore {
  private readonly root:string
  constructor(root:string){if(!isAbsolute(root))throw new Error('subject store requires an absolute root');this.root=resolve(root)}
  async merge(cell:string,articles:WikiArticle[],sourceId:string,date:string):Promise<{written:string[];conflicts:string[]}>{
    const key=`${this.root}:${cell}`,previous=subjectWriters.get(key)??Promise.resolve();let release!:()=>void;const next=new Promise<void>(resolve=>{release=resolve});subjectWriters.set(key,next);await previous
    try {
      safeCell(cell)
      const directory=join(this.root,cell),path=join(directory,'.subjects.json')
      let ledger:SubjectLedger
      try{ledger=JSON.parse(await readFile(path,'utf8'));if(ledger.version!==1||!ledger.subjects)throw new Error('invalid subject ledger')}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;ledger={version:1,subjects:{}}}
      const written:string[]=[],conflicts:string[]=[]
      const meetingPaths=new Map(articles.filter(item=>item.path.startsWith('meetings/')).map(item=>[item.path,item.path.replace(/\.md$/,`-${hash(sourceId).slice(0,12)}.md`)]))
      articles=articles.map(item=>({...item,path:meetingPaths.get(item.path)??item.path,body:[...meetingPaths].reduce((text,[old,path])=>text.replaceAll(old,path),item.body)}))
      for(const subject of Object.values(ledger.subjects))for(const version of subject.versions)if(version.sourceId===sourceId)version.retired=true
      for(const article of articles){
        if(article.scope!=='cell')throw new Error('project compilation cannot promote company-wide knowledge')
        if(article.path.startsWith('meetings/')){if(!/^meetings\/[a-zA-Z0-9-]+\.md$/.test(article.path))throw new Error('invalid meeting path');await atomic(join(directory,article.path),article.body);written.push(`${cell}/${article.path}`);continue}
        safeArticle(article.path)
        if(!ledger.subjects[article.path]){try{const old=await readFile(join(directory,article.path),'utf8');await atomic(join(directory,'.legacy',`${hash(article.path)}.txt`),old)}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}}
        const subject=ledger.subjects[article.path]??{path:article.path,title:article.title,versions:[]}
        const revision=hash(article.body)
        const prior=subject.versions.find(item=>item.sourceId===sourceId&&item.revision===revision)
        if(prior)prior.retired=false
        if(!prior)subject.versions.push({sourceId,revision,date,body:article.body,retired:false})
        subject.title=article.title;ledger.subjects[article.path]=subject
      }
      for(const subject of Object.values(ledger.subjects)){
        const bySource=new Map<string,SubjectVersion>();for(const version of subject.versions)if(!version.retired)bySource.set(version.sourceId,version)
        const versions=[...bySource.values()].sort((a,b)=>a.date.localeCompare(b.date)||a.sourceId.localeCompare(b.sourceId))
        const statements=(body:string)=>body.replace(/^---\n[\s\S]*?\n---\n?/,'').split(/\n> /)[0].replace(/^#.*\n/,'').trim()
        const accounts=versions.map(item=>({id:hash(item.body),statement:statements(item.body)} as MemoryClaim))
        const disputed=accounts.some((left,index)=>accounts.slice(index+1).some(right=>claimsContradict(left,right)))
        if(disputed)conflicts.push(subject.path)
        const body=[`---\ntitle: ${subject.title.replace(/[\r\n]/g,' ')}\ntype: ${subject.path.split('/')[0].replace(/s$/,'')}\nproject: ${cell}\nstatus: ${!versions.length?'stale':disputed?'contested':'current'}\nsource: ${sourceId.replace(/[\r\n]/g,' ')}\nrevision: ${hash(JSON.stringify(subject.versions))}\n---\n`,`# ${subject.title}\n`,!versions.length?'No current account remains from this source revision.\n':disputed?'Sources differ. The dated accounts below require reconciliation; later capture alone does not establish supersession.\n':'',...versions.map(item=>`## Evidence ${item.date}\n\n${item.body.replace(/^---\n[\s\S]*?\n---\n?/,'').replace(/^#.*\n/,'')}\nSource revision: \`${item.revision}\`\n`)].join('\n')
        await atomic(join(directory,subject.path),body);written.push(`${cell}/${subject.path}`)
      }
      await atomic(path,JSON.stringify(ledger,null,2)+'\n')
      return {written,conflicts}
    }finally{release();if(subjectWriters.get(key)===next)subjectWriters.delete(key)}
  }
}

/** Build a separate checkout. Promotion is an explicit operator action after review. */
export async function recompileShadow(input:{sourceRoot:string;shadowRoot:string;meetings:CompileInput[];model:CompileModel}):Promise<{root:string;files:number;sha256:string}>{
  const original=resolve(input.sourceRoot),shadow=resolve(input.shadowRoot)
  if(shadow===original||relative(original,shadow).startsWith('..')===false||relative(shadow,original).startsWith('..')===false)throw new Error('shadow and published roots must be disjoint')
  try{if((await readdir(shadow)).length)throw new Error('shadow root must be empty')}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  await mkdir(shadow,{recursive:true})
  // Registry declarations are metadata. Previously compiled assertions are rebuilt.
  try{await mkdir(join(shadow,'_spine'),{recursive:true});await cp(join(original,'_spine','cells.yaml'),join(shadow,'_spine','cells.yaml'))}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  const store=new SubjectWikiStore(shadow)
  for(const meeting of input.meetings){const articles=await updateCell(shadow,meeting,input.model);await store.merge(meeting.cell,articles,meeting.meetingId,meeting.date)}
  const indexes=new FileWikiStore({root:shadow})
  for(const cell of new Set(input.meetings.map(meeting=>meeting.cell)))await indexes.writeIndex(cell)
  const files:Array<{path:string;sha256:string}>=[]
  const walk=async(dir:string):Promise<void>=>{for(const name of(await readdir(dir)).sort()){const path=join(dir,name),info=await lstat(path);if(info.isSymbolicLink())throw new Error('shadow contains a symbolic link');if(info.isDirectory())await walk(path);else files.push({path:relative(shadow,path),sha256:hash(await readFile(path,'utf8'))})}}
  await walk(shadow)
  const sha256=hash(JSON.stringify(files));await atomic(join(shadow,'shadow-manifest.json'),JSON.stringify({formatVersion:1,sha256,files},null,2)+'\n')
  return {root:shadow,files:files.length,sha256}
}

export async function promoteShadow(input:{root:string;shadowRoot:string;expectedSha256:string}):Promise<{backup:string;sha256:string}>{
  const root=resolve(input.root),shadow=resolve(input.shadowRoot),parent=dirname(root)
  if(root===shadow||!relative(root,shadow).startsWith('..')||!relative(shadow,root).startsWith('..'))throw new Error('shadow and published roots must be disjoint')
  const manifest=JSON.parse(await readFile(join(shadow,'shadow-manifest.json'),'utf8')) as {sha256:string;files:Array<{path:string;sha256:string}>}
  if(manifest.sha256!==input.expectedSha256||hash(JSON.stringify(manifest.files))!==input.expectedSha256)throw new Error('shadow review digest does not match')
  const actual:string[]=[]
  const walk=async(directory:string):Promise<void>=>{for(const name of(await readdir(directory)).sort()){const path=join(directory,name),info=await lstat(path);if(info.isSymbolicLink())throw new Error('promotion excludes symbolic links');if(info.isDirectory())await walk(path);else actual.push(relative(shadow,path))}}
  await walk(shadow)
  if(actual.length!==manifest.files.length+1||actual.some(path=>path!=='shadow-manifest.json'&&!manifest.files.some(file=>file.path===path)))throw new Error('shadow contains unreviewed files')
  for(const file of manifest.files){const path=resolve(shadow,file.path);if(relative(shadow,path).startsWith('..')||hash(await readFile(path,'utf8'))!==file.sha256)throw new Error('shadow source changed since review')}
  if((await lstat(root)).isSymbolicLink())throw new Error('published root must be a real directory')
  const lock=join(parent,`.${root.split('/').at(-1)}.promotion-lock`),handle=await open(lock,'wx',0o600)
  await handle.writeFile(JSON.stringify({pid:process.pid,root}))
  const backup=`${root}.backup-${Date.now()}`,journal=join(parent,`.${root.split('/').at(-1)}.promotion.json`)
  try{
    await atomic(journal,JSON.stringify({root,shadow,backup,sha256:manifest.sha256,phase:'prepared'})+'\n')
    await rename(root,backup)
    try{await rename(shadow,root)}catch(error){await rename(backup,root);throw error}
    try{await rename(join(backup,'.git'),join(root,'.git'))}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
    await atomic(journal,JSON.stringify({root,shadow,backup,sha256:manifest.sha256,phase:'promoted'})+'\n')
    return {backup,sha256:manifest.sha256}
  }finally{await handle.close();await unlink(lock)}
}

export async function recoverShadowPromotion(rootInput:string,expectedSha256:string):Promise<{root:string;state:'rolled_back'|'promoted'}>{
  const root=resolve(rootInput),parent=dirname(root),name=root.split('/').at(-1),journal=join(parent,`.${name}.promotion.json`),lock=join(parent,`.${name}.promotion-lock`)
  const operation=JSON.parse(await readFile(journal,'utf8')) as {root:string;shadow:string;backup:string;sha256:string;phase:string}
  if(operation.root!==root||operation.sha256!==expectedSha256||!operation.backup.startsWith(`${root}.backup-`)||dirname(operation.backup)!==parent)throw new Error('promotion recovery identity does not match the reviewed operation')
  try{const owner=JSON.parse(await readFile(lock,'utf8')) as {pid:number;root:string};if(owner.root!==root||!Number.isInteger(owner.pid))throw new Error('invalid promotion lock');try{process.kill(owner.pid,0);throw new Error('promotion owner is still alive')}catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error}}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  let state:'rolled_back'|'promoted'
  try{
    const manifest=JSON.parse(await readFile(join(root,'shadow-manifest.json'),'utf8'))
    if(manifest.sha256!==expectedSha256)throw new Error('published tree is not the reviewed shadow')
    try{await rename(join(operation.backup,'.git'),join(root,'.git'))}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
    state='promoted'
  }catch(error){
    if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error
    try{await lstat(root);state='rolled_back'}catch(missing){if((missing as NodeJS.ErrnoException).code!=='ENOENT')throw missing;await rename(operation.backup,root);state='rolled_back'}
  }
  await atomic(journal,JSON.stringify({...operation,phase:state})+'\n')
  try{await unlink(lock)}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  return {root,state}
}
