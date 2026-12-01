import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { AttendeeAdapter, InMemoryIdempotencyStore } from '@nester/attendee'
import type { MeetingTranscript } from '@nester/core'
import { createMemberCapture } from '../src/member-capture.js'
import { loadServiceConfig } from '../src/service.js'

const directories: string[]=[]
afterEach(async()=>{await Promise.all(directories.splice(0).map(path=>rm(path,{recursive:true,force:true})))})
async function fixture(){
  const directory=await mkdtemp(join(tmpdir(),'nesterai-mcp-capture-'));directories.push(directory)
  const project={id:'payments',board:{provider:'mcp',connectionId:'jira',projectId:'PAY',workspaceId:'acme'}}
  const state={allowed:true,project,meetings:[] as any[]}
  const options={token:'member-private-token-0123456789',coordinatorToken:'coordinator-private-token-0123456789',coordinatorUrl:'http://coordinator.internal',stateFile:join(directory,'bindings.json'),fetchClient:async(url:any,init:any)=>{
    if(String(url).endsWith('/v1/projects'))return Response.json({projects:[state.project]})
    const body=JSON.parse(init.body)
    if(String(url).endsWith('/v1/access')){expect(body).toEqual({projectId:'payments',email:'member@example.test',action:'propose'});return Response.json({allowed:state.allowed})}
    if(String(url).endsWith('/v1/meetings')){state.meetings.push(body);return Response.json({eventId:body.eventId,status:'queued'},{status:202})}
    throw new Error('Unexpected provider API call')
  }}
  const eventId=`member-meeting:${'a'.repeat(64)}`
  const input={eventId,projectId:'payments',email:'member@example.test'}
  const meeting:MeetingTranscript={id:'bot-1',source:'zoom',topic:'Plan payments',start:'2026-11-02T00:00:00Z',end:'2026-11-02T00:10:00Z',participants:['Member'],projectLink:{eventId,attendees:[]},utterances:[{speaker:'Member',text:'Please implement the payment form.',ts:'2026-11-02T00:01:00Z'}]}
  return {state,options,input,meeting,capture:createMemberCapture(options)}
}
describe('provider-neutral member meeting capture',()=>{
  it('starts member-only capture with no Huly or Slack credentials',()=>{
    expect(loadServiceConfig({MEMBER_MEETINGS_ONLY:'true',ATTENDEE_API_KEY:'capture',ATTENDEE_BASE_URL:'http://capture.internal',ATTENDEE_WEBHOOK_SECRET:'signed'}).attendeeApiKey).toBe('capture')
    expect(()=>loadServiceConfig({ATTENDEE_API_KEY:'capture',ATTENDEE_BASE_URL:'http://capture.internal',ATTENDEE_WEBHOOK_SECRET:'signed'})).toThrow('HULY_EMAIL')
  })
  it('persists explicit project bindings, rechecks access on retry, and refuses rebinding',async()=>{
    const f=await fixture()
    expect(await f.capture.boundary.confirm(f.input)).toMatchObject({accepted:true,changed:true})
    const restarted=createMemberCapture(f.options)
    expect(await restarted.boundary.confirm(f.input)).toMatchObject({changed:false,duplicate:true})
    f.state.allowed=false
    await expect(restarted.boundary.confirm(f.input)).rejects.toMatchObject({status:403})
    f.state.allowed=true
    f.state.project.board.connectionId='different'
    await expect(restarted.boundary.confirm(f.input)).rejects.toMatchObject({status:409})
    await expect(restarted.write(f.meeting)).rejects.toMatchObject({code:'member_project_binding_changed'})
    expect(f.state.meetings).toHaveLength(0)
  })
  it('hands a confirmed transcript directly to coordinator custody with server-bound identity and no provider write',async()=>{
    const f=await fixture();await f.capture.boundary.confirm(f.input)
    expect(await f.capture.write(f.meeting)).toBe(`coordinator:${f.input.eventId}`)
    expect(f.state.meetings[0]).toMatchObject({eventId:f.input.eventId,projectId:'payments',actorId:'member:member@example.test',transcript:'Member: Please implement the payment form.'})
    f.state.allowed=false
    await expect(f.capture.write(f.meeting)).rejects.toMatchObject({status:403})
    expect(f.state.meetings).toHaveLength(1)
  })
  it('does not fetch transcripts from unconfirmed bots and admits a bound bot only while access remains current',async()=>{
    const f=await fixture();let transcriptReads=0
    const bot={id:'unconfirmed',state:'ended',metadata:{project_link_context:JSON.stringify({eventId:f.input.eventId,attendees:[]})},events:[{type:'joined_meeting',created_at:'2026-11-02T00:00:00Z'},{type:'meeting_ended',created_at:'2026-11-02T00:10:00Z'}]}
    const adapter=new AttendeeAdapter({baseUrl:'http://capture.internal',apiKey:'capture'},f.capture,{acceptBot:f.capture.acceptBot,idempotencyStore:new InMemoryIdempotencyStore(),now:()=>Date.parse('2026-11-02T01:00:00Z'),fetch:async(url)=>{if(String(url).endsWith('/transcript')){transcriptReads++;return Response.json([{speaker_name:'Member',timestamp_ms:Date.parse('2026-11-02T00:01:00Z'),transcription:'Implement payments.'}])}return Response.json(bot)}})
    expect(await adapter.processBot(bot.id)).toBeUndefined();expect(transcriptReads).toBe(0)
    await f.capture.boundary.confirm(f.input)
    f.state.allowed=false
    expect(await adapter.processBot(bot.id)).toBeUndefined();expect(transcriptReads).toBe(0)
    f.state.allowed=true
    expect(await adapter.processBot(bot.id)).toBe(`coordinator:${f.input.eventId}`);expect(transcriptReads).toBe(1)
  })
  it('captures a standalone space without a board binding and rechecks its current writer access',async()=>{
    const f=await fixture()
    const capture=createMemberCapture({...f.options,fetchClient:async(url:any,init:any)=>String(url).endsWith('/v1/projects')?Response.json({projects:[{id:'payments',kind:'space',name:'Meeting notes'}]}):f.options.fetchClient(url,init)})
    await capture.boundary.confirm(f.input)
    expect(await capture.write(f.meeting)).toBe(`coordinator:${f.input.eventId}`)
    expect(f.state.meetings[0].projectId).toBe('payments')
    f.state.allowed=false
    await expect(capture.write(f.meeting)).rejects.toMatchObject({status:403})
    expect(f.state.meetings).toHaveLength(1)
  })
  it('refuses a fabricated event and preserves the capture retry when the coordinator is unavailable',async()=>{
    const f=await fixture()
    await expect(f.capture.write(f.meeting)).rejects.toMatchObject({code:'member_meeting_unconfirmed'})
    const unavailable=createMemberCapture({...f.options,fetchClient:async()=>{throw new Error('offline')}})
    await expect(unavailable.boundary.confirm(f.input)).rejects.toMatchObject({status:503})
    expect(f.state.meetings).toHaveLength(0)
  })
})
