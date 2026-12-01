import { describe,expect,it } from 'vitest'
import { createSourceConnector,type SourceConnection } from '../src/sources.js'
const config:SourceConnection={id:'rationale',projectId:'pilot',actorId:'owner',kind:'github_pr',repository:'org/repo',pullRequest:7,audience:'project',retentionDays:30,pollIntervalSeconds:60,token:'private-fixture'}
describe('permission-bound source connectors',()=>{
 it('captures PR rationale, review and inline comments as immutable source revisions with bounded pagination',async()=>{
   const requests:string[]=[],fetcher:typeof fetch=async(input,init)=>{const url=new URL(String(input));requests.push(url.pathname);expect(init?.redirect).toBe('error');expect((init?.headers as any).authorization).toBe('Bearer private-fixture');if(url.pathname.endsWith('/pulls/7'))return Response.json({number:7,title:'Invoice boundary',body:'Keep invoice totals immutable because audits replay them.',base:{repo:{full_name:'org/repo'}},user:{login:'owner'},updated_at:'2026-11-12T09:00:00Z',html_url:'https://github.com/org/repo/pull/7'});return Response.json([{node_id:url.pathname,body:'Reject recalculation because it changes approved totals.',user:{login:'reviewer'},updated_at:'2026-11-12T10:00:00Z',html_url:'https://github.com/org/repo/pull/7#comment'}])}
   const connector=createSourceConnector(config,fetcher,()=>Date.parse('2026-11-12T12:00:00Z')),records=await connector.poll();expect(records).toHaveLength(4);expect(requests).toContain('/repos/org/repo/pulls/7/reviews');expect(records[0]).toMatchObject({projectId:'pilot',audience:'project',kind:'pull_request',retainUntil:'2026-12-12T12:00:00.000Z'});expect(records[0].revision).toBe((await connector.poll())[0].revision)
 })
 it('refuses incomplete source collections and foreign project data instead of silently indexing a partial scan',async()=>{
  const connection={...config,kind:'http' as const,endpoint:'https://sources.example.test/feed'}
  await expect(createSourceConnector(connection,async()=>Response.json({sources:[],next:'more'})).poll()).rejects.toMatchObject({code:'source_scan_incomplete'})
  await expect(createSourceConnector(connection,async()=>Response.json({sources:[{id:'one',projectId:'other',kind:'incident',text:'private'}]})).poll()).rejects.toMatchObject({code:'source_scope_mismatch'})
 })
})
