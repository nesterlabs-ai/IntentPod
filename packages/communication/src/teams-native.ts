import { createPublicKey, verify, type JsonWebKey } from 'node:crypto'
import { DeliveryError, type CommunicationAdapter, type CommunicationMessage, type CommunicationReceipt } from '@nester/delivery'
import { MicrosoftApplicationClient, NativeJournal, type MicrosoftApplication, type NativeChannelDependencies, type NativeDecision } from './microsoft-client.js'

export interface TeamsNativeRoute { projectId:string; serviceUrl:string; conversationId:string; teamId:string }
export class TeamsBotCommunicationAdapter implements CommunicationAdapter {
  private journal:NativeJournal
  private application:MicrosoftApplicationClient
  private keys?:{until:number;keys:Array<JsonWebKey&{kid?:string;endorsements?:string[]}>}
  private active=new Map<string,Promise<CommunicationReceipt>>()
  constructor(private config:MicrosoftApplication&{routes:Record<string,TeamsNativeRoute>;journalDirectory:string},dependencies:NativeChannelDependencies={}){
    this.application=new MicrosoftApplicationClient(config,dependencies);this.journal=new NativeJournal(config.journalDirectory,'teams')
    for(const route of Object.values(config.routes)){const url=new URL(route.serviceUrl);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||!['smba.trafficmanager.net','smba.infra.teams.microsoft.com'].includes(url.hostname))throw new DeliveryError('invalid_teams_route','configure a trusted native Teams connector service URL',400)}
  }
  send(message:CommunicationMessage):Promise<CommunicationReceipt>{const old=this.active.get(message.id);if(old)return old;const result=this.journal.exclusive(message.id,()=>this.deliver(message)).finally(()=>this.active.delete(message.id));this.active.set(message.id,result);return result}
  private async deliver(message:CommunicationMessage):Promise<CommunicationReceipt>{
    const route=this.config.routes[message.channelId];if(!route||route.projectId!==message.projectId)throw new DeliveryError('channel_scope_mismatch','Teams route does not match this project',403)
    const record=await this.journal.begin(message)
    if(record.state==='sent'&&record.externalId)return {id:message.id,channelId:message.channelId,externalMessageId:record.externalId}
    if(record.state==='ready')throw new DeliveryError('outcome_unknown','Teams may have accepted this activity; reconcile before another send')
    const token=await this.application.token('https://api.botframework.com/.default')
    record.state='ready';await this.journal.save(record)
    const response=await this.application.fetch(`${route.serviceUrl.replace(/\/$/,'')}/v3/conversations/${encodeURIComponent(route.conversationId)}/activities`,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({type:'message',text:message.text,channelData:{tenant:{id:this.config.tenantId}},attachments:message.interactionId?[{contentType:'application/vnd.microsoft.card.adaptive',content:{$schema:'http://adaptivecards.io/schemas/adaptive-card.json',type:'AdaptiveCard',version:'1.4',body:[{type:'TextBlock',text:message.text,wrap:true},...(message.kind==='clarification'?[{type:'Input.Text',id:'answer',isMultiline:true}]:[])],actions:(message.kind==='clarification'?['clarification']:['approve','reject']).map(action=>({type:'Action.Submit',title:action==='clarification'?'Send answer':action==='approve'?'Approve':'Reject',data:{deliveryId:message.id,action}}))}}]:[]})})
    if(!response.ok){if(response.status===429||response.status>=400&&response.status<500&&response.status!==408){record.state='started';await this.journal.save(record)}throw new DeliveryError('teams_send_failed','Teams activity was not confirmed',503)}
    const result=await response.json() as {id?:string};if(!result.id)throw new DeliveryError('outcome_unknown','Teams returned no activity identity')
    record.state='sent';record.externalId=result.id;await this.journal.save(record);return {id:message.id,channelId:message.channelId,externalMessageId:result.id}
  }
  private async signingKeys(){
    if(this.keys&&this.keys.until>this.application.now())return this.keys.keys
    const response=await this.application.fetch('https://login.botframework.com/v1/.well-known/openidconfiguration',{redirect:'error',signal:AbortSignal.timeout(10000)})
    if(!response.ok)throw new DeliveryError('teams_authentication_unavailable','connector metadata is unavailable',503)
    const metadata=await response.json() as {issuer:string;jwks_uri:string;id_token_signing_alg_values_supported:string[]}
    if(metadata.issuer!=='https://api.botframework.com'||!metadata.id_token_signing_alg_values_supported?.includes('RS256')||metadata.jwks_uri!=='https://login.botframework.com/v1/.well-known/keys')throw new DeliveryError('invalid_teams_metadata','connector metadata is invalid',403)
    const keys=await this.application.fetch(metadata.jwks_uri,{redirect:'error',signal:AbortSignal.timeout(10000)});if(!keys.ok)throw new DeliveryError('teams_authentication_unavailable','connector signing keys are unavailable',503)
    const result=await keys.json() as {keys:Array<JsonWebKey&{kid?:string;endorsements?:string[]}>};if(!Array.isArray(result.keys)||result.keys.length>100)throw new DeliveryError('invalid_teams_metadata','connector keys are invalid',403)
    this.keys={until:this.application.now()+3_600_000,keys:result.keys};return result.keys
  }
  async receive(authorization:string,activity:Record<string,any>):Promise<NativeDecision>{
    if(!authorization.startsWith('Bearer ')||authorization.length>20000)throw new DeliveryError('untrusted_teams_activity','connector authentication is required',403)
    const parts=authorization.slice(7).split('.');if(parts.length!==3)throw new DeliveryError('invalid_teams_token','connector token is invalid',403)
    let header:Record<string,any>,claims:Record<string,any>;try{header=JSON.parse(Buffer.from(parts[0],'base64url').toString());claims=JSON.parse(Buffer.from(parts[1],'base64url').toString())}catch{throw new DeliveryError('invalid_teams_token','connector token is invalid',403)}
    const now=this.application.now()/1000
    if(header.alg!=='RS256'||typeof header.kid!=='string'||claims.iss!=='https://api.botframework.com'||claims.aud!==this.config.clientId||typeof claims.exp!=='number'||typeof claims.nbf!=='number'||claims.exp<=now||claims.nbf>now+60||(claims.serviceurl??claims.serviceUrl)!==activity.serviceUrl)throw new DeliveryError('invalid_teams_token','connector token claims are invalid',403)
    let key=(await this.signingKeys()).find(item=>item.kid===header.kid&&item.kty==='RSA'&&item.endorsements?.includes('msteams'))
    if(!key){this.keys=undefined;key=(await this.signingKeys()).find(item=>item.kid===header.kid&&item.kty==='RSA'&&item.endorsements?.includes('msteams'))}
    if(!key||!verify('RSA-SHA256',Buffer.from(`${parts[0]}.${parts[1]}`),createPublicKey({key,format:'jwk'}),Buffer.from(parts[2],'base64url')))throw new DeliveryError('invalid_teams_signature','connector signature or channel endorsement is invalid',403)
    const deliveryId=activity.value?.deliveryId,record=typeof deliveryId==='string'?await this.journal.read(deliveryId):undefined
    if(!record||record.state!=='sent')throw new DeliveryError('interaction_not_found','Teams interaction was not issued by this installation',404)
    const message=record.message,route=this.config.routes[message.channelId]
    if(!route||activity.channelId!=='msteams'||activity.channelData?.tenant?.id!==this.config.tenantId||activity.channelData?.team?.id!==route.teamId||activity.conversation?.id!==route.conversationId||activity.serviceUrl!==route.serviceUrl||typeof activity.from?.aadObjectId!=='string'||typeof activity.id!=='string')throw new DeliveryError('teams_scope_mismatch','activity is outside its registered tenant and conversation',403)
    if(!message.expiresAt||Date.parse(message.expiresAt)<=this.application.now())throw new DeliveryError('interaction_expired','Teams decision request expired')
    const userResponse=await this.application.graph(`/v1.0/users/${encodeURIComponent(activity.from.aadObjectId)}?$select=id,mail,userPrincipalName`);if(!userResponse.ok)throw new DeliveryError('teams_actor_unverified','Teams actor identity could not be verified',403)
    const user=await userResponse.json() as {id:string;mail?:string;userPrincipalName?:string};const email=user.mail??user.userPrincipalName
    if(user.id!==activity.from.aadObjectId||!email||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw new DeliveryError('teams_actor_unverified','Teams actor has no verified email',403)
    const action=activity.value.action;if(!['approve','reject','clarification'].includes(action)||action==='clarification'&&(typeof activity.value.answer!=='string'||!activity.value.answer.trim()||activity.value.answer.length>10000))throw new DeliveryError('invalid_decision','unsupported Teams interaction',400)
    if(action==='clarification'&&message.kind!=='clarification'||action!=='clarification'&&message.kind!=='approval')throw new DeliveryError('invalid_decision','action does not match its issued request',400)
    return {eventId:`teams:${this.config.tenantId}:${activity.id}`,actorId:`member:${email.toLowerCase()}`,action,message,...(action==='clarification'?{answer:activity.value.answer}:{})}
  }
}
