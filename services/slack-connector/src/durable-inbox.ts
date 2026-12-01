import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Pool } from 'pg'

export interface SlackIntake { id: string; kind: 'event' | 'interaction'; payload: unknown }
interface IntakeJob extends SlackIntake { hash: string; attempts: number; state: 'pending' | 'running' | 'done' | 'failed'; nextAt: number; leaseUntil: number; leaseToken: string }
export interface SlackInbox {
  enqueue(input: SlackIntake): Promise<void>
  claim(): Promise<(SlackIntake & { attempts: number; leaseToken: string }) | undefined>
  renew(id: string, token: string): Promise<void>
  finish(id: string, token: string): Promise<void>
  fail(id: string, token: string, attempts: number): Promise<void>
  close?(): Promise<void>
}
const LEASE_MS = 120_000
const digest = (input: SlackIntake): string => createHash('sha256').update(JSON.stringify([input.kind, input.payload])).digest('hex')

/** Single-process compatibility store; the self-hosted stack uses PostgreSQL. */
export class FileSlackInbox implements SlackInbox {
  private tail = Promise.resolve()
  constructor(private readonly path: string, private readonly now = Date.now) {}
  private async mutate<T>(operation: (jobs: Record<string, IntakeJob>) => T): Promise<T> {
    const run = this.tail.then(async () => {
      let jobs: Record<string, IntakeJob> = Object.create(null)
      try {
        const value: unknown = JSON.parse(await readFile(this.path, 'utf8'))
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_slack_inbox')
        jobs = Object.assign(Object.create(null),value) as Record<string, IntakeJob>
        if (Object.values(jobs).some((job) => !job || typeof job.id !== 'string' || !['pending', 'running', 'done', 'failed'].includes(job.state))) throw new Error('invalid_slack_inbox')
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
      }
      const result = operation(jobs)
      await mkdir(dirname(this.path), { recursive: true })
      const temporary = `${this.path}.${randomUUID()}.tmp`
      const file = await open(temporary, 'wx', 0o600)
      try { await file.writeFile(JSON.stringify(jobs)); await file.sync(); await file.close(); await rename(temporary, this.path) }
      finally { await file.close().catch(() => undefined); await unlink(temporary).catch(() => undefined) }
      return result
    })
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }
  async enqueue(input: SlackIntake): Promise<void> {
    await this.mutate((jobs) => {
      const hash = digest(input)
      if (jobs[input.id]) { if (jobs[input.id]!.hash !== hash) throw new Error('slack_event_identity_conflict'); return }
      jobs[input.id] = { ...input, hash, attempts: 0, state: 'pending', nextAt: this.now(), leaseUntil: 0, leaseToken: '' }
    })
  }
  async claim(): Promise<(SlackIntake & { attempts: number; leaseToken: string }) | undefined> {
    return this.mutate((jobs) => {
      const job = Object.values(jobs).find((item) => (item.state === 'pending' && item.nextAt <= this.now()) || (item.state === 'running' && item.leaseUntil <= this.now()))
      if (!job) return undefined
      job.state = 'running'; job.leaseUntil = this.now() + LEASE_MS; job.leaseToken = randomUUID(); job.attempts++
      return structuredClone(job)
    })
  }
  async renew(id: string, token: string): Promise<void> { await this.mutate((jobs) => { const job = jobs[id]; if (job?.state === 'running' && job.leaseToken === token) job.leaseUntil = this.now() + LEASE_MS }) }
  async finish(id: string, token: string): Promise<void> { await this.mutate((jobs) => { const job = jobs[id]; if (job?.leaseToken === token) {job.state = 'done';job.payload=null} }) }
  async fail(id: string, token: string, attempts: number): Promise<void> {
    await this.mutate((jobs) => { const job = jobs[id]; if (job?.leaseToken === token) { job.state = attempts >= 8 ? 'failed' : 'pending'; job.nextAt = this.now() + Math.min(60_000, 1000 * 2 ** attempts) } })
  }
}

export class PostgresSlackInbox implements SlackInbox {
  private readonly pool: Pool
  constructor(url: string) { this.pool = new Pool({ connectionString: url, max: 3 }) }
  async migrate(): Promise<void> {
    await this.pool.query(`create table if not exists nesterai_slack_intake (
      id text primary key, kind text not null, payload jsonb not null, hash text not null,
      state text not null default 'pending', attempts integer not null default 0,
      next_at timestamptz not null default now(), lease_until timestamptz, lease_token text,
      created_at timestamptz not null default now(), completed_at timestamptz
    )`)
  }
  async enqueue(input: SlackIntake): Promise<void> {
    const hash = digest(input)
    const inserted = await this.pool.query('insert into nesterai_slack_intake(id,kind,payload,hash) values($1,$2,$3::jsonb,$4) on conflict(id) do update set id=excluded.id where nesterai_slack_intake.hash=excluded.hash returning id', [input.id, input.kind, JSON.stringify(input.payload), hash])
    if (!inserted.rowCount) throw new Error('slack_event_identity_conflict')
  }
  async claim(): Promise<(SlackIntake & { attempts: number; leaseToken: string }) | undefined> {
    const leaseToken = randomUUID()
    const result = await this.pool.query(`update nesterai_slack_intake set state='running',attempts=attempts+1,lease_until=now()+interval '120 seconds',lease_token=$1
      where id=(select id from nesterai_slack_intake where (state='pending' and next_at<=now()) or (state='running' and lease_until<=now()) order by created_at for update skip locked limit 1)
      returning id,kind,payload,attempts`, [leaseToken])
    return result.rows[0] ? { ...result.rows[0], leaseToken } : undefined
  }
  async renew(id: string, token: string): Promise<void> { await this.pool.query("update nesterai_slack_intake set lease_until=now()+interval '120 seconds' where id=$1 and lease_token=$2 and state='running'", [id, token]) }
  async finish(id: string, token: string): Promise<void> { await this.pool.query("update nesterai_slack_intake set state='done',payload='{}'::jsonb,completed_at=now() where id=$1 and lease_token=$2", [id, token]) }
  async fail(id: string, token: string, attempts: number): Promise<void> { await this.pool.query("update nesterai_slack_intake set state=$3,next_at=now()+($4::integer * interval '1 millisecond') where id=$1 and lease_token=$2", [id, token, attempts >= 8 ? 'failed' : 'pending', Math.min(60_000, 1000 * 2 ** attempts)]) }
  async close(): Promise<void> { await this.pool.end() }
}

export function startSlackInboxWorker(store: SlackInbox, process: (job: SlackIntake) => Promise<void>, onError: (event: string, id: string) => void): { kick(): void; stop(): Promise<void> } {
  let stopping = false
  let active: Promise<void> | undefined
  const pump = async (): Promise<void> => {
    while (!stopping) {
      const job = await store.claim()
      if (!job) return
      const heartbeat = setInterval(() => { void store.renew(job.id, job.leaseToken).catch(() => onError('slack_inbox_lease_failed', job.id)) }, 30_000)
      heartbeat.unref()
      try { await process(job); await store.finish(job.id, job.leaseToken) }
      catch { await store.fail(job.id, job.leaseToken, job.attempts); onError(job.attempts >= 8 ? 'slack_inbox_terminal_failure' : 'slack_inbox_retry', job.id) }
      finally { clearInterval(heartbeat) }
    }
  }
  const kick = (): void => {
    if (stopping || active) return
    active = pump().catch(() => onError('slack_inbox_worker_failed', '')).finally(() => { active = undefined })
  }
  const timer = setInterval(kick, 1000); timer.unref(); kick()
  return { kick, async stop() { stopping = true; clearInterval(timer); await active } }
}
