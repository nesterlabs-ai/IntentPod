import test from 'node:test'
import assert from 'node:assert/strict'
import {coordinatorRequest} from '../lib/coordinator.mjs'

test('Huly endpoint and discovered tenant remain usable in the operator UI while credentials stay write-only',async()=>{
  const origin='https://board.example.test',credential='private-endpoint-credential'
  const result=await coordinatorRequest({COORDINATOR_PORT:'3500',COORDINATOR_INTERNAL_TOKEN:'private-coordinator-token'},'/v1/connections',{headers:{Authorization:`Bearer ${credential}`,'x-huly-url':origin,'x-huly-workspace':'tenant'}},{fetchClient:async()=>Response.json({connection:{endpoint:`${origin}/mcp`},projects:[{id:'PAY',workspaceId:'tenant'}],message:`Unexpected server echo ${credential}`})})
  assert.equal(result.connection.endpoint,`${origin}/mcp`)
  assert.equal(result.projects[0].workspaceId,'tenant')
  assert.equal(JSON.stringify(result).includes(credential),false)
})

test('board verification follows the saved connection revision and saving its settings clears the previous test',async()=>{
 const {createSetupState}=await import('../public/app.js')
 const {saveMcpConnection,testMcpConnection}=await import('../public/mcp.js')
 let model=createSetupState();model.mcpConnections=[{id:'board',revision:'r1'}]
 model=await testMcpConnection(model,'board',async()=>({ready:true,projects:[]}))
 assert.equal(model.connectionTests.board.connectionRevision,'r1')
 model.connectionTests.other={ready:true,connectionRevision:'another-revision'}
 Object.assign(model.connectionDraft,{id:'board',name:'Board',endpoint:'https://board.example.test/mcp'})
 const request=async(path,options)=>path==='/mcp/connections'&&options?.method==='POST'?{}:path.endsWith('/discover')?{tools:[],projects:[]}:{connections:[{id:'board',revision:'r2'}]}
 model=await saveMcpConnection(model,request)
 assert.equal(model.connectionTests.board,undefined)
 assert.equal(model.connectionTests.other.ready,true)
 assert.equal(model.mcpConnections[0].revision,'r2')
})
