import { Pool, type PoolClient } from 'pg'

import type { KnowledgeCommit, KnowledgeCommitPatch } from './commits.js'
import type { KnowledgeRecord } from './index.js'

/**
 * Durable knowledge commits.
 *
 * Every write is one transaction, so a reader never observes a project halfway
 * through being replaced. Records are stored as versions rather than rows that
 * get overwritten: the inverse of a commit is then a query — the version of each
 * touched record immediately before it — instead of state the application has to
 * remember, and history survives a restart.
 *
 * Intended to live in its own `nesterai` database and role alongside whatever
 * else shares the server, so backup, restore and access stay independent of it.
 */

/** Idempotent; safe to run on every boot. */
export const KNOWLEDGE_SCHEMA = `
create table if not exists knowledge_commit (
  sequence      bigserial primary key,
  id            text        not null unique,
  label         text        not null,
  committed_at  timestamptz not null,
  compensates   text        references knowledge_commit(id)
);

create table if not exists knowledge_record_version (
  commit_sequence bigint not null references knowledge_commit(sequence) on delete cascade,
  record_id       text   not null,
  -- null body is a retirement, which is what lets a removal be rolled back:
  -- the record's previous version is still present to restore from.
  body            jsonb,
  primary key (commit_sequence, record_id)
);

create index if not exists knowledge_record_version_latest
  on knowledge_record_version (record_id, commit_sequence desc);

create unique index if not exists knowledge_commit_one_rollback
  on knowledge_commit (compensates) where compensates is not null;
`

export interface AsyncKnowledgeCommitStore {
  commit(patch: KnowledgeCommitPatch): Promise<KnowledgeCommit>
  rollback(commitId: string, at?: string): Promise<KnowledgeCommit>
  history(): Promise<KnowledgeCommit[]>
  watermark(): Promise<number>
  snapshot(): Promise<KnowledgeRecord[]>
}

interface CommitRow {
  sequence: string
  id: string
  label: string
  committed_at: Date
  compensates: string | null
}

function toCommit(row: CommitRow, upserted: string[], removed: string[]): KnowledgeCommit {
  return {
    sequence: Number(row.sequence),
    id: row.id,
    label: row.label,
    committedAt: row.committed_at.toISOString(),
    upserted,
    removed,
    ...(row.compensates === null ? {} : { compensates: row.compensates })
  }
}

export class PostgresKnowledgeCommitStore implements AsyncKnowledgeCommitStore {
  private readonly pool: Pool

  constructor(connectionString: string, private readonly now: () => string = () => new Date().toISOString()) {
    this.pool = new Pool({ connectionString, max: 4 })
  }

  async migrate(): Promise<void> {
    await this.pool.query(KNOWLEDGE_SCHEMA)
  }

  async close(): Promise<void> {
    await this.pool.end()
  }

  async commit(patch: KnowledgeCommitPatch): Promise<KnowledgeCommit> {
    return this.write(patch)
  }

  private async write(patch: KnowledgeCommitPatch, compensates?: string): Promise<KnowledgeCommit> {
    const upsert = patch.upsert ?? []
    const remove = patch.remove ?? []
    if (patch.label.trim() === '') throw new Error('a commit requires a label')
    if (upsert.length !== new Set(upsert.map(({ id }) => id)).size) {
      throw new Error('a commit cannot publish the same record twice')
    }

    return this.inTransaction(async (client) => {
      // Serialised against concurrent writers so two commits cannot interleave
      // their version rows and leave a reader with a mixture of both.
      await client.query('lock table knowledge_commit in share row exclusive mode')

      const live = await this.liveIds(client, [...remove, ...upsert.map(({ id }) => id)])
      const removed = remove.filter((id) => live.has(id))

      const inserted = await client.query<CommitRow>(
        `insert into knowledge_commit (id, label, committed_at, compensates)
         values (concat('commit:', nextval(pg_get_serial_sequence('knowledge_commit', 'sequence'))::text),
                 $1, $2::timestamptz, $3)
         returning sequence, id, label, committed_at, compensates`,
        [patch.label, this.now(), compensates ?? null]
      )
      const row = inserted.rows[0]!

      for (const record of upsert) {
        await client.query(
          'insert into knowledge_record_version (commit_sequence, record_id, body) values ($1, $2, $3::jsonb)',
          [row.sequence, record.id, JSON.stringify(record)]
        )
      }
      for (const id of removed) {
        await client.query(
          'insert into knowledge_record_version (commit_sequence, record_id, body) values ($1, $2, null)',
          [row.sequence, id]
        )
      }
      return toCommit(row, upsert.map(({ id }) => id), removed)
    })
  }

  async rollback(commitId: string, at?: string): Promise<KnowledgeCommit> {
    const target = await this.pool.query<CommitRow>(
      'select sequence, id, label, committed_at, compensates from knowledge_commit where id = $1', [commitId]
    )
    if (target.rowCount === 0) throw new Error(`unknown commit ${commitId}`)
    const row = target.rows[0]!

    const already = await this.pool.query('select 1 from knowledge_commit where compensates = $1', [commitId])
    if ((already.rowCount ?? 0) > 0) throw new Error(`commit ${commitId} has already been rolled back`)

    // What this commit displaced: for each record it touched, the version that
    // was current immediately before it ran.
    const previous = await this.pool.query<{ record_id: string; body: KnowledgeRecord | null }>(
      `select distinct on (v.record_id) v.record_id, v.body
         from knowledge_record_version v
        where v.record_id in (select record_id from knowledge_record_version where commit_sequence = $1)
          and v.commit_sequence < $1
        order by v.record_id, v.commit_sequence desc`,
      [row.sequence]
    )
    const restore = previous.rows.filter(({ body }) => body !== null).map(({ body }) => body!)
    const restoredIds = new Set(restore.map(({ id }) => id))
    const touched = await this.pool.query<{ record_id: string }>(
      'select record_id from knowledge_record_version where commit_sequence = $1', [row.sequence]
    )
    const retire = touched.rows.map(({ record_id }) => record_id).filter((id) => !restoredIds.has(id))

    const entry = await this.write({ upsert: restore, remove: retire, label: `rollback ${row.label}` }, commitId)
    if (at !== undefined) {
      await this.pool.query('update knowledge_commit set committed_at = $2::timestamptz where id = $1', [entry.id, at])
      return { ...entry, committedAt: at }
    }
    return entry
  }

  async history(): Promise<KnowledgeCommit[]> {
    const commits = await this.pool.query<CommitRow>(
      'select sequence, id, label, committed_at, compensates from knowledge_commit order by sequence'
    )
    const versions = await this.pool.query<{ commit_sequence: string; record_id: string; retired: boolean }>(
      'select commit_sequence, record_id, body is null as retired from knowledge_record_version order by commit_sequence'
    )
    return commits.rows.map((row) => {
      const mine = versions.rows.filter(({ commit_sequence }) => commit_sequence === row.sequence)
      return toCommit(
        row,
        mine.filter(({ retired }) => !retired).map(({ record_id }) => record_id),
        mine.filter(({ retired }) => retired).map(({ record_id }) => record_id)
      )
    })
  }

  async watermark(): Promise<number> {
    const result = await this.pool.query<{ max: string | null }>('select max(sequence) as max from knowledge_commit')
    return Number(result.rows[0]?.max ?? 0)
  }

  async snapshot(): Promise<KnowledgeRecord[]> {
    const result = await this.pool.query<{ body: KnowledgeRecord | null }>(
      `select distinct on (record_id) body
         from knowledge_record_version
        order by record_id, commit_sequence desc`
    )
    return result.rows.filter(({ body }) => body !== null).map(({ body }) => body!)
  }

  private async liveIds(client: PoolClient, ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set()
    const result = await client.query<{ record_id: string }>(
      `select record_id from (
         select distinct on (record_id) record_id, body
           from knowledge_record_version
          where record_id = any($1::text[])
          order by record_id, commit_sequence desc
       ) latest where body is not null`,
      [ids]
    )
    return new Set(result.rows.map(({ record_id }) => record_id))
  }

  private async inTransaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      const result = await run(client)
      await client.query('commit')
      return result
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
  }
}
