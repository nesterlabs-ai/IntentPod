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
    domain: 'voice', outcome: 'Latency measured 900ms before and 400ms after the switch.', ...over
  }]
})

describe('deriveLearnings', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-'))
    await mkdir(join(root, '_spine'), { recursive: true })
    await writeFile(join(root, '_spine/cells.yaml'),
      ['VOICE1:', '  name: Clinic Voice', '  client: Acme Health', '  industry: healthcare', '  tech: voice'].join('\n'))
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
