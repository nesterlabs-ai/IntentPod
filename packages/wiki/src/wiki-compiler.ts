import { claimGroundedInUtterances, type MeetingClaim } from '@nester/memory/meeting-claims'

import { KIND_SCHEMA, isMeetingKind, kindFromTitle, type ArticleKind, type MeetingKind } from './meeting-kinds.js'

/**
 * Compiles a meeting into wiki articles.
 *
 * The transcript is evidence; the article is the knowledge. Rather than storing
 * fragments and reassembling them per question, the model reads a whole meeting
 * once and writes durable articles — a decision, a deliverable, a milestone —
 * that a later reader consumes whole. Nothing is chunked, and nothing has to be
 * stitched back together at query time.
 *
 * Learnings are deliberately not produced here. A single meeting cannot show
 * consequence — the arc of a project does — and whether another project already
 * knows something is a question no one meeting can answer. That belongs to a
 * separate pass over a whole cell, reconciled across cells.
 *
 * Every statement cites the transcript line it came from, and the line is read
 * back to confirm it carries the statement. An article the citation does not
 * support is dropped rather than written: an authoritative-looking page that
 * nobody can check is worse than a missing one.
 */

export interface Utterance {
  speaker: string
  ts: string
  text: string
}

export interface CompileInput {
  /** Project identifier, e.g. RETL. */
  cell: string
  projectName: string
  meetingId: string
  topic: string
  /** ISO-8601 date the meeting happened. */
  date: string
  utterances: Utterance[]
}

export interface WikiArticle {
  /** Path relative to the scope root, e.g. "decisions/d2c-stealth.md". */
  path: string
  title: string
  body: string
  /**
   * Where the article belongs.
   *
   * A decision is true of one engagement and lives in its cell. A learning is
   * portable and lives in the spine, where the next project can find it without
   * knowing which project taught it.
   */
  scope: 'cell' | 'spine'
}

interface CompiledItem {
  slug: string
  title: string
  statement: string
  utterance: number
  detail?: string
  owner?: string
  date?: string
  outcome?: string
}

interface CompiledSummary {
  statement: string
  utterance: number
}

export interface CompileModel {
  complete(system: string, user: string): Promise<string>
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * What each article kind is and what a good one says.
 *
 * Held per kind rather than in one prompt because the schema asked for depends
 * on what kind of meeting it was: a walkthrough has no decisions to give, and
 * asking anyway produces invented ones.
 */
const KIND_PROMPT: Readonly<Record<ArticleKind, string>> = {
  decisions: '{"slug":"kebab-case","title":"short noun phrase","statement":"what was decided, one sentence","outcome":"approved|rejected|deferred","utterance":0,"detail":"why, one sentence","alternatives":"what was considered and rejected, if stated"}',
  deliverables: '{"slug":"kebab-case","title":"short noun phrase","statement":"what is being produced","owner":"person named in the meeting","utterance":0}',
  milestones: '{"slug":"kebab-case","title":"short noun phrase","statement":"what is due","date":"YYYY-MM-DD","utterance":0}',
  process: '{"slug":"kebab-case","title":"short noun phrase for the process","statement":"how this works today, in order","utterance":0,"detail":"tools, forms or systems it runs through"}',
  components: '{"slug":"kebab-case","title":"the component or page","statement":"what it is and how it behaves","utterance":0,"detail":"who uses it and what it connects to"}',
  constraints: '{"slug":"kebab-case","title":"short noun phrase","statement":"what must or must not be true","utterance":0,"detail":"why it applies"}',
  'open-questions': '{"slug":"kebab-case","title":"the question","statement":"what is unresolved and what would settle it","owner":"who is expected to answer, if named","utterance":0}'
}

const KIND_GUIDANCE: Readonly<Record<ArticleKind, string>> = {
  decisions: 'A decision is a choice the group settled. A decision to hold, delay or withhold something is "deferred", not "approved".',
  deliverables: 'A deliverable is something being produced. Requests and ideas are not deliverables.',
  milestones: 'A milestone has a date. Omit it when no date was stated rather than estimating one.',
  process: 'Describe how things work today, including the systems and paperwork involved, even where nothing was decided. A walkthrough is mostly this.',
  components: 'Describe what exists and how it behaves, not what is planned.',
  constraints: 'A constraint is a rule that holds regardless of this meeting: a compliance requirement, a legal limit, a technical boundary.',
  'open-questions': 'An open question is genuinely unresolved and someone needs an answer. Do not record rhetorical questions.'
}

/** The instruction set for exactly the kinds this meeting can yield. */
function systemFor(kinds: readonly ArticleKind[]): string {
  return [
    'You compile a meeting transcript into encyclopedia-style wiki articles.',
    'Return only JSON of this exact shape:',
    `{"kind":"the meeting kind you were told, or a better one if clearly wrong",` +
    `"summary":[{"statement":"one factual sentence on what the meeting was for or what changed","utterance":0}],` +
    kinds.map((kind) => `"${kind}":[${KIND_PROMPT[kind]}]`).join(',') +
    `,"people":[{"name":"full name as spoken","role":"their role","utterance":0}]}`,
    'Every summary sentence and item must cite the #N line number it came from. Cite the single line that states it.',
    ...kinds.map((kind) => `${kind}: ${KIND_GUIDANCE[kind]}`),
    'Write for someone who was not there and will read this in three months.',
    'Omit anything the transcript does not state. An empty array is correct when nothing qualifies.'
  ].join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readItem(value: unknown): CompiledItem | undefined {
  if (!isRecord(value)) return undefined
  const { slug, title, statement, utterance } = value
  if (typeof slug !== 'string' || !SLUG.test(slug)) return undefined
  if (typeof title !== 'string' || title.trim() === '') return undefined
  if (typeof statement !== 'string' || statement.trim() === '') return undefined
  if (typeof utterance !== 'number' || !Number.isInteger(utterance)) return undefined
  return {
    slug, title: title.trim(), statement: statement.trim(), utterance,
    ...(typeof value.detail === 'string' ? { detail: value.detail.trim() } : {}),
    ...(typeof value.owner === 'string' ? { owner: value.owner.trim() } : {}),
    ...(typeof value.date === 'string' ? { date: value.date.trim() } : {}),
    ...(typeof value.outcome === 'string' ? { outcome: value.outcome.trim() } : {})
  }
}

function readSummary(value: unknown): CompiledSummary | undefined {
  if (!isRecord(value) || typeof value.statement !== 'string' || value.statement.trim() === ''
    || typeof value.utterance !== 'number' || !Number.isInteger(value.utterance)) return undefined
  return { statement: value.statement.trim(), utterance: value.utterance }
}

/**
 * Whether the cited line actually says what the article claims.
 *
 * Reuses the meeting claim grounding rather than inventing a second standard:
 * the statement's distinctive words must appear in the line the model pointed
 * at, or an adjacent one, since speech runs across turns.
 */
function grounded(kind: ArticleKind | undefined, item: CompiledItem, utterances: Utterance[]): boolean {
  const statement = [item.statement, item.detail].filter(Boolean).join(' ')
  const asClaim: MeetingClaim = kind === 'decisions' && isDecisionOutcome(item.outcome)
    ? { version: 1, kind: 'decision', topic: item.title.slice(0, 240), detail: statement.slice(0, 240), outcome: item.outcome }
    : { version: 1, kind: 'proposal', topic: item.title.slice(0, 240), detail: statement.slice(0, 240) }
  if (!claimGroundedInUtterances(asClaim, item.utterance, utterances)) return false
  if (!polaritySupported(statement, sourceWindow(utterances, item.utterance), kind, item.outcome)) return false
  if (kind === 'decisions' && (!isDecisionOutcome(item.outcome)
    || !decisionOutcomeSupported(item.outcome, sourceWindow(utterances, item.utterance)))) return false
  if (item.owner && !fieldStated(item.owner, sourceWindow(utterances, item.utterance))) return false
  if (kind === 'milestones' && (!item.date || !dateStated(item.date, utterances, item.utterance))) return false
  return true
}

function groundedSummary(item: CompiledSummary, utterances: Utterance[]): boolean {
  const claim: MeetingClaim = {
    version: 1, kind: 'proposal', topic: item.statement.slice(0, 240), detail: item.statement.slice(0, 240)
  }
  return claimGroundedInUtterances(claim, item.utterance, utterances)
    && polaritySupported(item.statement, sourceWindow(utterances, item.utterance))
}

type DecisionOutcome = 'approved' | 'rejected' | 'deferred'
const NEGATED_MEANING = /\b(?:no|not|never|without|neither|nor|reject(?:ed|ion)?|declin(?:e|ed)|den(?:y|ied)|cancel(?:led|ed)?|withh(?:old|eld)|won't|cannot|can't|failed?)\b/iu
const APPROVAL_CUE = /\b(?:approv(?:e|ed|al)|agree(?:d|ment)?|decid(?:e|ed)|select(?:ed|ion)?|chos(?:e|en)|accept(?:ed|ance)?|adopt(?:ed|ion)?|confirm(?:ed|ation)?|proceed|move forward|go with|will use|we'll use|let's use)\b/iu
const REJECTION_CUE = /\b(?:reject(?:ed|ion)?|declin(?:e|ed)|den(?:y|ied)|not approve(?:d)?|do not approve|did not approve|won't|will not|cannot|can't|cancel(?:led|ed)?|withh(?:old|eld)|avoid(?:ed)?)\b/iu
const DEFERRAL_CUE = /\b(?:defer(?:red|ral)?|delay(?:ed)?|postpone(?:d)?|on hold|hold off|later|not yet|wait|until)\b/iu

function isDecisionOutcome(value: string | undefined): value is DecisionOutcome {
  return value === 'approved' || value === 'rejected' || value === 'deferred'
}

function sourceWindow(utterances: Utterance[], index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= utterances.length) return ''
  return utterances.slice(Math.max(0, index - 1), Math.min(utterances.length, index + 2))
    .map(({ text }) => text).join(' ')
}

/**
 * Categorical decision output is not present in the claim's lexical grounding
 * score. Check it separately so "did not approve" cannot become "approved".
 */
function decisionOutcomeSupported(outcome: DecisionOutcome, source: string): boolean {
  if (outcome === 'approved') return APPROVAL_CUE.test(source) && !NEGATED_MEANING.test(source)
  if (outcome === 'rejected') return REJECTION_CUE.test(source)
  return DEFERRAL_CUE.test(source)
}

/** Generated prose and its cited source must agree on affirmative/negative sense. */
function polaritySupported(generated: string, source: string, kind?: ArticleKind, outcome?: string): boolean {
  if (kind === 'decisions' && outcome === 'rejected') return true
  if (kind === 'decisions' && outcome === 'deferred') return true
  return NEGATED_MEANING.test(generated) === NEGATED_MEANING.test(source)
}

/** Attributes such as an owner are accepted only when all of their words occur nearby. */
function fieldStated(field: string, source: string): boolean {
  const wanted = field.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const present = new Set(source.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  return wanted.length > 0 && wanted.every((token) => present.has(token))
}


const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december']
const ORDINALS = ['zeroth','first','second','third','fourth','fifth','sixth','seventh','eighth','ninth','tenth',
  'eleventh','twelfth','thirteenth','fourteenth','fifteenth','sixteenth','seventeenth','eighteenth','nineteenth','twentieth',
  'twenty first','twenty second','twenty third','twenty fourth','twenty fifth','twenty sixth','twenty seventh',
  'twenty eighth','twenty ninth','thirtieth','thirty first']

/**
 * Whether the cited line actually states the date the article claims.
 *
 * A milestone's date is the fact the article exists to record, and grounding the
 * surrounding words does not check it: a line about review cadence supported a
 * "delivered on 23 September" milestone whose date it never mentioned. Speech
 * says "the twenty third" or "sept 23" rather than an ISO string, so both spoken
 * and written forms count.
 */
function dateStated(date: string, utterances: Utterance[], index: number): boolean {
  const parsed = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (parsed === null) return false
  const month = MONTHS[Number(parsed[2]) - 1]
  const day = Number(parsed[3])
  const window = utterances.slice(Math.max(0, index - 1), index + 2).map(({ text }) => text).join(' ').toLowerCase()
  const dayForms = [String(day), `${day}th`, `${day}st`, `${day}nd`, `${day}rd`, ORDINALS[day] ?? '']
    .filter((form) => form !== '')
  const isoWasSpoken = new RegExp(`\\b${parsed[1]}-${parsed[2]}-${parsed[3]}\\b`, 'u').test(window)
  const dayWasSpoken = dayForms.some((form) => new RegExp(`\\b${form}\\b`, 'u').test(window))
  const monthWasSpoken = month !== undefined && (window.includes(month) || window.includes(month.slice(0, 4)))
  return isoWasSpoken || (dayWasSpoken && monthWasSpoken)
}

function citation(item: Pick<CompiledItem, 'utterance'>, input: CompileInput): string {
  const line = input.utterances[item.utterance]
  if (line === undefined) return ''
  const quote = line.text.length > 220 ? `${line.text.slice(0, 220)}…` : line.text
  return `\n> ${quote}\n>\n> — ${line.speaker}, [${input.topic}](../meetings/${input.date}-meeting.md) line ${item.utterance}\n`
}

function frontMatter(fields: Record<string, string | undefined>): string {
  const lines = Object.entries(fields)
    .filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== '')
    .map(([key, value]) => `${key}: ${value}`)
  return `---\n${lines.join('\n')}\n---\n`
}

/** Singular noun for the front matter `type`, from the directory name. */
const TYPE_OF: Readonly<Record<ArticleKind, string>> = {
  decisions: 'decision', deliverables: 'deliverable', milestones: 'milestone',
  process: 'process', components: 'component', constraints: 'constraint',
  'open-questions': 'open-question'
}

export async function compileMeeting(input: CompileInput, model: CompileModel): Promise<WikiArticle[]> {
  const numbered = input.utterances.map((u, index) => `#${index} ${u.speaker}: ${u.text}`).join('\n')
  // The title is a weak signal — plenty of meetings are called "Sync" — so it
  // only seeds the classification, and the model may correct it from the
  // transcript. A working session is the safe default: it asks for decisions and
  // process without assuming either.
  const seeded: MeetingKind = kindFromTitle(input.topic) ?? 'working-session'
  const raw = await model.complete(systemFor(KIND_SCHEMA[seeded]), [
    `Project: ${input.projectName} (${input.cell})`,
    `Meeting: ${input.topic}`,
    `Date: ${input.date}`,
    `Likely meeting kind: ${seeded}`,
    '',
    numbered
  ].join('\n'))

  const parsed: unknown = JSON.parse(raw)
  if (!isRecord(parsed)) throw new Error('wiki compilation did not return an object')
  const declared = typeof parsed.kind === 'string' && isMeetingKind(parsed.kind) ? parsed.kind : seeded
  // Legacy free-form summaries are intentionally ignored. Without a cited line
  // there is no safe way to distinguish a useful synopsis from invented fact.
  const summaries = (Array.isArray(parsed.summary) ? parsed.summary : [])
    .map(readSummary)
    .filter((item): item is CompiledSummary => item !== undefined)
    .filter((item) => groundedSummary(item, input.utterances))

  // Read only the kinds this meeting was asked for. A model handed a slot fills
  // it, so an unexpected key is ignored rather than trusted.
  const byKind = new Map<ArticleKind, CompiledItem[]>()
  for (const kind of KIND_SCHEMA[seeded]) {
    const raws = Array.isArray((parsed as Record<string, unknown>)[kind]) ? (parsed as Record<string, unknown[]>)[kind]! : []
    const items = raws.map(readItem)
      .filter((item): item is CompiledItem => item !== undefined)
      .filter((item) => grounded(kind, item, input.utterances))
    if (items.length > 0) byKind.set(kind, items)
  }

  const articles: WikiArticle[] = []
  for (const [kind, items] of byKind) {
    for (const item of items) {
      const dated = kind === 'milestones' && item.date !== undefined
      articles.push({
        path: `${kind}/${item.slug}.md`,
        title: item.title,
        scope: 'cell',
        body: [
          frontMatter({
            title: item.title, type: TYPE_OF[kind], project: input.cell, source: input.meetingId,
            ...(kind === 'decisions' ? { outcome: item.outcome, decided: input.date, status: 'current' } : {}),
            ...(item.owner ? { owner: item.owner } : {}),
            ...(dated ? {
              due: item.date,
              due_source: 'stated'
            } : {}),
            // When this was last confirmed true. Current-state articles go stale
            // in a way a decision does not: a process described in September may
            // have changed by December, and a reader needs to know how old the
            // description is.
            observed: input.date
          }),
          `# ${item.title}\n`,
          `${item.statement}\n`,
          item.detail ? `${item.detail}\n` : '',
          '## Evidence',
          citation(item, input)
        ].filter(Boolean).join('\n')
      })
    }
  }

  const section = (kind: ArticleKind, heading: string): string => {
    const items = byKind.get(kind) ?? []
    return items.length === 0 ? ''
      : `## ${heading}\n\n${items.map((i) => `- [${i.title}](../${kind}/${i.slug}.md) — ${i.statement}`).join('\n')}\n`
  }

  articles.push({
    path: `meetings/${input.date}-meeting.md`,
    title: input.topic,
    scope: 'cell',
    body: [
      frontMatter({
        title: input.topic, type: 'meeting', kind: declared, date: input.date,
        project: input.cell, source: input.meetingId
      }),
      `# ${input.topic}\n`,
      summaries.length > 0 ? `## Summary\n\n${summaries.map((item) => `${item.statement}\n${citation(item, input)}`).join('\n')}\n` : '',
      `**Present:** ${[...new Set(input.utterances.map(({ speaker }) => speaker))].join(', ')}\n`,
      section('decisions', 'Decisions'),
      section('process', 'How this works today'),
      section('components', 'Components'),
      section('constraints', 'Constraints'),
      section('deliverables', 'Deliverables'),
      section('milestones', 'Milestones'),
      section('open-questions', 'Open questions'),
      `## Transcript\n\nFull transcript held as evidence in Space, meeting \`${input.meetingId}\`.\n`
    ].filter(Boolean).join('\n')
  })

  return articles
}

export function slugify(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
}

/** Rejected items, for reporting what compilation refused and why. */
export function compilationRejects(input: CompileInput, items: CompiledItem[]): CompiledItem[] {
  return items.filter((item) => !grounded(undefined, item, input.utterances))
}
