import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * Which Huly project a Slack channel speaks for.
 *
 * A channel is the unit of scope: a question asked in a linked channel is answered
 * only from that project, and only for someone Huly says is on it. The link is
 * durable rather than configured so a project owner can set it from Slack, and it
 * records who linked it because it is an authorization boundary, not a preference.
 */
export interface ChannelProjectLink {
  workspaceId: string
  channelId: string
  projectId: string
  projectIdentifier: string
  projectName: string
  linkedBy: string
  linkedAt: string
}

export interface ChannelProjectStore {
  get(workspaceId: string, channelId: string): Promise<ChannelProjectLink | undefined>
  set(link: ChannelProjectLink): Promise<void>
  all(): Promise<ChannelProjectLink[]>
}

export class InMemoryChannelProjectStore implements ChannelProjectStore {
  private readonly links = new Map<string, ChannelProjectLink>()

  async get(workspaceId: string, channelId: string): Promise<ChannelProjectLink | undefined> {
    const link = this.links.get(key(workspaceId, channelId))
    return link ? structuredClone(link) : undefined
  }

  async set(link: ChannelProjectLink): Promise<void> {
    this.links.set(key(link.workspaceId, link.channelId), validate(link))
  }

  async all(): Promise<ChannelProjectLink[]> {
    return [...this.links.values()].map((link) => structuredClone(link))
  }
}

export class FileChannelProjectStore implements ChannelProjectStore {
  private mutation: Promise<void> = Promise.resolve()

  constructor(private readonly path: string) {}

  async get(workspaceId: string, channelId: string): Promise<ChannelProjectLink | undefined> {
    return (await this.read())[key(workspaceId, channelId)]
  }

  async all(): Promise<ChannelProjectLink[]> {
    return Object.values(await this.read())
  }

  async set(link: ChannelProjectLink): Promise<void> {
    const validated = validate(link)
    this.mutation = this.mutation.then(async () => {
      const current = await this.read()
      current[key(validated.workspaceId, validated.channelId)] = validated
      await mkdir(dirname(this.path), { recursive: true })
      const temporary = `${this.path}.${process.pid}.tmp`
      await writeFile(temporary, `${JSON.stringify(current)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.path)
    })
    await this.mutation
  }

  private async read(): Promise<Record<string, ChannelProjectLink>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!isRecord(parsed)) throw new Error('invalid_channel_project_store')
      const links: Record<string, ChannelProjectLink> = {}
      for (const [storageKey, value] of Object.entries(parsed)) links[storageKey] = validate(value)
      return links
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return {}
      throw new Error('invalid_channel_project_store', { cause: error })
    }
  }
}

function key(workspaceId: string, channelId: string): string {
  return `${workspaceId}:${channelId}`
}

function validate(value: unknown): ChannelProjectLink {
  const fields = ['workspaceId', 'channelId', 'projectId', 'projectIdentifier', 'projectName', 'linkedBy', 'linkedAt'] as const
  if (!isRecord(value) || Object.keys(value).some((field) => !(fields as readonly string[]).includes(field))
    || !fields.every((field) => typeof value[field] === 'string' && (value[field] as string).length > 0
      && (value[field] as string).length <= 256)) {
    throw new Error('invalid_channel_project_link')
  }
  if (Number.isNaN(Date.parse(value.linkedAt as string))) throw new Error('invalid_channel_project_link')
  return structuredClone(value) as unknown as ChannelProjectLink
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
