import { createServer,type Server } from 'node:http'
import WebSocket,{WebSocketServer} from 'ws'
import { afterEach,describe,expect,it } from 'vitest'
import { AttendeeAudienceAuthority,LiveAudioGateway,signAudioBinding } from '../src/live-gateway.js'
import type { MeetingBinding,MeetingParticipant } from '../src/index.js'

const binding:MeetingBinding={meetingId:'meeting',botId:'bot',projectId:'pilot',workspaceId:'studio',channelId:'channel',botParticipantId:'bot-participant',invited:true}
const close:Array<()=>Promise<void>>=[]
afterEach(async()=>{for(const action of close.splice(0).reverse())await action()})
async function authorityFixture(){
  let revoked=false,outsider=false
  const server=createServer((request,response)=>{response.setHeader('content-type','application/json');const rows=request.url?.includes('participant_events')?[{participant_uuid:'speaker',event_type:'join',timestamp_ms:1},...(outsider?[{participant_uuid:'outsider',event_type:'join',timestamp_ms:2}]:[])]:[{uuid:'speaker',user_uuid:'stable-user'},...(outsider?[{uuid:'outsider',user_uuid:null}]:[])];response.end(JSON.stringify({results:rows,next:null}))})
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();if(!address||typeof address==='string')throw new Error('missing server')
  close.push(()=>new Promise(resolve=>server.close(()=>resolve())))
  const authority=new AttendeeAudienceAuthority({baseUrl:`http://127.0.0.1:${address.port}`,apiKey:'attendee-fixture',identities:{'stable-user':{slackUserId:'verified-member',email:'member@example.test'}},checkAccess:async()=>!revoked})
  return {authority,revoke:()=>{revoked=true},addOutsider:()=>{outsider=true}}
}
describe('native live audio gateway',()=>{
  it('derives the current complete audience from provider events and refuses unknown or revoked participants',async()=>{
    const first=await authorityFixture();expect((await first.authority.snapshot(binding)).audienceIds).toEqual(['speaker']);first.revoke();await expect(first.authority.snapshot(binding)).rejects.toThrow('verified project access')
    const second=await authorityFixture();second.addOutsider();await expect(second.authority.snapshot(binding)).rejects.toThrow('verified project access')
  })
  it('authenticates the bot stream, transcribes PCM and requires a matching remote stop acknowledgment',async()=>{
    const {authority}=await authorityFixture(),transcriber=new WebSocketServer({port:0,host:'127.0.0.1'})
    await new Promise<void>(resolve=>transcriber.once('listening',resolve));const address=transcriber.address();if(!address||typeof address==='string')throw new Error('missing transcriber address')
    close.push(()=>new Promise(resolve=>transcriber.close(()=>resolve())))
    transcriber.on('connection',socket=>socket.on('message',()=>socket.send(JSON.stringify({type:'Results',is_final:true,start:0,channel:{alternatives:[{transcript:'NesterAI, what are the invoice totals?'}]}}))))
    let complete!:(value:any)=>void;const utterance=new Promise<any>(resolve=>{complete=resolve})
    const participant={handleTranscript:async(event:any)=>{complete(event);return {state:'answered'}},interruptConfirmed:async()=>({localCancelled:true,remoteState:'unknown'})} as unknown as MeetingParticipant
    const secret='s'.repeat(40),gateway=new LiveAudioGateway({bindings:[binding],streamSecret:secret,deepgramApiKey:'deepgram-fixture',port:0},participant,authority,{connect:()=>new WebSocket(`ws://127.0.0.1:${address.port}`)})
    const origin=await gateway.start();close.push(()=>gateway.close())
    const url=`${origin.replace('http:','ws:')}/v1/audio/meeting?token=${signAudioBinding(secret,binding,Date.now()+60000)}`
    const client=new WebSocket(url);await new Promise<void>((resolve,reject)=>{client.once('open',resolve);client.once('error',reject)})
    client.on('message',raw=>{const value=JSON.parse(raw.toString());if(value.trigger==='nesterai.stop_audio')client.send(JSON.stringify({trigger:'nesterai.audio_stopped',bot_id:'bot',requestId:value.requestId,stopped:true}))})
    client.send(JSON.stringify({trigger:'realtime_audio.per_participant',bot_id:'bot',data:{participant_uuid:'speaker',sample_rate:16000,timestamp_ms:Date.now(),chunk:Buffer.alloc(320).toString('base64')}}))
    expect(await utterance).toMatchObject({projectId:'pilot',speakerId:'speaker',audienceIds:['speaker'],text:'NesterAI, what are the invoice totals?'})
    expect(await gateway.cancel(binding)).toBe('stopped')
    client.close()
  })
})
it('interrupts already-flushed remote speech when a new unverified listener joins',async()=>{
 const audience=await authorityFixture(),ttsServer=new WebSocketServer({port:0,host:'127.0.0.1'});await new Promise<void>(resolve=>ttsServer.once('listening',resolve));const address=ttsServer.address();if(!address||typeof address==='string')throw new Error('missing server');close.push(()=>new Promise(resolve=>ttsServer.close(()=>resolve())))
 ttsServer.on('connection',socket=>socket.on('message',raw=>{if(JSON.parse(raw.toString()).type==='Flush'){socket.send(Buffer.alloc(320));socket.send(JSON.stringify({type:'Flushed'}))}}))
 let gateway:LiveAudioGateway,stopped!:(value:string)=>void;const interrupted=new Promise<string>(resolve=>{stopped=resolve}),participant={interruptConfirmed:async()=>{const result=await gateway.cancel(binding);stopped(result);return {localCancelled:true,remoteState:result}}} as unknown as MeetingParticipant
 gateway=new LiveAudioGateway({bindings:[binding],streamSecret:'s'.repeat(40),deepgramApiKey:'fixture',port:0},participant,audience.authority,{connect:()=>new WebSocket(`ws://127.0.0.1:${address.port}`)})
 const origin=await gateway.start();close.push(()=>gateway.close());const client=new WebSocket(`${origin.replace('http:','ws:')}/v1/audio/meeting?token=${signAudioBinding('s'.repeat(40),binding,Date.now()+60000)}`)
 await new Promise<void>((resolve,reject)=>{client.once('open',resolve);client.once('error',reject)});client.on('message',raw=>{const value=JSON.parse(raw.toString());if(value.trigger==='nesterai.stop_audio')client.send(JSON.stringify({trigger:'nesterai.audio_stopped',bot_id:'bot',requestId:value.requestId,stopped:true}))})
 await gateway.speak(binding,'A retained project answer.',new AbortController().signal);audience.addOutsider();expect(await interrupted).toBe('stopped');client.close()
})
