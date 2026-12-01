import { mkdtemp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { DurableHttpOutbox } from '../src/http-outbox.js'

describe('durable service handoff',()=>{
  it('recovers pending content after restart, retains identity and removes delivered source content',async()=>{
    const path=join(await mkdtemp(join(tmpdir(),'delivery-outbox-')),'outbox.json')
    let now=1000
    const first=new DurableHttpOutbox(path,async()=>{throw new Error('receiver unavailable')},()=>now)
    await first.enqueue('__proto__',{transcript:'private source'})
    expect(await first.flush()).toEqual({pending:1,delivered:0})
    now+=10000
    const received:unknown[]=[]
    const recovered=new DurableHttpOutbox(path,async payload=>{received.push(payload)},()=>now)
    expect(await recovered.flush()).toEqual({pending:0,delivered:1})
    expect(received).toEqual([{transcript:'private source'}])
    expect(await readFile(path,'utf8')).not.toContain('private source')
    await recovered.enqueue('__proto__',{transcript:'private source'})
    expect(await recovered.flush()).toEqual({pending:0,delivered:0})
    await expect(recovered.enqueue('__proto__',{changed:true})).rejects.toThrow('identity_conflict')
  })
})
