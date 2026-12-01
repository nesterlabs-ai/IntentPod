import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { McpError } from './mcp-client.js'

export interface MutationRecord { key: string; fingerprint: string; phase: 'started' | 'uncertain' | 'complete'; receipt?: unknown }
export interface MutationJournal {
  begin(key: string, fingerprint: string): Promise<{ fresh: boolean; record: MutationRecord }>
  complete(key: string, receipt: unknown): Promise<void>
  uncertain(key: string): Promise<void>
}

/** An unresolved remote write survives restarts and must be reconciled, never silently retried. */
export class FileMutationJournal implements MutationJournal {
  constructor(private readonly directory: string) {}
  private path(key: string): string { return join(this.directory, `${createHash('sha256').update(key).digest('hex')}.json`) }
  async begin(key: string, fingerprint: string): Promise<{ fresh: boolean; record: MutationRecord }> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const record: MutationRecord = { key, fingerprint, phase: 'started' }
    try {
      const file = await open(this.path(key), 'wx', 0o600)
      try { await file.writeFile(JSON.stringify(record)); await file.sync() } finally { await file.close() }
      return { fresh: true, record }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const existing = await this.read(key)
      if (existing.fingerprint !== fingerprint) throw new McpError('correlation_conflict', 'A board mutation correlation ID was reused for different content')
      return { fresh: false, record: existing }
    }
  }
  async complete(key: string, receipt: unknown): Promise<void> { await this.replace(key, { ...(await this.read(key)), phase: 'complete', receipt }) }
  async uncertain(key: string): Promise<void> { const item = await this.read(key); if (item.phase !== 'complete') await this.replace(key, { ...item, phase: 'uncertain' }) }
  private async read(key: string): Promise<MutationRecord> {
    try {
      const item = JSON.parse(await readFile(this.path(key), 'utf8')) as MutationRecord
      if (item.key !== key || typeof item.fingerprint !== 'string' || !['started', 'uncertain', 'complete'].includes(item.phase)) throw new Error('invalid record')
      return item
    } catch { throw new McpError('journal_unavailable', 'Board mutation journal is unreadable; refusing a duplicate write') }
  }
  private async replace(key: string, record: MutationRecord): Promise<void> {
    const temporary = `${this.path(key)}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600 })
    await rename(temporary, this.path(key))
  }
}
