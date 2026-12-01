import type { KnowledgeRecord } from '@nester/knowledge'

import { describeConflict, reconcile, type AuthorityMatrix, type Observation, type ReconciledClaim } from './authority.js'
import { extractIssueObservations } from './meeting-observations.js'

/**
 * Finds where the record and the room disagree, among the evidence an answer is
 * about to be built from.
 *
 * This runs at answer time rather than at ingest because it is cheap over the
 * handful of records a question retrieves, and because staleness is a property
 * of the moment someone asks: an issue closed in tracker this morning stops
 * being contested without anything needing to be reindexed.
 */

/** Reconstructs pseudo-utterances from a rendered meeting document. */
const TRANSCRIPT_LINE = /^\*\*(.+?)\*\*\s*\[[\d:]+\]:\s*(.+)$/

function meetingLines(record: KnowledgeRecord): Array<{ speaker: string; ts: string; text: string }> {
  const ts = record.evidence[0]?.occurredAt ?? new Date(0).toISOString()
  return record.text.split('\n').flatMap((line) => {
    const parsed = TRANSCRIPT_LINE.exec(line.trim())
    // Prose outside the transcript still counts: a summary line naming an issue
    // and its state is as much an assertion as the utterance behind it.
    if (parsed === null) return line.trim() ? [{ speaker: 'meeting', ts, text: line.trim() }] : []
    return [{ speaker: parsed[1]!, ts, text: parsed[2]! }]
  })
}

function trackerObservations(records: readonly KnowledgeRecord[]): Observation[] {
  return records.flatMap((record) => {
    const { status, identifier, occurredAt } = record.facets ?? {}
    if (record.kind !== 'issue' || !status || !identifier || !occurredAt) return []
    return [{
      entityId: `issue:${identifier.toUpperCase()}`,
      claimType: 'issue.status' as const,
      value: status,
      source: 'tracker' as const,
      observedAt: occurredAt,
      evidenceId: record.evidence[0]?.evidenceId
    }]
  })
}

/**
 * Contested claims among these records, newest disagreement first.
 *
 * Only issues the tracker actually reported on are considered: a meeting may
 * mention any identifier, but without the authoritative side there is nothing to
 * be stale against, and asserting state from speech alone is what this whole
 * mechanism exists to prevent.
 */
export function detectDrift(records: readonly KnowledgeRecord[], matrix?: AuthorityMatrix): ReconciledClaim[] {
  const tracker = trackerObservations(records)
  if (tracker.length === 0) return []
  const prefixes = [...new Set(tracker.map(({ entityId }) => entityId.replace(/^issue:/, '').split('-')[0]!))]

  const spoken = records
    .filter((record) => record.kind === 'meeting' || record.kind === 'document')
    .flatMap((record) => extractIssueObservations({
      utterances: meetingLines(record), identifierPrefixes: prefixes, meetingId: record.id
    }))
  if (spoken.length === 0) return []

  const known = new Set(tracker.map(({ entityId }) => entityId))
  return reconcile([...tracker, ...spoken.filter(({ entityId }) => known.has(entityId))], matrix)
    .filter(({ state }) => state === 'contested')
}

/** One line per contested claim, appended to an answer so the drift is visible. */
export function renderDrift(claims: readonly ReconciledClaim[]): string | undefined {
  const lines = claims.flatMap((claim) => {
    const described = describeConflict(claim)
    return described ? [`- ${claim.entityId.replace(/^issue:/, '')}: ${described}`] : []
  })
  return lines.length === 0 ? undefined : `\n\nPossibly out of date:\n${lines.join('\n')}`
}
