import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { createIdentityToken, FileIdentityResolver, loadAnsweringConfig, loadCheckpointIndex } from '../src/runtime.js'

describe('answering production runtime', () => {
  it('fails closed when required identity and index configuration is absent', () => {
    expect(() => loadAnsweringConfig({})).toThrow('ANSWERING_INTERNAL_SECRET is required')
    expect(() => loadAnsweringConfig({ ANSWERING_INTERNAL_SECRET: 'not-a-placeholder' })).toThrow('ANSWERING_IDENTITY_FILE is required')
  })

  it('validates the company timezone used for trusted date and time replies', () => {
    const configured = {
      ANSWERING_INTERNAL_SECRET: 'shared-secret-long-enough',
      ANSWERING_IDENTITY_FILE: '/tmp/identities.json', KNOWLEDGE_CHECKPOINT_FILE: '/tmp/checkpoint.json'
    }
    expect(loadAnsweringConfig(configured).timeZones).toEqual([
      { label: 'IST', timeZone: 'Asia/Kolkata' },
      { label: 'California', timeZone: 'America/Los_Angeles' }
    ])
    expect(loadAnsweringConfig({ ...configured, ANSWERING_TIME_ZONES: 'UK=Europe/London' }).timeZones)
      .toEqual([{ label: 'UK', timeZone: 'Europe/London' }])
    expect(() => loadAnsweringConfig({ ...configured, ANSWERING_TIME_ZONES: 'Local=not/a-zone' })).toThrow('valid IANA timezones')
  })

  it('resolves only signed bound Slack identities and loads the persisted filtered index', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'answering-runtime-'))
    const identityFile = join(directory, 'identities.json')
    const indexFile = join(directory, 'checkpoint.json')
    await writeFile(identityFile, JSON.stringify({
      'T1:U1': { subject: 'slack:T1:U1', principals: ['user:ava'], projectIds: ['gma'] }
    }))
    await writeFile(indexFile, JSON.stringify({ completed: true, records: [{
      id: 'decision:gma:launch', projectId: 'gma', allowedPrincipals: ['user:ava'], kind: 'document',
      title: 'Launch decision', text: 'The pilot launches September.',
      evidence: [{ evidenceId: 'ev1', sourceId: 'huly:1', occurredAt: '2026-08-01T00:00:00Z', quote: 'Launch September.' }]
    }] }))
    const token = createIdentityToken('shared-secret-long-enough', { workspaceId: 'T1', slackUserId: 'U1' })
    const resolver = new FileIdentityResolver(identityFile, 'shared-secret-long-enough')

    await expect(resolver.resolve(`${token}tampered`)).rejects.toThrow('unauthorized')
    await expect(resolver.resolve(createIdentityToken('shared-secret-long-enough', { workspaceId: 'T1', slackUserId: 'U9' }))).rejects.toThrow('unauthorized')
    await expect(resolver.resolve(token)).resolves.toEqual({ subject: 'slack:T1:U1', principals: ['user:ava'], projectIds: ['gma'] })
    expect((await loadCheckpointIndex(indexFile)).size).toBe(1)
  })
})
