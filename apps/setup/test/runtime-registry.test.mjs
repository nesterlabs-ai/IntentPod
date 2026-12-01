import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publishRuntimeRegistry } from '../../../tools/cli/runtime-registry.mjs'

test('container registry updates preserve private canonical state and exclude installation credentials', async () => {
  const directory=await mkdtemp(join(tmpdir(),'nester-runtime-registry-'))
  const canonical=join(directory,'projects.json')
  await writeFile(join(directory,'.env'),"PRIVATE_FIXTURE_SECRET='must-stay-private'\n",{mode:0o600})
  await writeFile(canonical,JSON.stringify({projects:[{id:'first'}]}),{mode:0o600})
  const runtime=await publishRuntimeRegistry(directory)
  await writeFile(canonical,JSON.stringify({projects:[{id:'first'},{id:'second'}]}))
  assert.equal(await publishRuntimeRegistry(directory),runtime)
  assert.equal((await stat(canonical)).mode&0o777,0o600)
  assert.equal((await stat(join(runtime,'projects.json'))).mode&0o777,0o644)
  assert.deepEqual(JSON.parse(await readFile(join(runtime,'projects.json'),'utf8')),{projects:[{id:'first'},{id:'second'}]})
  await assert.rejects(readFile(join(runtime,'.env')),error=>error.code==='ENOENT')
})

test('embedded repository credentials cannot be copied into readable runtime metadata', async () => {
  const directory=await mkdtemp(join(tmpdir(),'nester-runtime-credentials-'))
  for(const url of ['https://fixture-user:fixture-password@git.example.test/repo','ssh://git:fixture-password@git.example.test/repo']){
    await writeFile(join(directory,'projects.json'),JSON.stringify({projects:[{repository:{url}}]}))
    await assert.rejects(publishRuntimeRegistry(directory),/Git credential storage/)
  }
})

test('a hardened host umask still leaves generated metadata readable by container service identities', async () => {
  const directory=await mkdtemp(join(tmpdir(),'nester-runtime-umask-'))
  await writeFile(join(directory,'projects.json'),'{"projects":[]}',{mode:0o600})
  const previous=process.umask(0o077)
  try{
    const runtime=await publishRuntimeRegistry(directory)
    assert.equal((await stat(runtime)).mode&0o777,0o755)
    assert.equal((await stat(join(runtime,'projects.json'))).mode&0o777,0o644)
  }finally{process.umask(previous)}
})
