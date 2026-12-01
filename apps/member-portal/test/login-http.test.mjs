import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtemp} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {startMemberServer} from '../server.mjs'

async function fixture(context){
  let clock=Date.now(),email='member@example.test',onIdentity
  const provider=createServer(async(request,response)=>{
    let raw='';for await(const chunk of request)raw+=chunk
    response.setHeader('content-type','application/json')
    if(request.url==='/token'){assert.equal(new URLSearchParams(raw).get('client_secret'),'fixture-login-secret');response.end(JSON.stringify({access_token:'fixture-login-access'}));return}
    if(request.url==='/userinfo'){assert.equal(request.headers.authorization,'Bearer fixture-login-access');await onIdentity?.();response.end(JSON.stringify({email,email_verified:true}));return}
    response.writeHead(404).end('{}')
  })
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve))
  const providerUrl=`http://127.0.0.1:${provider.address().port}`,operatorToken='fixture-member-operator-token-more-than-32'
  const portal=await startMemberServer({host:'127.0.0.1',port:0,env:{MEMBER_PORTAL_INTERNAL_TOKEN:operatorToken,MEMBER_PORTAL_STATE_DIRECTORY:await mkdtemp(join(tmpdir(),'nester-login-http-')),GOOGLE_OAUTH_CLIENT_ID:'fixture-login-client',GOOGLE_OAUTH_CLIENT_SECRET:'fixture-login-secret'},now:()=>clock,loadProjects:async()=>[{id:'pilot',board:{provider:'huly',workspaceId:'workspace',projectId:'native-pilot'}}],loginOptions:{allowHttp:true,now:()=>clock,oauthEndpoints:{authorization:`${providerUrl}/authorize`,token:`${providerUrl}/token`,userinfo:`${providerUrl}/userinfo`}}})
  context.after(async()=>{await portal.close();provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve))})
  const operator=async(path,body)=>fetch(`${portal.origin}/api/operator${path}`,{method:'POST',headers:{authorization:`Bearer ${operatorToken}`,'content-type':'application/json'},body:JSON.stringify(body)})
  const request=async(path,{body,cookie}={})=>fetch(`${portal.origin}/api/member${path}`,{method:body===undefined?'GET':'POST',redirect:'manual',headers:{origin:portal.origin,'content-type':'application/json',...(cookie?{cookie}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})})
  const inviteResponse=await operator('/invitations',{email,projectIds:['pilot'],expiresInHours:1});assert.equal(inviteResponse.status,201)
  const invite=await inviteResponse.json(),token=new URLSearchParams(new URL(invite.inviteUrl).hash.slice(1)).get('invite')
  const accepted=await request('/session',{body:{token}});assert.equal(accepted.status,200)
  const first=await accepted.json(),cookie=accepted.headers.get('set-cookie').split(';')[0]
  const logout=await fetch(`${portal.origin}/api/member/logout`,{method:'POST',headers:{origin:portal.origin,cookie,'x-csrf-token':first.csrfToken,'content-type':'application/json'},body:'{}'});assert.equal(logout.status,200)
  const start=async()=>{
    const response=await request('/auth/google/start',{body:{}});assert.equal(response.status,200)
    const authorization=new URL((await response.json()).authorizationUrl),browserCookie=response.headers.get('set-cookie').split(';')[0]
    assert.equal(authorization.searchParams.get('scope'),'openid email');assert.match(response.headers.get('set-cookie'),/SameSite=Lax/)
    return {authorization,browserCookie,callback:(error)=>request(`/auth/google/callback?state=${encodeURIComponent(authorization.searchParams.get('state'))}${error?`&error=${error}`:'&code=fixture-login-code'}`,{cookie:browserCookie})}
  }
  return {portal,request,start,invite,operator,advance:milliseconds=>{clock+=milliseconds},setEmail:value=>{email=value},onIdentity:callback=>{onIdentity=callback}}
}

test('identity-only Google sign-in restores an accepted account after its invitation acceptance deadline',async context=>{
  const f=await fixture(context);f.advance(2*60*60*1000)
  const auth=await f.start(),callback=await auth.callback()
  assert.equal(callback.status,303);assert.equal(callback.headers.get('location'),'/members')
  const cookie=callback.headers.getSetCookie().map(value=>value.split(';')[0]).find(value=>value.split('=')[1])
  const session=await f.request('/session',{cookie});assert.equal(session.status,200);assert.equal((await session.json()).member.email,'member@example.test')
  assert.equal((await auth.callback()).status,400)
})

test('unknown identities and a Google policy denial return to the member guide without registering or authenticating anyone',async context=>{
  const f=await fixture(context);f.setEmail('uninvited@example.test')
  const unknown=await(await f.start()).callback();assert.equal(unknown.status,303);assert.equal(unknown.headers.get('location'),'/members?login_error=member_not_invited')
  const blocked=await(await f.start()).callback('admin_policy_enforced');assert.equal(blocked.status,303);assert.equal(blocked.headers.get('location'),'/members?login_error=provider_policy')
  assert.equal((await f.request('/session')).status,401)
})

test('invitation revocation during Google identity verification prevents a new member session',async context=>{
  const f=await fixture(context)
  f.onIdentity(async()=>{assert.equal((await f.operator(`/invitations/${f.invite.invitation.id}/revoke`,{})).status,200)})
  const result=await(await f.start()).callback()
  assert.equal(result.status,303);assert.equal(result.headers.get('location'),'/members?login_error=member_not_invited')
  assert.equal(result.headers.getSetCookie().some(value=>/^nesterai_member_[a-f0-9]+=[^;]/.test(value)),false)
})
