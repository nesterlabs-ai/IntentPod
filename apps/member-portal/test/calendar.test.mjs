import { afterEach,test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { createMemberCalendarFlow, createMemberGoogleLoginFlow, MEMBER_GOOGLE_SCOPES, memberMeetingUrl } from '../calendar.mjs'

const servers=[]
afterEach(async()=>{for(const server of servers.splice(0)){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}})
async function fixture(settings={}) {
  const members={one:{id:'one',email:'member@example.test',projectIds:['project-one'],progress:'preserved'},two:{id:'two',email:'other@example.test'}}
  const credentials=new Map();const writes=[];const state={clock:Date.parse('2026-11-02T10:00:00Z'),calls:[],refreshes:0,revocations:0,active:true}
  const store={getMember:async id=>members[id],updateMember:async(id,patch)=>Object.assign(members[id],patch),getCredential:async(id,provider)=>credentials.get(id+':'+provider),setCredential:async(id,provider,value)=>{writes.push({id,provider,value});credentials.set(id+':'+provider,value)},deleteCredential:async(id,provider)=>credentials.delete(id+':'+provider)}
  const server=createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;state.calls.push({url:req.url,method:req.method,headers:req.headers,raw});const url=new URL(req.url,'http://fixture');let value
    if(url.pathname==='/token'){
      const fields=new URLSearchParams(raw);assert.equal(fields.get('client_secret'),'fixture-google-client-secret')
      if(fields.get('grant_type')==='refresh_token'){state.refreshes++;assert.equal(fields.get('refresh_token'),'fixture-refresh');if(settings.invalidRefresh){res.writeHead(400,{'Content-Type':'application/json'}).end(JSON.stringify({error:'invalid_grant',error_description:'fixture-secret-never-return'}));return}value={access_token:'fixture-access-rotated',refresh_token:'fixture-refresh-rotated',expires_in:3600}}
      else value={access_token:'fixture-access',refresh_token:'fixture-refresh',expires_in:3600,scope:MEMBER_GOOGLE_SCOPES.join(' ')}
    }else if(url.pathname==='/userinfo'){if(settings.revokeAt==='userinfo')state.active=false;value={email:settings.email||'member@example.test',email_verified:settings.verified!==false}}
    else if(url.pathname==='/events'){
      if(url.searchParams.get('maxResults')==='1')value={items:[]}
      else if(settings.large){res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({items:[],noise:'x'.repeat(2*1024*1024)}));return}
      else {if(settings.revokeAt==='list')state.active=false;value={items:[{id:'event-one',summary:'Team planning',start:{dateTime:'2026-11-02T11:00:00Z'},end:{dateTime:'2026-11-02T12:00:00Z'},hangoutLink:'https://meet.google.com/abc-defg-hij',attendees:[{email:'private-person@example.test'}],organizer:{email:'organization@example.test'},description:'Do not return the whole description'},{id:'cancelled',status:'cancelled',start:{dateTime:'2026-11-02T11:00:00Z'},end:{dateTime:'2026-11-02T12:00:00Z'}}],...(settings.pagination?{nextPageToken:url.searchParams.get('pageToken')||'fixture-next'}:{})}}
    }else if(url.pathname==='/events/event-one'){if(settings.revokeAt==='event')state.active=false;value={id:'event-one',summary:'Team planning',start:{dateTime:'2026-11-02T11:00:00Z'},end:{dateTime:'2026-11-02T12:00:00Z'},location:'https://example.test/not-a-meeting https://fixture.zoom.us/j/123456789?pwd=fixture-password'}}
    else if(url.pathname==='/revoke'){state.revocations++;assert.equal(new URLSearchParams(raw).get('token'),'fixture-refresh');res.writeHead(200).end();return}
    else{res.writeHead(404).end('{}');return}
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(value))
  })
  servers.push(server);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`
  const env={GOOGLE_OAUTH_CLIENT_ID:'fixture-google-client',GOOGLE_OAUTH_CLIENT_SECRET:'fixture-google-client-secret',CALENDAR_ID:'operator-calendar-preserved',CALENDAR_SCHEDULING:'false'}
  const input={memberId:'one',sessionId:'session-one'}
  const flow=createMemberCalendarFlow({store,loadOperatorConfig:async()=>env,authorizeSession:async({memberId,sessionId})=>state.active&&sessionId==='session-'+memberId?members[memberId]:undefined,callbackUrl:base+'/api/member/calendar/callback',fetchClient:fetch,now:()=>state.clock,allowHttp:true,oauthEndpoints:{authorization:base+'/authorize',token:base+'/token',userinfo:base+'/userinfo',events:base+'/events',revoke:base+'/revoke'}})
  const authorize=async()=>{const start=await flow.start(input);const url=new URL(start.authorizationUrl);return {start,url,complete:()=>flow.callback({state:url.searchParams.get('state'),code:'fixture-code',sessionId:input.sessionId})}}
  const login=createMemberGoogleLoginFlow({loadOperatorConfig:async()=>env,callbackUrl:base+'/api/member/auth/google/callback',now:()=>state.clock,allowHttp:true,oauthEndpoints:{authorization:base+'/authorize',token:base+'/token',userinfo:base+'/userinfo'}})
  return {flow,login,state,members,credentials,writes,env,input,authorize}
}
test('Personal Google connection uses shared app credentials and verifies the invited account with PKCE',async()=>{
  const f=await fixture();const auth=await f.authorize();assert.equal(auth.url.searchParams.get('scope'),MEMBER_GOOGLE_SCOPES.join(' '));assert.equal(auth.url.searchParams.get('login_hint'),'member@example.test');assert.equal(auth.url.searchParams.get('code_challenge_method'),'S256');assert.doesNotMatch(auth.start.authorizationUrl,/fixture-google-client-secret/)
  const connected=await auth.complete();assert.equal(connected.state,'connected');assert.equal(connected.email,'member@example.test');assert.equal(f.writes.length,1);assert.equal(f.writes[0].provider,'google');assert.doesNotMatch(JSON.stringify(connected),/fixture-access|fixture-refresh/)
  const fields=new URLSearchParams(f.state.calls.find(call=>call.url==='/token').raw);assert.equal(createHash('sha256').update(fields.get('code_verifier')).digest('base64url'),auth.url.searchParams.get('code_challenge'));assert.equal(fields.get('redirect_uri'),auth.start.redirectUri)
  assert.equal(f.env.CALENDAR_ID,'operator-calendar-preserved');assert.equal(f.env.CALENDAR_SCHEDULING,'false');assert.equal(f.members.one.progress,'preserved');assert.ok(f.state.calls.every(call=>!call.url.includes('api/v1/calendars')))
})
test('Google rejects a different or unverified account without saving personal credentials',async()=>{
  for(const settings of [{email:'different@example.test'},{verified:false}]){const f=await fixture(settings);await assert.rejects((await f.authorize()).complete(),{code:'account_mismatch'});assert.equal(f.writes.length,0)}
})
test('OAuth state is single-use, expires, and stays bound to the initiating member session',async()=>{
  const f=await fixture();const auth=await f.authorize();await assert.rejects(f.flow.callback({state:auth.url.searchParams.get('state'),code:'fixture-code',sessionId:'session-two'}),{code:'oauth_session_mismatch'});await auth.complete();await assert.rejects(auth.complete(),{code:'invalid_oauth_state'});const expired=await f.authorize();f.state.clock+=600001;await assert.rejects(expired.complete(),{code:'invalid_oauth_state'})
})
test('Provider policy and declined consent preserve onboarding progress in a distinct pending state',async()=>{
  for(const [error,reason]of [['admin_policy_enforced','provider_policy'],['access_denied','consent_declined']]){const f=await fixture();const auth=await f.authorize();const result=await f.flow.callback({state:auth.url.searchParams.get('state'),sessionId:f.input.sessionId,error});assert.equal(result.state,'awaiting_provider_approval');assert.equal(result.reason,reason);assert.equal(f.members.one.progress,'preserved');assert.equal(f.state.calls.length,0);assert.equal(f.writes.length,0)}
})
test('Upcoming primary-calendar events exclude attendee lists and arbitrary links',async()=>{
  const f=await fixture();await(await f.authorize()).complete();const result=await f.flow.listEvents(f.input);assert.equal(result.events.length,1);assert.equal(result.events[0].meetingProvider,'google_meet');assert.equal(result.events[0].title,'Team planning');assert.doesNotMatch(JSON.stringify(result),/private-person|organization@example|description|fixture-access/)
  const call=f.state.calls.find(call=>call.url.startsWith('/events?')&&new URL(call.url,'http://fixture').searchParams.get('maxResults')==='100');const url=new URL(call.url,'http://fixture');assert.ok(url.searchParams.has('timeMin'));assert.ok(url.searchParams.has('timeMax'));assert.equal(url.searchParams.get('singleEvents'),'true')
  const selected=await f.flow.getEvent({...f.input,eventId:'event-one'});assert.equal(selected.meetingProvider,'zoom');await assert.rejects(f.flow.getEvent({...f.input,eventId:'../other-calendar'}),{code:'invalid_event'})
})
test('Event pagination and payload size are bounded',async()=>{
  const repeated=await fixture({pagination:true});await(await repeated.authorize()).complete();await assert.rejects(repeated.flow.listEvents(repeated.input),{code:'provider_response'})
  const large=await fixture({large:true});await(await large.authorize()).complete();await assert.rejects(large.flow.listEvents(large.input),{code:'provider_response_limit'})
  await assert.rejects(repeated.flow.listEvents({...repeated.input,timeMin:'2020-01-01',timeMax:'2030-01-01'}),{code:'invalid_time_range'})
})
test('Refresh rotation is serialized and persisted through encrypted credential storage',async()=>{
  const f=await fixture();await(await f.authorize()).complete();f.state.clock+=3600000;await Promise.all([f.flow.listEvents(f.input),f.flow.listEvents(f.input)]);assert.equal(f.state.refreshes,1);assert.equal(f.credentials.get('one:google').refreshToken,'fixture-refresh-rotated');assert.equal(f.writes.length,2)
})
test('A revoked Google grant becomes reconnect-required without exposing provider error bodies',async()=>{
  const f=await fixture({invalidRefresh:true});await(await f.authorize()).complete();f.state.clock+=3600000;await assert.rejects(f.flow.listEvents(f.input),error=>error.code==='provider_reauthorization_required'&&!error.message.includes('fixture-secret'));assert.equal(f.members.one.google.state,'needs_reconnect');assert.equal(f.credentials.size,0)
})
test('Disconnect deletes only the signed-in member credential, optionally revokes, and invalidates pending OAuth',async()=>{
  const f=await fixture();await(await f.authorize()).complete();f.credentials.set('two:google',{refreshToken:'other-member'});const pending=await f.authorize();const result=await f.flow.disconnect({...f.input,revoke:true});assert.equal(result.revocation,'revoked');assert.equal(f.state.revocations,1);assert.equal(f.credentials.has('one:google'),false);assert.equal(f.credentials.has('two:google'),true);await assert.rejects(pending.complete(),{code:'invalid_oauth_state'});assert.equal(f.env.CALENDAR_ID,'operator-calendar-preserved')
})
test('Meeting URLs admit supported video providers and reject credentials, lookalike hosts and generic links',()=>{
  assert.equal(memberMeetingUrl('https://teams.microsoft.com/l/meetup-join/fixture').meetingProvider,'teams');assert.equal(memberMeetingUrl('https://zoom.us.evil.test/j/123'),null);assert.equal(memberMeetingUrl('https://user:secret@zoom.us/j/123'),null);assert.equal(memberMeetingUrl('https://calendar.google.com'),null);assert.equal(memberMeetingUrl('http://meet.google.com/abc-defg-hij'),null)
})
test('Calendar credentials and events cannot be returned after the initiating session is revoked during provider requests',async()=>{
  const callback=await fixture({revokeAt:'userinfo'});await assert.rejects((await callback.authorize()).complete(),{code:'member_session_required'});assert.equal(callback.writes.length,0)
  for(const phase of ['list','event']){const f=await fixture({revokeAt:phase});await(await f.authorize()).complete();await assert.rejects(phase==='list'?f.flow.listEvents(f.input):f.flow.getEvent({...f.input,eventId:'event-one'}),{code:'member_session_required'})}
})
test('Member re-login requests identity only and returns a verified email without saving credentials or calendar permissions',async()=>{
  const f=await fixture();const input={browserId:'fixture-browser-identity-one'};const start=await f.login.start(input);const url=new URL(start.authorizationUrl);assert.equal(url.searchParams.get('scope'),'openid email');assert.equal(url.searchParams.has('access_type'),false);assert.equal(url.searchParams.get('code_challenge_method'),'S256')
  assert.deepEqual(await f.login.callback({...input,state:url.searchParams.get('state'),code:'fixture-code'}),{email:'member@example.test'});assert.equal(f.writes.length,0);assert.deepEqual(f.state.calls.map(call=>call.url),['/token','/userinfo']);assert.doesNotMatch(JSON.stringify(f.members),/fixture-access|fixture-refresh/)
})
test('Member re-login rejects a different browser, replay, expiry and unverified identity',async()=>{
  const f=await fixture();const input={browserId:'fixture-browser-identity-one'};const start=await f.login.start(input);const state=new URL(start.authorizationUrl).searchParams.get('state')
  await assert.rejects(f.login.callback({browserId:'fixture-browser-identity-two',state,code:'fixture-code'}),{code:'oauth_browser_mismatch'});await f.login.callback({...input,state,code:'fixture-code'});await assert.rejects(f.login.callback({...input,state,code:'fixture-code'}),{code:'invalid_oauth_state'})
  const expired=await f.login.start(input);f.state.clock+=600001;await assert.rejects(f.login.callback({...input,state:new URL(expired.authorizationUrl).searchParams.get('state'),code:'fixture-code'}),{code:'invalid_oauth_state'})
  const unverified=await fixture({verified:false});const invalid=await unverified.login.start(input);await assert.rejects(unverified.login.callback({...input,state:new URL(invalid.authorizationUrl).searchParams.get('state'),code:'fixture-code'}),{code:'unverified_email'})
})
