import { createServer } from 'node:http'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it,vi } from 'vitest'
import type { ProjectBinding } from '@nester/delivery'
import { createRuntimeAdapters } from '../src/runtime-wiring.js'

describe('production adapter wiring',()=>{
  it('delivers a project to its reused private chat only through the current linked member and matching bot',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'pod-private-route-')),calls:any[]=[];let linked=true
    const project={id:'studio',board:{provider:'pod',workspaceId:'intentpod',projectId:'studio'},memberIds:['member:owner@example.test'],communication:{provider:'telegram',channelId:'telegram:studio',telegramChat:{botId:'12345',chatId:'101'}}} as ProjectBinding
    const env={TELEGRAM_BOT_TOKEN:'12345:'+'a'.repeat(32),TELEGRAM_WEBHOOK_SECRET:'s'.repeat(40),NATIVE_CHANNEL_JOURNAL_DIRECTORY:directory}
    const transport=vi.spyOn(globalThis,'fetch').mockImplementation(async(_url,init)=>{calls.push(JSON.parse(String(init?.body)));return Response.json({ok:true,result:{message_id:7,chat:{id:101}}})})
    try{
      const adapters=await createRuntimeAdapters(env,undefined,{project:async()=>project,telegramRecipient:async()=>linked?'owner@example.test':undefined}),message={id:'private-update',projectId:'studio',channelId:'telegram:studio',kind:'progress' as const,text:'Synthetic project update',featureId:'feature',scopeHash:'scope'}
      await adapters.communication.send(message);expect(calls[0].chat_id).toBe('101')
      linked=false;await expect(adapters.communication.send({...message,id:'revoked'})).rejects.toMatchObject({code:'project_chat_unlinked'});expect(calls).toHaveLength(1)
      linked=true;project.memberIds=[];await expect(adapters.communication.send({...message,id:'removed-member'})).rejects.toMatchObject({code:'project_access_denied'});expect(calls).toHaveLength(1)
      project.communication.telegramChat!.botId='99999';await expect(adapters.communication.send({...message,id:'changed-bot'})).rejects.toMatchObject({code:'channel_scope_mismatch'});expect(calls).toHaveLength(1)
    }finally{transport.mockRestore();await rm(directory,{recursive:true,force:true})}
  })
  it('checks invited member email actors against current membership and rejects them unless explicitly enabled',async()=>{
    let allowed=true;const emails:string[]=[]
    const server=createServer(async(request,response)=>{
      let raw='';for await(const part of request)raw+=part
      const body=JSON.parse(raw);emails.push(body.email)
      response.setHeader('content-type','application/json');response.end(JSON.stringify({found:allowed,projectIds:allowed?['native-project']:[]}))
    })
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    const url=`http://127.0.0.1:${(server.address() as {port:number}).port}`
    const env={HULY_MCP_URL:`${url}/mcp`,HULY_MCP_TOKEN:'gate',HULY_TOKEN:'account',HULY_URL:'https://space.example.test',HULY_WORKSPACE:'workspace',HULY_MCP_ALLOW_HTTP:'true',HULY_MCP_JOURNAL_DIRECTORY:await mkdtemp(join(tmpdir(),'member-wiring-')),KNOWLEDGE_AUTHORITY_URL:url,KNOWLEDGE_AUTHORITY_SECRET:'fixture-membership-secret-long',COORDINATOR_MEMBER_ACTORS_ENABLED:'true'}
    const project={id:'logical',board:{provider:'huly',workspaceId:'workspace',projectId:'native-project'}} as ProjectBinding
    try{
      const {board}=await createRuntimeAdapters(env)
      expect(await board.checkAccess({project,actorId:'member:member@example.test',action:'propose'})).toBe(true)
      allowed=false
      expect(await board.checkAccess({project,actorId:'member:member@example.test',action:'propose'})).toBe(false)
      expect(await board.checkAccess({project,actorId:'member:spoof@example.test\nother',action:'propose'})).toBe(false)
      const disabled=await createRuntimeAdapters({...env,COORDINATOR_MEMBER_ACTORS_ENABLED:'false'})
      expect(await disabled.board.checkAccess({project,actorId:'member:member@example.test',action:'propose'})).toBe(false)
      expect(emails).toEqual(['member@example.test','member@example.test'])
    }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
  })
  it('resolves the current native Huly project to its MCP identifier while checking native-ID membership',async()=>{
    const requested:string[]=[]
    const server=createServer(async(request,response)=>{
      let text='';for await(const part of request)text+=part
      const body=JSON.parse(text||'{}')
      response.setHeader('content-type','application/json')
      if(request.url==='/v1/projects'){response.end(JSON.stringify({projects:[{projectId:'native-project',identifier:'PILOT',name:'Pilot'}]}));return}
      if(request.url==='/v1/membership'){response.end(JSON.stringify({found:body.email==='owner@example.test',projectIds:body.email==='owner@example.test'?['native-project']:[]}));return}
      const send=(result:unknown)=>response.end(JSON.stringify({jsonrpc:'2.0',id:body.id,result}))
      if(body.method==='initialize'){send({protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'pinned-huly',version:'0.55.0'}});return}
      if(body.method==='notifications/initialized'){response.statusCode=202;response.end();return}
      if(body.method==='tools/list'){send({tools:[{name:'get_issue',inputSchema:{type:'object',properties:{project:{type:'string'},identifier:{type:'string'}},required:['project','identifier'],additionalProperties:false}}]});return}
      requested.push(body.params.arguments.project)
      send({structuredContent:{result:{issueId:'native-issue',identifier:'PILOT-1',project:'PILOT',title:'Proposal',status:'Backlog',modifiedOn:1}}})
    })
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    const port=(server.address() as {port:number}).port,url=`http://127.0.0.1:${port}`
    try{
      const {board}=await createRuntimeAdapters({HULY_MCP_URL:`${url}/mcp`,HULY_MCP_TOKEN:'gate',HULY_TOKEN:'account',HULY_URL:'https://space.example.test',HULY_WORKSPACE:'workspace',HULY_MCP_ALLOW_HTTP:'true',HULY_MCP_JOURNAL_DIRECTORY:await mkdtemp(join(tmpdir(),'wiring-')),KNOWLEDGE_AUTHORITY_URL:url,KNOWLEDGE_AUTHORITY_SECRET:'authority-secret-long-enough',COORDINATOR_ACTOR_EMAILS:JSON.stringify({UOWNER:'owner@example.test',UOTHER:'other@example.test'})})
      const project={id:'logical',board:{provider:'huly',workspaceId:'workspace',projectId:'native-project'}} as ProjectBinding
      expect(await board.checkAccess({project,actorId:'UOWNER',action:'approve'})).toBe(true)
      expect(await board.checkAccess({project,actorId:'UOTHER',action:'approve'})).toBe(false)
      expect(await board.getTask({project,taskId:'native-issue'})).toMatchObject({id:'native-issue',projectId:'logical'})
      expect(requested).toEqual(['PILOT'])
    }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
  })
})
