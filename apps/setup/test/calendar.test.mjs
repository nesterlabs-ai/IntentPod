import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { createGoogleCalendarFlow } from '../lib/calendar.mjs'

const servers=[]
afterEach(async()=>{for(const server of servers.splice(0)){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}})
async function fixture(settings={}) {
  const state={calls:[],calendars:[],creates:0,patches:0,saved:[],clock:Date.now()}
  const server=createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;state.calls.push({url:req.url,method:req.method,headers:req.headers,raw})
    const url=new URL(req.url,'http://fixture');let result
    if(url.pathname==='/token') { const form=new URLSearchParams(raw);assert.equal(form.get('client_secret'),'fixture-google-secret');result={access_token:'fixture-access',...(settings.noRefresh?{}:{refresh_token:'fixture-refresh'})} }
    else if(url.pathname==='/userinfo') {if(settings.legacy){res.writeHead(403).end('{}');return}result={email:'bot@example.test',email_verified:settings.unverified!==true}}
    else if(url.pathname==='/primary') result={id:'bot@example.test'}
    else if(url.pathname==='/events') result={items:[]}
    else if(url.pathname==='/api/v1/calendars' && req.method==='GET') { const dedup=url.searchParams.get('deduplication_key');result={results:state.calendars.filter(row=>!dedup||row.deduplication_key===dedup),next:null} }
    else if(url.pathname==='/api/v1/calendars' && req.method==='POST') {const body=JSON.parse(raw);assert.deepEqual(Object.keys(body).sort(),['client_id','client_secret','deduplication_key','metadata','platform','refresh_token']);assert.equal(body.refresh_token,'fixture-refresh');state.creates++;const {client_secret,refresh_token,...safe}=body;result={id:'cal_fixture',state:'connected',...safe};state.calendars.push(result);if(settings.lostCreate){req.socket.destroy();return}}
    else if(url.pathname.startsWith('/api/v1/calendars/')&&req.method==='PATCH') {state.patches++;const body=JSON.parse(raw);assert.deepEqual(Object.keys(body).sort(),['client_secret','metadata','refresh_token']);const row=state.calendars.find(row=>url.pathname.endsWith('/'+row.id));row.metadata=body.metadata;result=row}
    else {res.writeHead(404).end('{}');return}
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(result))
  })
  servers.push(server);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const url=`http://127.0.0.1:${server.address().port}`
  const env={GOOGLE_OAUTH_CLIENT_ID:'fixture-google-client',GOOGLE_OAUTH_CLIENT_SECRET:'fixture-google-secret',ATTENDEE_BASE_URL:url,ATTENDEE_API_KEY:'fixture-attendee-key'}
  const make=(extra={})=>createGoogleCalendarFlow({loadConfig:async()=>({env}),saveConfig:async patch=>{state.saved.push(patch);Object.assign(env,patch)},callbackUrl:'http://127.0.0.1:4567/api/setup/calendar/callback',oauthEndpoints:{authorization:url+'/authorize',token:url+'/token',userinfo:url+'/userinfo',events:url+'/events',calendar:url+'/primary'},now:()=>state.clock,...extra})
  return {state,env,flow:make(),make}
}
async function authorize(flow,input={}) {const start=await flow.start(input);const url=new URL(start.authorizationUrl);return {start,url,complete:()=>flow.callback({state:url.searchParams.get('state'),code:'fixture-code'})}}
test('Google OAuth uses PKCE, one-time state and limited read scopes; stores only verified mailbox and remote calendar identity',async()=>{
  const {flow,state}=await fixture();const auth=await authorize(flow)
  assert.equal(auth.url.searchParams.get('code_challenge_method'),'S256');assert.equal(auth.url.searchParams.get('access_type'),'offline');assert.match(auth.url.searchParams.get('prompt'),/select_account/);assert.equal(auth.url.searchParams.get('scope'),'openid email https://www.googleapis.com/auth/calendar.events.readonly');assert.doesNotMatch(auth.start.authorizationUrl,/fixture-google-secret|fixture-attendee-key/)
  const result=await auth.complete();assert.equal(result.email,'bot@example.test');assert.equal(result.schedulingEnabled,false);assert.equal(result.mailboxVerified,true);assert.equal(state.creates,1)
  const exchange=new URLSearchParams(state.calls.find(call=>call.url==='/token').raw);assert.equal(createHash('sha256').update(exchange.get('code_verifier')).digest('base64url'),auth.url.searchParams.get('code_challenge'))
  assert.equal(exchange.get('redirect_uri'),auth.start.redirectUri);assert.deepEqual(Object.keys(state.saved[0]).sort(),['CALENDAR_ACCOUNT_DEDICATED','CALENDAR_ACCOUNT_EMAIL','CALENDAR_ID','CALENDAR_SCHEDULING']);assert.doesNotMatch(JSON.stringify([result,state.saved]),/fixture-refresh|fixture-access|fixture-google-secret|fixture-attendee-key/)
  await assert.rejects(auth.complete(),{code:'invalid_oauth_state'})
})
test('Scheduling can be enabled only by an explicit dedicated account selection',async()=>{
  const {flow,state}=await fixture();await assert.rejects(flow.start({enableScheduling:true}),{code:'dedicated_account_required'})
  const auth=await authorize(flow,{enableScheduling:true,dedicatedAccountConfirmed:true});assert.equal((await auth.complete()).schedulingEnabled,true);assert.equal(state.saved[0].CALENDAR_ACCOUNT_DEDICATED,'true')
})
test('Expired, unknown and declined authorization cannot connect an account',async()=>{
  const {flow,state}=await fixture();await assert.rejects(flow.callback({state:'unknown',code:'fixture'}),{code:'invalid_oauth_state'});const auth=await authorize(flow);state.clock+=11*60*1000;await assert.rejects(auth.complete(),{code:'expired_oauth_state'});const declined=await authorize(flow);await assert.rejects(flow.callback({state:declined.url.searchParams.get('state'),error:'access_denied'}),{code:'google_declined'});assert.equal(state.calls.length,0)
})
test('Unverified mailbox or missing offline token leaves scheduling untouched',async()=>{
  const unverified=await fixture({unverified:true});await assert.rejects((await authorize(unverified.flow)).complete(),{code:'unverified_mailbox'});assert.equal(unverified.state.creates,0);assert.equal(unverified.state.saved.length,0)
  const noToken=await fixture({noRefresh:true});await assert.rejects((await authorize(noToken.flow)).complete(),{code:'missing_refresh_token'});assert.equal(noToken.state.creates,0)
})
test('Credential changes during OAuth invalidate the callback',async()=>{
  const {flow,env,state}=await fixture();const auth=await authorize(flow);env.ATTENDEE_API_KEY='fixture-changed';await assert.rejects(auth.complete(),{code:'configuration_changed'});assert.equal(state.calls.length,0)
})
test('Reconnecting the same account updates its encrypted remote credentials without duplicating calendars',async()=>{
  const {flow,state,make}=await fixture();await (await authorize(flow)).complete();const other=make();const result=await (await authorize(other)).complete();assert.equal(result.reused,true);assert.equal(state.creates,1);assert.equal(state.patches,1)
})
test('A lost registration response is reconciled by the deterministic remote deduplication key',async()=>{
  const {flow,state}=await fixture({lostCreate:true});const result=await (await authorize(flow)).complete();assert.equal(result.calendarId,'cal_fixture');assert.equal(result.reused,true);assert.equal(state.creates,1)
})
test('Existing connected calendars can be selected without Google reauthorization',async()=>{
  const {flow,state}=await fixture();state.calendars.push({id:'cal_existing',state:'connected',platform:'google',metadata:{account_email:'existing@example.test',nesterai_account_verified:true}})
  const result=await flow.selectExistingCalendar('cal_existing',{enableScheduling:true,dedicatedAccountConfirmed:true});assert.equal(result.email,'existing@example.test');assert.equal(result.reused,true);assert.equal(state.calls.length,1);assert.ok(!state.calls.some(call=>call.url==='/token'))
  await assert.rejects(flow.selectExistingCalendar('cal_unowned'),{code:'calendar_not_found'})
})
test('Existing legacy calendars with an unknown mailbox stay unscheduled until verified',async()=>{
  const {flow,state}=await fixture();state.calendars.push({id:'cal_legacy',state:'connected',platform:'google',metadata:{}})
  const result=await flow.selectExistingCalendar('cal_legacy');assert.equal(result.mailboxVerified,false);assert.equal(result.schedulingEnabled,false)
  await assert.rejects(flow.selectExistingCalendar('cal_legacy',{enableScheduling:true,dedicatedAccountConfirmed:true}),{code:'mailbox_verification_required'})
})
test('Advanced existing refresh token verifies the account without storing the token locally',async()=>{
  const {flow,state}=await fixture();const result=await flow.connectRefreshToken({refreshToken:'fixture-refresh'});assert.equal(result.email,'bot@example.test');assert.equal(state.creates,1);assert.doesNotMatch(JSON.stringify(state.saved),/fixture-refresh/)
})
test('Advanced refresh token reconnects an explicitly selected legacy calendar without making a duplicate',async()=>{
  const {flow,state}=await fixture({legacy:true});state.calendars.push({id:'cal_legacy',state:'connected',platform:'google',client_id:'fixture-google-client',metadata:{}})
  const result=await flow.connectRefreshToken({refreshToken:'fixture-refresh',calendarId:'cal_legacy',enableScheduling:true,dedicatedAccountConfirmed:true});assert.equal(result.email,'bot@example.test');assert.equal(result.calendarId,'cal_legacy');assert.equal(result.mailboxVerified,true);assert.equal(state.creates,0);assert.equal(state.patches,1)
})
test('Callback refuses non-loopback installer surfaces',async()=>{
  const {make}=await fixture();assert.throws(()=>make({callbackUrl:'https://public.example.test/api/setup/calendar/callback'}),{code:'invalid_callback'})
})
