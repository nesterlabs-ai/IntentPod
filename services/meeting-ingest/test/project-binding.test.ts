import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  ConfirmationService,
  FileBindingStore,
  InMemoryBindingStore,
  seriesKeyFor
} from '../src/project-binding.js'

const option = { projectId: 'p1', identifier: 'ONE', name: 'Project One' }
const replacement = { projectId: 'p2', identifier: 'TWO', name: 'Project Two' }

describe('persistent series bindings and authorized confirmation', () => {
  it('derives stable keys in recurring, iCal, then event order', () => {
    expect(seriesKeyFor({ id: 'e', recurringEventId: 'r', icalUid: 'i' })).toBe('recurring:r')
    expect(seriesKeyFor({ id: 'e', icalUid: 'i' })).toBe('ical:i')
    expect(seriesKeyFor({ id: 'e' })).toBe('event:e')
  })

  it('persists confirmed and not-project bindings across restart without exposing content', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bindings-'))
    const path = join(dir, 'project-bindings.json')
    const service = new ConfirmationService(new FileBindingStore(path), () => new Date('2026-08-13T12:00:00Z'))
    await service.answer({ seriesKey: 'ical:one', choice: option, answeredBy: { slackUserId: 'U1', name: 'Ava' } }, { authorizedSlackUserIds: ['U1'] })
    await service.answer({ seriesKey: 'ical:none', choice: null, answeredBy: { slackUserId: 'U1' } }, { authorizedSlackUserIds: ['U1'] })

    const restarted = new FileBindingStore(path)
    expect(await restarted.get('ical:one')).toMatchObject({ projectId: 'p1', confirmedBy: 'U1', source: 'human' })
    expect(await restarted.get('ical:none')).toMatchObject({ projectId: null, confirmedBy: 'U1', source: 'human' })
    expect(await readFile(path, 'utf8')).not.toContain('Ava')
  })

  it('rejects unauthorized confirmations and unknown project choices without changing state', async () => {
    const store = new InMemoryBindingStore()
    const service = new ConfirmationService(store)
    await expect(service.answer({ seriesKey: 'ical:one', choice: option, answeredBy: { slackUserId: 'U-X' } }, { authorizedSlackUserIds: ['U1'], allowedProjectIds: ['p1'] })).rejects.toThrow('not_authorized')
    await expect(service.answer({ seriesKey: 'ical:one', choice: replacement, answeredBy: { slackUserId: 'U1' } }, { authorizedSlackUserIds: ['U1'], allowedProjectIds: ['p1'] })).rejects.toThrow('invalid_project')
    expect(await store.get('ical:one')).toBeUndefined()
  })

  it('supports explicit authorized rebinding while making duplicate retries idempotent', async () => {
    const store = new InMemoryBindingStore()
    const service = new ConfirmationService(store, () => new Date('2026-08-13T12:00:00Z'))
    const first = await service.answer({ seriesKey: 'ical:one', choice: option, answeredBy: { slackUserId: 'U1' }, interactionId: 'I1' }, { authorizedSlackUserIds: ['U1'], allowedProjectIds: ['p1', 'p2'] })
    const duplicate = await service.answer({ seriesKey: 'ical:one', choice: replacement, answeredBy: { slackUserId: 'U1' }, interactionId: 'I1' }, { authorizedSlackUserIds: ['U1'], allowedProjectIds: ['p1', 'p2'] })
    expect(first).toMatchObject({ accepted: true, changed: true })
    expect(duplicate).toMatchObject({ accepted: true, changed: false, duplicate: true })
    expect((await store.get('ical:one'))?.projectId).toBe('p1')

    await service.answer({ seriesKey: 'ical:one', choice: replacement, answeredBy: { slackUserId: 'U1' }, interactionId: 'I2' }, { authorizedSlackUserIds: ['U1'], allowedProjectIds: ['p1', 'p2'], allowRebind: true })
    expect((await store.get('ical:one'))?.projectId).toBe('p2')
  })

  it('keeps interaction idempotency after restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'binding-interactions-'))
    const path = join(dir, 'project-bindings.json')
    await new ConfirmationService(new FileBindingStore(path)).answer(
      { seriesKey: 'ical:one', choice: option, answeredBy: { slackUserId: 'U1' }, interactionId: 'I-persist' },
      { authorizedSlackUserIds: ['U1'], allowedProjectIds: ['p1', 'p2'] }
    )
    const duplicate = await new ConfirmationService(new FileBindingStore(path)).answer(
      { seriesKey: 'ical:one', choice: replacement, answeredBy: { slackUserId: 'U1' }, interactionId: 'I-persist' },
      { authorizedSlackUserIds: ['U1'], allowedProjectIds: ['p1', 'p2'], allowRebind: true }
    )
    expect(duplicate).toMatchObject({ duplicate: true, changed: false })
    expect((await new FileBindingStore(path).get('ical:one'))?.projectId).toBe('p1')
  })

  it('fails closed on corrupt persisted state instead of forgetting bindings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bindings-corrupt-'))
    const path = join(dir, 'project-bindings.json')
    await writeFile(path, '{not-json', 'utf8')
    await expect(new FileBindingStore(path).all()).rejects.toThrow('invalid_binding_store')
  })
})
