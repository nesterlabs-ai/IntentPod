import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
const execute=promisify(execFile)

test('the recorder script keeps settings across retries and uses distinct Docker projects for distinct installation directories',async t=>{
 const root=await mkdtemp(join(tmpdir(),'pod-provider-script-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const bin=join(root,'bin');await mkdir(bin)
 const revision='a37069bdeee168ff3aed2b28d312b7f88e229906'
 await writeFile(join(bin,'git'),`#!/usr/bin/env node
import{mkdir,access}from'node:fs/promises';import{join}from'node:path';const a=process.argv.slice(2);if(a[0]==='clone'){if(a[2]!=='https://github.com/attendee-labs/attendee.git')process.exit(1);await mkdir(join(a.at(-1),'.git'),{recursive:true})}else if(a.includes('rev-parse')){let revision='${revision}';try{await access(join(a[1],'.git','wrong-revision'));revision='other-source'}catch{}console.log(revision)}
`,{mode:0o700})
 await writeFile(join(bin,'docker'),`#!/usr/bin/env node
import{appendFile}from'node:fs/promises';const a=process.argv.slice(2);await appendFile(process.env.FIXTURE_CALLS,JSON.stringify(a)+'\\n');if(a.includes('init_env.py'))console.log('CREDENTIALS_ENCRYPTION_KEY=fixture-only\\nDJANGO_SECRET_KEY=fixture-only\\nAWS_RECORDING_STORAGE_BUCKET_NAME=');
`,{mode:0o700})
 const script=resolve('deploy/providers/attendee.sh'),callsFile=join(root,'calls.jsonl')
 const run=directory=>execute('bash',[script,'prepare'],{cwd:root,env:{PATH:bin+':'+process.env.PATH,NESTERAI_PROVIDER_DIRECTORY:directory,FIXTURE_CALLS:callsFile}})
 const first=join(root,"first pod's providers"),second=join(root,'second providers')
 await run(first)
 const settings=join(first,'attendee/source/.env');assert.equal((await stat(settings)).mode&0o777,0o600)
 await writeFile(settings,'KEEP_PRIVATE_SETTINGS=fixture-original\n')
 await run(first);assert.equal(await readFile(settings,'utf8'),'KEEP_PRIVATE_SETTINGS=fixture-original\n')
 await run(second)
 const calls=(await readFile(callsFile,'utf8')).trim().split('\n').map(line=>JSON.parse(line)),builds=calls.filter(args=>args.at(-1)==='build')
 const project=args=>args[args.indexOf('--project-name')+1]
 assert.equal(builds.length,3);assert.equal(project(builds[0]),project(builds[1]));assert.notEqual(project(builds[0]),project(builds[2]))
 assert.equal(calls.filter(args=>args.includes('init_env.py')).length,2)
 assert.equal(calls.some(args=>args.includes('up')),false)
 assert.match(await readFile(join(first,'attendee/compose.local.yml'),'utf8'),/127\.0\.0\.1:8000:8000/)
 await writeFile(join(first,'attendee/source/.git/wrong-revision'),'fixture')
 await assert.rejects(run(first))
 assert.equal(await readFile(settings,'utf8'),'KEEP_PRIVATE_SETTINGS=fixture-original\n')
})

test('both provider setup scripts have valid shell syntax',async()=>{
 await execute('bash',['-n',resolve('deploy/providers/attendee.sh'),resolve('deploy/providers/huly.sh')])
})
