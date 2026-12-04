import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deriveLearnings, findIdentifyingLeaks, type WikiCell, type WikiCellReader } from '../src/index.js'

const cell = (): WikiCell => ({
  cell: 'VOICE1',
  articles: [{
    path: 'VOICE1/decisions/transport.md', title: 'Move to pipecat for transport',
    fields: { type: 'decision', owner: 'Jordan Rivera' },
    body: 'The team moved from a hand-built websocket transport to pipecat. Latency measured 900ms before and 400ms after the switch.\n\n> — Jordan Rivera, VOICE1 2026-07-01 line 12'
  }]
})

const reader = (value: WikiCell | undefined): WikiCellReader =>
  ({ read: async () => value, cells: async () => ['VOICE1'], spine: async () => [] }) as unknown as WikiCellReader

const model = (reply: string) => ({ complete: vi.fn().mockResolvedValue(reply) })
const learning = (over: Record<string, unknown> = {}) => JSON.stringify({
  learnings: [{
    slug: 'pipecat-for-transport', title: 'Pipecat for real-time transport',
    lesson: 'Use pipecat for real-time transport rather than building websocket plumbing.',
    domain: 'voice', outcome: 'Latency fell from 900ms to 400ms after the switch.', ...over
  }]
})

describe('deriveLearnings', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-'))
    await mkdir(join(root, '_spine'), { recursive: true })
    await writeFile(join(root, '_spine/cells.yaml'),
      ['VOICE1:', '  name: Clinic Voice', '  client: Acme Health', '  industry: healthcare', '  tech: voice', '  repositories: acme/triage-line'].join('\n'))
  })

  it('accepts a lesson whose outcome the cell actually records', async () => {
    const result = await deriveLearnings(root, 'VOICE1', reader(cell()), model(learning()))

    expect(result.accepted).toHaveLength(1)
    expect(result.accepted[0]).toMatchObject({ domain: 'voice', cell: 'VOICE1', source: 'VOICE1/decisions/transport.md' })
  })

  it('refuses a lesson whose outcome is not in the cell', async () => {
    // Without this, "we chose X" becomes "X works" and the next project
    // inherits a preference dressed as evidence.
    const invented = learning({ outcome: 'Throughput tripled and support tickets fell by half.' })
    const result = await deriveLearnings(root, 'VOICE1', reader(cell()), model(invented))

    expect(result.accepted).toEqual([])
    expect(result.rejected[0]!.reason).toContain('not grounded')
  })

  it('refuses a lesson naming the client', async () => {
    const leaky = learning({ lesson: 'For Acme Health, use pipecat for real-time transport instead of websockets.' })
    const result = await deriveLearnings(root, 'VOICE1', reader(cell()), model(leaky))

    expect(result.accepted).toEqual([])
    expect(result.rejected[0]!.reason).toContain('client')
  })

  it('refuses a lesson naming a person from the cell', async () => {
    const leaky = learning({ outcome: 'Jordan measured 900ms before and 400ms after the switch.' })
    const result = await deriveLearnings(root, 'VOICE1', reader(cell()), model(leaky))

    expect(result.accepted).toEqual([])
    expect(result.rejected[0]!.reason).toContain('person')
  })

  it('refuses a lesson naming the project', async () => {
    const leaky = learning({ title: 'VOICE1 transport choice' })
    const result = await deriveLearnings(root, 'VOICE1', reader(cell()), model(leaky))

    expect(result.rejected[0]!.reason).toContain('cell')
  })

  it('refuses a lesson that copies the project verbatim, without repeating the copied words', async () => {
    // A copied sentence carries the use case with it, whatever names it avoids.
    const copied = learning({ outcome: 'Latency measured 900ms before and 400ms after the switch.' })
    const result = await deriveLearnings(root, 'VOICE1', reader(cell()), model(copied))

    expect(result.accepted).toEqual([])
    expect(result.rejected[0]!.reason).toBe('copies the project verbatim')
  })

  it('refuses a lesson naming the project, its repository or a link', async () => {
    for (const over of [
      { lesson: 'The Clinic Voice rollout showed pipecat beats hand-built websocket plumbing.' },
      { lesson: 'Keep transport out of triage-line and use pipecat instead of websockets.' },
      { lesson: 'Use pipecat for transport, as documented at https://intranet.example.com/voice.' },
      { lesson: 'Use pipecat for transport; ask ops@example.com for the latency dashboards.' }
    ]) {
      const result = await deriveLearnings(root, 'VOICE1', reader(cell()), model(learning(over)))
      expect(result.accepted).toEqual([])
    }
  })

  it('checks the slug and the replaced approach, which are shown too', async () => {
    const slug = await deriveLearnings(root, 'VOICE1', reader(cell()), model(learning({ slug: 'acme-transport' })))
    const contradicts = await deriveLearnings(root, 'VOICE1', reader(cell()), model(learning({ contradicts: 'The websocket layer Jordan built' })))

    expect(slug.rejected[0]!.reason).toContain('client')
    expect(contradicts.rejected[0]!.reason).toContain('person')
  })

  it('does not ground a lesson in the cell\'s own record of lessons', async () => {
    // The record is this pass's output. Reading it back would let a lesson prove itself.
    const records: WikiCell = { cell: 'VOICE1', articles: [{
      path: 'VOICE1/learnings/pipecat-for-transport.md', title: 'Pipecat for real-time transport', fields: { type: 'learning-record' },
      body: 'Latency fell from 900ms to 400ms after the switch.'
    }] }
    expect(await deriveLearnings(root, 'VOICE1', reader(records), model(learning()))).toEqual({ cell: 'VOICE1', accepted: [], rejected: [] })
  })

  it('refuses a domain outside the vocabulary', async () => {
    const result = await deriveLearnings(root, 'VOICE1', reader(cell()), model(learning({ domain: 'telephony' })))

    expect(result.rejected[0]!.reason).toContain('shape')
  })

  it('returns nothing for a cell with no articles rather than inventing lessons', async () => {
    expect(await deriveLearnings(root, 'VOICE1', reader(undefined), model(learning()))).toEqual({
      cell: 'VOICE1', accepted: [], rejected: []
    })
  })

  it('survives unusable model output', async () => {
    const logger = { info: vi.fn() }
    const result = await deriveLearnings(root, 'VOICE1', reader(cell()), model('not json'), logger)

    expect(result.accepted).toEqual([])
    expect(logger.info).toHaveBeenCalledWith('learning_derivation_failed', { cell: 'VOICE1' })
  })
})

describe('findIdentifyingLeaks', () => {
  const terms = { clients: ['Acme Health'], people: ['Jordan Rivera'], cells: ['RETL'] }

  it('matches whole words only, so ordinary prose is not a leak', () => {
    // A lesson about care pathways must not trip on a client called Acme Health.
    expect(findIdentifyingLeaks('Design care pathways around the intake step.', terms)).toEqual([])
  })

  it('catches a forename alone, which identifies just as well', () => {
    expect(findIdentifyingLeaks('Jordan owned the content.', terms).map(({ kind }) => kind)).toEqual(['person'])
  })

  it('catches a cell identifier', () => {
    expect(findIdentifyingLeaks('As seen in RETL, keep it modular.', terms).map(({ kind }) => kind)).toEqual(['cell'])
  })

  it('does not trip on a substring of an unrelated word', () => {
    expect(findIdentifyingLeaks('The accuracy improved.', terms)).toEqual([])
  })

  it('matches a project name as a whole phrase, so its ordinary words stay usable', () => {
    const named = { ...terms, projects: ['Clinic Voice'] }

    expect(findIdentifyingLeaks('Stream voice responses early.', named)).toEqual([])
    expect(findIdentifyingLeaks('The clinic voice pilot streamed early.', named).map(({ kind }) => kind)).toEqual(['project'])
  })

  it('catches links and addresses but not tool names that look like domains', () => {
    expect(findIdentifyingLeaks('See www.intake-forms.com for the template.', terms).map(({ kind }) => kind)).toEqual(['link'])
    expect(findIdentifyingLeaks('Mail sam.r@mailhost.example for access.', { ...terms, people: [] }).map(({ kind }) => kind)).toEqual(['contact'])
    expect(findIdentifyingLeaks('Prefer socket.io or pipecat.ai over raw websockets.', terms)).toEqual([])
  })

  it('catches a run of words copied from the project, and allows a paraphrase', () => {
    const sources = ['We scanned supplier invoices with the cloud OCR service because tables kept breaking in Tesseract.']

    expect(findIdentifyingLeaks('Scanned supplier invoices with the cloud OCR service because tables kept breaking.', { ...terms, sources }).map(({ kind }) => kind)).toEqual(['quote'])
    expect(findIdentifyingLeaks('Cloud OCR handled tables that Tesseract misread.', { ...terms, sources })).toEqual([])
  })
})

describe('meeting kinds select the extraction schema', () => {
  it('asks a walkthrough for how things work, not for decisions it never made', async () => {
    const { KIND_SCHEMA, kindFromTitle } = await import('../src/index.js')

    // One schema for every meeting is why a process walkthrough compiled to an
    // almost empty cell: asked for decisions, it had none to give.
    expect(kindFromTitle('[WEB] Intake and orientation walkthrough')).toBe('walkthrough')
    expect(KIND_SCHEMA.walkthrough).toContain('process')
    expect(KIND_SCHEMA.walkthrough).not.toContain('decisions')
  })

  it('asks a kickoff for commitments rather than current-state description', async () => {
    const { KIND_SCHEMA, kindFromTitle } = await import('../src/index.js')

    expect(kindFromTitle('Kick Off - Branding - Nester & ExampleRtail')).toBe('kickoff')
    expect(KIND_SCHEMA.kickoff).toEqual(expect.arrayContaining(['decisions', 'milestones']))
    expect(KIND_SCHEMA.kickoff).not.toContain('process')
  })

  it('keeps almost nothing from a standup, because Tracker already holds it', async () => {
    const { KIND_SCHEMA, kindFromTitle } = await import('../src/index.js')

    expect(kindFromTitle('Daily standup')).toBe('standup')
    expect(KIND_SCHEMA.standup).toEqual(['open-questions'])
  })

  it('routes a retro to the learning pass', async () => {
    const { yieldsLearnings, kindFromTitle } = await import('../src/index.js')

    expect(kindFromTitle('Sprint retrospective')).toBe('retro')
    expect(yieldsLearnings('retro')).toBe(true)
    expect(yieldsLearnings('kickoff')).toBe(false)
  })

  it('falls back to a working session when the title says nothing', async () => {
    const { kindFromTitle } = await import('../src/index.js')

    // Plenty of meetings are called "Sync". Guessing a kind from that would pick
    // the wrong schema with confidence.
    expect(kindFromTitle('Weekly sync')).toBeUndefined()
  })
})
