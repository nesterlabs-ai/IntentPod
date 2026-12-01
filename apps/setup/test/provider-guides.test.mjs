import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {attendeeAwsScript,hermesLinkScript,providerGuide} from '../lib/provider-guides.mjs'
const execute=promisify(execFile)

test('AWS script defaults to a private plan, retries with one identity, and needs explicit launch settings',async t=>{
 const root=await mkdtemp(join(tmpdir(),'pod-aws-plan-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const result=await attendeeAwsScript(resolve('.')),script=join(root,result.filename),bin=join(root,'bin'),calls=join(root,'aws-calls.jsonl')
 await writeFile(script,result.script);await mkdir(bin)
 await writeFile(join(bin,'aws'),`#!/usr/bin/env node\nimport{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(calls)},JSON.stringify(process.argv.slice(2))+'\\n');console.log('i-fixture');`,{mode:0o700})
 const env={PATH:bin+':'+process.env.PATH,NESTERAI_AWS_PLAN_DIRECTORY:join(root,'private-plan')}
 await execute('bash',['-n',script]);await Promise.all(Array.from({length:3},()=>execute('bash',[script],{cwd:root,env})))
 await assert.rejects(readFile(calls),{code:'ENOENT'})
 const token=await readFile(join(env.NESTERAI_AWS_PLAN_DIRECTORY,'client-token'),'utf8')
 await execute('bash',[script,'plan'],{cwd:root,env});assert.equal(await readFile(join(env.NESTERAI_AWS_PLAN_DIRECTORY,'client-token'),'utf8'),token)
 assert.equal((await stat(join(env.NESTERAI_AWS_PLAN_DIRECTORY,'user-data.sh'))).mode&0o777,0o600)
 await assert.rejects(execute('bash',[script,'create'],{cwd:root,env}))
 await assert.rejects(execute('bash',[script,'create'],{cwd:root,env:{...env,NESTERAI_CREATE_AWS_INSTANCE:'yes'}}))
 await assert.rejects(readFile(calls),{code:'ENOENT'})
 const launch={...env,NESTERAI_CREATE_AWS_INSTANCE:'yes',AWS_REGION:'fixture-region',AMI_ID:'ami-fixture',INSTANCE_TYPE:'fixture-type',SUBNET_ID:'subnet-fixture',SECURITY_GROUP_ID:'sg-reviewed',KEY_NAME:'operator-key'}
 await execute('bash',[script,'create'],{cwd:root,env:launch})
 const args=JSON.parse((await readFile(calls,'utf8')).trim());assert.equal(args[0],'ec2');assert.equal(args[1],'run-instances');assert.equal(args[args.indexOf('--client-token')+1],token.trim());assert.equal(args[args.indexOf('--security-group-ids')+1],'sg-reviewed');assert.equal(args.includes('create-security-group'),false)
 const userData=await readFile(join(env.NESTERAI_AWS_PLAN_DIRECTORY,'user-data.sh'),'utf8');assert.ok(Buffer.byteLength(userData)<=16000);assert.match(userData,/prepare/);assert.doesNotMatch(userData,/API_KEY=|SECRET_ACCESS_KEY=/)
})
test('the local Hermes helper preserves home, passes keys only in a restricted environment and never installs a CLI',async t=>{
 const root=await mkdtemp(join(tmpdir(),"pod-link's-home-"));t.after(()=>rm(root,{recursive:true,force:true}))
 const source=join(root,'source'),directory=join(root,'config'),home=join(root,'existing-home'),bin=join(root,'bin'),calls=join(root,'calls.jsonl')
 for(const folder of [join(source,'integrations/hermes'),directory,home,bin])await mkdir(folder,{recursive:true})
 await writeFile(join(source,'integrations/hermes/bridge.py'),'fixture');await writeFile(join(source,'integrations/hermes/setup.py'),'fixture');await writeFile(join(home,'auth.json'),'keep-existing-auth')
 await writeFile(join(directory,'.env'),'SARAH_MODEL=fixture-model\nSARAH_PROVIDER=openai\nOPENAI_API_KEY=fixture-model-key\nHERMES_EXTERNAL_BRIDGE_TOKEN='+ 't'.repeat(40)+'\nSLACK_BOT_TOKEN=never-forward-this\n')
 const fake=`#!/usr/bin/env node\nimport{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(calls)},JSON.stringify({args:process.argv.slice(2),env:process.env})+'\\n');`
 await writeFile(join(bin,'hermes'),fake,{mode:0o700});await writeFile(join(bin,'python3'),fake,{mode:0o700})
 const env={PATH:bin+':'+process.env.PATH,HOME:root,SLACK_SIGNING_SECRET:'ambient-secret-never-forward'}
 const result=await execute(process.execPath,[resolve('tools/cli/link-hermes.mjs'),'--source',source,'--config',directory,'--home',home],{env})
 const rows=(await readFile(calls,'utf8')).trim().split('\n').map(JSON.parse)
 assert.equal(rows.length,3);assert.deepEqual(rows[0].args,['--version']);assert.equal(rows[1].args[0],join(source,'integrations/hermes/setup.py'));assert.equal(rows[2].args[0],join(source,'integrations/hermes/bridge.py'))
 for(const row of rows){assert.equal(row.env.HERMES_HOME,home);assert.equal(row.env.SLACK_BOT_TOKEN,undefined);assert.equal(row.env.SLACK_SIGNING_SECRET,undefined);assert.equal(JSON.stringify(row.args).includes('fixture-model-key'),false)}
 assert.equal(await readFile(join(home,'auth.json'),'utf8'),'keep-existing-auth');assert.equal(result.stdout.includes('fixture-model-key'),false)
 const download=hermesLinkScript({sourceRoot:source,directory});const path=join(root,download.filename);await writeFile(path,download.script);await execute('bash',['-n',path]);assert.match(download.script,/'\\''/)
 for(const provider of ['attendee','hermes','huly'])assert.match(providerGuide(provider).guide,/separate acceptance test/)
})
