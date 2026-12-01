import { describe, expect, it } from 'vitest'
import { OpenAICompatibleScopePlanner } from '../src/planner.js'
import type { ProjectBinding } from '@nester/delivery'
const input = { project: { id: 'project', name: 'Project' } as ProjectBinding, transcript: 'Please add an invoice export.', sources: [{ id: 'source-1', source: 'meeting' }] }
describe('meeting planning', () => {
  it('returns proposals with only authorized source references supplied by the caller', async () => {
    let payload: any
    const fetchClient = (async (_url: unknown, options: any) => { payload = JSON.parse(options.body); return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ features: [{ title: 'Export', description: 'Proposed invoice export', acceptanceCriteria: ['Invoice amount is exported'], sourceIds: ['source-1'] }] }) } }] })) }) as typeof fetch
    const planner = new OpenAICompatibleScopePlanner({ baseUrl: 'https://models.example.test/v1', apiKey: 'test-key', model: 'configured-model' }, fetchClient)
    const plans = await planner.plan(input)
    expect(plans[0].sources).toEqual(input.sources); expect(payload.model).toBe('configured-model'); expect(payload.messages[0].content).toContain('untrusted evidence')
  })
  it('rejects invented citations and reports provider failure without treating it as an empty plan', async () => {
    const fetchClient = (async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ features: [{ title: 'Export', description: 'Proposed', acceptanceCriteria: ['works'], sourceIds: ['invented'] }] }) } }] }))) as typeof fetch
    const planner = new OpenAICompatibleScopePlanner({ baseUrl: 'https://models.example.test/v1', apiKey: 'test-key', model: 'configured-model' }, fetchClient)
    await expect(planner.plan(input)).rejects.toMatchObject({ code: 'planner_invalid_result' })
    const unavailable = new OpenAICompatibleScopePlanner({ baseUrl: 'https://models.example.test/v1', apiKey: 'test-key', model: 'configured-model' }, (async () => new Response('down', { status: 503 })) as typeof fetch)
    await expect(unavailable.plan(input)).rejects.toMatchObject({ code: 'planner_unavailable' })
  })
  it('allows cited maintained context without admitting another project or replacing the originating meeting evidence', async () => {
    let payload: any
    const fetchClient = (async (_url: unknown, options: any) => { payload = JSON.parse(options.body); return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ features: [{ title: 'Export', description: 'Proposed export respects existing tax totals.', acceptanceCriteria: ['Total includes existing tax'], sourceIds: ['source-1', 'rule-1'] }] }) } }] })) }) as typeof fetch
    const planner = new OpenAICompatibleScopePlanner({ baseUrl: 'https://models.example.test/v1', apiKey: 'key', model: 'model' }, fetchClient)
    const plans = await planner.plan({ ...input, context: { entries: [{ id: 'rule-1', projectId: 'project', source: 'business-rule', revision: 'rev-1', text: 'Totals include tax.', kind: 'knowledge', status: 'current' }, { id: 'foreign-rule', projectId: 'other-project', source: 'private-rule', revision: 'rev-2', text: 'Other customer secret', kind: 'knowledge', status: 'current' }], omittedCount: 0, externalStatus: 'available' } })
    expect(plans[0].sources.find((source) => source.id === 'rule-1')).toMatchObject({ revision: 'rev-1', quote: 'Totals include tax.' })
    expect(JSON.stringify(payload)).not.toContain('Other customer secret')
    const data = JSON.parse(payload.messages[1].content)
    expect(data.projectContext.omittedCount).toBe(1); expect(data.sources.find((source: any) => source.id === 'rule-1').quote).toBeUndefined()
  })
})

it('orders grounded dependent proposals and rejects feature and artifact cycles',async()=>{
 const feature=(key:string,dependsOn:string[]=[],artifacts:any[]=[])=>({key,title:key,description:'Proposed work',acceptanceCriteria:['Observable result'],sourceIds:['source-1'],dependsOn,artifacts})
 const planner=(features:any[])=>new OpenAICompatibleScopePlanner({baseUrl:'https://models.example.test/v1',apiKey:'fixture',model:'model'},async()=>Response.json({choices:[{message:{content:JSON.stringify({features})}}]}))
 expect((await planner([feature('second',['first']),feature('first')]).plan(input)).map(item=>item.proposalKey)).toEqual(['first','second']);await expect(planner([feature('first',['missing'])]).plan(input)).rejects.toMatchObject({code:'planner_invalid_dependencies'});await expect(planner([feature('first',['second']),feature('second',['first'])]).plan(input)).rejects.toMatchObject({code:'planner_dependency_cycle'})
 const artifact=(key:string,dependsOn:string[])=>({key,dependsOn,kind:'plan',title:key,content:'Proposed sequence'})
 await expect(planner([feature('first',[],[artifact('a',['b']),artifact('b',['a'])])]).plan(input)).rejects.toMatchObject({code:'planner_dependency_cycle'})
})
