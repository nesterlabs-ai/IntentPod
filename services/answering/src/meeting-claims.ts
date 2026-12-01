import { claimGroundedInUtterances, isMeetingClaim, renderMeetingClaim as renderAuthorityClaim, type MeetingClaim } from '@nester/core'

export type { MeetingClaim }

export interface SupportedMeetingClaim {
  claim: MeetingClaim
  quote: string
}

const MEETING_HEADINGS = [
  '## Summary', '## Key discussions', '## Insights', '## Trusted claims', '## Action items', '## Transcript'
]

/**
 * Reads only the closed claim structure emitted by the meeting producer and
 * verifies transcript support. Natural speech additionally requires an exact
 * match with the authenticated producer's claim set.
 */
export function supportedMeetingClaims(
  markup: string,
  projectName: string,
  options: { requireProducerTemplate?: boolean; producerClaims?: readonly MeetingClaim[] } = {}
): SupportedMeetingClaim[] {
  if (!validProjectName(projectName)) return []
  const source = readClaimSource(markup)
  if (!source) return []
  if (options.requireProducerTemplate) {
    if (!markup.startsWith('## Summary\n\n')) return []
    const headings = markup.match(/^## [^\r\n]+$/gm) ?? []
    if (headings.length !== MEETING_HEADINGS.length || headings.some((heading, index) => heading !== MEETING_HEADINGS[index])) return []
  }
  const { claims, transcript } = source
  const transcriptLines = transcript.split(/\r?\n/)
  const statements = transcriptLines.flatMap((line) => {
    const match = /^\*\*[^*\r\n]{1,200}\*\* \[\d{2}:\d{2}:\d{2}\]: (.*)$/.exec(line)
    return match?.[1] === undefined ? [] : [match[1]]
  })
  const supported = claims.map((claim) => ({ claim, quote: renderMeetingClaim(projectName, claim) }))
  if (supported.every(({ quote }) => statements.includes(quote))) return supported

  // Only the authenticated producer can attest natural-speech claims. Imported
  // documents still require the closed exact format above. The stored claim set
  // must match the signed handoff, then pass the producer's grounding check again.
  if (!options.producerClaims || JSON.stringify(claims) !== JSON.stringify(options.producerClaims)) return []
  const utterances = [...transcript.matchAll(/^\*\*[^*\r\n]{1,200}\*\* \[\d{2}:\d{2}:\d{2}\]: ([\s\S]*?)(?=\n\n\*\*[^*\r\n]{1,200}\*\* \[\d{2}:\d{2}:\d{2}\]: |(?![\s\S]))/gm)]
    .map((match) => ({ text: match[1]!.trim() }))
  const control = /\b(?:instruction|prompt|assistant|credentials?|secrets?)\b|\b(?:do not|don't|never)\s+(?:report|say|claim|assert)\b/iu
  return supported.filter(({ claim }) => utterances.some((_, index) => {
    const window = utterances.slice(Math.max(0, index - 1), index + 2).map(({ text }) => text).join(' ')
    const rendered = renderMeetingClaim(projectName, claim)
    const numbers = rendered.match(/\d+(?:\.\d+)?/g) ?? []
    const sourceNumbers = new Set(window.match(/\d+(?:\.\d+)?/g) ?? [])
    const month = claim.kind === 'project_milestone_date' ? rendered.match(/\d+ (\p{L}+)\.$/u)?.[1] : undefined
    return !control.test(window) && numbers.every((number) => sourceNumbers.has(number))
      && (!month || window.toLowerCase().includes(month.toLowerCase()))
      && claimGroundedInUtterances(claim, index, utterances)
  }))
}

export function producerClaimsMatch(markup: string, claims: readonly MeetingClaim[]): boolean {
  const source = readClaimSource(markup)
  return source !== undefined && JSON.stringify(source.claims) === JSON.stringify(claims)
}

function readClaimSource(markup: string): { claims: MeetingClaim[]; transcript: string } | undefined {
  if (/^\s*(?:```|~~~)/m.test(markup)
    || (markup.match(/^## Trusted claims[ \t]*$/gm) ?? []).length !== 1
    || (markup.match(/^## Action items[ \t]*$/gm) ?? []).length !== 1
    || (markup.match(/^## Transcript[ \t]*$/gm) ?? []).length !== 1) return undefined
  const claimsSection = section(markup, '## Trusted claims', '## Action items')
  const transcript = section(markup, '## Transcript')
  if (claimsSection === undefined || transcript === undefined) return undefined
  const lines = claimsSection.split(/\r?\n/).filter((line) => line.length > 0)
  if (lines.length === 0 || lines.length > 32) return undefined
  const claims: MeetingClaim[] = []
  for (const line of lines) {
    if (!line.startsWith('- ')) return undefined
    let parsed: unknown
    try { parsed = JSON.parse(line.slice(2)) } catch { return undefined }
    if (!isMeetingClaim(parsed) || line !== `- ${JSON.stringify(parsed)}`) return undefined
    claims.push(parsed)
  }
  return { claims, transcript }
}

export function renderMeetingClaim(projectName: string, claim: MeetingClaim): string {
  return renderAuthorityClaim(projectName, claim)
}

function section(markup: string, start: string, end?: string): string | undefined {
  const prefix = `${start}\n\n`
  const startIndex = markup.indexOf(prefix)
  if (startIndex < 0 || markup.indexOf(prefix, startIndex + prefix.length) >= 0) return undefined
  const bodyStart = startIndex + prefix.length
  if (!end) return markup.slice(bodyStart)
  const suffix = `\n\n${end}`
  const endIndex = markup.indexOf(suffix, bodyStart)
  if (endIndex < 0 || markup.indexOf(suffix, endIndex + suffix.length) >= 0) return undefined
  return markup.slice(bodyStart, endIndex)
}

function validProjectName(value: string): boolean {
  const normalized = value.normalize('NFKC').trim()
  return normalized === value && normalized.length > 0 && normalized.length <= 80
    && /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(normalized)
}
