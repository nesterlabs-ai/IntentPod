import test from 'node:test'
import assert from 'node:assert/strict'
import {inactiveFoundationServices} from '../../../tools/cli/compose-policy.mjs'

test('workspace profile changes stop legacy connectors and disabled capture without stopping membership or the portal',()=>{
  const disabled=inactiveFoundationServices('workspace',{MEMBER_MEETING_CAPTURE_ENABLED:'false'})
  assert.ok(disabled.includes('meeting-ingest'))
  assert.ok(disabled.includes('slack-connector'))
  assert.equal(disabled.includes('knowledge-authority'),false)
  assert.equal(disabled.includes('member-portal'),false)
  assert.equal(inactiveFoundationServices('workspace',{MEMBER_MEETING_CAPTURE_ENABLED:'true'}).includes('meeting-ingest'),false)
  assert.deepEqual(inactiveFoundationServices('foundation'),[])
  assert.deepEqual(inactiveFoundationServices('custom-profile'),[])
})
test('disabling live participation stops its service and enabling it preserves normal core isolation',()=>{
 assert.ok(inactiveFoundationServices('core',{LIVE_MEETING_ENABLED:'false'}).includes('live-meeting'))
 assert.ok(inactiveFoundationServices('core,participation',{LIVE_MEETING_ENABLED:'true'}).includes('slack-connector'))
})

test('disabling private execution stops the trusted supervisor while an enabled profile preserves it',()=>{assert.ok(inactiveFoundationServices('core',{NESTERAI_ISOLATION_ENABLED:'false'}).includes('execution-supervisor'));assert.equal(inactiveFoundationServices('core,isolation',{NESTERAI_ISOLATION_ENABLED:'true'}).includes('execution-supervisor'),false)})
