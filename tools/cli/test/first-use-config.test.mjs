import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {publishRuntimeRegistry} from '../runtime-registry.mjs'
import {firstUseFingerprint} from '../../../apps/member-portal/first-use.mjs'
test('the member runtime receives only a revision and model changes invalidate first-use evidence',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pod-proof-config-'));t.after(()=>rm(directory,{recursive:true,force:true}))
 await writeFile(join(directory,'projects.json'),'{"projects":[]}')
 await writeFile(join(directory,'.env'),"COORDINATOR_LLM_MODEL='fixture-model-a'\nCOORDINATOR_LLM_API_KEY='private-fixture-key'\n")
 await publishRuntimeRegistry(directory)
 const proof=JSON.parse(await readFile(join(directory,'runtime/first-use.json'),'utf8'))
 assert.deepEqual(Object.keys(proof),['revision']);assert.match(proof.revision,/^[a-f0-9]{64}$/);assert.equal(JSON.stringify(proof).includes('private-fixture-key'),false)
 await publishRuntimeRegistry(directory);assert.deepEqual(JSON.parse(await readFile(join(directory,'runtime/first-use.json'),'utf8')),proof)
 await writeFile(join(directory,'.env'),"COORDINATOR_LLM_MODEL='fixture-model-b'\nCOORDINATOR_LLM_API_KEY='private-fixture-key'\n")
 await publishRuntimeRegistry(directory)
 const changed=JSON.parse(await readFile(join(directory,'runtime/first-use.json'),'utf8'))
 assert.notEqual(firstUseFingerprint({NESTERAI_FIRST_USE_REVISION:proof.revision}),firstUseFingerprint({NESTERAI_FIRST_USE_REVISION:changed.revision}))
})
