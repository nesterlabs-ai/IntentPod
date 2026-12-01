import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { FileThreadOwnershipStore, InMemoryThreadOwnershipStore } from '../src/thread-ownership.js'

describe('NesterAI-owned Slack threads', () => {
  it('binds ownership to the exact workspace, channel, and thread', async () => {
    const store = new InMemoryThreadOwnershipStore()
    await store.add('T1', 'C1', '1900.100')

    await expect(store.has('T1', 'C1', '1900.100')).resolves.toBe(true)
    await expect(store.has('T2', 'C1', '1900.100')).resolves.toBe(false)
    await expect(store.has('T1', 'C2', '1900.100')).resolves.toBe(false)
    await expect(store.has('T1', 'C1', '1900.200')).resolves.toBe(false)
  })

  it('persists exact owned-thread bindings across restart without content', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'slack-owned-threads-')), 'threads.json')
    await new FileThreadOwnershipStore(path).add('T1', 'C1', '1900.100')

    const restarted = new FileThreadOwnershipStore(path)
    await expect(restarted.has('T1', 'C1', '1900.100')).resolves.toBe(true)
    await expect(restarted.has('T1', 'C1', '1900.200')).resolves.toBe(false)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual([['T1', 'C1', '1900.100']])
  })
})
