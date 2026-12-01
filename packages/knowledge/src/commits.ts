import type { KnowledgeRecord } from './index.js'

/**
 * Atomic publication of a knowledge change.
 *
 * Today a backfill rewrites an index in place, so a reader can observe a project
 * halfway through being replaced, and a bad run has no inverse. A commit fixes
 * both: records become visible together or not at all, every projection can say
 * which commit it was built from, and undoing a change adds a compensating
 * commit rather than deleting history.
 *
 * The store is deliberately storage-agnostic. These are the semantics a Postgres
 * transaction would provide; stating them here means the database becomes a
 * driver rather than a rewrite of everything above it.
 */

export interface KnowledgeCommitPatch {
  /** Records to insert or replace, published together. */
  upsert?: KnowledgeRecord[]
  /** Record ids to retire in the same transaction. */
  remove?: string[]
  /** Short human-readable reason, e.g. "sync retl" or "backfill". */
  label: string
}

export interface KnowledgeCommit {
  /** Monotonically increasing; also the watermark a projection reports. */
  sequence: number
  id: string
  label: string
  /** ISO-8601 instant the commit became visible. */
  committedAt: string
  upserted: string[]
  removed: string[]
  /** Set when this commit exists to undo another. */
  compensates?: string
}

export interface KnowledgeCommitStore {
  commit(patch: KnowledgeCommitPatch): KnowledgeCommit
  /** Undo a commit by publishing its inverse. History is never rewritten. */
  rollback(commitId: string, at?: string): KnowledgeCommit
  history(): KnowledgeCommit[]
  /** Sequence of the newest commit; 0 before anything is published. */
  watermark(): number
  snapshot(): KnowledgeRecord[]
}

/**
 * Reference implementation and the contract's test subject.
 *
 * Correctness here is about what a reader can observe: a patch is applied to a
 * copy and swapped in, so a concurrent reader sees either every record of a
 * commit or none of them, never a partially applied one.
 */
export class InMemoryKnowledgeCommitStore implements KnowledgeCommitStore {
  private records = new Map<string, KnowledgeRecord>()
  private readonly commits: KnowledgeCommit[] = []
  /**
   * The bodies each commit displaced, captured as it ran.
   *
   * Replaying current state to reconstruct the past does not work: a commit that
   * removed a record leaves nothing to read it back from. A durable store keeps a
   * row per version for the same reason; this is that, in memory.
   */
  private readonly displaced = new Map<string, { restore: KnowledgeRecord[]; retire: string[] }>()
  private sequence = 0

  constructor(private readonly now: () => string = () => new Date().toISOString()) {}

  commit(patch: KnowledgeCommitPatch): KnowledgeCommit {
    const upsert = patch.upsert ?? []
    const remove = patch.remove ?? []
    if (patch.label.trim() === '') throw new Error('a commit requires a label')
    const duplicates = upsert.length - new Set(upsert.map(({ id }) => id)).size
    if (duplicates > 0) throw new Error('a commit cannot publish the same record twice')

    const next = new Map(this.records)
    // Everything this commit is about to displace, read before it is displaced.
    const restore = [...remove, ...upsert.map(({ id }) => id)]
      .map((id) => this.records.get(id))
      .filter((record): record is KnowledgeRecord => record !== undefined)
      .map((record) => structuredClone(record))
    const retire = upsert.map(({ id }) => id).filter((id) => !this.records.has(id))

    for (const id of remove) next.delete(id)
    for (const record of upsert) next.set(record.id, structuredClone(record))

    this.sequence += 1
    const entry: KnowledgeCommit = {
      sequence: this.sequence,
      id: `commit:${this.sequence}`,
      label: patch.label,
      committedAt: this.now(),
      upserted: upsert.map(({ id }) => id),
      // Removing an absent record is a no-op, and the commit records only what
      // it actually retired so its inverse stays exact.
      removed: remove.filter((id) => this.records.has(id))
    }
    this.records = next
    this.commits.push(entry)
    this.displaced.set(entry.id, { restore, retire })
    return entry
  }

  rollback(commitId: string, at?: string): KnowledgeCommit {
    const target = this.commits.find(({ id }) => id === commitId)
    if (target === undefined) throw new Error(`unknown commit ${commitId}`)
    if (this.commits.some(({ compensates }) => compensates === commitId)) {
      throw new Error(`commit ${commitId} has already been rolled back`)
    }

    // The inverse puts back exactly what this commit displaced and retires what
    // it introduced, both captured at the moment it ran.
    const { restore, retire } = this.displaced.get(commitId) ?? { restore: [], retire: [] }

    const entry = this.commit({ upsert: restore, remove: retire, label: `rollback ${target.label}` })
    entry.compensates = commitId
    if (at !== undefined) entry.committedAt = at
    return entry
  }

  history(): KnowledgeCommit[] {
    return this.commits.map((entry) => ({ ...entry }))
  }

  watermark(): number {
    return this.sequence
  }

  snapshot(): KnowledgeRecord[] {
    return [...this.records.values()].map((record) => structuredClone(record))
  }
}
