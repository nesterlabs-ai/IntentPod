import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {startMemberServer} from '../server.mjs'

test('a public-domain deployment accepts internal health checks while private member routes enforce the public origin',async context=>{
  const server=await startMemberServer({host:'127.0.0.1',port:0,env:{MEMBER_PORTAL_PUBLIC_URL:'https://members.example.test',MEMBER_PORTAL_INTERNAL_TOKEN:'fixture-private-operator-key-more-than-32',MEMBER_PORTAL_STATE_DIRECTORY:await mkdtemp(join(tmpdir(),'nester-public-member-'))}})
  context.after(()=>server.close())
  assert.ok(server.origin.startsWith('https://members.example.test'))
  // The deployment's container health probe uses its loopback socket rather than public DNS/TLS.
  const internal=`http://127.0.0.1:${server.port}`
  const health=await fetch(`${internal}/health`)
  assert.equal(health.status,200)
  assert.deepEqual(await health.json(),{status:'ok'})
  assert.equal((await fetch(`${internal}/api/member/state`)).status,403)
})
