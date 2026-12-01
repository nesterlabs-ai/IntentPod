import { describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { InMemoryWorkflowStore } from '@nester/workflow-store'
import type { BoardAdapter, BoardTask, ProjectBinding } from '@nester/delivery'
import { DeliveryCoordinator } from '../src/engine.js'
import { TelegramProjectConversation } from '../src/telegram-projects.js'
import { PortalProjectChat, isPortalChatId, portalChatId } from '../src/portal-chat.js'
import { createCoordinatorService } from '../src/service.js'
import type { ConversationDecision, ConversationInput } from '../src/conversation-model.js'

const project: ProjectBinding = {
  id: 'studio', name: 'Example Studio',
  board: { provider: 'mcp', workspaceId: 'fixture', projectId: 'native-studio' },
  repository: { url: 'https://git.example.test/studio.git', baseBranch: 'main', baseRevision: 'a'.repeat(40) },
  execution: { profile: 'sarah', maxRuntimeSeconds: 120, maxRetries: 2 },
  communication: { provider: 'member', channelId: 'portal:studio' },
  approverIds: ['member:owner@example.test'], reviewerIds: ['member:reviewer@example.test'], releaseApproverIds: ['member:owner@example.test'],
  policyRevision: '1'
}
const draft = {
  title: 'Studio website', businessName: 'Sample Studio', summary: 'A proposed responsive business website.',
  requirements: ['A responsive home page'], acceptanceCriteria: ['Home page works at phone and desktop widths'],
  design: 'Use semantic sections.', plan: 'Implement the page, then check layout.',
  estimate: { lowerHours: 2, upperHours: 5, assumptions: ['Unvalidated planning effort.'] }
}

async function fixture() {
  let accessAllowed = true, memberActive = true, now = Date.now()
  const modelInputs: ConversationInput[] = [], tasks = new Map<string, BoardTask>()
  const decision: ConversationDecision = { intent: 'plan', reply: 'Here is a proposed brief.', brief: structuredClone(draft) }
  const board: BoardAdapter = {
    checkAccess: async ({ actorId }) => accessAllowed && actorId === 'member:owner@example.test',
    getTask: async ({ taskId }) => structuredClone(tasks.get(taskId) ?? null),
    createTask: async ({ project, scope, correlationId }) => { if (!tasks.has(correlationId)) tasks.set(correlationId, { id: correlationId, projectId: project.id, title: scope.title, description: scope.description, revision: '1' }); return structuredClone(tasks.get(correlationId)!) },
    addComment: async () => {},
    updateTask: async ({ taskId }) => structuredClone(tasks.get(taskId)!)
  }
  const workflow = new InMemoryWorkflowStore(), chats = new InMemoryWorkflowStore()
  const coordinator = new DeliveryCoordinator({
    store: workflow, board,
    execution: { submit: async () => { throw new Error('not used') }, status: async () => null } as any,
    communication: { send: async message => ({ id: message.id, channelId: message.channelId, externalMessageId: 'fixture:' + message.id }) },
    retryDelayMs: 0, now: () => new Date(now).toISOString()
  })
  await coordinator.registerProject(project)
  const conversation = new TelegramProjectConversation({
    store: chats, coordinator, board, account: 'portal',
    model: async input => { modelInputs.push(structuredClone(input)); return structuredClone(decision) },
    allowedChats: () => [], selectChat: isPortalChatId,
    verifyMember: async id => memberActive && id === 'member-1' ? { id, email: 'Owner@example.test', projectIds: ['studio'] } : undefined,
    memberPortalUrl: 'http://127.0.0.1:3510', development: () => true, now: () => now
  })
  const chat = new PortalProjectChat(chats, conversation, () => now)
  return { chat, chats, conversation, coordinator, modelInputs, revoke: () => { accessAllowed = false }, remove: () => { memberActive = false }, advance: (ms: number) => { now += ms } }
}
let sequence = 0
const id = () => 'message-' + String(++sequence).padStart(6, '0')

describe('portal chat', () => {
  it('uses the member’s portal identity and the project window as context, without a Telegram link', async () => {
    const { chat, modelInputs } = await fixture()
    const start = (await chat.send({ memberId: 'member-1', projectId: 'studio', id: id(), text: '/start' })).entry
    expect(start.answer).toMatch(/Tell me what you want to build/)
    expect(start.buttons.flat().map(button => button.text)).toContain('Project status')
    expect(start.buttons.flat().every(button => button.url || /^tp:[a-f0-9]{32}$/.test(button.action!))).toBe(true)

    const planned = (await chat.send({ memberId: 'member-1', projectId: 'studio', id: id(), text: 'Build a studio website with a contact link' })).entry
    expect(planned.answer).toContain('Draft brief v1: Studio website')
    expect(planned.answer).not.toMatch(/link code|Verify my project account/i)
    expect(modelInputs).toHaveLength(1)

    const linked = (await chat.send({ memberId: 'member-1', id: id(), text: '/link' })).entry
    expect(linked.answer).toMatch(/already uses your member account/)

    const status = start.buttons.flat().find(button => button.text === 'Project status')!
    const pressed = (await chat.send({ memberId: 'member-1', projectId: 'studio', id: id(), action: status.action })).entry
    expect(pressed.text).toBe('Project status')
    expect(pressed.answer).toMatch(/Example Studio/)

    const transcript = await chat.transcript('member-1')
    expect(transcript.entries.map(entry => entry.text)).toEqual(['/start', 'Build a studio website with a contact link', '/link', 'Project status'])
  })

  it('passes recent turns as history so follow-ups keep their context', async () => {
    const { chat, modelInputs } = await fixture()
    await chat.send({ memberId: 'member-1', projectId: 'studio', id: id(), text: 'Build a studio website' })
    await chat.send({ memberId: 'member-1', projectId: 'studio', id: id(), text: 'Also add a booking page' })
    expect(JSON.stringify(modelInputs[1]!.messages)).toContain('Build a studio website')
  })

  it('rejects actions it never offered, replays a resent message and refuses a reused identifier', async () => {
    const { chat } = await fixture()
    await expect(chat.send({ memberId: 'member-1', id: id(), action: 'tp:' + 'a'.repeat(32) })).rejects.toMatchObject({ code: 'unissued_chat_action', status: 403 })
    const messageId = id(), first = await chat.send({ memberId: 'member-1', projectId: 'studio', id: messageId, text: '/start' })
    expect(await chat.send({ memberId: 'member-1', projectId: 'studio', id: messageId, text: '/start' })).toEqual(first)
    await expect(chat.send({ memberId: 'member-1', id: messageId, text: 'something else' })).rejects.toMatchObject({ code: 'idempotency_conflict' })
    // Another member's chat never sees this one's buttons.
    const action = first.entry.buttons.flat().find(button => button.action)!.action
    await expect(chat.send({ memberId: 'member-2', id: id(), action })).rejects.toMatchObject({ code: 'unissued_chat_action' })
    expect(portalChatId('member-1')).not.toBe(portalChatId('member-2'))
  })

  it('hides project answers after access is revoked and refuses removed members', async () => {
    const { chat, revoke, remove } = await fixture()
    await chat.send({ memberId: 'member-1', projectId: 'studio', id: id(), text: 'Build a studio website' })
    const status = (await chat.send({ memberId: 'member-1', projectId: 'studio', id: id(), text: '/status' })).entry
    expect(status.hidden).toBeUndefined()
    revoke()
    const after = (await chat.transcript('member-1')).entries.find(entry => entry.id === status.id)!
    expect(after.hidden).toBe(true); expect(after.answer).not.toMatch(/Example Studio/); expect(after.buttons).toEqual([])
    const refused = (await chat.send({ memberId: 'member-1', projectId: 'studio', id: id(), text: '/status' })).entry
    expect(refused.answer).toMatch(/does not permit/); expect(refused.answer).not.toMatch(/Example Studio/)
    remove()
    await expect(chat.send({ memberId: 'member-1', id: id(), text: 'hello' })).rejects.toMatchObject({ code: 'project_chat_unlinked', status: 403 })
  })

  it('delivers project updates into the member’s chat without Telegram or Slack', async () => {
    const { chat, conversation, coordinator, revoke, advance } = await fixture()
    const notify = (eventId: string, chatId: string, answer: Parameters<PortalProjectChat['notify']>[2]) => chat.notify(eventId, chatId, answer)
    // Choosing a project in chat is what subscribes the member to its updates.
    await chat.send({ memberId: 'member-1', projectId: 'studio', id: id(), text: '/status' })
    await coordinator.propose({ eventId: 'fixture-proposal', projectId: 'studio', actorId: 'member:owner@example.test', scope: { title: 'Fixture booking page', description: 'Add a booking page.', acceptanceCriteria: ['The page opens.'], sources: [{ id: 'fixture-request', source: 'Synthetic test request', revision: '1' }] } })
    await conversation.tick(notify)
    const notices = () => chat.transcript('member-1').then(result => result.entries.filter(entry => entry.notice))
    const [notice] = await notices()
    expect(notice).toBeDefined(); expect(notice!.text).toBe(''); expect(notice!.answer).toMatch(/Fixture booking page/); expect(notice!.answer).not.toMatch(/Telegram/)
    advance(6000); await conversation.tick(notify)
    expect(await notices()).toHaveLength(1)

    // Buttons on an update are issued tickets for this member's chat only.
    const action = notice!.buttons.flat().find(button => button.action)
    expect(action?.text).toBe('Approve design and build')
    expect((await chat.send({ memberId: 'member-1', projectId: 'studio', id: id(), action: action!.action })).entry.text).toBe('Approve design and build')
    // Updates never count towards the member's own message limit or replay as their words.
    for (let n = 0; n < 30; n++) await chat.notify('fixture-event-' + n, portalChatId('member-1'), { text: 'Fixture update ' + n })
    await expect(chat.send({ memberId: 'member-1', projectId: 'studio', id: id(), text: '/help' })).resolves.toBeDefined()
    // Only portal chats receive portal updates.
    await chat.notify('fixture-telegram', '12345', { text: 'Not for the portal' })
    expect(JSON.stringify(await chat.transcript('member-1'))).not.toMatch(/Not for the portal/)

    revoke()
    const hidden = (await notices()).find(entry => entry.id === notice!.id)!
    expect(hidden.hidden).toBe(true); expect(hidden.answer).not.toMatch(/Fixture booking page/)
  })

  it('limits message rate per member', async () => {
    const { chat } = await fixture()
    for (let n = 0; n < 20; n++) await chat.send({ memberId: 'member-1', id: id(), text: '/help' })
    await expect(chat.send({ memberId: 'member-1', id: id(), text: '/help' })).rejects.toMatchObject({ code: 'portal_chat_rate_limited', status: 429 })
  })

  it('requires the internal token and reports when chat is not configured', async () => {
    const { chat } = await fixture()
    const serve = async (server: Server) => { await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); return { base: 'http://127.0.0.1:' + (server.address() as { port: number }).port, close: () => new Promise<void>(resolve => server.close(() => resolve())) } }
    const token = 'fixture-internal-token-' + 'x'.repeat(24), coordinator = {} as any
    const on = await serve(createCoordinatorService({ token, coordinator, portalChat: chat }))
    const off = await serve(createCoordinatorService({ token, coordinator }))
    try {
      expect((await fetch(on.base + '/v1/portal-chat?memberId=member-1')).status).toBe(401)
      const sent = await fetch(on.base + '/v1/portal-chat/turns', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ memberId: 'member-1', projectId: 'studio', id: id(), text: '/start' }) })
      expect(sent.status).toBe(200); expect((await sent.json()).entry.answer).toMatch(/Tell me what you want to build/)
      const listed = await (await fetch(on.base + '/v1/portal-chat?memberId=member-1', { headers: { authorization: 'Bearer ' + token } })).json()
      expect(listed.entries).toHaveLength(1)
      expect((await fetch(off.base + '/v1/portal-chat?memberId=member-1', { headers: { authorization: 'Bearer ' + token } })).status).toBe(503)
    } finally { await on.close(); await off.close() }
  })
})
