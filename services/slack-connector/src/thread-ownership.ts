import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface ThreadOwnershipStore {
  has(workspaceId: string, channelId: string, threadTs: string): Promise<boolean>
  add(workspaceId: string, channelId: string, threadTs: string): Promise<void>
}

type OwnedThread = [workspaceId: string, channelId: string, threadTs: string]

export class InMemoryThreadOwnershipStore implements ThreadOwnershipStore {
  private readonly keys = new Set<string>()

  async has(workspaceId: string, channelId: string, threadTs: string): Promise<boolean> {
    if (!isValidBinding([workspaceId, channelId, threadTs])) return false
    return this.keys.has(key([workspaceId, channelId, threadTs]))
  }

  async add(workspaceId: string, channelId: string, threadTs: string): Promise<void> {
    const binding: OwnedThread = [workspaceId, channelId, threadTs]
    assertValidBinding(binding)
    this.keys.add(key(binding))
  }
}

export class FileThreadOwnershipStore implements ThreadOwnershipStore {
  private mutation = Promise.resolve()

  constructor(private readonly path: string) {}

  async has(workspaceId: string, channelId: string, threadTs: string): Promise<boolean> {
    const binding: OwnedThread = [workspaceId, channelId, threadTs]
    if (!isValidBinding(binding)) return false
    return (await this.read()).some((candidate) => key(candidate) === key(binding))
  }

  async add(workspaceId: string, channelId: string, threadTs: string): Promise<void> {
    const binding: OwnedThread = [workspaceId, channelId, threadTs]
    assertValidBinding(binding)
    this.mutation = this.mutation.then(async () => {
      const bindings = await this.read()
      if (bindings.some((candidate) => key(candidate) === key(binding))) return
      bindings.push(binding)
      await this.write(bindings)
    })
    await this.mutation
  }

  private async read(): Promise<OwnedThread[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!Array.isArray(parsed) || !parsed.every(isValidBinding)) throw new Error('invalid_thread_ownership_store')
      return parsed
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return []
      throw new Error('invalid_thread_ownership_store', { cause: error })
    }
  }

  private async write(bindings: OwnedThread[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    const temporaryPath = `${this.path}.${process.pid}.tmp`
    await writeFile(temporaryPath, `${JSON.stringify(bindings)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, this.path)
  }
}

function key(binding: OwnedThread): string {
  return JSON.stringify(binding)
}

function isValidBinding(value: unknown): value is OwnedThread {
  return Array.isArray(value) && value.length === 3
    && value.every((part) => typeof part === 'string' && part.length > 0 && part.length <= 256)
}

function assertValidBinding(binding: OwnedThread): void {
  if (!isValidBinding(binding)) throw new Error('invalid_thread_ownership_binding')
}
