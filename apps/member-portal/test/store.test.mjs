import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createMemberStore } from '../store.mjs'

async function fixture(options={}){const directory=await mkdtemp(join(tmpdir(),'nesterai-member-store-'));const store=createMemberStore({directory,...options});await store.initialize();return {directory,store,async close(){await rm(directory,{recursive:true,force:true})}}}
async function invite(store,email='member@example.test',expiresAt=new Date(Date.now()+3600000).toISOString()){const created=await store.createInvitation({email,projectIds:['pilot'],expiresAt});return {...created,...await store.exchangeInvitation(created.token)}}

test('invitation and session capabilities are hashed while provider credentials and CSRF survive encrypted restart',async()=>{
  const f=await fixture()
  try{const member=await invite(f.store);const credentials={accessToken:'private-google-access-token',refreshToken:'private-google-refresh-token'};await f.store.setCredential(member.member.id,'google',credentials);const persisted=await readFile(join(f.directory,'members.json'),'utf8');for(const secret of [member.token,member.sessionToken,member.session.csrfToken,credentials.accessToken,credentials.refreshToken])assert.equal(persisted.includes(secret),false);assert.equal((await stat(f.directory)).mode&0o777,0o700);assert.equal((await stat(join(f.directory,'encryption.key'))).mode&0o777,0o600);const restarted=createMemberStore({directory:f.directory});await restarted.initialize();assert.equal((await restarted.getSession(member.sessionToken)).member.email,'member@example.test');assert.deepEqual(await restarted.getCredential(member.member.id,'google'),credentials)}finally{await f.close()}
})
test('one-use redemption is atomic, invitation acceptance expiry does not expire membership, and revocation ends every session',async()=>{
  let clock=Date.now();const f=await fixture({now:()=>clock,sessionLifetimeMs:3600000})
  try{const invitation=await f.store.createInvitation({email:'MEMBER@example.test',projectIds:['pilot'],expiresAt:new Date(clock+60000).toISOString()});const attempts=await Promise.allSettled([f.store.exchangeInvitation(invitation.token),f.store.exchangeInvitation(invitation.token)]);assert.equal(attempts.filter(result=>result.status==='fulfilled').length,1);const accepted=attempts.find(result=>result.status==='fulfilled').value;clock+=120000;assert.ok(await f.store.getSession(accepted.sessionToken));assert.ok(await f.store.findMemberByEmail('member@example.test'));const resumed=await f.store.createSessionForMember(accepted.member.id);await f.store.revokeInvitation(invitation.invitation.id);assert.equal(await f.store.getSession(accepted.sessionToken),undefined);assert.equal(await f.store.getSession(resumed.sessionToken),undefined);assert.equal(await f.store.findMemberByEmail('member@example.test'),undefined)}finally{await f.close()}
})
test('expired unredeemed links fail, sessions expire independently, and Google login cannot create uninvited members',async()=>{
  let clock=Date.now();const f=await fixture({now:()=>clock,sessionLifetimeMs:60000})
  try{const invitation=await f.store.createInvitation({email:'expired@example.test',projectIds:['pilot'],expiresAt:new Date(clock+1000).toISOString()});clock+=2000;await assert.rejects(f.store.exchangeInvitation(invitation.token),{code:'invitation_invalid'});assert.equal(await f.store.findMemberByEmail('outsider@example.test'),undefined);await assert.rejects(f.store.createSessionForMember('outsider'),{code:'member_not_invited'});const member=await invite(f.store,'member@example.test',new Date(clock+3600000).toISOString());clock+=61000;assert.equal(await f.store.getSession(member.sessionToken),undefined);assert.ok(await f.store.getMember(member.member.id))}finally{await f.close()}
})
test('tampered ciphertext and missing encryption keys fail closed without regenerating account state',async()=>{
  const f=await fixture()
  try{const member=await invite(f.store);await f.store.setCredential(member.member.id,'google',{refreshToken:'private-token'});const path=join(f.directory,'members.json');const data=JSON.parse(await readFile(path,'utf8'));const key=Object.keys(data.credentials)[0];data.credentials[key].tag=Buffer.alloc(16).toString('base64');await writeFile(path,JSON.stringify(data),{mode:0o600});await assert.rejects(f.store.getCredential(member.member.id,'google'),{code:'credential_unavailable'});await unlink(join(f.directory,'encryption.key'));await assert.rejects(createMemberStore({directory:f.directory}).initialize(),{code:'encryption_key_missing'})}finally{await f.close()}
})
test('operator progress cannot fake connection proof or grant workspace roles',async()=>{
  const f=await fixture()
  try{const member=await invite(f.store);const request=await f.store.createRequest(member.member.id,'slack','Workspace app approval needed');await assert.rejects(f.store.setRequestStatus(request.id,'resolved'),{code:'connection_not_verified'});await assert.rejects(f.store.setRequestStatus(request.id,'approved',{capability:'workspace_admin'}),{code:'invalid_capability'});await f.store.setRequestStatus(request.id,'approved',{capability:'slack_install'});assert.equal(await f.store.hasCapability(member.member.id,'slack_install'),true);assert.equal(await f.store.hasCapability(member.member.id,'workspace_admin'),false);await f.store.revokeInvitation(member.invitation.id);assert.equal(await f.store.hasCapability(member.member.id,'slack_install'),false)}finally{await f.close()}
})
test('durable submissions and portal messages reject reused identity with changed content',async()=>{
  const f=await fixture()
  try{const member=await invite(f.store);const first=await f.store.beginOperation(member.member.id,'pilot','nonce','meeting',{url:'https://meet.google.com/abc-defg-hij'});assert.equal(first.fresh,true);assert.equal((await f.store.markOperationAttempted(first.operation.id)).acquired,true);assert.equal((await f.store.markOperationAttempted(first.operation.id)).acquired,false);await assert.rejects(f.store.beginOperation(member.member.id,'pilot','nonce','meeting',{url:'https://meet.google.com/aaa-bbbb-ccc'}),{code:'idempotency_conflict'});const message={id:'notice',projectId:'pilot',featureId:'feature',scopeHash:'hash',kind:'progress',text:'Implementation is in review.',channelId:'portal:pilot'};assert.deepEqual(await f.store.putMessage(message),await f.store.putMessage({...message}));await assert.rejects(f.store.putMessage({...message,text:'Different'}),{code:'idempotency_conflict'});assert.equal((await f.store.listMessages(['other'])).length,0);assert.equal((await f.store.listMessages(['pilot'])).length,1)}finally{await f.close()}
})
test('a new invitation for the same email continues the member, and each invitation remains a separately revocable grant',async()=>{
  const f=await fixture()
  try{
    const expiresAt=new Date(Date.now()+3600000).toISOString()
    const first=await f.store.createInvitation({email:'Owner@example.test',projectIds:['pilot'],expiresAt}),signedIn=await f.store.exchangeInvitation(first.token)
    await f.store.updateMember(signedIn.member.id,{displayName:'Fixture owner'})
    const second=await f.store.createInvitation({email:'owner@example.test',projectIds:['studio'],expiresAt}),again=await f.store.exchangeInvitation(second.token)
    assert.equal(again.member.id,signedIn.member.id,'the same member identity continues')
    assert.deepEqual([...again.member.projectIds].sort(),['pilot','studio'])
    assert.equal((await f.store.getMember(signedIn.member.id)).displayName,'Fixture owner')
    assert.equal((await f.store.findMemberByEmail('owner@example.test')).id,signedIn.member.id,'no duplicate identity for Google sign-in')
    await assert.rejects(f.store.updateMember(signedIn.member.id,{invitationIds:[]}),{code:'invalid_member_patch'})

    // Revoking the second invitation removes only its project and its sessions.
    await f.store.revokeInvitation(second.invitation.id)
    assert.deepEqual((await f.store.getMember(signedIn.member.id)).projectIds,['pilot'])
    assert.equal(await f.store.getSessionById(again.session.id),undefined)
    assert.ok(await f.store.getSessionById(signedIn.session.id))
    // Revoking the original leaves the member without grants, so access ends.
    await f.store.revokeInvitation(first.invitation.id)
    assert.equal(await f.store.getMember(signedIn.member.id),undefined)
    // A different email still gets its own member.
    const other=await f.store.createInvitation({email:'other@example.test',projectIds:['pilot'],expiresAt})
    assert.notEqual((await f.store.exchangeInvitation(other.token)).member.id,signedIn.member.id)
  }finally{await f.close()}
})
