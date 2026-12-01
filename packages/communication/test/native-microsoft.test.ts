import { generateKeyPairSync,sign } from 'node:crypto'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach,describe,expect,it } from 'vitest'
import { TeamsBotCommunicationAdapter } from '../src/teams-native.js'
import { GraphEmailCommunicationAdapter } from '../src/email-native.js'
import type { CommunicationMessage } from '@nester/delivery'

const tenant='11111111-1111-1111-1111-111111111111',app='22222222-2222-2222-2222-222222222222'
const message:CommunicationMessage={id:'approval:1',projectId:'pilot',channelId:'teams:pilot',featureId:'feature:1',scopeHash:'scope:1',kind:'approval',text:'Approve the invoice export scope.',interactionId:'approval:feature:1:scope:1',expiresAt:'2026-11-13T00:00:00Z'}
const now=()=>Date.parse('2026-11-12T12:00:00Z'),directories:string[]=[]
async function directory(){const path=await mkdtemp(join(tmpdir(),'native-channels-'));directories.push(path);return path}
afterEach(async()=>{await Promise.all(directories.splice(0).map(path=>rm(path,{recursive:true,force:true})))})
describe('native Teams connector',()=>{
  it('verifies Microsoft signatures, channel endorsement, tenant and directory actor before returning a scoped decision',async()=>{
    const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048}),jwk={...publicKey.export({format:'jwk'}),kid:'test-key',endorsements:['msteams']}
    let sends=0
    const fetcher:typeof fetch=async input=>{const url=String(input);if(url.includes('oauth2/'))return Response.json({access_token:'native-token',expires_in:3600});if(url.endsWith('openidconfiguration'))return Response.json({issuer:'https://api.botframework.com',jwks_uri:'https://login.botframework.com/v1/.well-known/keys',id_token_signing_alg_values_supported:['RS256']});if(url.endsWith('/keys'))return Response.json({keys:[jwk]});if(url.includes('graph.microsoft.com'))return Response.json({id:'directory-user',mail:'owner@example.test'});sends++;return Response.json({id:'native-activity'})}
    const route={projectId:'pilot',serviceUrl:'https://smba.trafficmanager.net/amer/',conversationId:'conversation',teamId:'team'}
    const adapter=new TeamsBotCommunicationAdapter({tenantId:tenant,clientId:app,clientSecret:'application-secret',journalDirectory:await directory(),routes:{'teams:pilot':route}},{fetch:fetcher,now})
    await adapter.send(message);await adapter.send(message);expect(sends).toBe(1)
    const header=Buffer.from(JSON.stringify({alg:'RS256',kid:'test-key'})).toString('base64url'),payload=Buffer.from(JSON.stringify({iss:'https://api.botframework.com',aud:app,nbf:now()/1000-10,exp:now()/1000+300,serviceurl:route.serviceUrl})).toString('base64url')
    const jwt=`${header}.${payload}.${sign('RSA-SHA256',Buffer.from(`${header}.${payload}`),privateKey).toString('base64url')}`
    const activity={id:'reply',channelId:'msteams',serviceUrl:route.serviceUrl,channelData:{tenant:{id:tenant},team:{id:'team'}},conversation:{id:'conversation'},from:{aadObjectId:'directory-user'},value:{deliveryId:message.id,action:'approve'}}
    expect(await adapter.receive(`Bearer ${jwt}`,activity)).toMatchObject({actorId:'member:owner@example.test',action:'approve',message:{scopeHash:'scope:1'}})
    await expect(adapter.receive(`Bearer ${jwt}`,{...activity,channelData:{tenant:{id:'another-tenant'},team:{id:'team'}}})).rejects.toMatchObject({code:'teams_scope_mismatch'})
    await expect(adapter.receive(`Bearer ${jwt.slice(0,-3)}xxx`,activity)).rejects.toBeDefined()
  })
  it('does not resend an uncertain native activity after restart',async()=>{
    let sends=0;const root=await directory(),fetcher:typeof fetch=async input=>{if(String(input).includes('oauth2/'))return Response.json({access_token:'token',expires_in:3600});sends++;throw new Error('connection lost after acceptance')}
    const config={tenantId:tenant,clientId:app,clientSecret:'secret',journalDirectory:root,routes:{'teams:pilot':{projectId:'pilot',serviceUrl:'https://smba.trafficmanager.net/amer/',conversationId:'conversation',teamId:'team'}}}
    await expect(new TeamsBotCommunicationAdapter(config,{fetch:fetcher,now}).send(message)).rejects.toBeDefined()
    await expect(new TeamsBotCommunicationAdapter(config,{fetch:fetcher,now}).send(message)).rejects.toMatchObject({code:'outcome_unknown'})
    expect(sends).toBe(1)
  })
})
describe('native Microsoft Graph mail',()=>{
  it('reconciles a durable draft and requires its private recipient-bound token for replies',async()=>{
    const sent={...message,channelId:'email:pilot'},drafts:Array<any>=[];let sends=0,reply=''
    const fetcher:typeof fetch=async(input,init)=>{
      const url=new URL(String(input));if(url.hostname==='login.microsoftonline.com')return Response.json({access_token:'token',expires_in:3600})
      if(url.pathname.endsWith('/send')){sends++;return new Response(null,{status:202})}
      if(url.pathname.endsWith('/messages')&&init?.method==='POST'){drafts.push(JSON.parse(String(init.body)));return Response.json({id:'draft-1'})}
      if(url.pathname.endsWith('/messages'))return Response.json({value:[]})
      if(url.pathname.endsWith('/reply-1'))return Response.json({id:'reply-1',from:{emailAddress:{address:'owner@example.test'}},body:{content:reply,contentType:'Text'}})
      return Response.json({id:'draft-1',isDraft:true})
    }
    const config={tenantId:tenant,clientId:app,clientSecret:'secret',journalDirectory:await directory(),routes:{'email:pilot':{projectId:'pilot',mailbox:'bot@example.test',recipient:'owner@example.test',actorId:'member:owner@example.test'}},decisionSecret:'d'.repeat(40),clientState:'s'.repeat(40),subscriptionId:'subscription'}
    const adapter=new GraphEmailCommunicationAdapter(config,{fetch:fetcher,now});await adapter.send(sent);await adapter.send(sent)
    expect(sends).toBe(1);expect(drafts).toHaveLength(1)
    reply=`APPROVE\n${drafts[0].body.content}`
    const notification={subscriptionId:'subscription',clientState:config.clientState,tenantId:tenant,resourceData:{id:'reply-1'}}
    expect(await adapter.receive(notification)).toMatchObject({actorId:'member:owner@example.test',action:'approve'})
    reply=`I do not approve this change.\n${drafts[0].body.content}`
    await expect(adapter.receive(notification)).rejects.toMatchObject({code:'invalid_mail_reply'})
    reply='APPROVE\nNo token, just a spoofed From address.'
    await expect(adapter.receive(notification)).rejects.toMatchObject({code:'mail_decision_missing'})
    await expect(adapter.receive({...notification,clientState:'wrong'})).rejects.toMatchObject({code:'untrusted_mail_notification'})
  })
})
it('serializes two native senders sharing a journal before either can send a duplicate',async()=>{
 let release!:()=>void,entered!:()=>void,sends=0;const waiting=new Promise<void>(resolve=>{release=resolve}),started=new Promise<void>(resolve=>{entered=resolve}),root=await directory()
 const config={tenantId:tenant,clientId:app,clientSecret:'secret',journalDirectory:root,routes:{'teams:pilot':{projectId:'pilot',serviceUrl:'https://smba.trafficmanager.net/amer/',conversationId:'conversation',teamId:'team'}}}
 const fetcher:typeof fetch=async input=>{if(String(input).includes('oauth2/')){entered();await waiting;return Response.json({access_token:'token',expires_in:3600})}sends++;return Response.json({id:'one-native-activity'})}
 const first=new TeamsBotCommunicationAdapter(config,{fetch:fetcher,now}).send(message);await started
 await expect(new TeamsBotCommunicationAdapter(config,{fetch:fetcher,now}).send(message)).rejects.toMatchObject({code:'native_delivery_locked'});release();await first;expect(sends).toBe(1)
})
