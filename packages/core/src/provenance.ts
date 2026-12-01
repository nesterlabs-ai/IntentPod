import { createHash } from 'node:crypto'

import { parseInstant } from './time.js'

export interface EvidenceReference {
  source: 'zoom' | 'slack' | 'huly'
  meetingId: string
  utteranceIndex: number
  occurredAt: string
}

export function createEvidenceId(reference: EvidenceReference): string {
  if (!reference.meetingId || !Number.isInteger(reference.utteranceIndex) || reference.utteranceIndex < 0) {
    throw new Error('Evidence requires a meeting id and non-negative utterance index')
  }
  const canonical = [reference.source, reference.meetingId, reference.utteranceIndex, parseInstant(reference.occurredAt)].join('|')
  return `ev_${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`
}