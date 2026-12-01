import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { canonicalJson, DeliveryError, type Assignment, type DeliveryOutcome, type FeatureRecord, type ProjectBinding } from '@nester/delivery'

export interface KnowledgeJob { id:string; sourceKey:string; projectId:string; actorId:string; status:'pending'|'processing'|'completed'|'failed'|'cancelled'; attempts:number; availableAt:string; leaseToken?:string; leaseUntil?:string; lastError?:string; policyRevision?:string; completedAt?:string; suppliedDrafts?:import('@nester/memory').ClaimDraft[] }
export interface InboxReceipt { digest: string; result: unknown; acceptedAt: string }
export interface SourcePollState {
  lastScheduledAt: string; lastCompletedAt?: string; count?: number
  revision?: string; status?: 'pending' | 'syncing' | 'ready' | 'failed' | 'paused'
  lastAttemptAt?: string; nextAttemptAt?: string; errorCode?: string; attempts?: number
  imported?: number; discovered?: number; removed?: number; sourceKeys?: string[]; epoch?: string
  leaseToken?: string; leaseUntil?: string
}
export interface TaskPlan {
  id:string
  projectId:string
  title:string
  revision:number
  tasks:Array<{id:string;scopeHash:string}>
}
export interface WorkflowState {
  taskPlans?: Record<string,TaskPlan>
  workspaceComments?: Record<string, import('@nester/delivery').WorkspaceComment>
  wiki?: import('@nester/wiki').WikiGraphState
  knowledgeJobs?: Record<string, KnowledgeJob>
  spaces?: Record<string, import('@nester/memory').KnowledgeSpace>
  schemaVersion: 1
  projects: Record<string, ProjectBinding>
  features: Record<string, FeatureRecord>
  assignments: Record<string, Assignment>
  inbox: Record<string, InboxReceipt>
  outcomes?: Record<string, DeliveryOutcome>
  meetingPlans?: Record<string, import('@nester/delivery').FeatureScope[]>
  memory?: import('@nester/delivery').MemoryState
  lifecycle?: import('@nester/delivery').LifecycleState
  sourcePolls?:Record<string,SourcePollState>
}
export type JobKind = 'execution.queue' | 'plan.mirror' | 'plan.observe' | 'plan.queue' | 'automation.poll' | 'practice.evaluate' | 'memory.compile' | 'board.delivery' | 'board.iteration' | 'meeting.plan' | 'board.create' | 'board.update' | 'board.comment' | 'communication.send' | 'execution.comment' | 'execution.submit' | 'execution.answer' | 'execution.control' | 'execution.changes' | 'native.decision' | 'native.email' | 'source.poll' | 'telegram.chat'
export interface OutboxCommand { id: string; kind: JobKind; payload: Record<string, unknown>; maxAttempts?: number; availableAt?: string }
export interface WorkflowJob extends OutboxCommand {
  status: 'pending' | 'processing' | 'completed' | 'failed'
  attempts: number
  maxAttempts: number
  availableAt: string
  leaseToken?: string
  leaseUntil?: string
  lastError?: string
}
export interface WorkflowTransaction { state: WorkflowState; enqueue(command: OutboxCommand): void }
export interface WorkflowLease { id: string; token: string }
export interface WorkflowStore {
  migrate(): Promise<void>
  read(): Promise<WorkflowState>
  transaction<T>(operation: (transaction: WorkflowTransaction) => T | Promise<T>, lease?: WorkflowLease): Promise<T>
  claimJob(workerId: string, leaseMs?: number): Promise<WorkflowJob | null>
  finishJob(id: string, leaseToken: string): Promise<void>
  failJob(id: string, leaseToken: string, error: string, retryDelayMs?: number): Promise<void>
  deferJob(id: string, leaseToken: string, retryDelayMs: number): Promise<void>
  renewJob(id: string, leaseToken: string, leaseMs: number): Promise<void>
  jobs(): Promise<WorkflowJob[]>
  close(): Promise<void>
}
export function emptyWorkflowState(): WorkflowState { return { schemaVersion: 1, projects: {}, features: {}, assignments: {}, inbox: {} } }
function newJob(command: OutboxCommand): WorkflowJob {
  return { ...structuredClone(command), status: 'pending', attempts: 0, maxAttempts: command.maxAttempts ?? 8, availableAt: command.availableAt ?? new Date().toISOString() }
}
function sameCommand(left: OutboxCommand, right: OutboxCommand): boolean { return left.kind === right.kind && canonicalJson(left.payload) === canonicalJson(right.payload) }
function assignmentIdentity(assignment: Assignment): string { return JSON.stringify([assignment.featureId, assignment.scopeHash, assignment.generation]) }
function identities(state: WorkflowState): Record<string, string> { return Object.fromEntries(Object.entries(state.assignments).map(([id, assignment]) => [id, assignmentIdentity(assignment)])) }
function assertIdentities(previous: Record<string, string>, state: WorkflowState): void {
  const seen = new Set<string>()
  for (const [id, identity] of Object.entries(previous)) if (!state.assignments[id] || assignmentIdentity(state.assignments[id]) !== identity) throw new DeliveryError('assignment_identity_conflict', 'assignment identity history cannot be removed or reassigned')
  for (const [id, assignment] of Object.entries(state.assignments)) {
    if (assignment.id !== id || seen.has(assignmentIdentity(assignment))) throw new DeliveryError('assignment_identity_conflict', 'one execution generation must have one stable assignment identity')
    seen.add(assignmentIdentity(assignment))
  }
}

/** Test/demo store. Production entrypoints require PostgreSQL. */
export class InMemoryWorkflowStore implements WorkflowStore {
  private state = emptyWorkflowState()
  private outbox = new Map<string, WorkflowJob>()
  private lock: Promise<void> = Promise.resolve()
  async migrate(): Promise<void> {}
  async close(): Promise<void> {}
  private async serial<T>(operation: () => Promise<T> | T): Promise<T> {
    const previous = this.lock
    let release!: () => void
    this.lock = new Promise<void>((resolve) => { release = resolve })
    await previous
    try { return await operation() } finally { release() }
  }
  async read(): Promise<WorkflowState> { return this.serial(() => structuredClone(this.state)) }
  async transaction<T>(operation: (transaction: WorkflowTransaction) => T | Promise<T>, lease?: WorkflowLease): Promise<T> {
    return this.serial(async () => {
      if (lease) this.owned(lease.id, lease.token)
      const state = structuredClone(this.state)
      const commands: OutboxCommand[] = []
      const result = await operation({ state, enqueue(command) { commands.push(structuredClone(command)) } })
      if (lease) this.owned(lease.id, lease.token)
      assertIdentities(identities(this.state), state)
      const next = new Map(this.outbox)
      for (const command of commands) {
        const existing = next.get(command.id)
        if (existing && !sameCommand(existing, command)) throw new DeliveryError('idempotency_conflict', 'outbound operation identity was reused with different content')
        if (!existing) next.set(command.id, newJob(command))
      }
      this.state = state; this.outbox = next
      return structuredClone(result)
    })
  }
  async claimJob(_workerId: string, leaseMs = 60_000): Promise<WorkflowJob | null> {
    return this.serial(() => {
      const now = Date.now()
      for (const item of this.outbox.values()) if (item.status === 'processing' && Date.parse(item.leaseUntil ?? '') <= now && item.attempts >= item.maxAttempts) { item.status = 'failed'; item.lastError = 'lease recovery budget exhausted'; delete item.leaseToken; delete item.leaseUntil }
      const job = [...this.outbox.values()].find((item) => (item.status === 'pending' && Date.parse(item.availableAt) <= now) || (item.status === 'processing' && Date.parse(item.leaseUntil ?? '') <= now))
      if (!job) return null
      job.status = 'processing'; job.attempts += 1; job.leaseToken = randomUUID(); job.leaseUntil = new Date(now + leaseMs).toISOString()
      return structuredClone(job)
    })
  }
  async finishJob(id: string, leaseToken: string): Promise<void> { await this.serial(() => { const job = this.owned(id, leaseToken); job.status = 'completed'; delete job.leaseUntil; delete job.leaseToken }) }
  async failJob(id: string, leaseToken: string, error: string, retryDelayMs = 1000): Promise<void> {
    await this.serial(() => {
      const job = this.owned(id, leaseToken)
      job.status = job.attempts >= job.maxAttempts ? 'failed' : 'pending'
      job.lastError = error.slice(0, 4000); job.availableAt = new Date(Date.now() + retryDelayMs).toISOString()
      delete job.leaseUntil; delete job.leaseToken
    })
  }
  private owned(id: string, token: string): WorkflowJob { const job = this.outbox.get(id); if (!job || job.status !== 'processing' || job.leaseToken !== token || Date.parse(job.leaseUntil ?? '') <= Date.now()) throw new DeliveryError('lease_lost', 'outbound operation lease is no longer owned'); return job }
  async deferJob(id: string, leaseToken: string, retryDelayMs: number): Promise<void> {
    await this.serial(() => { const job = this.owned(id, leaseToken); job.status = 'pending'; job.attempts = Math.max(0, job.attempts - 1); job.availableAt = new Date(Date.now() + retryDelayMs).toISOString(); delete job.leaseToken; delete job.leaseUntil })
  }
  async renewJob(id: string, leaseToken: string, leaseMs: number): Promise<void> { await this.serial(() => { const job = this.owned(id, leaseToken); job.leaseUntil = new Date(Date.now() + leaseMs).toISOString() }) }
  async jobs(): Promise<WorkflowJob[]> { return this.serial(() => structuredClone([...this.outbox.values()])) }
}

export const WORKFLOW_SCHEMA = `
create table if not exists nester_workflow_state (
  namespace text primary key,
  version bigint not null default 0,
  state jsonb not null,
  updated_at timestamptz not null default now()
);
create table if not exists nester_workflow_outbox (
  namespace text not null references nester_workflow_state(namespace),
  id text not null,
  kind text not null,
  payload jsonb not null,
  status text not null default 'pending' check(status in ('pending','processing','completed','failed')),
  attempts integer not null default 0,
  max_attempts integer not null default 8 check(max_attempts > 0),
  available_at timestamptz not null default now(),
  lease_token text,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  primary key(namespace,id)
);
create index if not exists nester_workflow_outbox_claim on nester_workflow_outbox(namespace,status,available_at);
create table if not exists nester_workflow_assignment_identity (
  namespace text not null references nester_workflow_state(namespace),
  id text not null,
  feature_id text not null,
  scope_hash text not null,
  generation integer not null,
  primary key(namespace,id),
  unique(namespace,feature_id,scope_hash,generation)
);
`
interface JobRow { id: string; kind: JobKind; payload: Record<string, unknown>; status: WorkflowJob['status']; attempts: number; max_attempts: number; available_at: Date; lease_token: string | null; lease_until: Date | null; last_error: string | null }
function fromRow(row: JobRow): WorkflowJob {
  return { id: row.id, kind: row.kind, payload: row.payload, status: row.status, attempts: row.attempts, maxAttempts: row.max_attempts, availableAt: row.available_at.toISOString(), ...(row.lease_token ? { leaseToken: row.lease_token } : {}), ...(row.lease_until ? { leaseUntil: row.lease_until.toISOString() } : {}), ...(row.last_error ? { lastError: row.last_error } : {}) }
}
export class PostgresWorkflowStore implements WorkflowStore {
  private readonly pool: Pool
  constructor(connectionString: string, private readonly namespace = 'default') {
    if (!namespace || namespace.length > 200) throw new Error('workflow namespace must be 1–200 characters')
    this.pool = new Pool({ connectionString, max: 8, connectionTimeoutMillis: 10_000, statement_timeout: 30_000 })
  }
  async migrate(): Promise<void> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      await client.query("select pg_advisory_xact_lock(hashtext('nesterai-workflow-schema-v1'))")
      await client.query(WORKFLOW_SCHEMA)
      await client.query('insert into nester_workflow_state(namespace,state) values($1,$2::jsonb) on conflict(namespace) do nothing', [this.namespace, JSON.stringify(emptyWorkflowState())])
      await client.query('commit')
    } catch (error) { await client.query('rollback'); throw error } finally { client.release() }
  }
  async close(): Promise<void> { await this.pool.end() }
  async read(): Promise<WorkflowState> {
    const result = await this.pool.query<{ state: WorkflowState }>('select state from nester_workflow_state where namespace=$1', [this.namespace])
    if (!result.rows[0]) throw new Error('workflow store has not been migrated')
    return result.rows[0].state
  }
  async transaction<T>(operation: (transaction: WorkflowTransaction) => T | Promise<T>, lease?: WorkflowLease): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      const result = await client.query<{ state: WorkflowState }>('select state from nester_workflow_state where namespace=$1 for update', [this.namespace])
      if (!result.rows[0]) throw new Error('workflow store has not been migrated')
      const state = result.rows[0].state
      const previousIdentities = identities(state)
      if (lease) {
        const ownership = await client.query('select id from nester_workflow_outbox where namespace=$1 and id=$2 and lease_token=$3 and status=\'processing\' and lease_until>now() for update', [this.namespace, lease.id, lease.token])
        if (!ownership.rowCount) throw new DeliveryError('lease_lost', 'outbound operation lease is no longer owned')
      }
      const commands: OutboxCommand[] = []
      const output = await operation({ state, enqueue(command) { commands.push(command) } })
      assertIdentities(previousIdentities, state)
      for (const assignment of Object.values(state.assignments)) await client.query('insert into nester_workflow_assignment_identity(namespace,id,feature_id,scope_hash,generation) values($1,$2,$3,$4,$5) on conflict(namespace,id) do nothing', [this.namespace, assignment.id, assignment.featureId, assignment.scopeHash, assignment.generation])
      for (const command of commands) await this.enqueue(client, command)
      await client.query('update nester_workflow_state set state=$2::jsonb,version=version+1,updated_at=now() where namespace=$1', [this.namespace, JSON.stringify(state)])
      await client.query('commit')
      return output
    } catch (error) { await client.query('rollback'); throw error } finally { client.release() }
  }
  private async enqueue(client: PoolClient, command: OutboxCommand): Promise<void> {
    const existing = await client.query<{ kind: JobKind; payload: Record<string, unknown> }>('select kind,payload from nester_workflow_outbox where namespace=$1 and id=$2', [this.namespace, command.id])
    if (existing.rows[0]) {
      if (!sameCommand(existing.rows[0] as OutboxCommand, command)) {
        throw new DeliveryError('idempotency_conflict', 'outbound operation identity was reused with different content')
      }
      return
    }
    await client.query('insert into nester_workflow_outbox(namespace,id,kind,payload,max_attempts,available_at) values($1,$2,$3,$4::jsonb,$5,coalesce($6::timestamptz,now()))', [this.namespace, command.id, command.kind, JSON.stringify(command.payload), command.maxAttempts ?? 8, command.availableAt ?? null])
  }
  async claimJob(_workerId: string, leaseMs = 60_000): Promise<WorkflowJob | null> {
    const token = randomUUID()
    await this.pool.query("update nester_workflow_outbox set status='failed',last_error='lease recovery budget exhausted',lease_token=null,lease_until=null where namespace=$1 and status='processing' and lease_until<=now() and attempts>=max_attempts", [this.namespace])
    const result = await this.pool.query<JobRow>(`update nester_workflow_outbox set status='processing',attempts=attempts+1,lease_token=$2,lease_until=now()+($3::integer * interval '1 millisecond')
      where (namespace,id) in (select namespace,id from nester_workflow_outbox where namespace=$1 and attempts<max_attempts and ((status='pending' and available_at<=now()) or (status='processing' and lease_until<=now())) order by created_at,id for update skip locked limit 1) returning *`, [this.namespace, token, leaseMs])
    return result.rows[0] ? fromRow(result.rows[0]) : null
  }
  async finishJob(id: string, token: string): Promise<void> {
    const result = await this.pool.query("update nester_workflow_outbox set status='completed',lease_token=null,lease_until=null where namespace=$1 and id=$2 and status='processing' and lease_token=$3 and lease_until>now()", [this.namespace, id, token])
    if (!result.rowCount) throw new DeliveryError('lease_lost', 'outbound operation lease is no longer owned')
  }
  async failJob(id: string, token: string, error: string, retryDelayMs = 1000): Promise<void> {
    const result = await this.pool.query("update nester_workflow_outbox set status=case when attempts>=max_attempts then 'failed' else 'pending' end,last_error=$4,available_at=now()+($5::integer * interval '1 millisecond'),lease_token=null,lease_until=null where namespace=$1 and id=$2 and status='processing' and lease_token=$3 and lease_until>now()", [this.namespace, id, token, error.slice(0, 4000), retryDelayMs])
    if (!result.rowCount) throw new DeliveryError('lease_lost', 'outbound operation lease is no longer owned')
  }
  async jobs(): Promise<WorkflowJob[]> { const result = await this.pool.query<JobRow>('select * from nester_workflow_outbox where namespace=$1 order by created_at,id', [this.namespace]); return result.rows.map(fromRow) }
  async deferJob(id: string, token: string, retryDelayMs: number): Promise<void> {
    const result = await this.pool.query("update nester_workflow_outbox set status='pending',attempts=greatest(0,attempts-1),available_at=now()+($4::integer * interval '1 millisecond'),lease_token=null,lease_until=null where namespace=$1 and id=$2 and status='processing' and lease_token=$3 and lease_until>now()", [this.namespace, id, token, retryDelayMs])
    if (!result.rowCount) throw new DeliveryError('lease_lost', 'outbound operation lease is no longer owned')
  }
  async renewJob(id: string, token: string, leaseMs: number): Promise<void> {
    const result = await this.pool.query("update nester_workflow_outbox set lease_until=now()+($4::integer * interval '1 millisecond') where namespace=$1 and id=$2 and lease_token=$3 and status='processing' and lease_until>now()", [this.namespace, id, token, leaseMs])
    if (!result.rowCount) throw new DeliveryError('lease_lost', 'outbound operation lease is no longer owned')
  }
}
