import {expect,it} from 'vitest'
import {createSourceConnector,type SourceConnection} from '../src/sources.js'
import {publicSource} from '../src/source-registry.js'
const sha='a'.repeat(40),now='2026-11-17T00:00:00Z'
const config:SourceConnection={id:'repo-docs',projectId:'handbook',actorId:'member:owner@example.test',kind:'github_repository_docs',repository:'team/product',documentPaths:['README.md','docs/setup.md'],audience:'project',retentionDays:30,pollIntervalSeconds:60,token:'fixture-read-only-token'}
const base='https://api.github.com/repos/team/product'
it('reads only selected repository documents at one commit without following download URLs or executing code',async()=>{
 const calls:string[]=[],fetchClient:typeof fetch=async(input,init)=>{
  const url=String(input);calls.push(url);expect(init?.method??'GET').toBe('GET');expect(init?.redirect).toBe('error');expect((init?.headers as any).authorization).toBe('Bearer fixture-read-only-token')
  if(url===base)return Response.json({full_name:'team/product',default_branch:'main'})
  if(url===base+'/commits/main')return Response.json({sha,commit:{committer:{date:now}},author:{login:'author'}})
  if(url===`${base}/contents/docs/setup.md?ref=${sha}`)return new Response('{}',{status:404})
  expect(url).toBe(`${base}/contents/README.md?ref=${sha}`)
  const text='Deployments require approval.'
  return Response.json({type:'file',path:'README.md',encoding:'base64',content:Buffer.from(text).toString('base64'),size:Buffer.byteLength(text),download_url:'https://untrusted.example/run'})
 }
 const connector=createSourceConnector(config,fetchClient,()=>Date.parse(now)),[source]=await connector.poll()
 expect(source).toMatchObject({projectId:'handbook',kind:'document',text:'Deployments require approval.',url:`https://github.com/team/product/blob/${sha}/README.md`})
 expect((await connector.poll())[0].revision).toBe(source.revision)
 expect(calls.some(url=>url.includes('untrusted'))).toBe(false)
 expect(publicSource({config,revision:'r1'})).toMatchObject({documentPaths:['README.md','docs/setup.md']})
 expect(JSON.stringify(publicSource({config,revision:'r1'}))).not.toContain(config.token)
})
it('rejects unbounded selections, traversal, binary paths, directories, oversized files and foreign identities',async()=>{
 for(const documentPaths of [[],['../README.md'],['/README.md'],['src/main.ts'],Array(51).fill('README.md'),['README.md','README.md']])expect(()=>createSourceConnector({...config,documentPaths})).toThrow()
 const connector=(file:any)=>createSourceConnector(config,async input=>String(input)===base?Response.json({full_name:'team/product',default_branch:'main'}):String(input).includes('/commits/')?Response.json({sha,commit:{committer:{date:now}}}):Response.json(file))
 for(const file of [{type:'dir'},{type:'file',path:'foreign.md',encoding:'base64',content:'',size:0},{type:'file',path:'README.md',encoding:'base64',content:'',size:300000}])await expect(connector(file).poll()).rejects.toMatchObject({code:'source_scan_incomplete'})
 await expect(createSourceConnector(config,async()=>Response.json({full_name:'foreign/product'})).poll()).rejects.toMatchObject({code:'source_scope_mismatch'})
})
it('rechecks repository access before treating missing selected files as deletions',async()=>{
 let reads=0
 const connector=createSourceConnector(config,async input=>{
  const url=String(input)
  if(url===base)return ++reads===1?Response.json({full_name:'team/product',default_branch:'main'}):new Response('{}',{status:403})
  if(url.includes('/commits/'))return Response.json({sha,commit:{committer:{date:now}}})
  return new Response('{}',{status:404})
 })
 await expect(connector.poll()).rejects.toMatchObject({code:'source_access_revoked'})
})
