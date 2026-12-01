import { describe, expect, it } from 'vitest'

import { gateSubject } from '../src/channel-gate.js'
import { renderSituation } from '../src/situation.js'

const unlinked = (question: string) => {
  const subject = gateSubject(question)
  return renderSituation({
    request: subject.request,
    because: subject.because('this channel is not linked to a Space project yet, so I do not know which project it belongs to'),
    next: `Anyone on the project can link it with \`@NesterAI link <PROJECT>\` and then you can ${subject.then}.`
  })
}

describe('a channel refusal answers the request that was made', () => {
  it('tells someone offering a transcript that transcripts are accepted', () => {
    // The live failure: "can i share meeting transcript to you?" was answered
    // with "I do not know which project to answer from" — true, and about a
    // question they had not asked. They never found out whether they could send
    // it at all.
    const reply = unlinked('Hi, can i share meeting transcript to you ?')

    expect(reply).toContain('I can take meeting transcripts')
    expect(reply).toContain('paste it here or attach the file')
    expect(reply).not.toContain('answer that here')
  })

  it('still talks about answering when the message is a question', () => {
    const reply = unlinked('what did we decide about the intake form?')

    expect(reply).toContain('answer that here')
    expect(reply).toContain('ask me again')
    expect(reply).not.toContain('transcript')
  })

  it.each([
    'can I give you the transcript of the workshop?',
    'I forgot to add you — could I send you the meeting notes',
    'shall I paste the transcript here'
  ])('recognises "%s" as wanting to send something', (question) => {
    expect(gateSubject(question).request).toBe('take that transcript')
  })

  it('names the project when the channel is linked but the person is not on it', () => {
    const subject = gateSubject('can I share a transcript?')

    expect(subject.because('this channel belongs to SampleWebustine (WEB), and Space does not list you as a member of that project'))
      .toBe('I can take meeting transcripts, but this channel belongs to SampleWebustine (WEB), and Space does not list you as a member of that project')
  })
})
