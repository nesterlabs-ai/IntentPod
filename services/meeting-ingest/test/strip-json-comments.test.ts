import { describe, expect, it } from 'vitest'

import { stripJsonComments } from '../src/meeting-summarizer.js'

describe('stripJsonComments', () => {
  it('removes the trailing aside the model wrote to itself', () => {
    // Verbatim from a real response that cost a 310-utterance meeting its summary.
    const raw = '{"description": "Send the forms to TAYLOR." // this is a duplicate? Actually the owner is Sam.\n}'
    expect(JSON.parse(stripJsonComments(raw))).toEqual({ description: 'Send the forms to TAYLOR.' })
  })

  it('keeps slashes that live inside a string', () => {
    const raw = '{"url":"https://space.example.test/a//b","note":"and/or"}'
    expect(JSON.parse(stripJsonComments(raw))).toEqual({ url: 'https://space.example.test/a//b', note: 'and/or' })
  })

  it('keeps an escaped quote from ending the string early', () => {
    const raw = '{"quote":"he said \\"ship it\\" // not a comment","x":1}'
    expect(JSON.parse(stripJsonComments(raw))).toEqual({ quote: 'he said "ship it" // not a comment', x: 1 })
  })

  it('removes block comments', () => {
    expect(JSON.parse(stripJsonComments('{"a":1,/* aside */"b":2}'))).toEqual({ a: 1, b: 2 })
  })

  it('drops a trailing comma left where a comment used to be', () => {
    expect(JSON.parse(stripJsonComments('{"a":[1,2,],"b":{"c":3,},}'))).toEqual({ a: [1, 2], b: { c: 3 } })
  })

  it('leaves an unterminated string for the parser to reject rather than repairing it', () => {
    // Silently fixing malformed output would invent content nobody sent.
    expect(() => JSON.parse(stripJsonComments('{"a":"unterminated'))).toThrow()
  })

  it('leaves ordinary JSON byte-identical', () => {
    const raw = '{"summary":"ok","claims":[],"n":1.5,"t":true,"z":null}'
    expect(stripJsonComments(raw)).toBe(raw)
  })
})
