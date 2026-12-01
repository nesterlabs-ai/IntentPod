import {
  isMeetingClaim, MEETING_CLAIM_PROMPT, claimGroundedInUtterances, groundMeetingActionItem,
  type MeetingAnalysis, type MeetingClaim, type MeetingTranscript
} from '@nester/core'
export type { KeyDiscussion, MeetingActionItem, MeetingAnalysis, ParticipantHighlights } from '@nester/core'

export interface MeetingSummarizerConfig {
  apiKey: string
  baseUrl: string
  model: string
  /**
   * Reasoning mode, where the provider supports one.
   *
   * Pulling "I'll send you guys over tomorrow" out of disfluent speech,
   * attributing it and grounding it to the line that says it is the hardest
   * inference in the system, and it was running on the fast tier while question
   * answering had the reasoning one. A missed action item is missed for good —
   * nothing downstream recovers it — so this is where the thinking budget earns
   * its cost.
   */
  thinking?: string
  /**
   * How long one analysis may take.
   *
   * A reasoning model over an eighty-minute transcript is slow, and the default
   * fetch has no deadline at all: a hung request would stall the poller behind
   * it rather than leaving the meeting for the next pass.
   */
  timeoutMs?: number
}

export type FetchClient = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export class MeetingSummarizer {
  constructor(
    private readonly config: MeetingSummarizerConfig,
    private readonly fetchClient: FetchClient = fetch
  ) {}

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    fetchClient: FetchClient = fetch
  ): MeetingSummarizer | undefined {
    if (!env.OPENAI_API_KEY || !env.OPENAI_BASE_URL) {
      return undefined
    }

    return new MeetingSummarizer({
      apiKey: env.OPENAI_API_KEY,
      baseUrl: env.OPENAI_BASE_URL.replace(/\/+$/, ''),
      model: env.OPENAI_MODEL ?? 'gpt-4o-mini',
      ...(env.OPENAI_THINKING ? { thinking: env.OPENAI_THINKING } : {}),
      ...(env.OPENAI_TIMEOUT_MS ? { timeoutMs: Number(env.OPENAI_TIMEOUT_MS) } : {})
    }, fetchClient)
  }

  async summarize(meeting: MeetingTranscript): Promise<MeetingAnalysis> {
    const response = await this.fetchClient(`${this.config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'content-type': 'application/json'
      },
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 300_000),
      body: JSON.stringify({
        model: this.config.model,
        ...(this.config.thinking ? { thinking: { type: this.config.thinking } } : {}),
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: [
              'Analyze a meeting transcript. Return only a JSON object with this exact shape:',
              '{"summary":"concise overall summary","claims":[{"utterance":0,"claim":{"version":1,"kind":"decision","topic":"...","outcome":"approved","detail":"..."}}],"keyDiscussions":[{"topic":"short topic name","points":["what was said or decided"]}],"insights":["non-obvious takeaway, risk, or implication"],"participantHighlights":[{"participant":"name","bullets":["concise contribution"]}],"actionItems":[{"owner":"name if explicit","description":"specific committed task","utterance":0}]}',
              MEETING_CLAIM_PROMPT,
              'Every claims entry must be {"utterance":<the #N line number it came from>,"claim":{...}}. Cite the single line that states it. Choose the outcome that matches what was said: a decision to hold, delay or withhold something is "deferred", not "approved".',
              'Requests remain outside claims. An action claim requires an explicit owner commitment and must also appear in actionItems.',
              'Cover each substantive subject in keyDiscussions, in the order discussed.',
              'insights are conclusions a reader would miss from the transcript alone: risks, tensions, decisions with consequences, or open questions. Omit filler.',
              'Capture every committed next step in actionItems, including ones stated without an explicit owner. Every action item must cite the single #N line that commits to doing it; a request, suggestion, hypothetical, or negated action is not a commitment.',
              'Include every listed participant in participantHighlights. Do not infer an action-item owner when none is explicit.'
            ].join('\n')
          },
          { role: 'user', content: renderMeetingForModel(meeting) }
        ]
      })
    })

    if (!response.ok) {
      throw new Error(`Meeting summarization failed (${response.status})`)
    }

    const payload: unknown = await response.json()
    const content = extractContent(payload)

    try {
      return validateAnalysis(JSON.parse(stripJsonComments(content)), meeting)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`OpenAI-compatible endpoint returned invalid meeting analysis: ${detail}`)
    }
  }
}

function renderMeetingForModel(meeting: MeetingTranscript): string {
  const transcript = 'notes' in meeting
    ? meeting.notes
    // Zero-based line numbers so a claim can cite the line it came from. Grounding
    // reads that line back from the transcript, so the citation is only useful if
    // the model can see which index it is looking at.
    : meeting.utterances.map(({ speaker, ts, text }, index) => `#${index} [${ts}] ${speaker}: ${text}`).join('\n')

  return [
    `Topic: ${meeting.topic}`,
    `Participants: ${meeting.participants.join(', ')}`,
    `Start: ${meeting.start}`,
    `End: ${meeting.end}`,
    '',
    transcript
  ].join('\n')
}

function extractContent(payload: unknown): string {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) {
    throw new Error('OpenAI-compatible endpoint returned no choices')
  }
  const first = payload.choices[0]
  if (!isRecord(first) || !isRecord(first.message) || typeof first.message.content !== 'string') {
    throw new Error('OpenAI-compatible endpoint returned no message content')
  }
  return first.message.content
}

/**
 * Removes what the model adds to JSON that JSON does not allow.
 *
 * Asked for JSON, the model annotated a field with a trailing comment —
 * `"description": "..."  // this is a duplicate? Actually the owner is Dean.` —
 * and JSON.parse rejected the whole response. A 310-utterance meeting reached
 * Space with no summary because of one aside the model wrote to itself.
 *
 * Only structure outside string literals is touched; a URL inside a value keeps
 * its slashes, and an unterminated string is left alone for the parser to reject
 * rather than silently repaired into something that was never sent.
 */
export function stripJsonComments(text: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; out += char; continue }
    if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
      out += '\n'
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1
      index += 1
      continue
    }
    out += char
  }
  // A comment often sat where a comma belonged, and models leave trailing commas
  // before a closing brace regardless.
  return out.replace(/,(\s*[}\]])/gu, '$1')
}

function validateAnalysis(value: unknown, meeting: MeetingTranscript): MeetingAnalysis {
  if (!isRecord(value) || typeof value.summary !== 'string' || !value.summary.trim()) {
    throw new Error('summary must be a non-empty string')
  }
  if (!Array.isArray(value.participantHighlights)) {
    throw new Error('participantHighlights must be an array')
  }
  if (!Array.isArray(value.actionItems)) {
    throw new Error('actionItems must be an array')
  }
  if (!Array.isArray(value.claims) || value.claims.length > 32) {
    throw new Error('claims must be a bounded array')
  }
  // Tolerated as absent so an older or terser model response still yields a
  // usable document rather than failing the whole ingest.
  if (value.keyDiscussions !== undefined && !Array.isArray(value.keyDiscussions)) {
    throw new Error('keyDiscussions must be an array when present')
  }
  if (value.insights !== undefined && !Array.isArray(value.insights)) {
    throw new Error('insights must be an array when present')
  }

  const keyDiscussions = (value.keyDiscussions ?? []).map((discussion: unknown, index: number) => {
    if (!isRecord(discussion) || typeof discussion.topic !== 'string' || !discussion.topic.trim()) {
      throw new Error(`keyDiscussions[${index}].topic must be a non-empty string`)
    }
    if (!Array.isArray(discussion.points) || !discussion.points.every(isNonEmptyString)) {
      throw new Error(`keyDiscussions[${index}].points must contain only non-empty strings`)
    }
    return { topic: discussion.topic.trim(), points: discussion.points.map((point) => point.trim()) }
  })

  const insights = (value.insights ?? []).map((insight: unknown, index: number) => {
    if (!isNonEmptyString(insight)) {
      throw new Error(`insights[${index}] must be a non-empty string`)
    }
    return insight.trim()
  })

  // A refused claim is dropped rather than fatal. Keeping it out of the result is
  // the whole trust boundary; discarding the summary alongside it protected nothing
  // and cost the document, so one unmapped enum or negated detail no longer erases
  // an accurate analysis. The count is reported so a refusal stays visible.
  // A transcript claim arrives as {utterance, claim} so the citation sits outside
  // the closed object: the contract still rejects any extra field on the claim
  // itself, while the model is now required to point at the line it heard.
  const proposed = value.claims.map(unwrapCitedClaim)
  const contractViolations = proposed.filter(({ claim }) => !isMeetingClaim(claim)).length
  const claims = proposed
    .filter((entry): entry is { claim: MeetingClaim; utterance?: number } => isMeetingClaim(entry.claim))
    .filter(({ claim, utterance }) => claimHasSourceSupport(claim, meeting, utterance))
    .map(({ claim }) => claim)
  const droppedClaims = value.claims.length - claims.length

  const participantHighlights = value.participantHighlights.map((highlight, index) => {
    if (!isRecord(highlight) || typeof highlight.participant !== 'string' || !highlight.participant.trim()) {
      throw new Error(`participantHighlights[${index}].participant must be a non-empty string`)
    }
    if (!Array.isArray(highlight.bullets) || !highlight.bullets.every(isNonEmptyString)) {
      throw new Error(`participantHighlights[${index}].bullets must contain only non-empty strings`)
    }
    return { participant: highlight.participant.trim(), bullets: highlight.bullets.map((bullet) => bullet.trim()) }
  })

  const proposedActionItems = value.actionItems.map((item, index) => {
    if (!isRecord(item) || typeof item.description !== 'string' || !item.description.trim()) {
      throw new Error(`actionItems[${index}].description must be a non-empty string`)
    }
    // Models signal "no explicit owner" as null, "" or whitespace as often as
    // by omitting the key. Treat all of those as unowned rather than failing the
    // whole analysis — a malformed non-string type is still an error.
    if (item.owner !== undefined && item.owner !== null && typeof item.owner !== 'string') {
      throw new Error(`actionItems[${index}].owner must be a string when present`)
    }
    const owner = typeof item.owner === 'string' ? item.owner.trim() : ''
    return {
      ...(owner ? { owner } : {}),
      description: item.description.trim(),
      ...(typeof item.utterance === 'number' && Number.isInteger(item.utterance) ? { utterance: item.utterance } : {})
    }
  })
  const actionItems = proposedActionItems
    .map(({ utterance, ...item }) => groundMeetingActionItem(item, meeting, utterance))
    .filter((item): item is NonNullable<typeof item> => item !== undefined)
  const droppedActionItems = proposedActionItems.length - actionItems.length

  return {
    summary: value.summary.trim(), claims, keyDiscussions, insights, participantHighlights, actionItems,
    ...(droppedClaims > 0 ? { droppedClaims } : {}),
    ...(contractViolations > 0 ? { contractViolations } : {}),
    ...(droppedActionItems > 0 ? { droppedActionItems } : {})
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

const PROJECT_NAME_PATTERN = '[\\p{L}\\p{N}][\\p{L}\\p{N} ._-]{0,79}'
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
]

/**
 * Model-authored claims from utterance transcripts require an exact canonical
 * affirmative statement. Notes are open-ended human prose and never mint trust;
 * they can support a claim only through independently maintained sourceClaims.
 */
/**
 * Splits a proposed entry into its citation and the closed claim beneath it.
 *
 * Older responses send a bare claim object; those still parse, and simply carry
 * no citation, which a transcript meeting then rejects for lack of grounding.
 */
function unwrapCitedClaim(entry: unknown): { claim: unknown; utterance?: number } {
  if (isRecord(entry) && 'claim' in entry) {
    const utterance = entry.utterance
    return { claim: entry.claim, ...(typeof utterance === 'number' ? { utterance } : {}) }
  }
  return { claim: entry }
}

function claimHasSourceSupport(claim: MeetingClaim, meeting: MeetingTranscript, utterance?: number): boolean {
  if (typeof meeting.notes === 'string') {
    // Authority-supplied claims are compared object to object; raw notes never
    // establish trust by themselves, and that path is unchanged.
    return (meeting.sourceClaims ?? []).some((sourceClaim) => sameMeetingClaim(claim, sourceClaim))
  }

  // A canonical generated sentence still grounds a claim, which keeps the
  // synthetic-corpus contract intact; a real transcript grounds it by citation.
  const pattern = claimSourcePattern(claim)
  if (meeting.utterances.some(({ text }) => pattern.test(text.normalize('NFKC').trim()))) return true
  return utterance !== undefined && claimGroundedInUtterances(claim, utterance, meeting.utterances)
}

function sameMeetingClaim(left: MeetingClaim, right: MeetingClaim): boolean {
  if (!isMeetingClaim(right) || left.kind !== right.kind) return false
  const leftRecord = left as unknown as Record<string, unknown>
  const rightRecord = right as unknown as Record<string, unknown>
  return Object.keys(leftRecord).every((key) => leftRecord[key] === rightRecord[key])
}

function claimSourcePattern(claim: MeetingClaim): RegExp {
  if (claim.kind === 'project_milestone_date') {
    return new RegExp(`^The ${PROJECT_NAME_PATTERN} pilot launches on ${claim.day} ${MONTHS[claim.month - 1]}\\.$`, 'u')
  }
  if (claim.kind === 'decision') {
    return new RegExp(`^The ${PROJECT_NAME_PATTERN} meeting ${claim.outcome} ${escapeRegex(claim.detail)} for ${escapeRegex(claim.topic)}\\.$`, 'u')
  }
  if (claim.kind === 'proposal') {
    return new RegExp(`^The ${PROJECT_NAME_PATTERN} meeting proposed ${escapeRegex(claim.detail)} for ${escapeRegex(claim.topic)}\\.$`, 'u')
  }
  if (claim.kind === 'action') {
    const task = claim.task[0]?.toLocaleLowerCase('en-US') + claim.task.slice(1)
    return new RegExp(`^${escapeRegex(claim.owner)} owns the ${PROJECT_NAME_PATTERN} action to ${escapeRegex(task)} \\(${claim.status}\\)\\.$`, 'u')
  }
  return new RegExp(`^The ${PROJECT_NAME_PATTERN} meeting recorded ${escapeRegex(claim.subject)} as ${escapeRegex(claim.value)}\\.$`, 'u')
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
