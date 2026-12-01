import type { DerivedKnowledgeIndex, KnowledgeRecord } from '@nester/knowledge'

import type { ChannelProjectStore } from './channel-projects.js'

export interface ProjectRecordReader {
  recordsFor(projectId: string): Promise<KnowledgeRecord[]>
}

export class HttpProjectRecordReader implements ProjectRecordReader {
  private readonly endpoint: URL

  constructor(baseUrl: string, private readonly secret: string, private readonly request: typeof fetch = fetch) {
    this.endpoint = new URL('/v1/project-records', baseUrl)
    if (!['http:', 'https:'].includes(this.endpoint.protocol) || secret.length < 16) {
      throw new Error('invalid_project_record_reader_config')
    }
  }

  async recordsFor(projectId: string): Promise<KnowledgeRecord[]> {
    const response = await this.request(this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.secret}` },
      body: JSON.stringify({ projectId }),
      signal: AbortSignal.timeout(60_000)
    })
    if (!response.ok) throw new Error('project_records_unavailable')
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null || !Array.isArray((body as { records?: unknown }).records)) {
      throw new Error('project_records_invalid')
    }
    return (body as { records: KnowledgeRecord[] }).records
  }
}

export interface ProjectSyncLogger {
  info(event: string, fields?: Record<string, unknown>): void
}

/**
 * Keeps the index current for the projects channels actually ask about.
 *
 * The incremental path only carries meetings, and the backfill only runs at
 * deployment, so a document written in Space or an issue closed in Tracker was
 * invisible until the next release. This sweeps each linked project and replaces
 * its records wholesale, which also removes anything deleted upstream.
 *
 * Only linked projects are swept: a channel is what makes a project worth keeping
 * warm, and it bounds the work to what someone can actually ask about.
 */
export class LinkedProjectSync {
  private timer?: NodeJS.Timeout

  constructor(
    private readonly channels: Pick<ChannelProjectStore, 'all'>,
    private readonly records: ProjectRecordReader,
    private readonly index: Pick<DerivedKnowledgeIndex, 'upsert' | 'remove' | 'snapshot'>,
    private readonly logger: ProjectSyncLogger = { info: () => undefined }
  ) {}

  /** Replaces every record of each linked project with what Space holds now. */
  async sweep(): Promise<{ projects: number; indexed: number }> {
    const projectIds = [...new Set((await this.channels.all()).map(({ projectId }) => projectId))].sort()
    let indexed = 0
    for (const projectId of projectIds) {
      let next: KnowledgeRecord[]
      try {
        next = await this.records.recordsFor(projectId)
      } catch {
        // A failed read leaves the previous records in place; a Space blip must not
        // empty a project the channel is answering from.
        this.logger.info('project_sync_failed', { projectId })
        continue
      }
      const keep = new Set(next.map(({ id }) => id))
      const stale = this.index.snapshot()
        // Compiled articles are owned by the wiki sweep, not this one. Without
        // this, the two sweeps would delete each other's records on alternate
        // runs and a project would flicker between answering from articles and
        // answering from chunks.
        .filter((record) => record.projectId === projectId && !record.id.startsWith('wiki:') && !keep.has(record.id))
        .map(({ id }) => id)
      if (stale.length > 0) this.index.remove(stale)
      if (next.length > 0) this.index.upsert(next)
      indexed += next.length
      if (stale.length > 0 || next.length > 0) {
        this.logger.info('project_synced', { projectId, records: next.length, removed: stale.length })
      }
    }
    return { projects: projectIds.length, indexed }
  }

  start(intervalMs: number): void {
    if (intervalMs <= 0 || this.timer) return
    this.timer = setInterval(() => { void this.sweep().catch(() => undefined) }, intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }
}
