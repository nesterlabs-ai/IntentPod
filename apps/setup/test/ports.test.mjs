import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { chooseInstallationPorts } from '../lib/ports.mjs'

test('fresh installations avoid occupied and overlapping service ports without changing another listener', async context => {
  const occupied=createServer(socket=>socket.end())
  await new Promise((resolve,reject)=>{occupied.once('error',reject);occupied.listen(0,'127.0.0.1',resolve)})
  context.after(()=>new Promise(resolve=>occupied.close(resolve)))
  const first=occupied.address().port
  // OS ephemeral ports on supported hosts leave room for the bounded search.
  if (first>65435) return context.skip('Ephemeral port is above the bounded installation range')
  const ports=await chooseInstallationPorts({preferred:{coordinator:first,meetings:first,slack:first,members:first}})
  assert.equal(new Set(Object.values(ports)).size,4)
  assert.ok(Object.values(ports).every(port=>Number(port)>first))
  assert.equal(occupied.listening,true)
})

test('invalid installation port preferences fail before binding a listener', async () => {
  await assert.rejects(chooseInstallationPorts({preferred:{coordinator:80,meetings:3000,slack:3100}}),/Installation ports/)
})
