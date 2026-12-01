import { createHash,createHmac,randomUUID,timingSafeEqual } from 'node:crypto'
import { createServer,type Server } from 'node:http'
import WebSocket,{WebSocketServer,type RawData} from 'ws'
import type { MeetingBinding,MeetingIdentity,MeetingParticipant } from './index.js'

export interface LiveMeetingConfig {
  bindings:MeetingBinding[];streamSecret:string;deepgramApiKey:string;sampleRate?:number;maxSpeakers?:number
  speechModel?:string;transcriptionModel?:string;maxMeetingSeconds?:number;host?:string;port?:number
}
export function signAudioBinding(secret:string,binding:MeetingBinding,expiresAt:number):string{
  const payload=Buffer.from(JSON.stringify({meetingId:binding.meetingId,botId:binding.botId,projectId:binding.projectId,expiresAt})).toString('base64url')
  return `${payload}.${createHmac('sha256',secret).update(payload).digest('base64url')}`
}
function validToken(secret:string,token:string,binding:MeetingBinding,now:number):boolean{
  const [payload,signature,extra]=token.split('.');if(!payload||!signature||extra)return false
  const expected=createHmac('sha256',secret).update(payload).digest(),actual=Buffer.from(signature,'base64url')
  if(expected.length!==actual.length||!timingSafeEqual(expected,actual))return false
  try{const value=JSON.parse(Buffer.from(payload,'base64url').toString());return value.meetingId===binding.meetingId&&value.botId===binding.botId&&value.projectId===binding.projectId&&Number.isSafeInteger(value.expiresAt)&&value.expiresAt>now&&value.expiresAt<=now+6*3600000}catch{return false}
}

export class AttendeeAudienceAuthority {
  constructor(private config:{baseUrl:string;apiKey:string;identities:Record<string,MeetingIdentity>;checkAccess(identity:MeetingIdentity,binding:MeetingBinding):Promise<boolean>},private fetchClient:typeof fetch=fetch){const url=new URL(config.baseUrl);if(url.protocol!=='https:'&&!['127.0.0.1','localhost'].includes(url.hostname)||url.username||url.password||url.search||url.hash)throw new Error('invalid Attendee authority endpoint')}
  private async rows(binding:MeetingBinding,resource:string):Promise<Array<Record<string,any>>>{
    const origin=this.config.baseUrl.replace(/\/$/,''),base=`${origin}/api/v1/bots/${encodeURIComponent(binding.botId)}/${resource}`
    let url=base;const rows:Array<Record<string,any>>=[],visited=new Set<string>()
    for(let page=0;page<100;page++){
      if(visited.has(url))throw new Error('participant cursor repeated');visited.add(url)
      const parsed=new URL(url),expected=new URL(base);if(parsed.origin!==expected.origin||parsed.pathname!==expected.pathname)throw new Error('participant pagination crossed its origin')
      const response=await this.fetchClient(url,{redirect:'error',headers:{authorization:`Token ${this.config.apiKey}`},signal:AbortSignal.timeout(5000)})
      if(!response.ok)throw new Error('current meeting audience is unavailable')
      const raw=await response.text();if(Buffer.byteLength(raw)>2*1024*1024)throw new Error('participant response exceeded bound');const body=JSON.parse(raw),items=Array.isArray(body)?body:body.results
      if(!Array.isArray(items)||items.length>1000||rows.length+items.length>10000)throw new Error('participant response is incomplete')
      rows.push(...items)
      if(Array.isArray(body)||!body.next)return rows
      url=new URL(body.next,base).toString()
    }
    throw new Error('participant scan exceeded its bound')
  }
  async snapshot(binding:MeetingBinding):Promise<{audienceIds:string[];identities:Map<string,MeetingIdentity>} >{
    const [participants,events]=await Promise.all([this.rows(binding,'participants'),this.rows(binding,'participant_events')])
    const active=new Set<string>()
    for(const event of events.sort((a,b)=>Number(a.timestamp_ms)-Number(b.timestamp_ms))){if(event.event_type==='join')active.add(String(event.participant_uuid));else if(event.event_type==='leave')active.delete(String(event.participant_uuid))}
    const identities=new Map<string,MeetingIdentity>()
    for(const id of active){if(id===binding.botParticipantId)continue;const participant=participants.find(row=>String(row.uuid)===id),identity=participant&&((typeof participant.user_uuid==='string'&&participant.user_uuid?this.config.identities[participant.user_uuid]:undefined)??this.config.identities[`${binding.meetingId}:${id}`]);if(!identity||!await this.config.checkAccess(identity,binding))throw new Error('a current meeting participant has no verified project access');identities.set(id,identity)}
    if(!identities.size)throw new Error('the current complete meeting audience is unavailable')
    return {audienceIds:[...identities.keys()].sort(),identities}
  }
}

interface SpeechSession {socket:WebSocket;generation:number;tts?:WebSocket;acks:Map<string,(state:'stopped'|'unknown')=>void>;streams:Map<string,{socket:WebSocket;start:number;pending:Buffer[]}>;timer:NodeJS.Timeout;audienceTimer?:NodeJS.Timeout;outputAudience?:string[];checkingAudience?:boolean}
export class LiveAudioGateway {
  private sessions=new Map<string,SpeechSession>();private server?:Server;private sockets?:WebSocketServer
  private readonly sampleRate:number
  constructor(private config:LiveMeetingConfig,private participant:MeetingParticipant,private authority:AttendeeAudienceAuthority,private dependencies:{now?:()=>number;connect?:(url:string,options:WebSocket.ClientOptions)=>WebSocket}={}){
    this.sampleRate=config.sampleRate??16000
    if(config.streamSecret.length<32||!config.deepgramApiKey||![8000,16000,24000,32000,48000].includes(this.sampleRate)||config.maxSpeakers!==undefined&&(!Number.isInteger(config.maxSpeakers)||config.maxSpeakers<1||config.maxSpeakers>100)||config.maxMeetingSeconds!==undefined&&(!Number.isInteger(config.maxMeetingSeconds)||config.maxMeetingSeconds<1||config.maxMeetingSeconds>21600))throw new Error('configure explicit bounded live audio credentials')
  }
  private now(){return this.dependencies.now?.()??Date.now()}
  private connect(url:string){return this.dependencies.connect?.(url,{headers:{authorization:`Token ${this.config.deepgramApiKey}`},maxPayload:1024*1024})??new WebSocket(url,{headers:{authorization:`Token ${this.config.deepgramApiKey}`},maxPayload:1024*1024})}
  async start():Promise<string>{
    if(this.server)throw new Error('live audio gateway is already started')
    this.sockets=new WebSocketServer({noServer:true,maxPayload:100000,perMessageDeflate:false})
    this.server=createServer((request,response)=>{response.writeHead(request.url==='/health'?200:404,{'content-type':'application/json'});response.end(JSON.stringify({status:'ok'}))})
    this.server.on('upgrade',(request,socket,head)=>{
      const url=new URL(request.url??'/','http://live.internal'),match=/^\/v1\/audio\/([^/]+)$/.exec(url.pathname),binding=match&&this.config.bindings.find(item=>item.meetingId===decodeURIComponent(match[1]))
      if(!binding||this.sessions.has(binding.meetingId)||!validToken(this.config.streamSecret,url.searchParams.get('token')??'',binding,this.now())){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return}
      this.sockets!.handleUpgrade(request,socket,head,ws=>this.attach(binding,ws))
    })
    await new Promise<void>((resolve,reject)=>{this.server!.once('error',reject);this.server!.listen(this.config.port??0,this.config.host??'127.0.0.1',resolve)})
    const address=this.server.address();return `http://${this.config.host??'127.0.0.1'}:${typeof address==='object'&&address?address.port:0}`
  }
  private attach(binding:MeetingBinding,socket:WebSocket):void{
    const session:SpeechSession={socket,generation:0,acks:new Map(),streams:new Map(),timer:setTimeout(()=>socket.close(1000,'meeting time limit'),Math.min(this.config.maxMeetingSeconds??14400,21600)*1000)}
    this.sessions.set(binding.meetingId,session)
    session.audienceTimer=setInterval(()=>{if(!session.outputAudience||session.checkingAudience)return;session.checkingAudience=true;void this.authority.snapshot(binding).then(snapshot=>{if(JSON.stringify(snapshot.audienceIds)!==JSON.stringify(session.outputAudience))return this.participant.interruptConfirmed(binding.meetingId)}).catch(()=>this.participant.interruptConfirmed(binding.meetingId)).finally(()=>{session.checkingAudience=false})},1000)
    let work=Promise.resolve(),queuedBytes=0
    socket.on('message',raw=>{const size=Buffer.byteLength(raw.toString());queuedBytes+=size;if(queuedBytes>512000){socket.close(1008,'audio input backpressure');return}work=work.then(()=>this.audio(binding,session,raw)).catch(()=>{socket.close(1008,'unverified audio stream')}).finally(()=>{queuedBytes-=size})})
    socket.on('error',()=>{})
    socket.on('close',()=>{clearTimeout(session.timer);clearInterval(session.audienceTimer);session.tts?.terminate();for(const stream of session.streams.values())stream.socket.terminate();for(const resolve of session.acks.values())resolve('unknown');this.sessions.delete(binding.meetingId);void this.participant.interruptConfirmed(binding.meetingId).catch(()=>{})})
  }
  private async audio(binding:MeetingBinding,session:SpeechSession,raw:RawData):Promise<void>{
    const value=JSON.parse(raw.toString())
    if(value.trigger==='nesterai.audio_stopped'&&value.bot_id===binding.botId&&typeof value.requestId==='string'){session.acks.get(value.requestId)?.(value.stopped===true?'stopped':'unknown');return}
    if(value.trigger!=='realtime_audio.per_participant'||value.bot_id!==binding.botId||!value.data||value.data.sample_rate!==this.sampleRate||typeof value.data.participant_uuid!=='string'||typeof value.data.chunk!=='string'||value.data.chunk.length>90000)throw new Error('invalid audio contract')
    const data=value.data;if(data.participant_uuid===binding.botParticipantId)return
    if(!Number.isFinite(data.timestamp_ms)||Math.abs(this.now()-data.timestamp_ms)>60000)throw new Error('stale audio frame')
    const bytes=Buffer.from(data.chunk,'base64');if(!bytes.length||bytes.length%2||bytes.length>64000||bytes.toString('base64')!==data.chunk)throw new Error('invalid PCM frame')
    let stream=session.streams.get(data.participant_uuid)
    if(!stream){
      if(session.streams.size>=(this.config.maxSpeakers??20))throw new Error('meeting speaker limit reached')
      const snapshot=await this.authority.snapshot(binding);if(!snapshot.identities.has(data.participant_uuid))throw new Error('unverified speaker')
      const url=new URL('wss://api.deepgram.com/v1/listen');url.search=new URLSearchParams({model:this.config.transcriptionModel??'nova-3',encoding:'linear16',sample_rate:String(this.sampleRate),channels:'1',interim_results:'true',vad_events:'true',endpointing:'300'}).toString()
      const speech=this.connect(url.toString());stream={socket:speech,start:data.timestamp_ms,pending:[]};session.streams.set(data.participant_uuid,stream)
      const current=stream
      speech.on('open',()=>{for(const chunk of current.pending)speech.send(chunk);current.pending=[]})
      speech.on('error',()=>socketFailure())
      const socketFailure=()=>{session.socket.close(1011,'transcription disconnected')}
      speech.on('close',socketFailure)
      speech.on('message',raw=>{void(async()=>{
        const transcript=JSON.parse(raw.toString())
        if(transcript.type==='SpeechStarted'){await this.participant.interruptConfirmed(binding.meetingId);return}
        const text=transcript.channel?.alternatives?.[0]?.transcript
        if(transcript.type!=='Results'||transcript.is_final!==true||typeof text!=='string'||!text.trim())return
        const audience=await this.authority.snapshot(binding)
        const occurredAt=new Date(current.start+Math.round(Number(transcript.start??0)*1000)).toISOString()
        const id=createHash('sha256').update(JSON.stringify([binding.botId,data.participant_uuid,occurredAt,text])).digest('hex')
        await this.participant.handleTranscript({id,meetingId:binding.meetingId,projectId:binding.projectId,speakerId:data.participant_uuid,audienceIds:audience.audienceIds,text,final:true,occurredAt})
      })().catch(()=>{session.socket.close(1008,'meeting authority unavailable')})})
    }
    if(stream.socket.readyState===WebSocket.OPEN){if(stream.socket.bufferedAmount>256000)throw new Error('transcription backpressure');stream.socket.send(bytes)}
    else{if(stream.pending.reduce((sum,part)=>sum+part.length,0)+bytes.length>256000)throw new Error('transcription connection buffer exceeded');stream.pending.push(bytes)}
  }
  async speak(binding:MeetingBinding,text:string,signal:AbortSignal):Promise<void>{
    const session=this.sessions.get(binding.meetingId);if(!session||session.socket.readyState!==WebSocket.OPEN)throw new Error('meeting audio connection is unavailable')
    session.outputAudience=(await this.authority.snapshot(binding)).audienceIds
    const generation=session.generation,url=new URL('wss://api.deepgram.com/v1/speak');url.search=new URLSearchParams({model:this.config.speechModel??'aura-2-thalia-en',encoding:'linear16',sample_rate:'16000'}).toString()
    const tts=this.connect(url.toString());session.tts=tts
    await new Promise<void>((resolve,reject)=>{
      let finished=false
      const timer=setTimeout(()=>{tts.terminate();reject(new Error('speech generation timed out'))},30000)
      const stop=()=>{tts.terminate();clearTimeout(timer);reject(new Error('speech interrupted'))};signal.addEventListener('abort',stop,{once:true})
      const finish=(error?:Error)=>{if(finished)return;finished=true;clearTimeout(timer);signal.removeEventListener('abort',stop);tts.close();if(error)reject(error);else resolve()}
      tts.on('open',()=>{if(signal.aborted){stop();return}tts.send(JSON.stringify({type:'Speak',text}));tts.send(JSON.stringify({type:'Flush'}))})
      tts.on('message',(raw,binary)=>{if(signal.aborted||generation!==session.generation)return;if(binary){if(session.socket.bufferedAmount>256000){finish(new Error('meeting output backpressure'));return}session.socket.send(JSON.stringify({trigger:'realtime_audio.bot_output',bot_id:binding.botId,data:{chunk:Buffer.from(raw as Buffer).toString('base64'),sample_rate:16000,nesterai_generation:generation}}))}else{const value=JSON.parse(raw.toString());if(value.type==='Flushed')finish();else if(value.type==='Error')finish(new Error('speech provider failed'))}})
      tts.on('error',()=>finish(new Error('speech provider disconnected')))
      tts.on('close',()=>{if(!finished)finish(new Error('speech provider closed before flush'))})
    })
  }
  async cancel(binding:MeetingBinding):Promise<'stopped'|'unknown'>{
    const session=this.sessions.get(binding.meetingId);if(!session||session.socket.readyState!==WebSocket.OPEN)return 'unknown'
    session.outputAudience=undefined;session.generation++;session.tts?.terminate();const requestId=randomUUID()
    return new Promise(resolve=>{const timer=setTimeout(()=>{session.acks.delete(requestId);resolve('unknown')},3000);session.acks.set(requestId,state=>{clearTimeout(timer);session.acks.delete(requestId);resolve(state)});session.socket.send(JSON.stringify({trigger:'nesterai.stop_audio',bot_id:binding.botId,requestId,generation:session.generation}))})
  }
  async close():Promise<void>{for(const session of this.sessions.values())session.socket.terminate();await new Promise<void>(resolve=>this.sockets?this.sockets.close(()=>resolve()):resolve());await new Promise<void>(resolve=>this.server?this.server.close(()=>resolve()):resolve());this.server=undefined}
}
