// Shared by the local setup server and browser. These are navigation states,
// never permissions or evidence that a service is ready.
import {assistantText} from './assistant.js'
export const JOURNEY_STAGES=[
 ['knowledge','Knowledge base ready'],
 ['coding','Set up Sarah'],
 ['boards','Included project board'],
 ['meetings','Set up NesterAI meetings'],
 ['invitation','Set up meeting email'],
 ['integrations','Optional team integrations'],
 ['verify','Verify and create a project']
]
export const SETUP_STAGES=[...JOURNEY_STAGES.map(([id])=>id),'complete']
export const normalizeSetupStage=stage=>stage==='project'?'verify':SETUP_STAGES.includes(stage)?stage:'knowledge'
export const selectedCapabilities=model=>(model.fields?.NESTERAI_CAPABILITIES??'knowledge,development').split(',').filter(Boolean)
export function journeyStages(model){
 const capabilities=selectedCapabilities(model),development=capabilities.includes('development'),meetings=capabilities.includes('meetings')
 return JOURNEY_STAGES.filter(([id])=>!(['coding','boards'].includes(id)&&!development||['meetings','invitation'].includes(id)&&!meetings)).map(([id,label])=>[id,id==='verify'&&!development?'Verify and finish setup':id==='integrations'&&!development?'Optional tools and sources':assistantText(model,label)])
}
export function applicableSetupStage(model,stage){const normalized=normalizeSetupStage(stage),stages=journeyStages(model);if(normalized==='complete'||stages.some(([id])=>id===normalized))return normalized;const index=JOURNEY_STAGES.findIndex(([id])=>id===normalized);return stages.find(([id])=>JOURNEY_STAGES.findIndex(([key])=>key===id)>index)?.[0]??'verify'}
