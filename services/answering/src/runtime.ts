import { readFile } from 'node:fs/promises'
import { signIdentityClaim, verifyIdentityClaim } from '@nester/core'

import { DerivedKnowledgeIndex, FileBackfillCheckpointStore } from '@nester/knowledge'

import type { AnswerGenerator, AnswerIdentity, IdentityResolver } from './index.js'
import { deterministicGroundedAnswer } from './grounding.js'
import { failedKnowledgeAnswer } from './knowledge-answer.js'

export interface AnsweringRuntimeConfig {
  host: string
  port: number
  maxBodyBytes: number
  internalSecret: string
  identityFile: string
  indexCheckpointFile: string
  conversationFile: string
  channelLinkFile: string
  projectSyncIntervalMs: number
  timeZones: Array<{ label: string; timeZone: string }>
  incrementalKnowledge?: {
    inboxFile: string
    handoffSecret: string
    authorityUrl: string
    authoritySecret: string
  }
}

export function loadAnsweringConfig(env: NodeJS.ProcessEnv = process.env): AnsweringRuntimeConfig {
  const internalSecret = required(env, 'ANSWERING_INTERNAL_SECRET')
  if (internalSecret.length < 16 || /^(change-me|placeholder|example|secret)$/i.test(internalSecret)) throw new Error('ANSWERING_INTERNAL_SECRET must be a non-placeholder value of at least 16 characters')
  const identityFile = required(env, 'ANSWERING_IDENTITY_FILE')
  const indexCheckpointFile = required(env, 'KNOWLEDGE_CHECKPOINT_FILE')
  const host = env.HOST ?? '0.0.0.0'
  const port = integer(env.PORT ?? '3200', 'PORT', 1, 65_535)
  const maxBodyBytes = integer(env.MAX_ANSWER_BODY_BYTES ?? '65536', 'MAX_ANSWER_BODY_BYTES', 1, 1_000_000)
  const conversationFile = env.ANSWERING_CONVERSATION_FILE?.trim() || '.data/answering-conversations.json'
  const channelLinkFile = env.ANSWERING_CHANNEL_LINK_FILE?.trim() || '.data/answering-channel-links.json'
  const projectSyncIntervalMs = integer(env.ANSWERING_PROJECT_SYNC_MS ?? '600000', 'ANSWERING_PROJECT_SYNC_MS', 0, 86_400_000)
  const timeZones = parseTimeZones(env.ANSWERING_TIME_ZONES)
  const incrementalValues = [env.KNOWLEDGE_HANDOFF_SECRET, env.KNOWLEDGE_AUTHORITY_URL, env.KNOWLEDGE_AUTHORITY_SECRET]
    .map((value) => value?.trim()).filter(Boolean)
  if (incrementalValues.length !== 0 && incrementalValues.length !== 3) throw new Error('incomplete_incremental_knowledge_config')
  const incrementalKnowledge = incrementalValues.length === 3 ? {
    inboxFile: env.KNOWLEDGE_INCREMENTAL_INBOX_FILE?.trim() || '.data/answering-knowledge-inbox.json',
    handoffSecret: incrementalValues[0]!, authorityUrl: incrementalValues[1]!, authoritySecret: incrementalValues[2]!
  } : undefined
  return {
    host, port, maxBodyBytes, internalSecret, identityFile, indexCheckpointFile, conversationFile, channelLinkFile, projectSyncIntervalMs, timeZones,
    ...(incrementalKnowledge ? { incrementalKnowledge } : {})
  }
}

export function createIdentityToken(secret: string, identity: { workspaceId: string; slackUserId: string }): string {
  return signIdentityClaim(secret, identity)
}

export class FileIdentityResolver implements IdentityResolver {
  constructor(private readonly path: string, private readonly secret: string) {}

  async resolve(token: string): Promise<AnswerIdentity> {
    const claimed = verifyIdentityClaim(this.secret, token)
    let bindings: unknown
    try {
      bindings = JSON.parse(await readFile(this.path, 'utf8'))
    } catch { throw new Error('unauthorized') }
    if (!isRecord(claimed) || typeof claimed.workspaceId !== 'string' || typeof claimed.slackUserId !== 'string' || !isRecord(bindings)) throw new Error('unauthorized')
    const binding = bindings[`${claimed.workspaceId}:${claimed.slackUserId}`]
    if (!isIdentity(binding)) throw new Error('unauthorized')
    return structuredClone(binding)
  }
}

export async function loadCheckpointIndex(path: string): Promise<DerivedKnowledgeIndex> {
  const checkpoint = await new FileBackfillCheckpointStore(path).load()
  if (!checkpoint?.completed || !checkpoint.records) throw new Error('knowledge_checkpoint_incomplete')
  const index = new DerivedKnowledgeIndex()
  index.upsert(checkpoint.records)
  return index
}

export class ExtractiveAnswerGenerator implements AnswerGenerator {
  async generate({ evidence, question }: Parameters<AnswerGenerator['generate']>[0]): Promise<Awaited<ReturnType<AnswerGenerator['generate']>>> {
    if (evidence.some(({ evidenceId }) => evidenceId.startsWith('wiki:'))
      && !evidence.some(({ trackerFacts, trackerIssueFacts }) => trackerFacts || trackerIssueFacts)) return failedKnowledgeAnswer('provider')
    return deterministicGroundedAnswer(evidence, question)
  }
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

function integer(value: string, name: string, minimum: number, maximum: number): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) throw new Error(`${name} is invalid`)
  return parsed
}

function parseTimeZones(raw?: string): Array<{ label: string; timeZone: string }> {
  const value = raw?.trim() || 'IST=Asia/Kolkata,California=America/Los_Angeles'
  const zones = value.split(',').map((entry) => {
    const [label, timeZone, extra] = entry.split('=').map((part) => part.trim())
    if (!label || !timeZone || extra || label.length > 32 || !/^[\p{L}\p{N} ._-]+$/u.test(label)) {
      throw new Error('ANSWERING_TIME_ZONES must contain label=IANA-zone pairs')
    }
    try { new Intl.DateTimeFormat('en-US', { timeZone }).format(0) } catch {
      throw new Error('ANSWERING_TIME_ZONES must contain valid IANA timezones')
    }
    return { label, timeZone }
  })
  if (zones.length < 1 || zones.length > 4 || new Set(zones.map(({ label }) => label.toLowerCase())).size !== zones.length) {
    throw new Error('ANSWERING_TIME_ZONES must contain one to four unique labels')
  }
  return zones
}

function isIdentity(value: unknown): value is AnswerIdentity {
  return isRecord(value) && typeof value.subject === 'string'
    && (value.displayName === undefined || (typeof value.displayName === 'string' && value.displayName.trim().length > 0 && value.displayName.length <= 128))
    && Array.isArray(value.principals) && value.principals.length > 0 && value.principals.every((item) => typeof item === 'string')
    && Array.isArray(value.projectIds) && value.projectIds.length > 0 && value.projectIds.every((item) => typeof item === 'string')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
