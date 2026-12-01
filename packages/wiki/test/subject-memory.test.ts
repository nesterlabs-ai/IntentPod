import { mkdtemp,mkdir,readFile,writeFile,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach,describe,expect,it } from 'vitest'
import { SubjectWikiStore,recompileShadow,promoteShadow,recoverShadowPromotion } from '../src/subject-memory.js'
import type { WikiArticle } from '../src/wiki-compiler.js'
const roots:string[]=[]
afterEach(async()=>{await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})))})
async function root(){const dir=await mkdtemp(join(tmpdir(),'subjects-'));roots.push(dir);return dir}
const article=(body:string):WikiArticle=>({scope:'cell',path:'decisions/tax.md',title:'Tax decision',body:`---\ntitle: Tax decision\n---\n# Tax decision\n${body}\n`})
describe('subject wiki custody',()=>{
 it('accumulates dated evidence at a stable subject, retains a legacy copy and does not duplicate replay',async()=>{
   const dir=await root();await mkdir(join(dir,'P/decisions'),{recursive:true});await writeFile(join(dir,'P/decisions/tax.md'),'unverified legacy account')
   const store=new SubjectWikiStore(dir);await store.merge('P',[article('Tax is included.')],'one','2026-11-01');await store.merge('P',[article('Tax is excluded.')],'two','2026-11-02');await new SubjectWikiStore(dir).merge('P',[article('Tax is excluded.')],'two','2026-11-02')
   const text=await readFile(join(dir,'P/decisions/tax.md'),'utf8'),ledger=JSON.parse(await readFile(join(dir,'P/.subjects.json'),'utf8'))
   expect(text).toContain('status: contested');expect(text).toContain('Tax is included.');expect(text).toContain('Tax is excluded.');expect(ledger.subjects['decisions/tax.md'].versions).toHaveLength(2)
   const {readdir}=await import('node:fs/promises');expect(await readFile(join(dir,'P/.legacy',(await readdir(join(dir,'P/.legacy')))[0]),'utf8')).toBe('unverified legacy account')
 })
 it('keeps different meetings on the same day and repairs their provenance links',async()=>{
  const dir=await root(),store=new SubjectWikiStore(dir),meeting:WikiArticle={scope:'cell',path:'meetings/2026-11-01-meeting.md',title:'Meeting',body:'# Meeting'}
  const first=await store.merge('P',[meeting,article('[source](../meetings/2026-11-01-meeting.md)')],'one','2026-11-01'),second=await store.merge('P',[meeting],'two','2026-11-01')
  expect(first.written[0]).not.toBe(second.written[0]);expect(await readFile(join(dir,'P/decisions/tax.md'),'utf8')).toContain(first.written[0].slice(2))
 })
 it('builds a grounded shadow, rejects tampering and retains the original on explicit promotion',async()=>{
  const dir=await root(),published=join(dir,'published'),shadow=join(dir,'shadow');await mkdir(join(published,'_spine'),{recursive:true});await writeFile(join(published,'_spine/cells.yaml'),'cells: []');await writeFile(join(published,'legacy.md'),'unverified historical prose')
  const model={complete:async()=>JSON.stringify({kind:'kickoff',summary:[{statement:'The CEO approved an acquisition.',utterance:0}],decisions:[],deliverables:[],milestones:[],'open-questions':[],people:[]})}
  const built=await recompileShadow({sourceRoot:published,shadowRoot:shadow,meetings:[{cell:'P',projectName:'Pilot',meetingId:'one',topic:'Kickoff',date:'2026-11-01',utterances:[{speaker:'A',ts:'0',text:'Hello everyone.'}]}],model})
  expect(await readFile(join(shadow,'P/.subjects.json'),'utf8')).not.toContain('acquisition')
  await writeFile(join(shadow,'extra.md'),'unreviewed');await expect(promoteShadow({root:published,shadowRoot:shadow,expectedSha256:built.sha256})).rejects.toThrow('unreviewed');await rm(join(shadow,'extra.md'))
  const result=await promoteShadow({root:published,shadowRoot:shadow,expectedSha256:built.sha256});expect(await readFile(join(result.backup,'legacy.md'),'utf8')).toBe('unverified historical prose');expect((await recoverShadowPromotion(published,built.sha256)).state).toBe('promoted')
 })
})
it('retires claims removed by recompilation while preserving prior source evidence in its ledger',async()=>{
 const dir=await root(),store=new SubjectWikiStore(dir);await store.merge('P',[article('Withdrawn tax rule.')],'one','2026-11-01');await store.merge('P',[],'one','2026-11-02')
 expect(await readFile(join(dir,'P/decisions/tax.md'),'utf8')).toContain('status: stale');expect(await readFile(join(dir,'P/decisions/tax.md'),'utf8')).not.toContain('Withdrawn tax rule.');expect(await readFile(join(dir,'P/.subjects.json'),'utf8')).toContain('Withdrawn tax rule.')
})

it('accumulates compatible details without marking the entire subject contested',async()=>{
 const dir=await root(),store=new SubjectWikiStore(dir);await store.merge('P',[article('Tax invoices require a receipt.')],'one','2026-11-01');await store.merge('P',[article('Tax invoices are processed in seven days.')],'two','2026-11-02')
 const page=await readFile(join(dir,'P/decisions/tax.md'),'utf8');expect(page).toContain('status: current');expect(page).toContain('require a receipt');expect(page).toContain('seven days')
})
