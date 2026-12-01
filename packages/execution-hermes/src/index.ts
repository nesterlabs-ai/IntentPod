import type { Assignment, ExecutionAdapter, ExecutionControlResult, ExecutionReceipt, ExecutionStatus, ProjectBinding } from '@nester/delivery'

export interface HermesExecutionConfig {
  baseUrl: string
  token: string
  timeoutMs?: number
  fetch?: typeof fetch
}

export class HermesBridgeError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: number) { super(message); this.name = 'HermesBridgeError' }
}

/** A timed-out submission is retried using its stable assignment identity. */
export class HermesExecutionAdapter implements ExecutionAdapter {
  private readonly baseUrl: string
  private readonly fetcher: typeof fetch
  constructor(private readonly config: HermesExecutionConfig) {
    const url = new URL(config.baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Hermes bridge requires an HTTP(S) origin without credentials, query or fragment')
    if (config.token.length < 32) throw new Error('Hermes bridge token must contain at least 32 characters')
    this.baseUrl = config.baseUrl.replace(/\/$/, '')
    this.fetcher = config.fetch ?? fetch
  }
  private async request<T>(path: string, body?: unknown): Promise<T> {
    let response: Response
    try {
      response = await this.fetcher(`${this.baseUrl}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${this.config.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 30_000)
      })
    } catch {
      throw new HermesBridgeError('bridge_unavailable', 'Hermes bridge request did not finish; reconcile the assignment before replacement execution', 503)
    }
    let result: unknown
    try { result = await response.json() } catch { throw new HermesBridgeError('invalid_bridge_response', 'Hermes bridge returned invalid JSON', 502) }
    if (!response.ok) {
      const error = result as { error?: string; code?: string }
      throw new HermesBridgeError(error.code ?? 'bridge_error', error.error ?? 'Hermes bridge rejected the operation', response.status)
    }
    return result as T
  }
  async reservePlan(projectId:string,cards:import('@nester/delivery').HermesPlanCard[]):Promise<Record<string,string>>{
    const ids=await this.request<Record<string,string>>('/v1/projects/'+encodeURIComponent(projectId)+'/plan-cards',{cards})
    if(!ids||Object.keys(ids).length!==cards.length||cards.some(c=>typeof ids[c.featureId]!=='string'||!ids[c.featureId].trim())||new Set(Object.values(ids)).size!==cards.length)
      throw new HermesBridgeError('plan_mapping_invalid','Hermes must return one distinct card per deliverable',502)
    return ids
  }
  async observePlanCard(projectId:string,featureId:string,taskId:string,status:string,version:number):Promise<void>{
    const receipt=await this.request<{taskId:string}>('/v1/projects/'+encodeURIComponent(projectId)+'/plan-cards',{featureId,taskId,status,version})
    if(receipt.taskId!==taskId)throw new HermesBridgeError('plan_mapping_invalid','Hermes returned an unrelated project card',502)
  }
  async submit(assignment: Assignment): Promise<ExecutionReceipt> { return validateReceipt(await this.request('/v1/assignments', assignment), assignment.id) }
  async resolveBase(project: ProjectBinding): Promise<string> {
    const result = await this.request<{ projectId: string; baseRevision: string }>(`/v1/projects/${encodeURIComponent(project.id)}/base`)
    if (result.projectId !== project.id || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(result.baseRevision)) throw new HermesBridgeError('invalid_bridge_response', 'Hermes bridge did not resolve the configured project base to an immutable commit', 502)
    return result.baseRevision
  }
  async find(assignmentId: string): Promise<ExecutionReceipt | null> {
    const value = await this.request<ExecutionReceipt | null>(`/v1/assignments/${encodeURIComponent(assignmentId)}`)
    return value === null ? null : validateReceipt(value, assignmentId)
  }
  async status(input: { assignmentId: string; externalTaskId: string }): Promise<ExecutionStatus> {
    const value = await this.request<ExecutionStatus>(`/v1/assignments/${encodeURIComponent(input.assignmentId)}/status?taskId=${encodeURIComponent(input.externalTaskId)}`)
    if (value.assignmentId !== input.assignmentId || value.externalTaskId !== input.externalTaskId || (value.hermesTaskId!==undefined && (typeof value.hermesTaskId!=='string'||!value.hermesTaskId.trim()||value.hermesTaskId.length>500)) || !['queued', 'running', 'blocked', 'in_review', 'completed', 'failed', 'paused', 'cancelled'].includes(value.state)) throw new HermesBridgeError('invalid_bridge_response', 'Hermes bridge returned an unrelated or invalid execution status', 502)
    return value
  }
  async changes(input:{assignmentId:string;codeRevision:string}):Promise<import('@nester/delivery').CodeChanges>{return this.request(`/v1/assignments/${encodeURIComponent(input.assignmentId)}/changes`,input)}
  async comment(input:{assignmentId:string;externalTaskId:string;commentId:string;body:string;actorId:string}):Promise<void>{await this.request(`/v1/assignments/${encodeURIComponent(input.assignmentId)}/comment`,input)}
  async answer(input: { assignmentId: string; externalTaskId: string; clarificationId: string; answer: string; actorId: string }): Promise<void> {
    await this.request(`/v1/assignments/${encodeURIComponent(input.assignmentId)}/answer`, input)
  }
  async control(input: { assignmentId: string; externalTaskId: string; action: 'pause' | 'resume' | 'cancel'; reason: string }): Promise<ExecutionControlResult> {
    const value = await this.request<ExecutionControlResult>(`/v1/assignments/${encodeURIComponent(input.assignmentId)}/control`, input)
    if (!['paused', 'cancelled', 'running', 'pending', 'unknown'].includes(value.state)) throw new HermesBridgeError('invalid_bridge_response', 'Hermes bridge returned an invalid control outcome', 502)
    return value
  }
  async evaluate(input:{projectId:string;id:string;baseline:string;candidate:string}):Promise<{baseline:number;candidate:number;metric:string;environment:string;passed:boolean;evidence:import('@nester/delivery').EvidenceReference[]}>{return this.request(`/v1/projects/${encodeURIComponent(input.projectId)}/evaluate`,input)}
  async verify(input:{assignmentId:string;codeRevision:string;criteria:string[]}):Promise<import('@nester/delivery').AcceptanceEvidence>{return this.request(`/v1/assignments/${encodeURIComponent(input.assignmentId)}/verify`,input)}
  async requestChanges(input: { assignmentId: string; externalTaskId: string; reviewId: string; feedback: string; actorId: string }): Promise<void> {
    await this.request(`/v1/assignments/${encodeURIComponent(input.assignmentId)}/review`, input)
  }
}
function validateReceipt(value: ExecutionReceipt, assignmentId: string): ExecutionReceipt {
  if (value?.assignmentId !== assignmentId || typeof value.externalTaskId !== 'string' || !value.externalTaskId || typeof value.state !== 'string') throw new HermesBridgeError('invalid_bridge_response', 'Hermes bridge returned an unrelated or invalid assignment receipt', 502)
  return value
}

export function createHermesExecutionAdapter(config: HermesExecutionConfig): HermesExecutionAdapter { return new HermesExecutionAdapter(config) }
