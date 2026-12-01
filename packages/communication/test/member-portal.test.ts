import {describe,it,expect} from 'vitest'
import {MemberPortalCommunicationAdapter} from '../src/member-portal.js'
import type {CommunicationMessage} from '@nester/delivery'

describe('member portal delivery',()=>{
  const message:CommunicationMessage={id:'event-1',projectId:'project-1',channelId:'portal:project-1',kind:'approval',featureId:'feature-1',scopeHash:'scope-1',text:'Review this scope'}
  it('keeps a stable delivery identity on retry and requires its matching durable receipt',async()=>{
    const calls:Record<string,unknown>[]=[]
    const adapter=new MemberPortalCommunicationAdapter({baseUrl:'https://member.example',token:'fixture-operator-token-at-least-24'},async(url,options)=>{
      expect(url).toBe('https://member.example/api/operator/delivery/messages')
      expect(options?.redirect).toBe('error')
      calls.push(JSON.parse(options?.body as string))
      return Response.json({id:message.id,channelId:message.channelId,externalMessageId:'portal-receipt-1'})
    })
    expect(await adapter.send(message)).toEqual(await adapter.send(message))
    expect(calls).toEqual([message,message])
    const wrong=new MemberPortalCommunicationAdapter({baseUrl:'https://member.example',token:'fixture-operator-token-at-least-24'},async()=>Response.json({id:'another-event',channelId:message.channelId,externalMessageId:'receipt'}))
    await expect(wrong.send(message)).rejects.toThrow('does not match')
  })
})
