import test from 'node:test'
import assert from 'node:assert/strict'
import {createSetupState,renderSetupHtml} from '../public/app.js'
import {navigateConfiguration,restoreConfigurationRoute,configurationHash} from '../public/setup-navigation.js'
import {onboardingState} from '../lib/onboarding.mjs'

test('every guide handoff preserves its return step through a full-page reload',()=>{
 for(const [stage,target]of [
  ['coding',{page:'coding'}],['boards',{page:'integrations',integration:'boards',providerMode:'local'}],
  ['meetings',{page:'integrations',integration:'attendee',providerMode:'cloud'}],
  ['invitation',{page:'integrations',integration:'google',calendar:true}],
  ['integrations',{page:'integrations',integration:'slack'}],['verify',{page:'models'}]
 ]){
  const base=createSetupState();base.step=3;base.fields.NESTERAI_CAPABILITIES='knowledge,meetings,development';base.onboarding.stage=stage;base.ui.guideStage=stage
  const next=navigateConfiguration(base,target),reloaded=restoreConfigurationRoute({...createSetupState(),step:3,fields:base.fields},configurationHash(next.ui))
  assert.equal(reloaded.ui.page,target.page);assert.equal(reloaded.ui.guideReturn,stage)
  assert.match(renderSetupHtml(reloaded),/Return to setup and continue/)
 }
})
test('knowledge enrichment returns to its own tab as well as the original setup stage',()=>{
 let state={...createSetupState(),step:3};state.ui.guideStage='knowledge'
 state=navigateConfiguration(state,{page:'knowledge-bases',knowledgeView:'enrich'})
 state=navigateConfiguration(state,{page:'integrations',integration:'notion'})
 const reloaded=restoreConfigurationRoute({...createSetupState(),step:3},configurationHash(state.ui))
 assert.equal(reloaded.ui.integrationReturn,'knowledge');assert.equal(reloaded.ui.guideReturn,'knowledge')
 assert.match(renderSetupHtml(reloaded),/Back to Knowledge bases/)
 const returned=navigateConfiguration(reloaded,{page:'knowledge-bases',knowledgeView:'enrich'})
 assert.equal(returned.ui.knowledgeView,'enrich');assert.equal(returned.ui.guideReturn,'knowledge')
})
test('legacy project-stage bookmarks and persisted progress migrate to verification without creating projects',()=>{
 const migrated=onboardingState({onboarding:{stage:'project',deferred:['meetings','project','unknown']}})
 assert.equal(migrated.stage,'verify');assert.deepEqual(migrated.deferred,['meetings','verify'])
 const state=restoreConfigurationRoute({...createSetupState(),step:3},'#setup/project')
 assert.equal(state.ui.guideStage,'verify');assert.equal(state.projects.length,0)
 assert.doesNotMatch(renderSetupHtml(state),/data-project-field="repository"/)
 assert.equal(restoreConfigurationRoute(state,'#integrations/slack?setup=unknown').ui.guideReturn,undefined)
})
