import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,rm,symlink,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {parseServiceStatus,initializeProject,projectSetupState,prepareProjectKnowledge} from '../lib/services.mjs'
import {createSetupState,renderSetupHtml,newConnectionDraft,configurationStep} from '../public/app.js'
import {importMcpConfiguration} from '../public/mcp.js'
import {meetingReadiness} from '../public/service-console.js'
import {composeArguments} from '../lib/deploy.mjs'
import {inactiveFoundationServices} from '../../../tools/cli/compose-policy.mjs'

test('HTTP MCP import handles standard server configuration without executing stdio or resolving environment credentials',()=>{
 const draft=importMcpConfiguration(JSON.stringify({mcpServers:{jira:{type:'http',url:'https://mcp.example.test/mcp',headers:{Authorization:'Bearer fixture-private'}}}}),newConnectionDraft())
 assert.equal(draft.id,'jira');assert.equal(JSON.parse(draft.headers).Authorization,'Bearer fixture-private');assert.equal(draft.allowInsecureHttp,false)
 assert.throws(()=>importMcpConfiguration('{"command":"npx","args":["untrusted"]}',newConnectionDraft()),/hosted HTTP/)
 assert.throws(()=>importMcpConfiguration('{"url":"https://mcp.example.test","headers":{"Authorization":"${TOKEN}"}}',newConnectionDraft()),/placeholders/)
 assert.throws(()=>importMcpConfiguration('{"mcpServers":{"one":{"url":"https://one.example.test"},"two":{"url":"https://two.example.test"}}}',newConnectionDraft()),/server name/)
 assert.equal(importMcpConfiguration('{"mcpServers":{"one":{"url":"https://one.example.test"},"two":{"url":"https://two.example.test"}}}',newConnectionDraft(),'two').id,'two')
 assert.throws(()=>importMcpConfiguration('{"url":"https://user:private@mcp.example.test"}',newConnectionDraft()),/embedded credentials/)
})
test('all tools are discoverable while members, meetings and service controls stay in their own sections',()=>{
 const base={...createSetupState(),step:3,fields:{NESTERAI_CAPABILITIES:'knowledge'}}
 const page=(name,integration)=>renderSetupHtml({...base,ui:{...base.ui,page:name,integration}})
 for(const name of ['Jira','Huly','Slack','Attendee','Google','Microsoft Teams','Email','Source imports'])assert.ok(page('integrations').includes(name),name)
 assert.doesNotMatch(page('members'),/data-env-field="(?:ATTENDEE|SLACK|TEAMS|LIVE_MEETING)|data-secret-field=/)
 assert.doesNotMatch(page('meetings'),/data-secret-field="ATTENDEE/)
 assert.doesNotMatch(page('integrations','attendee'),/data-secret-field="ATTENDEE_API_KEY"/);assert.match(page('integrations','attendee'),/data-provider-mode="connect"/)
 assert.match(renderSetupHtml({...base,ui:{...base.ui,page:'integrations',integration:'boards',providerModes:{huly:'connect'}}}),/mcpServers/);assert.match(page('integrations','boards'),/Connect your project board/)
 assert.match(page('knowledge-bases'),/Shared knowledge bases/);assert.doesNotMatch(page('knowledge-bases'),/data-kb-name/);assert.match(renderSetupHtml({...base,ui:{...base.ui,page:'knowledge-bases',knowledgeView:'projects'}}),/same project name and project membership/)
 assert.equal(configurationStep({...base,runtime:{servicesHealthy:true},live:{available:false}}),3)
})
test('saved meeting settings do not establish running services or a verified Attendee connection',()=>{
 const model={...createSetupState(),fields:{ATTENDEE_BASE_URL:'https://meetings.example.test',MEMBER_MEETING_CAPTURE_ENABLED:'true',MEETING_INGEST_PUBLIC_URL:'https://pod.example.test',ATTENDEE_WEBHOOK_CONFIGURED:'true'},secretFlags:{ATTENDEE_WEBHOOK_SECRET:true},live:{available:true},serviceStatus:{services:[{id:'member-portal',running:true},{id:'meeting-ingest',running:false}]}}
 let checks=meetingReadiness(model);assert.equal(checks[0].ready,true);assert.equal(checks[1].ready,false);assert.equal(checks[2].ready,true);assert.equal(checks[3].ready,false)
 model.checks.attendee={status:'connected'};model.dirtyKinds=['attendee'];assert.equal(meetingReadiness(model)[1].ready,false)
 const rows=parseServiceStatus('{"Service":"hermes","State":"running","Health":"starting"}\n{"Service":"coordinator","State":"running","Health":"healthy"}')
 assert.equal(rows[0].running,false);assert.equal(rows[1].running,true);assert.throws(()=>parseServiceStatus('not docker JSON'))
})
test('Slack delivery can be deployed independently without starting foundation answering services',()=>{
 const args=composeArguments('/source','/config',{NESTERAI_CAPABILITIES:'development',SLACK_CONNECTOR_ENABLED:'true'},'core')
 assert.ok(args.includes('/source/deploy/self-hosted/compose.slack.yml'));assert.ok(args.includes('slack'));assert.equal(inactiveFoundationServices('core',{SLACK_CONNECTOR_ENABLED:'true'}).includes('slack-connector'),false)
 assert.equal(inactiveFoundationServices('core',{}).includes('slack-connector'),true)
})
test('project preparation persists only the exact registered context and reconciles repeat preparation through HTTP',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-project-prepare-'));t.after(()=>rm(directory,{recursive:true,force:true}))
 const project={id:'product',board:{provider:'jira',projectId:'PAY'},repository:{url:'https://git.example.test/product.git',baseRevision:'fixture-revision'},execution:{profile:'sarah'}}
 const boards=new Set();let requests=0
 const server=createServer(async(req,res)=>{assert.equal(req.url,'/v1/projects/product/prepare');assert.equal(req.headers.authorization,'Bearer fixture-bridge-token');requests++;boards.add('product');res.setHeader('content-type','application/json');res.end(JSON.stringify({projectId:'product',board:'product',profile:'sarah',prepared:true}))})
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)))
 const options={directory,project,env:{HERMES_BRIDGE_URL:`http://127.0.0.1:${server.address().port}`,HERMES_BRIDGE_TOKEN:'fixture-bridge-token'},execute:()=>{throw new Error('External bridge must use HTTP')}}
 assert.equal((await projectSetupState(directory,[project])).product.status,'pending')
 await initializeProject(options);await initializeProject(options)
 const saved=(await projectSetupState(directory,[project])).product
 assert.equal(saved.status,'ready');assert.equal(boards.size,1);assert.equal(requests,2);assert.equal((await stat(saved.knowledgePath)).isDirectory(),true)
 assert.match(await readFile(join(saved.knowledgePath,'project.json'),'utf8'),/not imported automatically/)
 assert.equal((await projectSetupState(directory,[{...project,board:{...project.board,projectId:'OTHER'}}])).product.status,'pending')
 const reordered={execution:{profile:'sarah'},repository:{baseRevision:'fixture-revision',url:'https://git.example.test/product.git'},board:{projectId:'PAY',provider:'jira'},id:'product'}
 assert.equal((await projectSetupState(directory,[reordered])).product.status,'ready','rewriting the registry in another key order keeps the project ready')
 assert.equal((await stat(join(directory,'projects','product','setup.json'))).mode&0o777,0o600)
})
test('project knowledge preparation refuses symlinked directories before creating external children',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-project-folder-'));t.after(()=>rm(directory,{recursive:true,force:true}))
 const outside=join(directory,'outside');await mkdir(outside);await mkdir(join(directory,'projects'));await symlink(outside,join(directory,'projects','product'))
 await assert.rejects(prepareProjectKnowledge(directory,{id:'product'}),{code:'invalid_project_directory'})
 await assert.rejects(stat(join(outside,'knowledge')),{code:'ENOENT'})
})
