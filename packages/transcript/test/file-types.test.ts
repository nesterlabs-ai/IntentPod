import { describe, expect, it } from 'vitest'

import { acceptFile, parseTranscript, textFromDocxXml } from '../src/index.js'

describe('acceptFile', () => {
  it.each(['notes.txt', 'meeting.vtt', 'export.srt', 'summary.md'])('accepts %s as text', (name) => {
    expect(acceptFile(name)).toEqual({ accept: true, needsExtraction: false })
  })

  it.each(['workshop.docx'])('accepts %s but knows it must be unpacked', (name) => {
    // Downloading a Word file as text yields binary, which would fail parsing
    // with an error about the transcript rather than about the format.
    expect(acceptFile(name)).toEqual({ accept: true, needsExtraction: true })
  })

  it.each(['minutes.doc', 'budget.xlsx', 'deck.pdf', 'screenshot.png', 'data.csv'])('refuses %s and says what to send', (name) => {
    const result = acceptFile(name)
    expect(result.accept).toBe(false)
    // An image is named as a limit, not a fault: it is what people attach
    // alongside a transcript, usually a screenshot of the attendee list.
    expect(result.accept === false && result.because).toContain(
      name.endsWith('.png') ? 'cannot read images yet' : 'cannot read')
    if (!name.endsWith('.png')) expect(result.accept === false && result.next).toContain('.txt')
  })

  it('accepts an extensionless snippet when Slack calls it text', () => {
    expect(acceptFile('pasted-snippet', 'text/plain')).toMatchObject({ accept: true })
    expect(acceptFile('mystery').accept).toBe(false)
  })
})

describe('textFromDocxXml', () => {
  it('keeps the line breaks a transcript depends on', () => {
    // Paragraphs are what separate one speaker from the next; flattening them
    // loses the structure the parser reads.
    const xml = '<w:body><w:p><w:r><w:t>Sam: Orientation is Monday.</w:t></w:r></w:p>'
      + '<w:p><w:r><w:t>Taylor: Understood.</w:t></w:r></w:p></w:body>'

    expect(textFromDocxXml(xml)).toBe('Sam: Orientation is Monday.\nTaylor: Understood.')
  })

  it('produces something the transcript parser can read', () => {
    const xml = Array.from({ length: 7 }, (_, n) =>
      `<w:p><w:r><w:t>Sam: line ${n} of what was said in the meeting</w:t></w:r></w:p>`).join('')

    expect(parseTranscript(textFromDocxXml(xml)).utterances).toHaveLength(7)
  })

  it('unescapes entities rather than leaving them in the text', () => {
    expect(textFromDocxXml('<w:p><w:t>Sam: it&#39;s &amp; that&#39;s &quot;fine&quot;</w:t></w:p>'))
      .toBe('Sam: it\'s & that\'s "fine"')
  })
})
