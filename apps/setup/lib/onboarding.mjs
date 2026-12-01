import {SetupError} from './config.mjs'

import {SETUP_STAGES,normalizeSetupStage} from '../public/setup-stages.js'
export {SETUP_STAGES}
export function onboardingState(setup){
 const saved=setup.onboarding??{}
 return {stage:normalizeSetupStage(saved.stage),deferred:[...new Set((saved.deferred??[]).filter(value=>value==='project'||SETUP_STAGES.includes(value)).map(normalizeSetupStage))].filter(value=>value!=='complete'),finishedAt:saved.finishedAt??null}
}
export async function saveOnboarding(store,body){
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['stage','defer','resume'].includes(key))||!SETUP_STAGES.includes(body.stage)||body.defer!==undefined&&(!Array.isArray(body.defer)||body.defer.some(value=>!SETUP_STAGES.includes(value)||value==='complete'))||body.resume!==undefined&&typeof body.resume!=='boolean')throw new SetupError('invalid_setup_stage','Choose a setup step and optional services to configure later.')
 const {setup}=await store.load(),previous=onboardingState(setup)
 const onboarding={stage:body.stage,deferred:body.defer===undefined?previous.deferred:[...new Set(body.defer)],finishedAt:body.stage==='complete'?new Date().toISOString():body.resume?null:previous.finishedAt}
 await store.saveSetupPatch({onboarding})
 return onboarding
}
