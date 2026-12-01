import {SETUP_STAGES,normalizeSetupStage,applicableSetupStage} from './setup-stages.js'
const pages=['dashboard','first-use','projects','new-project','knowledge-bases','meetings','coding','members','integrations','models','deploy']
export function configurationHash(ui){
 const path=ui.page==='dashboard'?'setup/'+normalizeSetupStage(ui.guideStage):ui.page==='integrations'?'integrations/'+(ui.integration??'catalog'):ui.page==='knowledge-bases'?'knowledge-bases/'+(ui.knowledgeView??'shared'):ui.page
 const query=new URLSearchParams()
 if(ui.page!=='dashboard'&&ui.guideReturn)query.set('setup',normalizeSetupStage(ui.guideReturn))
 if(ui.integrationReturn==='knowledge'&&ui.page==='integrations')query.set('return','knowledge')
 return '#'+path+(query.size?'?'+query:'')
}
export function navigateConfiguration(model,target){
 if(!pages.includes(target.page))throw new Error('Choose a configuration tab.')
 const stage=target.guideContext??(model.ui.page==='dashboard'?normalizeSetupStage(model.ui.guideStage??model.onboarding?.stage):model.ui.guideReturn)
 const ui={...model.ui,page:target.page,guideReturn:target.page==='dashboard'?undefined:stage}
 if(target.page==='integrations'){
  ui.integration=target.integration??'catalog'
  ui.integrationReturn=model.ui.page==='knowledge-bases'?'knowledge':model.ui.integrationReturn
  if(target.providerMode&&['local','cloud','connect'].includes(target.providerMode))ui.providerModes={...ui.providerModes,[ui.integration==='boards'?'huly':ui.integration]:target.providerMode}
  if(target.calendar)ui.googleMeetingAccount=true
 }
 if(target.knowledgeView)ui.knowledgeView=target.knowledgeView
 return {...model,step:3,error:'',ui}
}
export function restoreConfigurationRoute(model,fragment){
 const [path,query='']=fragment.replace(/^#/,'').split('?'),route=path.split('/'),params=new URLSearchParams(query)
 const page=route[0]==='spaces'?'knowledge-bases':route[0]==='services'?'deploy':route[0]
 const ui={...model.ui}
 if(page==='setup'){ui.page='dashboard';ui.guideStage=applicableSetupStage(model,route[1]==='project'||SETUP_STAGES.includes(route[1])?route[1]:model.onboarding?.stage);ui.guideReturn=undefined}
 else if(pages.includes(page)){ui.page=page;if(params.has('setup')&&(params.get('setup')==='project'||SETUP_STAGES.includes(params.get('setup'))))ui.guideReturn=applicableSetupStage(model,params.get('setup'))}
 if(page==='integrations'){ui.integration=route[1]??'catalog';if(params.get('return')==='knowledge')ui.integrationReturn='knowledge';if(ui.guideReturn==='invitation')ui.googleMeetingAccount=true}
 if(page==='knowledge-bases'&&['shared','projects','enrich'].includes(route[1]))ui.knowledgeView=route[1]
 return {...model,ui}
}
