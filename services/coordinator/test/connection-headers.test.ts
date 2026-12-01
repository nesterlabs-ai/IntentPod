import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ProjectBinding } from '@nester/delivery'
import { ConnectionRegistry } from '../src/connections.js'

it('rotates a UI bearer token across HTTP header casing without combining credentials or dropping tenant settings',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'nesterai-header-rotation-'))
  try{
    const projects:ProjectBinding[]=[]
    const registry=new ConnectionRegistry(directory,async()=>projects)
    await registry.initialize()
    const input={id:'huly',name:'Huly MCP',endpoint:'https://mcp.example.test',headers:{authorization:'Bearer first-private-token','x-huly-url':'https://mcp.example.test','x-huly-workspace':'tenant','x-huly-token':'private-account-token'}}
    const first=await registry.save(input)
    expect(first.endpoint).toBe('https://mcp.example.test/')
    expect(JSON.stringify(first)).not.toContain('first-private-token')
    projects.push({board:{connectionId:'huly'}} as ProjectBinding)
    const rotated=await registry.save({...input,headers:{Authorization:'Bearer replacement-private-token'}})
    const stored=await registry.get('huly')
    expect(stored.headers).toEqual({authorization:'Bearer replacement-private-token','x-huly-url':'https://mcp.example.test','x-huly-workspace':'tenant','x-huly-token':'private-account-token'})
    expect(new Headers(stored.headers).get('authorization')).toBe('Bearer replacement-private-token')
    expect(rotated.identityRevision).toBe(first.identityRevision)
    expect(rotated.revision).not.toBe(first.revision)
    await expect(registry.save({...input,headers:{Authorization:'one',authorization:'two'}})).rejects.toMatchObject({code:'invalid_connection',status:400})
    const restored=new ConnectionRegistry(directory,async()=>projects);await restored.initialize()
    expect((await restored.get('huly')).headers).toEqual(stored.headers)
  }finally{await rm(directory,{recursive:true,force:true})}
})
