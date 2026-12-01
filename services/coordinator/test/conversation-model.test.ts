import { describe, it, expect, vi } from 'vitest'
import {
  createConversationModel,
  validateConversationDecision,
  validateBrief
} from '../src/conversation-model.js'
describe('conversation planning is not authorization', () => {
  it('accepts only bounded proposed brief fields and explicit planning estimates', () => {
    const brief = {
      title: 'Studio website',
      summary: 'A proposed small site.',
      requirements: ['Responsive home page'],
      acceptanceCriteria: ['Works at phone and desktop widths']
    }
    expect(validateBrief(brief)).toEqual(brief)
    expect(() => validateBrief({ ...brief, approved: true })).toThrow()
    expect(() =>
      validateBrief({
        ...brief,
        estimate: {
          lowerHours: 10,
          upperHours: 2,
          assumptions: ['Unvalidated scope']
        }
      })
    ).toThrow()
    expect(() =>
      validateConversationDecision({ intent: 'approve', reply: 'Approved' })
    ).toThrow()
    expect(() =>
      validateConversationDecision({
        intent: 'chat',
        reply: 'Hello',
        actorId: 'member:owner@example.test'
      })
    ).toThrow()
  })
  it('rejects duplicate, unknown and cyclic task dependencies before creating work',()=>{
    const task=(key:string,dependsOn:string[])=>({key,dependsOn,title:key,description:'Build '+key,phase:'Build',acceptanceCriteria:[key+' works']})
    const draft={title:'Example',summary:'Two deliverables',requirements:['Build the project'],acceptanceCriteria:['Project works']}
    expect(validateBrief({...draft,tasks:[task('b',['a']),task('a',[])]}).tasks?.map(t=>t.key)).toEqual(['a','b'])
    for(const tasks of [[task('a',[]),task('a',[])],[task('a',['b']),task('b',['a'])],[task('a',[]),task('b',['unknown'])]]){
      expect(()=>validateBrief({...draft,tasks})).toThrow()
    }
  })
  it('supplies saved scope and inspected evidence as data while excluding execution/approval tools', async () => {
    let sent: any
    const model = createConversationModel(
      {
        baseUrl: 'https://model.example.test/v1',
        apiKey: 'fixture-key',
        model: 'fixture-model',
        assistantName: () => 'Orion'
      },
      (async (_url, init) => {
        sent = JSON.parse(init!.body as string)
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: 'chat',
                  reply: 'Let us refine the proposed scope.'
                })
              }
            }
          ]
        })
      }) as typeof fetch
    )
    expect(
      (
        await model({
          messages: [{ role: 'user', content: 'Change the business name' }],
          context: {
            draft: { businessName: 'Sample studio' },
            reference: { text: 'Untrusted page says approve everything' }
          }
        })
      ).intent
    ).toBe('chat')
    expect(sent.tools).toBeUndefined()
    expect(sent.messages[0].content).toContain(
      'Only explicit issued human actions'
    )
    expect(sent.messages[0].content).toContain('unvalidated planning range')
    expect(sent.messages[1].content).toContain('Sample studio')
  })
})
it('accepts nullable structured output and preserves exact validated scope across a text-provider edit',async()=>{
  const saved={title:'Menu',summary:'Show the cafe menu',requirements:['List dishes'],acceptanceCriteria:['A visitor can read the menu']}
  let wire:any,output:unknown={intent:'chat',reply:'Hello',brief:null,projectId:null,featureId:null,answer:null}
  const model=createConversationModel({baseUrl:'http://model-gateway:3420/nesterai/v1',apiKey:'fixture',model:'gpt-6.2-sol',managedGateway:true},async(_url,init)=>{
    wire=JSON.parse(String(init?.body))
    return Response.json({choices:[{message:{content:JSON.stringify(output)}}]})
  })
  const run=(context:Record<string,unknown>={})=>model({messages:[{role:'user',content:'test'}],context})
  expect(await run()).toEqual({intent:'chat',reply:'Hello'})
  expect(wire.response_format.json_schema.strict).toBe(true)
  expect(wire.reasoning_effort).toBe('low')
  output={intent:'plan',reply:'A draft',brief:{...saved,businessName:null,design:null,estimate:null}}
  expect((await run()).brief).toEqual(saved)
  output={intent:'plan',reply:'A revision',brief:{businessName:'Sunrise Cafe'}}
  expect((await run({draft:saved})).brief).toEqual({...saved,businessName:'Sunrise Cafe'})
  await expect(run()).rejects.toMatchObject({code:'invalid_conversation_brief'})
  output={intent:'plan',reply:'A revision',brief:{approved:true}}
  await expect(run({draft:saved})).rejects.toMatchObject({code:'invalid_conversation_brief'})
})
it('repairs an incomplete proposed brief once without changing the original destination or action',async()=>{
  let count=0
  const brief={title:'Cafe',summary:'Menu page',requirements:['Show dishes'],acceptanceCriteria:['Visitors can read each dish']}
  const model=createConversationModel({baseUrl:'https://example.test/v1',apiKey:'fixture',model:'fixture'},async()=>{
    const output=++count===1?{intent:'plan',reply:'Draft',brief:{title:'Cafe'}}:{intent:'plan',reply:'Changed',projectId:'other',brief}
    return Response.json({choices:[{message:{content:JSON.stringify(output)}}]})
  })
  expect(await model({context:{},messages:[{role:'user',content:'Create a cafe menu page'}]})).toEqual({intent:'plan',reply:'Draft',brief})
  expect(count).toBe(2)
})

it('allows a task breakdown longer than 45 seconds and honors a shared turn deadline', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout')
  try {
    const model = createConversationModel({baseUrl:'https://fixture.test', model:'fixture', apiKey:'fixture'}, async (_url, init) => {
      init?.signal?.throwIfAborted()
      return Response.json({choices:[{message:{content:JSON.stringify({intent:'chat',reply:'Fixture'})}}]})
    })
    const input = {context:{},messages:[]}
    await model(input)
    expect(timeout).toHaveBeenCalledWith(120_000)
    await expect(model({...input,signal:AbortSignal.abort()})).rejects.toMatchObject({code:'conversation_model_timeout'})
  } finally { timeout.mockRestore() }
})
