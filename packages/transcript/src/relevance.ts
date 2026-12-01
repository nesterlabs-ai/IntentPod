import type { WikiCellReader } from '@nester/wiki'

/**
 * Whether an uploaded transcript belongs to the project of the channel it was
 * posted in.
 *
 * A pasted transcript carries no calendar event and no bot, so the channel is
 * the only routing signal — and it is a signal about where someone clicked, not
 * about what the meeting was. Paste an ExampleRetail transcript into the Website
 * channel and it files silently under the wrong project, where it is both
 * wrong and, being confidential, wrong in a way that matters.
 *
 * So the cell is asked whether it recognises the meeting. This is not a
 * gatekeeper: an unrecognised transcript is confirmed with the uploader, never
 * refused, because the first meeting of a new workstream legitimately looks
 * like nothing already in the cell.
 */

import type { Refusal } from './file-types.js'

export interface RelevanceModel {
  complete(system: string, user: string): Promise<string>
}

export type RelevanceVerdict =
  | { related: true; reason: string }
  | { related: false; reason: string; suggests?: string }
  | { related: 'unknown'; reason: string }

const SYSTEM = [
  'You are told what a project is about and given the opening of a meeting transcript.',
  'Decide whether the transcript plausibly belongs to that project.',
  'Return only JSON: {"related":true|false,"reason":"one short sentence","suggests":"another project identifier from the list, if one clearly fits better"}',
  'Judge by subject matter: the client, the product, the systems and the people involved.',
  'A first meeting about a new workstream still belongs to the project even when nothing in the index mentions it. Say true unless the subject clearly belongs elsewhere.',
  'Say false when the transcript is plainly about a different client or product.'
].join('\n')

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Enough of the transcript to judge subject matter, without sending all of it. */
export function relevanceSample(text: string, limit = 4000): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…`
}

export function createRelevanceChecker(reader: WikiCellReader, model: RelevanceModel) {
  return {
    async check(cell: string, transcript: string, otherCells: readonly string[] = []): Promise<RelevanceVerdict> {
      const read = await reader.read(cell).catch(() => undefined)
      // A cell with nothing in it cannot recognise anything, and asking the
      // uploader to confirm every transcript into a new project is noise.
      if (read === undefined || read.articles.length === 0) {
        return { related: true, reason: 'the project has no compiled articles yet to compare against' }
      }
      const user = [
        `Project: ${cell}`,
        '',
        '## What this project is about',
        read.index?.body ?? read.articles.slice(0, 6).map((a) => `- ${a.title}`).join('\n'),
        '',
        ...(otherCells.length > 0 ? [`## Other projects that exist\n${otherCells.join(', ')}`, ''] : []),
        '## Transcript opening',
        relevanceSample(transcript)
      ].join('\n')

      try {
        const parsed: unknown = JSON.parse((await model.complete(SYSTEM, user)).replace(/\/\/[^\n]*/g, ''))
        if (!isRecord(parsed) || typeof parsed.related !== 'boolean') {
          return { related: 'unknown', reason: 'the check did not return a usable verdict' }
        }
        const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : ''
        if (parsed.related) return { related: true, reason }
        const suggests = typeof parsed.suggests === 'string' && otherCells.includes(parsed.suggests)
          ? parsed.suggests : undefined
        return { related: false, reason, ...(suggests ? { suggests } : {}) }
      } catch {
        // A failed check must not block an upload. Unknown asks the uploader,
        // which is the same thing a negative verdict does.
        return { related: 'unknown', reason: 'the relevance check could not be completed' }
      }
    }
  }
}

/** What to say when the transcript does not look like it belongs here. */
export function confirmationPrompt(cell: string, verdict: RelevanceVerdict): Refusal | undefined {
  if (verdict.related === true) return undefined
  return {
    because: `this transcript does not look like it belongs to ${cell}: ${verdict.reason}`,
    next: verdict.related === false && verdict.suggests
      ? `It looks more like ${verdict.suggests} — post it in that channel instead, or reply \`yes\` to file it here anyway.`
      : 'Reply `yes` to file it here anyway, or post it in the channel it belongs to.'
  }
}
