import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemberClients } from '../clients.mjs'

const project={id:'payments',name:'Payments',board:{provider:'mcp',connectionId:'jira',workspaceId:'acme',projectId:'PAY'},approverIds:['member:member@example.test']}
const member={email:'member@example.test',projectIds:['payments']}
const env={COORDINATOR_INTERNAL_URL:'http://coordinator.internal',COORDINATOR_INTERNAL_TOKEN:'private-coordinator-token-0123456789'}

test('an invited member uses an MCP project without Space configuration and loses access immediately on revocation',async()=>{
  let permitted=true;const requests=[]
  const clients=createMemberClients({loadConfig:async()=>env,loadProjects:async()=>[project,{...project,id:'not-invited'}],fetchClient:async(url,init)=>{
    const body=init.body&&JSON.parse(init.body);requests.push({url,body})
    assert.equal(init.headers.authorization,`Bearer ${env.COORDINATOR_INTERNAL_TOKEN}`)
    if(url.endsWith('/v1/access'))return Response.json({allowed:permitted})
    if(url.includes('/v1/features?'))return Response.json({features:[{id:'f1',projectId:'payments',state:'awaiting_approval'},{id:'foreign',projectId:'other'}]})
    throw new Error('Unexpected provider/API request')
  }})
  assert.deepEqual((await clients.allowedProjects(member)).map(row=>row.id),['payments'])
  assert.deepEqual(requests[0].body,{projectId:'payments',email:member.email,action:'read'})
  assert.equal((await clients.features(member,'payments')).features[0].canApprove,true)
  permitted=false
  assert.deepEqual(await clients.allowedProjects(member),[])
  await assert.rejects(()=>clients.features(member,'payments'),error=>error.status===403)
  assert.equal(requests.some(row=>row.url.includes('/v1/membership')),false)
})

test('MCP authority outages fail closed while an installation without projects needs no provider',async()=>{
  const clients=createMemberClients({loadConfig:async()=>env,loadProjects:async()=>[project],fetchClient:async()=>{throw new Error('offline')}})
  await assert.rejects(()=>clients.allowedProjects(member),error=>error.code==='membership_unavailable')
  const empty=createMemberClients({loadConfig:async()=>({}),loadProjects:async()=>[],fetchClient:async()=>{throw new Error('no call expected')}})
  assert.deepEqual(await empty.allowedProjects(member),[])
})

test('MCP meeting routing confirms the logical project rather than a colliding native project identifier',async()=>{
  const requests=[]
  const clients=createMemberClients({loadConfig:async()=>({...env,MEMBER_PORTAL_INTERNAL_TOKEN:'private-member-token-0123456789',MEETING_INGEST_INTERNAL_URL:'http://ingest.internal',ATTENDEE_BASE_URL:'http://capture.internal',ATTENDEE_API_KEY:'capture-secret'}),loadProjects:async()=>[project],fetchClient:async(url,init)=>{requests.push({url,body:JSON.parse(init.body)});return Response.json({accepted:true})}})
  assert.equal(await clients.projectIdentifier(project),'payments')
  await clients.confirmMeetingProject({operation:{id:'a'.repeat(64)},member,project})
  assert.deepEqual(requests[0].body,{eventId:`member-meeting:${'a'.repeat(64)}`,projectId:'payments',email:member.email})
})

test('standalone spaces use explicit live membership without tracker, repository or Huly credentials',async()=>{
  const space={id:'handbook',kind:'space',name:'Handbook',members:[{email:member.email,role:'editor'}]}
  let allowed=true;const calls=[]
  const clients=createMemberClients({loadConfig:async()=>({...env,NESTERAI_CAPABILITIES:'knowledge'}),loadProjects:async()=>[space],fetchClient:async(url,init)=>{
    calls.push(url)
    if(url.endsWith('/v1/access'))return Response.json({allowed})
    if(url.includes('/view?'))return Response.json({kind:'space',features:[],memory:[]})
    throw new Error('Unexpected provider call')
  }})
  const invited={...member,projectIds:['handbook']}
  assert.deepEqual((await clients.allowedProjects(invited)).map(item=>item.id),['handbook'])
  assert.equal((await clients.features(invited,'handbook')).kind,'space')
  assert.equal(await clients.projectIdentifier(space),'handbook')
  allowed=false
  assert.deepEqual(await clients.allowedProjects(invited),[])
  await assert.rejects(clients.features(invited,'handbook'),error=>error.status===403)
  assert.equal(calls.some(url=>url.includes('/membership')),false)
})
