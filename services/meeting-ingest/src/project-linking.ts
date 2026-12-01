import type { HulyWriteRouting } from '@nester/huly'
import type { UnresolvedMeetingIdentity } from './unresolved-meetings.js'

import { buildConfirmationBlocks, seriesKeyFor, type BindingStore, type ProjectOption } from './project-binding.js'
import { ProjectResolver, type ProjectRegistryReader, type ResolutionInput, type ResolutionResult, type SemanticMatch } from './project-resolution.js'

export interface ProjectConfirmationPort {
  ask(request: {
    kind: 'project-link'
    correlationId: string
    recipientEmail?: string
    attendees?: Array<{ email: string; accepted: boolean }>
    fallbackChannel: string
    prompt: {
      title: string
      subtitle: string
      note?: string
      suggestion?: { value: string; label: string }
      options: Array<{ value: string; label: string }>
      declineLabel: string
      blocks: Array<Record<string, unknown>>
    }
  }): Promise<{ delivered: boolean }>
}

export interface ProjectLinkingInput extends ResolutionInput {
  startTime: string
  organizerEmail?: string
  attendees: Array<{ email: string; accepted?: boolean }>
}

export interface ProjectLinkingLogger {
  info(event: string, fields?: Record<string, unknown>): void
  error(event: string, fields?: Record<string, unknown>): void
}

export class ProjectLinkingCoordinator {
  private readonly resolver: ProjectResolver

  constructor(
    private readonly registry: ProjectRegistryReader,
    private readonly bindings: BindingStore,
    private readonly confirmations: ProjectConfirmationPort,
    private readonly config: { fallbackChannel: '#nesterai-testing' },
    private readonly logger: ProjectLinkingLogger = { info: () => undefined, error: () => undefined },
    semanticMatch?: SemanticMatch,
    private readonly unresolved?: { add(seriesKey: string, meetingId: string, actionItemCount: number, identity?: UnresolvedMeetingIdentity): Promise<void> }
  ) {
    this.resolver = new ProjectResolver(registry, bindings, semanticMatch)
  }

  async resolve(input: ProjectLinkingInput, phase: 'scheduling' | 'ingest'): Promise<{
    routing: HulyWriteRouting
    confirmation: 'requested' | 'failed-open' | 'already-confirmed'
  }> {
    const result = await this.resolver.resolve(input)
    const routing = routingFor(result, input)
    if (!result.needsConfirmation) return { routing, confirmation: 'already-confirmed' }

    const seriesKey = seriesKeyFor(input)
    const options = this.registry.all().map(toOption)
    const suggestion = result.state === 'matched'
      ? { option: toOption(result.project), source: sourceFor(result.layer), rationale: result.rationale }
      : undefined
    const blocks = buildConfirmationBlocks({
      meetingName: input.title,
      startTime: input.startTime,
      seriesKey,
      ...(suggestion ? { suggestion } : {}),
      options,
      isRecurring: Boolean(input.recurringEventId || input.icalUid)
    })
    try {
      await this.confirmations.ask({
        kind: 'project-link',
        correlationId: seriesKey,
        ...(input.organizerEmail ? { recipientEmail: input.organizerEmail } : {}),
        attendees: input.attendees.map(({ email, accepted }) => ({ email, accepted: accepted === true })),
        fallbackChannel: this.config.fallbackChannel,
        prompt: {
          title: input.title,
          subtitle: suggestion ? `matched by ${suggestion.source} · ${suggestion.rationale}` : 'no confident match',
          ...(input.recurringEventId || input.icalUid ? { note: 'Recurring meeting — I will only ask once for this series.' } : {}),
          ...(suggestion ? { suggestion: { value: suggestion.option.projectId, label: suggestion.option.name } } : {}),
          options: options.map((option) => ({ value: option.projectId, label: `${option.identifier} · ${option.name}` })),
          declineLabel: 'Not project work',
          blocks
        }
      })
      return { routing, confirmation: 'requested' }
    } catch {
      this.logger.error('project_confirmation_failed', { phase, seriesKey, error: 'downstream_error' })
      return { routing, confirmation: 'failed-open' }
    }
  }

  async recordUnresolved(seriesKey: string, meetingId: string, actionItemCount: number, identity?: UnresolvedMeetingIdentity): Promise<void> {
    await this.unresolved?.add(seriesKey, meetingId, actionItemCount, identity)
  }
}

export class HttpProjectConfirmationPort implements ProjectConfirmationPort {
  constructor(
    private readonly baseUrl: string,
    private readonly internalToken: string,
    private readonly fetchClient: typeof globalThis.fetch = globalThis.fetch
  ) {}

  async ask(request: Parameters<ProjectConfirmationPort['ask']>[0]): Promise<{ delivered: boolean }> {
    const response = await this.fetchClient(`${this.baseUrl.replace(/\/+$/, '')}/internal/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': this.internalToken },
      body: JSON.stringify(request)
    })
    if (!response.ok) throw new Error('project_confirmation_unavailable')
    const value: unknown = await response.json()
    if (typeof value !== 'object' || value === null || !('delivered' in value) || typeof value.delivered !== 'boolean') {
      throw new Error('invalid_project_confirmation_response')
    }
    return { delivered: value.delivered }
  }
}

function routingFor(result: ResolutionResult, input: ProjectLinkingInput): HulyWriteRouting {
  const occurredAt = input.startTime
  if (result.state === 'matched') {
    const confidence = result.layer === 1 ? 'confirmed' : result.layer <= 3 ? 'high' : 'medium'
    const project = result.project.teamspaceId && result.project.parentDocumentId
      ? {
          projectId: result.project.projectId,
          identifier: result.project.identifier,
          teamspaceId: result.project.teamspaceId,
          parentDocumentId: result.project.parentDocumentId
        }
      : undefined
    return {
      ...(project ? { project } : {}),
      confidence: project ? confidence : 'unlinked',
      evidence: result.evidence.map(({ evidenceId }) => ({ evidenceId, occurredAt, quote: result.rationale }))
    }
  }
  return {
    confidence: 'unlinked',
    evidence: result.evidence.map(({ evidenceId }) => ({
      evidenceId,
      occurredAt,
      quote: result.state === 'not-project' ? result.rationale : `project link ${result.reason}`
    }))
  }
}

function toOption(project: { projectId: string; identifier: string; name: string }): ProjectOption {
  return { projectId: project.projectId, identifier: project.identifier, name: project.name }
}

function sourceFor(layer: 1 | 2 | 3 | 4 | 5): 'series' | 'title-key' | 'client-domain' | 'alias' | 'semantic' {
  return layer === 1 ? 'series' : layer === 2 ? 'title-key' : layer === 3 ? 'client-domain' : layer === 4 ? 'alias' : 'semantic'
}