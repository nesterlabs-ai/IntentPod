import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createConfigStore,validateValue} from '../lib/config.mjs'
import {saveOnboarding,onboardingState} from '../lib/onboarding.mjs'
import {createSetupState,mergeServerState,renderSetupHtml} from '../public/app.js'
import {activeJourneyStage} from '../public/setup-journey.js'

test('assistant name and saved setup resume across reopening without changing identities, credentials or connection evidence',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'intentpod-assistant-'));t.after(()=>rm(directory,{recursive:true,force:true}))
 const options={directory,sourceRoot:resolve(import.meta.dirname,'../../..')},store=createConfigStore(options)
 await store.initialize();await store.update({fields:{NESTERAI_CAPABILITIES:'knowledge,development'},step:'dashboard'})
 await saveOnboarding(store,{stage:'boards',defer:['coding']})
 await store.saveSetupPatch({checks:{telegram:{kind:'telegram',status:'connected'}}})
 const before=await store.load()
 await store.update({fields:{NESTERAI_ASSISTANT_NAME:'Luma & Co.'}})
 const reopened=createConfigStore(options);await reopened.initialize();const after=await reopened.load(),snapshot=await reopened.publicState()
 assert.equal(after.env.NESTERAI_ASSISTANT_NAME,'Luma & Co.');assert.equal(after.env.COORDINATOR_INTERNAL_TOKEN,before.env.COORDINATOR_INTERNAL_TOKEN)
 assert.equal(after.setup.installationId,before.setup.installationId);assert.equal(snapshot.step,'dashboard');assert.equal(snapshot.checks.telegram.status,'connected')
 const progress=onboardingState(after.setup);assert.equal(progress.stage,'boards');assert.deepEqual(progress.deferred,['coding'])
 assert.deepEqual(JSON.parse(await readFile(join(directory,'runtime','assistant.json'),'utf8')),{name:'Luma & Co.'})
 const model=mergeServerState(createSetupState(),{...snapshot,onboarding:progress});model.step=3
 assert.equal(activeJourneyStage(model),'boards')
 for(const page of ['models','deploy']){model.ui.page=page;assert.match(renderSetupHtml(model),/data-env-field="NESTERAI_ASSISTANT_NAME"/);assert.match(renderSetupHtml(model),/Luma &amp; Co\./)}
 await reopened.update({fields:{NESTERAI_ASSISTANT_NAME:''}})
 assert.deepEqual(JSON.parse(await readFile(join(directory,'runtime','assistant.json'),'utf8')),{name:'NesterAI'})
})
test('assistant names reject markup, control characters and oversized input without treating a label as configuration',()=>{
 for(const value of ['<script>name</script>','Name\nInstructions','Name\u202e','x'.repeat(61),{},null])assert.throws(()=>validateValue('NESTERAI_ASSISTANT_NAME',value),{code:'invalid_assistant_name'})
 assert.equal(validateValue('NESTERAI_ASSISTANT_NAME','  Luma  '),'Luma')
})
