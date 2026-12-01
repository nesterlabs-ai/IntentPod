import { createHmac } from 'node:crypto'
import { DeliveryError, type CommunicationAdapter, type CommunicationMessage, type CommunicationReceipt } from '@nester/delivery'
import { MicrosoftApplicationClient, NativeJournal, nativeEqual, type MicrosoftApplication, type NativeChannelDependencies, type NativeDecision } from './microsoft-client.js'

const EXTENSION='String {716b9361-c3e4-4dcf-86c4-a5bf7542d30a} Name NesterAIDelivery'
export interface GraphMailRoute { projectId:string; mailbox:string; recipient:string; actorId:string }
export interface GraphNotification { subscriptionId:string;clientState:string;tenantId:string;resourceData:{id:string} }
export class GraphEmailCommunicationAdapter implements CommunicationAdapter {
  private application:MicrosoftApplicationClient;private journal:NativeJournal;private active=new Map<string,Promise<CommunicationReceipt>>()
  constructor(private config:MicrosoftApplication&{routes:Record<string,GraphMailRoute>;journalDirectory:string;decisionSecret:string;subscriptionId:string;clientState:string},dependencies:NativeChannelDependencies={}){
    this.application=new MicrosoftApplicationClient(config,dependencies);this.journal=new NativeJournal(config.journalDirectory,'email')
    if(config.decisionSecret.length<32||config.clientState.length<32||!config.subscriptionId)throw new DeliveryError('invalid_mail_configuration','email requires separate decision and subscription secrets',400)
    if(new Set(Object.values(config.routes).map(route=>route.mailbox)).size!==1)throw new DeliveryError('ambiguous_mailbox','configure one native mailbox per email adapter',400)
    for(const route of Object.values(config.routes))if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(route.recipient)||route.actorId!==`member:${route.recipient.toLowerCase()}`)throw new DeliveryError('invalid_mail_audience','email routes must bind the intended recipient to its member identity',400)
  }
  private decisionToken(message:CommunicationMessage,route:GraphMailRoute){const payload=Buffer.from(JSON.stringify({deliveryId:message.id,actorId:route.actorId,recipient:route.recipient,scopeHash:message.scopeHash,expiresAt:message.expiresAt})).toString('base64url');return `${payload}.${createHmac('sha256',this.config.decisionSecret).update(payload).digest('base64url')}`}
  send(message:CommunicationMessage):Promise<CommunicationReceipt>{const old=this.active.get(message.id);if(old)return old;const operation=this.journal.exclusive(message.id,()=>this.deliver(message)).finally(()=>this.active.delete(message.id));this.active.set(message.id,operation);return operation}
  private async deliver(message:CommunicationMessage):Promise<CommunicationReceipt>{
    const route=this.config.routes[message.channelId];if(!route||route.projectId!==message.projectId)throw new DeliveryError('channel_scope_mismatch','email route does not match this project',403)
    const record=await this.journal.begin(message),mailbox=`/v1.0/users/${encodeURIComponent(route.mailbox)}`
    if(record.state==='sent'&&record.externalId)return {id:message.id,channelId:message.channelId,externalMessageId:record.externalId}
    if(!record.externalId){
      const filter=`singleValueExtendedProperties/any(ep: ep/id eq '${EXTENSION}' and ep/value eq '${message.id.replaceAll("'","''")}')`
      const found=await this.application.graph(`${mailbox}/messages?$filter=${encodeURIComponent(filter)}&$select=id,isDraft`);if(!found.ok)throw new DeliveryError('mail_reconciliation_unavailable','mail delivery identity could not be reconciled',503)
      const body=await found.json() as {value:Array<{id:string;isDraft:boolean}>;'@odata.nextLink'?:string};if(body['@odata.nextLink']||!Array.isArray(body.value)||body.value.length>1)throw new DeliveryError('mail_reconciliation_ambiguous','mail delivery needs operator reconciliation')
      if(body.value[0]){record.externalId=body.value[0].id;if(body.value[0].isDraft===false)record.state='sent';await this.journal.save(record)}
      else{
        if(record.state==='ready')throw new DeliveryError('mail_draft_unknown','an earlier draft creation is still uncertain; wait for provider reconciliation')
        const content=message.text+(message.interactionId?`\n\nReply with APPROVE, REJECT, or ANSWER followed by your clarification. Keep this private decision token in your reply:\nNESTERAI_DECISION:${this.decisionToken(message,route)}`:'')
        record.state='ready';await this.journal.save(record)
        const response=await this.application.graph(`${mailbox}/messages`,{method:'POST',body:JSON.stringify({subject:`NesterAI: ${message.kind}`,body:{contentType:'Text',content},toRecipients:[{emailAddress:{address:route.recipient}}],singleValueExtendedProperties:[{id:EXTENSION,value:message.id}]})})
        if(!response.ok){if(response.status>=400&&response.status<500&&response.status!==408){record.state='started';await this.journal.save(record)}throw new DeliveryError('mail_draft_uncertain','mail draft was not confirmed; reconcile before sending',503)}
        const draft=await response.json() as {id?:string};if(!draft.id)throw new DeliveryError('mail_draft_uncertain','mail draft returned no identity');record.externalId=draft.id;await this.journal.save(record)
      }
    }
    if(record.state!=='sent'){
      const status=await this.application.graph(`${mailbox}/messages/${encodeURIComponent(record.externalId!)}?$select=id,isDraft`);if(!status.ok)throw new DeliveryError('mail_delivery_unknown','mail send outcome requires reconciliation')
      const draft=await status.json() as {isDraft?:boolean}
      if(draft.isDraft===false){record.state='sent';await this.journal.save(record)}
      else if(draft.isDraft===true){if(record.state==='sending')throw new DeliveryError('mail_send_unknown','an earlier mail submission is still uncertain; reconcile before retrying');record.state='sending';await this.journal.save(record);const sent=await this.application.graph(`${mailbox}/messages/${encodeURIComponent(record.externalId!)}/send`,{method:'POST'});if(sent.status!==202){if(sent.status>=400&&sent.status<500&&sent.status!==408){record.state='ready';await this.journal.save(record)}throw new DeliveryError('mail_send_unknown','mail submission was not confirmed')}record.state='sent';await this.journal.save(record)}
      else throw new DeliveryError('invalid_mail_response','mail draft state is unavailable',502)
    }
    return {id:message.id,channelId:message.channelId,externalMessageId:record.externalId!}
  }
  validateNotification(notification:GraphNotification):{id:string}{
    if(notification?.subscriptionId!==this.config.subscriptionId||!nativeEqual(String(notification.clientState??''),this.config.clientState)||notification.tenantId!==this.config.tenantId||typeof notification.resourceData?.id!=='string'||!notification.resourceData.id||notification.resourceData.id.length>2000)throw new DeliveryError('untrusted_mail_notification','mail notification did not match its configured subscription',403)
    return {id:notification.resourceData.id}
  }
  async receive(notification:GraphNotification):Promise<NativeDecision>{return this.receiveMessage(this.validateNotification(notification).id)}
  async receiveMessage(id:string):Promise<NativeDecision>{
    const mailbox=Object.values(this.config.routes)[0].mailbox
    const response=await this.application.graph(`/v1.0/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(id)}?$select=id,body,from,internetMessageId`,{headers:{Prefer:'IdType="ImmutableId", outlook.body-content-type="text"'}});if(!response.ok)throw new DeliveryError('mail_lookup_failed','authoritative mailbox message is unavailable',503)
    const mail=await response.json() as {id:string;body?:{content:string;contentType:string};from?:{emailAddress?:{address?:string}}}
    const content=mail.body?.content??'',token=/NESTERAI_DECISION:([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/.exec(content)?.[1]
    if(!token)throw new DeliveryError('mail_decision_missing','email reply has no private issued decision token',400)
    const [payload,signature]=token.split('.');if(!nativeEqual(signature,createHmac('sha256',this.config.decisionSecret).update(payload).digest('base64url')))throw new DeliveryError('invalid_mail_decision','email decision token is invalid',403)
    let decision:Record<string,any>;try{decision=JSON.parse(Buffer.from(payload,'base64url').toString())}catch{throw new DeliveryError('invalid_mail_decision','email decision token is invalid',403)}
    const record=await this.journal.read(decision.deliveryId),message=record?.message,route=message&&this.config.routes[message.channelId]
    if(!message||!route||record?.state!=='sent'||decision.actorId!==route.actorId||decision.recipient!==route.recipient||mail.from?.emailAddress?.address?.toLowerCase()!==route.recipient.toLowerCase()||decision.scopeHash!==message.scopeHash||!message.expiresAt||decision.expiresAt!==message.expiresAt||Date.parse(message.expiresAt)<=this.application.now())throw new DeliveryError('mail_decision_scope_mismatch','email decision is expired or outside its issued audience',403)
    // Mailbox possession is proved by the private request token, never From alone.
    const firstLine=content.split(/\r?\n/).find(line=>line.trim())?.trim()??''
    const command=/^(APPROVE|REJECT)$|^(ANSWER)\s+(.+)$/i.exec(firstLine)
    if(mail.body?.contentType?.toLowerCase()!=='text'||!command)throw new DeliveryError('invalid_mail_reply','the first reply line must be exactly APPROVE, REJECT, or ANSWER followed by your clarification',400)
    const action=command[1]?.toUpperCase()==='APPROVE'?'approve':command[1]?.toUpperCase()==='REJECT'?'reject':'clarification'
    if(action==='clarification'&&(!command[3]?.trim()||message.kind!=='clarification')||action!=='clarification'&&message.kind!=='approval')throw new DeliveryError('invalid_mail_reply','reply does not match the issued request',400)
    return {eventId:`email:${this.config.tenantId}:${mail.id}`,actorId:route.actorId,action,message,...(action==='clarification'?{answer:command[3].trim()}:{})}
  }
}
