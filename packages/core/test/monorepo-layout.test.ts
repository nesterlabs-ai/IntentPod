import { access, readFile } from 'node:fs/promises'

import { describe, expect, it } from 'vitest'

async function json(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(new URL(`../../../${path}`, import.meta.url), 'utf8')) as Record<string, unknown>
}

describe('monorepo contract', () => {
  it('declares private npm workspaces with independently buildable services', async () => {
    const root = await json('package.json')
    expect(root.private).toBe(true)
    expect(root.workspaces).toEqual(['packages/*', 'services/*', 'apps/*'])

    const ingest = await json('services/meeting-ingest/package.json')
    expect(ingest.name).toBe('@nester/meeting-ingest')
    await access(new URL('../../../services/meeting-ingest/Dockerfile', import.meta.url))
  })

  it('exposes stable shared contracts for downstream workstreams', async () => {
    const packages = await Promise.all([
      json('packages/core/package.json'),
      json('packages/attendee/package.json'),
      json('packages/huly/package.json'),
      json('services/slack-connector/package.json')
    ])
    expect(packages.map((pkg) => pkg.name)).toEqual([
      '@nester/core', '@nester/attendee', '@nester/huly', '@nester/slack-connector'
    ])
    expect(packages.every((pkg) => pkg.exports !== undefined)).toBe(true)
  })
})
