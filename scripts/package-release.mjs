import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, readFile, writeFile, utimes } from 'node:fs/promises'
import { join, resolve, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'

const source=resolve('.'), version=JSON.parse(await readFile(join(source,'package.json'),'utf8')).version
const output=resolve(process.argv[2] ?? '.data/releases'), stage=join(output,`intentpod-${version}`)
await mkdir(stage,{recursive:true})
if((await readdir(stage)).length)throw new Error(`Release staging directory must be empty: ${stage}`)
const selected=[]
const excluded=new Set(['node_modules','dist','.git','.data','.nesterai','__pycache__','.DS_Store','.npmrc','.gitignore','.npmignore','.venv','venv','.pytest_cache','.cache'])
async function copy(path){
  const input=join(source,path), info=await lstat(input)
  if(info.isSymbolicLink())throw new Error(`Release excludes symbolic links: ${path}`)
  if(info.isDirectory()){
    for(const entry of (await readdir(input)).sort()){
      if(excluded.has(entry)||entry.endsWith('.tsbuildinfo')||entry.startsWith('.env')&&!entry.endsWith('.example'))continue
      await copy(join(path,entry))
    }
    return
  }
  const content=await readFile(input)
  const text=content.toString('utf8')
  const secretPatterns=[/-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/,/\bAKIA[A-Z0-9]{16}\b/,/\bxox[baprs]-[A-Za-z0-9-]{32,}\b/,/\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}\b/]
  if(secretPatterns.some(pattern=>pattern.test(text)))throw new Error(`Possible credential in release source: ${path}; inspect locally`)
  const destination=join(stage,path);await mkdir(resolve(destination,'..'),{recursive:true})
  const mode=info.mode&0o111?0o755:0o644
  await writeFile(destination,content,{mode});await chmod(destination,mode);await utimes(destination,0,0)
  selected.push({path:path.replaceAll('\\','/'),sha256:createHash('sha256').update(content).digest('hex'),bytes:content.length,mode})
}
for(const file of ['.gitignore','.env.example','package-lock.json','tsconfig.base.json','vitest.workspace.ts','.dockerignore','README.md','README.agents.md','VISION.md','AGENTS.md','LICENSE','THIRD_PARTY_NOTICES.md','CONTRIBUTING.md','SECURITY.md','install.sh'])await copy(file)
for(const path of ['packages','services','apps','integrations','deploy/self-hosted','deploy/providers','tools','licenses','evaluation','scripts','.github/workflows/ci.yml','.github/workflows/publish.yml'])await copy(path)
for(const name of ['README','ARCHITECTURE','STATUS','SELF-HOSTING','OPERATIONS','PROJECT-MANAGEMENT-CONNECTIONS','MEMBER-ONBOARDING','TESTING','DISTRIBUTION','DEPENDENCY-REVIEW'])await copy(`docs/${name}.md`)
const pkg=JSON.parse(await readFile(join(source,'package.json'),'utf8'))
async function generated(path,content){await writeFile(join(stage,path),content,{mode:0o644});await chmod(join(stage,path),0o644);await utimes(join(stage,path),0,0);selected.push({path,sha256:createHash('sha256').update(content).digest('hex'),bytes:Buffer.byteLength(content),mode:0o644})}
await generated('package.json',JSON.stringify(pkg,null,2)+'\n')
for(const file of selected.filter(file=>file.path.endsWith('/Dockerfile')||file.path.includes('/Dockerfile.'))){
  const content=await readFile(join(stage,file.path),'utf8')
  for(const match of content.matchAll(/^COPY\s+(.+)$/gm)){
    if(/--from(?:=|\s)/.test(match[1]))continue
    const inputs=match[1].trim().split(/\s+/).filter(token=>!token.startsWith('--')).slice(0,-1)
    for(const input of inputs){
      const path=input.replace(/^\.\//,'')
      if(!selected.some(file=>file.path===path||file.path.startsWith(path+'/')))throw new Error(`Release is missing Docker build input ${input} required by ${file.path}`)
    }
  }
}
selected.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)
let priorRevision
try{const prior=JSON.parse(await readFile(join(source,'release-manifest.json'),'utf8'));if(prior.version===version&&/^[a-f0-9]{64}$/.test(prior.buildId)&&createHash('sha256').update(JSON.stringify(prior.files)).digest('hex')===prior.buildId)priorRevision=prior.sourceRevision}catch{}
const revision=priorRevision!==undefined?priorRevision:(spawnSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).stdout?.trim()||null)
const manifest={formatVersion:1,version,sourceRevision:revision,sourceSnapshot:'working-tree bytes identified by hashes; no Git history included',buildId:createHash('sha256').update(JSON.stringify(selected)).digest('hex'),files:selected}
await generated('release-manifest.json',JSON.stringify(manifest,null,2)+'\n')

function octal(value,length){return value.toString(8).padStart(length-1,'0')+'\0'}
function tarHeader(path,size,mode){
  const header=Buffer.alloc(512), parts=path.split('/');let name=path,prefix=''
  if(Buffer.byteLength(name)>100){name=parts.pop();prefix=parts.join('/');if(Buffer.byteLength(name)>100||Buffer.byteLength(prefix)>155)throw new Error('Release path exceeds ustar bounds')}
  header.write(name,0,100);header.write(octal(mode,8),100,8);header.write(octal(0,8),108,8);header.write(octal(0,8),116,8);header.write(octal(size,12),124,12);header.write(octal(0,12),136,12);header.fill(32,148,156);header.write('0',156);header.write('ustar\0',257,6);header.write('00',263,2);header.write(prefix,345,155)
  const checksum=header.reduce((sum,byte)=>sum+byte,0);header.write(checksum.toString(8).padStart(6,'0')+'\0 ',148,8);return header
}
const blocks=[]
for(const entry of [...selected].sort((a,b)=>a.path.localeCompare(b.path))){const content=await readFile(join(stage,entry.path));blocks.push(tarHeader(`intentpod-${version}/${entry.path}`,content.length,entry.mode),content,Buffer.alloc((512-content.length%512)%512))}
blocks.push(Buffer.alloc(1024))
const archive=join(output,`intentpod-${version}.tar.gz`), bytes=gzipSync(Buffer.concat(blocks),{level:9})
await writeFile(archive,bytes)
await writeFile(`${archive}.sha256`,`${createHash('sha256').update(bytes).digest('hex')}  intentpod-${version}.tar.gz\n`)
console.log(JSON.stringify({archive:relative(source,archive),manifest:relative(source,join(stage,'release-manifest.json')),buildId:manifest.buildId,files:selected.length,bytes:bytes.length,excluded:['private environment and operational data','Git history','Attendee source']},null,2))
