import { createHash, randomBytes } from 'node:crypto'
import { SetupError } from './config.mjs'
import { calendarEmail, fetchJson, listAttendeeCalendars, validatedBaseUrl } from './integrations.mjs'

const SCOPE='openid email https://www.googleapis.com/auth/calendar.events.readonly'
const GOOGLE={authorization:'https://accounts.google.com/o/oauth2/v2/auth',token:'https://oauth2.googleapis.com/token',userinfo:'https://openidconnect.googleapis.com/v1/userinfo',events:'https://www.googleapis.com/calendar/v3/calendars/primary/events',calendar:'https://www.googleapis.com/calendar/v3/calendars/primary'}
const hash=value=>createHash('sha256').update(value).digest('hex')
const isEmail=value=>typeof value==='string' && value.length<=254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
const error=(code,message,status=400)=>new SetupError(code,message,status)
const fingerprint=env=>hash(JSON.stringify(['GOOGLE_OAUTH_CLIENT_ID','GOOGLE_OAUTH_CLIENT_SECRET','ATTENDEE_BASE_URL','ATTENDEE_API_KEY'].map(key=>env[key]||'')))
function selections(input={}) {
  const enabled=input.enableScheduling===true
  const dedicated=input.dedicatedAccountConfirmed===true
  if(enabled&&!dedicated) throw error('dedicated_account_required','Confirm that this is a dedicated meeting bot account before enabling scheduling.')
  return {enableScheduling:enabled,dedicatedAccountConfirmed:dedicated}
}
function safeCalendar(row) {
  if(!row || typeof row.id!=='string' || !/^cal_[a-zA-Z0-9_-]+$/.test(row.id)) throw error('invalid_calendar','Attendee returned an invalid calendar identity.',502)
  return row
}
export function createGoogleCalendarFlow({loadConfig,saveConfig,callbackUrl,fetchClient,now=()=>Date.now(),oauthEndpoints,allowInsecureHttp=false,timeoutMs=15000}) {
  if(typeof loadConfig!=='function'||typeof saveConfig!=='function') throw error('invalid_configuration','Calendar setup requires private configuration storage.')
  const callback=validatedBaseUrl(callbackUrl)
  if(!['localhost','127.0.0.1','[::1]'].includes(callback.hostname)) throw error('invalid_callback','Google setup callbacks must use the local installer loopback address.')
  const endpoints={...GOOGLE,...oauthEndpoints}
  for(const endpoint of Object.values(endpoints)) validatedBaseUrl(endpoint,{allowInsecureHttp})
  const options={fetchClient,allowInsecureHttp,timeoutMs}
  const pending=new Map(); const registrations=new Map()
  const env=async()=>{const value=await loadConfig();return value?.env??value}
  const credentials=(config,input={})=>{
    const clientId=input.clientId||config.GOOGLE_OAUTH_CLIENT_ID
    const clientSecret=input.clientSecret||config.GOOGLE_OAUTH_CLIENT_SECRET
    if(!clientId||!clientSecret) throw error('missing_google_client','Create a Google OAuth web application and enter its client ID and secret. Add the exact local redirect URI shown by this installer.')
    if(!config.ATTENDEE_BASE_URL||!config.ATTENDEE_API_KEY) throw error('missing_attendee','Configure and test the Attendee project API before connecting Google Calendar.')
    validatedBaseUrl(config.ATTENDEE_BASE_URL,options)
    return {clientId,clientSecret}
  }
  async function requestToken(fields) {
    const token=await fetchJson(endpoints.token,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields)},options)
    if(typeof token.access_token!=='string'||!token.access_token) throw error('google_token_failed','Google did not provide an access token. Reconnect the dedicated account.',502)
    return token
  }
  async function identity(accessToken,legacy=false) {
    const headers={Authorization:`Bearer ${accessToken}`}
    let email
    try {
      const profile=await fetchJson(endpoints.userinfo,{headers},options)
      if(isEmail(profile.email)&&(profile.email_verified===true||profile.verified_email===true)) email=profile.email.toLowerCase()
    } catch(cause) {if(!legacy) throw cause}
    if(!email && legacy) {
      // Existing broad Calendar tokens can identify the owned primary calendar without a new email grant.
      const primary=await fetchJson(endpoints.calendar,{headers},options)
      if(isEmail(primary.id)) email=primary.id.toLowerCase()
    }
    if(!email) throw error('unverified_mailbox','Google did not verify an account email. Reconnect with the requested email scope.',502)
    const events=new URL(endpoints.events);events.searchParams.set('maxResults','1');events.searchParams.set('singleEvents','true')
    const calendar=await fetchJson(events,{headers},options)
    if(!Array.isArray(calendar.items)) throw error('calendar_access_missing','Google did not confirm primary calendar event access.',502)
    return email
  }
  async function persist(config,row,email,selection,mailboxVerified) {
    safeCalendar(row)
    if(row.state!=='connected') throw error('calendar_disconnected','This calendar is disconnected. Reconnect it before selecting it.')
    if(selection.enableScheduling&&!mailboxVerified) throw error('mailbox_verification_required','Verify the invitation mailbox with Google before enabling scheduling for this existing calendar. The advanced refresh-token path can verify an existing connection.')
    const patch={CALENDAR_ID:row.id,CALENDAR_ACCOUNT_EMAIL:email||'',CALENDAR_SCHEDULING:String(selection.enableScheduling),CALENDAR_ACCOUNT_DEDICATED:String(selection.dedicatedAccountConfirmed)}
    await saveConfig(patch)
    return {calendarId:row.id,email:email||null,state:row.state,schedulingEnabled:selection.enableScheduling,dedicatedAccountConfirmed:selection.dedicatedAccountConfirmed,mailboxVerified}
  }
  async function register(config,credential,refreshToken,email,selection,existingCalendarId) {
    const origin=validatedBaseUrl(config.ATTENDEE_BASE_URL,options).origin
    const deduplicationKey=`nesterai:google:${hash(`${origin}\n${email}`)}`
    const previous=registrations.get(deduplicationKey)
    const operation=(async()=>{
      if(previous) await previous.catch(()=>{})
      const read=()=>listAttendeeCalendars(config,{...options,deduplicationKey})
      let rows=await read(); let row=rows.find(item=>item.deduplication_key===deduplicationKey)
      if(!row && existingCalendarId) {
        const existing=await listAttendeeCalendars(config,options)
        row=existing.find(item=>item.id===existingCalendarId)
        if(!row) throw error('calendar_not_found','The selected existing calendar does not belong to this Attendee project.')
        const previousEmail=calendarEmail(row)||(config.CALENDAR_ID===row.id?config.CALENDAR_ACCOUNT_EMAIL:undefined)
        if(previousEmail && previousEmail.toLowerCase()!==email) throw error('calendar_account_mismatch','The verified Google account differs from the existing calendar mailbox. Choose the matching account.')
      }
      const base=validatedBaseUrl(config.ATTENDEE_BASE_URL,options)
      base.pathname=base.pathname.replace(/\/$/,'')+'/api/v1/calendars'
      const headers={Authorization:`Token ${config.ATTENDEE_API_KEY}`,'Content-Type':'application/json'}
      const metadata={account_email:email,nesterai_account_verified:true,nesterai_managed:true}
      let reused=Boolean(row)
      if(row) {
        safeCalendar(row)
        if(row.platform!=='google'||row.client_id!==credential.clientId) throw error('calendar_client_mismatch','This account already has a managed Attendee calendar using another Google OAuth app. Select the existing connected calendar or use its original OAuth app.')
        const update=new URL(base);update.pathname+=`/${encodeURIComponent(row.id)}`
        row=await fetchJson(update,{method:'PATCH',headers,body:JSON.stringify({client_secret:credential.clientSecret,refresh_token:refreshToken,metadata})},options)
      } else {
        try { row=await fetchJson(base,{method:'POST',headers,body:JSON.stringify({platform:'google',client_id:credential.clientId,client_secret:credential.clientSecret,refresh_token:refreshToken,metadata,deduplication_key:deduplicationKey})},options) }
        catch(cause) {
          // A lost POST response must be reconciled before another registration can be attempted.
          rows=await read();row=rows.find(item=>item.deduplication_key===deduplicationKey)
          if(!row) throw cause
          reused=true
        }
      }
      return {...await persist(config,safeCalendar(row),email,selection,true),reused}
    })()
    registrations.set(deduplicationKey,operation)
    try{return await operation}finally{if(registrations.get(deduplicationKey)===operation)registrations.delete(deduplicationKey)}
  }
  return {
    async start(input={}) {
      const selection=selections(input);const config=await env();const credential=credentials(config)
      for(const [state,flow] of pending) if(flow.expiresAt<=now()) pending.delete(state)
      if(pending.size>=10) throw error('too_many_flows','Finish an existing Google connection before starting another.',429)
      const state=randomBytes(32).toString('base64url');const verifier=randomBytes(48).toString('base64url');const expiresAt=now()+10*60*1000
      pending.set(state,{verifier,expiresAt,fingerprint:fingerprint(config),selection})
      const url=new URL(endpoints.authorization)
      for(const [key,value] of Object.entries({client_id:credential.clientId,redirect_uri:callback.href,response_type:'code',scope:SCOPE,state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',access_type:'offline',prompt:'consent select_account'})) url.searchParams.set(key,value)
      return {authorizationUrl:url.href,expiresAt:new Date(expiresAt).toISOString(),redirectUri:callback.href}
    },
    async callback(input={}) {
      const state=typeof input.state==='string'?input.state:''
      const flow=pending.get(state)
      if(!flow || state.length!==43) throw error('invalid_oauth_state','This Google connection expired or was already used. Start it again.')
      pending.delete(state)
      if(flow.expiresAt<=now()) throw error('expired_oauth_state','This Google connection expired. Start it again.')
      if(input.error) throw error('google_declined','Google Calendar permission was declined. Scheduling remains unchanged.')
      if(typeof input.code!=='string'||!input.code||input.code.length>4096) throw error('missing_oauth_code','Google did not return an authorization code.')
      const config=await env();if(flow.fingerprint!==fingerprint(config)) throw error('configuration_changed','Calendar credentials changed during authorization. Start the connection again.')
      const credential=credentials(config)
      const token=await requestToken({grant_type:'authorization_code',code:input.code,client_id:credential.clientId,client_secret:credential.clientSecret,redirect_uri:callback.href,code_verifier:flow.verifier})
      if(typeof token.refresh_token!=='string'||!token.refresh_token) throw error('missing_refresh_token','Google did not grant offline calendar access. Reconnect and approve consent, or select an existing connected calendar.')
      const email=await identity(token.access_token)
      return register(config,credential,token.refresh_token,email,flow.selection)
    },
    async listCalendars() {
      const config=await env();const rows=await listAttendeeCalendars(config,options)
      return rows.map(row=>({id:row.id,platform:row.platform,state:row.state,email:calendarEmail(row)||null,label:calendarEmail(row)||row.id,mailboxVerified:row.metadata?.nesterai_account_verified===true || (config.CALENDAR_ID===row.id && isEmail(config.CALENDAR_ACCOUNT_EMAIL))}))
    },
    async selectExistingCalendar(calendarId,input={}) {
      const selection=selections(input);const config=await env()
      if(typeof calendarId!=='string'||!/^cal_[a-zA-Z0-9_-]+$/.test(calendarId)) throw error('invalid_calendar','Choose an actual connected Attendee calendar.')
      const rows=await listAttendeeCalendars(config,options);const row=rows.find(item=>item.id===calendarId)
      if(!row) throw error('calendar_not_found','The selected calendar does not belong to this Attendee project.')
      const saved=config.CALENDAR_ID===row.id && isEmail(config.CALENDAR_ACCOUNT_EMAIL)
      const email=calendarEmail(row)||(saved?config.CALENDAR_ACCOUNT_EMAIL.toLowerCase():undefined)
      const verified=row.metadata?.nesterai_account_verified===true || saved
      return {...await persist(config,row,email,selection,verified),reused:true}
    },
    async connectRefreshToken(input={}) {
      const selection=selections(input);const config=await env();const credential=credentials(config,input)
      if(typeof input.refreshToken!=='string'||!input.refreshToken||input.refreshToken.length>16384) throw error('missing_refresh_token','Enter the existing Google refresh token in the advanced connection form.')
      const token=await requestToken({grant_type:'refresh_token',refresh_token:input.refreshToken,client_id:credential.clientId,client_secret:credential.clientSecret})
      const email=await identity(token.access_token,true)
      const existingCalendarId=input.calendarId||config.CALENDAR_ID
      if(existingCalendarId && (typeof existingCalendarId!=='string'||!/^cal_[a-zA-Z0-9_-]+$/.test(existingCalendarId))) throw error('invalid_calendar','Choose an actual existing Attendee calendar.')
      return register(config,credential,input.refreshToken,email,selection,existingCalendarId)
    }
  }
}
