import { describe, expect, it } from 'vitest'
import { emptyMemory, readMemory, sectionClaims, updateMemory, type SourceDocument } from '../src/index.js'

const source:SourceDocument={id:'rule:tax',projectId:'pilot',revision:'1',kind:'document',title:'Invoice tax rule',text:'Invoice totals include tax.',owner:'owner',capturedAt:'2026-11-12T09:00:00Z',occurredAt:'2026-11-12T09:00:00Z',audience:'project'}
describe('maintained source memory',()=>{
  it('keeps stable subjects, immutable revisions and exact read-back spans',()=>{
    const state=emptyMemory(),drafts=sectionClaims(source),claims=updateMemory(state,source,drafts,source.capturedAt)
    expect(updateMemory(state,source,drafts,source.capturedAt)).toHaveLength(1)
    expect(Object.keys(state.subjects)).toHaveLength(1)
    expect(()=>updateMemory(state,{...source,text:'Invoice totals exclude tax.'},drafts,source.capturedAt)).toThrow('immutable')
    expect(()=>updateMemory(emptyMemory(),source,[{...drafts[0],span:{...drafts[0].span,quote:'Invoice totals exclude tax.'}}],source.capturedAt)).toThrow('read back')
    expect(claims[0].statement).toBe(source.text)
  })
  it('surfaces conflicting sources without silently overwriting either account',()=>{
    const state=emptyMemory();updateMemory(state,source,sectionClaims(source),source.capturedAt)
    const newer={...source,id:'meeting:2',revision:'2',text:'Invoice totals exclude tax.',capturedAt:'2026-11-12T10:00:00Z',occurredAt:'2026-11-12T10:00:00Z'}
    updateMemory(state,newer,sectionClaims(newer),newer.capturedAt)
    expect(Object.keys(state.subjects)).toHaveLength(1)
    expect(readMemory(state,{projectId:'pilot',now:newer.capturedAt})[0].claims.map(item=>item.status)).toEqual(['contested','contested'])
    expect(readMemory(state,{projectId:'other',now:newer.capturedAt})).toEqual([])
    expect(readMemory(state,{projectId:'pilot',now:newer.capturedAt,customer:true})).toEqual([])
  })
  it('marks changed source revisions stale while preserving temporal and retention boundaries',()=>{
    const state=emptyMemory();updateMemory(state,source,sectionClaims(source),source.capturedAt)
    const newer={...source,revision:'2',text:'Invoice totals exclude tax.',capturedAt:'2026-11-12T10:00:00Z',occurredAt:'2026-11-12T10:00:00Z',retainUntil:'2026-11-13T00:00:00Z'}
    updateMemory(state,newer,sectionClaims(newer),newer.capturedAt)
    expect(readMemory(state,{projectId:'pilot',now:newer.capturedAt})[0].claims).toHaveLength(1)
    expect(readMemory(state,{projectId:'pilot',at:'2026-11-12T09:30:00Z',now:newer.capturedAt})[0].claims[0].status).toBe('current')
    expect(readMemory(state,{projectId:'pilot',now:'2026-11-14T00:00:00Z'})).toEqual([])
  })
})

it('does not let a delayed older source revision become current',()=>{
 const state=emptyMemory(),newer={...source,revision:'2',text:'Invoice totals exclude tax.',occurredAt:'2026-11-12T10:00:00Z',capturedAt:'2026-11-12T10:00:00Z'}
 updateMemory(state,newer,sectionClaims(newer),newer.capturedAt)
 const delayed={...source,capturedAt:'2026-11-12T11:00:00Z'};updateMemory(state,delayed,sectionClaims(delayed),delayed.capturedAt)
 expect(readMemory(state,{projectId:'pilot',now:delayed.capturedAt})[0].claims.map(item=>item.statement)).toEqual([newer.text])
})
it('physically expires source and derived text and refuses replay extending retention',async()=>{
 const {expireMemory}=await import('../src/index.js'),state=emptyMemory(),retained={...source,retainUntil:'2026-11-13T00:00:00Z'}
 updateMemory(state,retained,sectionClaims(retained),source.capturedAt);expect(expireMemory(state,'2026-11-14T00:00:00Z')).toBe(1);expect(JSON.stringify(state)).not.toContain(source.text)
 expect(()=>updateMemory(state,{...retained,retainUntil:'2027-01-01T00:00:00Z'},sectionClaims(retained),'2026-11-14T00:00:00Z')).toThrow('expired')
})
