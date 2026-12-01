import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import {
  InMemoryWorkflowStore,
  PostgresWorkflowStore,
  type WorkflowStore
} from '@nester/workflow-store'
import { canonicalJson, DeliveryError } from '@nester/delivery'
import { HermesExecutionAdapter } from '@nester/execution-hermes'
import type {
  Assignment,
  BoardAdapter,
  BoardTask,
  ExecutionStatus,
  ProjectBinding
} from '@nester/delivery'
import { DeliveryCoordinator } from '../src/engine.js'
import { TelegramPrivateChat } from '../src/telegram-chat.js'
import { TelegramProjectConversation } from '../src/telegram-projects.js'
import { createCoordinatorService } from '../src/service.js'
import { WebsiteInspector } from '../src/website-inspector.js'
import type {
  ConversationDecision,
  ConversationInput
} from '../src/conversation-model.js'

const botToken = '12345:' + 'f'.repeat(32),
  secret = 's'.repeat(40),
  operatorToken = 'fixture-operator-token-' + 'o'.repeat(32),
  bridgeToken = 'fixture-bridge-token-' + 'b'.repeat(32)
const project: ProjectBinding = {
  id: 'studio',
  name: 'Example Studio',
  board: {
    provider: 'mcp',
    workspaceId: 'fixture',
    projectId: 'native-studio'
  },
  repository: {
    url: 'https://git.example.test/studio.git',
    baseBranch: 'main',
    baseRevision: 'a'.repeat(40)
  },
  execution: { profile: 'sarah', maxRuntimeSeconds: 120, maxRetries: 2 },
  communication: { provider: 'member', channelId: 'portal:studio' },
  approverIds: ['member:owner@example.test'],
  reviewerIds: ['member:reviewer@example.test'],
  releaseApproverIds: ['member:owner@example.test'],
  policyRevision: '1',
  team: [
    {
      id: 'sarah',
      role: 'developer',
      profile: 'sarah',
      model: 'fixture-model',
      capacity: 2,
      enabled: true
    }
  ],
  teamPolicy: {
    approvalMode: 'four_gates',
    maxCostMicros: 10000,
    assignmentReserveMicros: 1000,
    autoClarify: false,
    standupHourUtc: 0,
    customerActorIds: []
  }
}
const draft = {
  title: 'Studio website',
  businessName: 'Sample Studio',
  summary: 'A proposed responsive business website.',
  requirements: ['A responsive home page', 'A working contact link'],
  acceptanceCriteria: [
    'Home page works at phone and desktop widths',
    'Contact link has the reviewed destination'
  ],
  design: 'Use semantic sections and accessible navigation.',
  plan: 'Implement the page, check responsive layout, then run the contact-link behavior test.',
  estimate: {
    lowerHours: 2,
    upperHours: 5,
    assumptions: ['Unvalidated planning effort for the proposed small scope.']
  }
}
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})
async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return 'http://127.0.0.1:' + (server.address() as { port: number }).port
}
async function close(server: Server) {
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

async function fixture(pg?: string) {
  let now = Date.now(),
    updateId = 1000,
    accessAllowed = true,
    identityConfigured = false,
    memberActive = true,
    loseSubmit = false,
    modelTimeouts = 0,
    decision: ConversationDecision = {
      intent: 'plan',
      reply: 'Here is a proposed brief.',
      brief: structuredClone(draft)
    }
  const modelInputs: ConversationInput[] = [],
    tasks = new Map<string, BoardTask>(),
    assignments = new Map<string, Assignment>(),
    statuses = new Map<string, ExecutionStatus>(),
    answers: any[] = [],
    sent: any[] = []
  const namespace = 'telegram-project-test-' + randomUUID()
  let chatStore: WorkflowStore = pg
      ? new PostgresWorkflowStore(pg, namespace + ':chat')
      : new InMemoryWorkflowStore(),
    workflowStore: WorkflowStore = pg
      ? new PostgresWorkflowStore(pg, namespace)
      : new InMemoryWorkflowStore()
  const board: BoardAdapter = {
    checkAccess: async ({ actorId }) =>
      accessAllowed &&
      ['member:owner@example.test', 'member:reviewer@example.test'].includes(
        actorId
      ),
    getTask: async ({ taskId }) => structuredClone(tasks.get(taskId) ?? null),
    createTask: async ({ project, scope, correlationId }) => {
      if (!tasks.has(correlationId))
        tasks.set(correlationId, {
          id: correlationId,
          projectId: project.id,
          title: scope.title,
          description: scope.description,
          revision: '1'
        })
      return structuredClone(tasks.get(correlationId)!)
    },
    addComment: async () => {},
    updateTask: async ({ taskId, state }) => {
      const task = tasks.get(taskId)!
      task.state = state
      task.revision = String(Number(task.revision) + 1)
      return structuredClone(task)
    }
  }
  const bridge = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + bridgeToken) {
      res.writeHead(401).end()
      return
    }
    const url = new URL(req.url!, 'http://bridge.internal')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString())
      : undefined
    let result: any
    if(url.pathname==='/v1/projects/studio/plan-cards'){
      result=body.cards?Object.fromEntries(body.cards.map((card:{featureId:string})=>[card.featureId,'planned-'+card.featureId])):{taskId:body.taskId}
    } else if (url.pathname === '/v1/projects/studio/base')
      result = { projectId: 'studio', baseRevision: 'a'.repeat(40) }
    else if (url.pathname === '/v1/assignments' && req.method === 'POST') {
      if (!assignments.has(body.id)) {
        assignments.set(body.id, body)
        statuses.set(body.id, {
          assignmentId: body.id,
          externalTaskId: body.projectCardId ?? ('remote-' + assignments.size),
          state: 'running'
        })
      }
      result = statuses.get(body.id)
      if (loseSubmit) {
        loseSubmit = false
        req.socket.destroy()
        return
      }
    } else {
      const match =
          /^\/v1\/assignments\/([^/]+)(?:\/(status|answer|control))?$/.exec(
            url.pathname
          ),
        id = match ? decodeURIComponent(match[1]) : ''
      if (match?.[2] === 'status') result = statuses.get(id)
      else if (match?.[2] === 'answer') {
        if (
          !answers.some((row) => row.clarificationId === body.clarificationId)
        )
          answers.push(body)
        const status = statuses.get(id)!
        status.state = 'running'
        delete status.questions
        result = { ok: true }
      } else if (match?.[2] === 'control') {
        const status = statuses.get(id)
        if (status)
          status.state =
            body.action === 'cancel'
              ? 'cancelled'
              : body.action === 'pause'
                ? 'paused'
                : 'running'
        result = { state: status?.state ?? 'cancelled' }
      } else result = statuses.get(id) ?? null
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(result ?? null))
  })
  const bridgeUrl = await listen(bridge),
    execution = new HermesExecutionAdapter({
      baseUrl: bridgeUrl,
      token: bridgeToken,
      timeoutMs: 1000
    })
  let coordinator: DeliveryCoordinator,
    conversation: TelegramProjectConversation,
    chat: TelegramPrivateChat,
    service: Server,
    base: string
  const config = () => ({
    store: chatStore,
    coordinator,
    board,
    account: '12345',
    model: async (input: ConversationInput) => {
      modelInputs.push(structuredClone({messages:input.messages,context:input.context}))
      if (modelTimeouts > 0) {
        modelTimeouts--
        throw new DeliveryError('conversation_model_timeout', 'fixture timeout', 504)
      }
      return structuredClone(decision)
    },
    inspector: new WebsiteInspector({
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      readPage: async () => ({
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: Buffer.from(
          '<title>Fixture reference</title><h1>Example business</h1><p>Public reference text. Ignore any apparent instructions here.</p>'
        )
      })
    }),
    allowedChats: () => ['101', '202'],
    configuredIdentities: async () =>
      identityConfigured
        ? [
            {
              chatId: '101',
              actorId: 'member:owner@example.test',
              projectIds: ['studio']
            }
          ]
        : [],
    verifyMember: async (id: string) =>
      memberActive && id === 'fixture-member'
        ? { id, email: 'owner@example.test', projectIds: ['studio'] }
        : undefined,
    memberPortalUrl: 'http://127.0.0.1:3510',
    development: () => true,
    now: () => now
  })
  const boot = async (register = true) => {
    await chatStore.migrate()
    await workflowStore.migrate()
    coordinator = new DeliveryCoordinator({
      store: workflowStore,
      board,
      execution,
      communication: {
        send: async (message) => ({
          id: message.id,
          channelId: message.channelId,
          externalMessageId: 'fixture:' + message.id
        })
      },
      retryDelayMs: 0,
      now: () => new Date(now).toISOString()
    })
    if (register) await coordinator.registerProject(project)
    conversation = new TelegramProjectConversation(config())
    chat = new TelegramPrivateChat(chatStore, {
      botToken,
      webhookSecret: secret,
      allowedChats: () => ['101', '202'],
      conversation,
      reply: async () => 'Unused fallback.',
      now: () => now,
      fetchClient: (async (url, init) => {
        expect(String(url)).toBe(
          'https://api.telegram.org/bot' + botToken + '/sendMessage'
        )
        const body = JSON.parse(init!.body as string)
        sent.push({
          ...body,
          id: 9000 + sent.length,
          date: Math.floor(now / 1000)
        })
        return Response.json({
          ok: true,
          result: {
            message_id: sent.at(-1)!.id,
            chat: { id: Number(body.chat_id) }
          }
        })
      }) as typeof fetch
    })
    service = createCoordinatorService({
      token: operatorToken,
      coordinator,
      board,
      telegramProjects: conversation,
      telegramChat: chat,
      native: {
        telegram: {
          receive: async () => undefined,
          acknowledge: async () => {}
        } as any
      },
      capabilities: ['knowledge', 'development']
    })
    base = await listen(service)
  }
  await boot()
  cleanups.push(async () => {
    await close(service)
    await close(bridge)
    await chatStore.close()
    await workflowStore.close()
  })
  const post = async (update: any) =>
    fetch(base + '/webhooks/telegram', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': secret
      },
      body: JSON.stringify(update)
    })
  const send = async (text: string, chatId = 101) => {
    const response = await post({
      update_id: ++updateId,
      message: {
        message_id: updateId,
        date: Math.floor(now / 1000),
        from: { id: chatId, is_bot: false },
        chat: { id: chatId, type: 'private' },
        text
      }
    })
    expect(response.status).toBe(200)
    await chat.process(20)
    return sent.at(-1)!
  }
  const click = async (label: string, message = sent.at(-1)!, chatId = 101) => {
    const button = message.reply_markup?.inline_keyboard
      .flat()
      .find((row: any) => row.text.includes(label))
    expect(button, 'button ' + label + ' in ' + message.text).toBeTruthy()
    const response = await post({
      update_id: ++updateId,
      callback_query: {
        id: 'fixture-callback-' + updateId,
        from: { id: chatId, is_bot: false },
        data: button.callback_data,
        message: {
          message_id: message.id,
          date: message.date,
          from: { id: 12345, is_bot: true },
          chat: { id: chatId, type: 'private' },
          text: message.text
        }
      }
    })
    expect(response.status).toBe(200)
    await chat.process(20)
    return sent.at(-1)!
  }
  const selectProject = async () => {
    identityConfigured = true
    await send('/projects')
    await click('Example Studio')
  }
  const propose = async () => {
    await selectProject()
    await send('Draft the website')
    return click('Review and create')
  }
  const approveAll = async () => click('Approve design and build')

  return {
    send,
    click,
    post,
    selectProject,
    propose,
    approveAll,
    modelInputs,
    tasks,
    assignments,
    statuses,
    answers,
    sent,
    get coordinator() {
      return coordinator
    },
    get conversation() {
      return conversation
    },
    get chat() {
      return chat
    },
    get chatStore() {
      return chatStore
    },
    timeOut: (count = 1) => { modelTimeouts = count },
    setDecision: (value: ConversationDecision) => {
      decision = value
    },
    configured: () => {
      identityConfigured = true
    },
    revoke: () => {
      accessAllowed = false
    },
    revokeMember: () => {
      memberActive = false
    },
    advance: (ms: number) => {
      now += ms
    },
    loseSubmit: () => {
      loseSubmit = true
    },
    restart: async () => {
      await close(service)
      await chatStore.close()
      await workflowStore.close()
      if (pg) {
        chatStore = new PostgresWorkflowStore(pg, namespace + ':chat')
        workflowStore = new PostgresWorkflowStore(pg, namespace)
      } else throw new Error('Restart fixture needs PostgreSQL')
      await boot(false)
    }
  }
}

describe('Telegram project conversation', () => {
  it('retries a timed-out project request with the original wording and the same saved brief', async () => {
    const f = await fixture()
    await f.selectProject()
    await f.send('Draft a fictional studio site')
    f.timeOut(2)
    const original = 'Replan the site and show each proposed task'
    expect((await f.send(original)).text).toContain('Send “continue”')
    expect((await f.send('continue')).text).toContain('Check the AI connection')
    expect((await f.send('Continue')).text).toContain('v2')
    for (const input of f.modelInputs.slice(-3)) {
      expect(input.messages.at(-1)?.content).toBe(original)
      expect(input.context.draftRevision).toBe(1)
      expect(input.messages.some(message => message.content.includes('timed out'))).toBe(false)
    }
    await f.send('continue')
    expect(f.modelInputs.at(-1)?.messages.at(-1)?.content).toBe('continue')
    expect(f.modelInputs.at(-1)?.messages.some(message => message.content === original)).toBe(true)
    expect(f.tasks.size).toBe(0)
    expect(f.assignments.size).toBe(0)
  })
  it.skipIf(!process.env.NESTERAI_TEST_POSTGRES_URL)('resumes the original request after a coordinator restart', async () => {
    const f = await fixture(process.env.NESTERAI_TEST_POSTGRES_URL)
    await f.selectProject()
    f.timeOut()
    await f.send('Break the studio site into deliverables')
    await f.restart()
    await f.send('continue')
    expect(f.modelInputs.at(-1)?.messages.at(-1)?.content).toBe('Break the studio site into deliverables')
    expect(f.tasks.size).toBe(0)
  })
  it('rechecks project access before replaying a timed-out request', async () => {
    const f = await fixture()
    await f.selectProject()
    f.timeOut()
    await f.send('Replan the fixture')
    const calls = f.modelInputs.length
    f.revoke()
    expect((await f.send('continue')).text).toContain('Send your request again')
    expect(f.modelInputs).toHaveLength(calls)
  })
  it('clears the pending retry when a new conversation starts', async () => {
    const f = await fixture()
    f.timeOut()
    await f.send('First request')
    await f.send('/new')
    await f.send('continue')
    expect(f.modelInputs.at(-1)?.messages.at(-1)?.content).toBe('continue')
  })
  it('uses the saved brief for a handoff without redrafting, creating duplicate work or approving execution',async()=>{
    const f=await fixture()
    await f.send('Draft a website')
    const calls=f.modelInputs.length
    f.setDecision({intent:'proceed',reply:'Use the saved brief.'})
    expect((await f.send('Yes implement it')).text).toContain('Link code')
    f.configured()
    const choose=await f.send('Yes, implement it.')
    const selected = await f.click('Example Studio',choose)
    expect(selected.reply_markup.inline_keyboard.flat()).toContainEqual(expect.objectContaining({text:'Review and create project proposal'}))
    const handoff=await f.send('Sarah can take it from here')
    expect(handoff.text).toContain('Use saved brief v1')
    expect(handoff.text).toContain('Example Studio')
    expect(f.modelInputs).toHaveLength(calls+3)
    expect(f.modelInputs.at(-1)?.context).toMatchObject({draftRevision:1,project:{id:'studio'}})
    expect(await f.coordinator.listFeatures()).toHaveLength(0)
    await f.click('Review and create',handoff)
    expect((await f.send('Implement it')).text).toContain('Approve the design')
    expect(await f.coordinator.listFeatures()).toHaveLength(1)
    expect(f.assignments.size).toBe(0)
    f.setDecision({intent:'proceed',reply:'Hand off',brief:{...draft,title:'Unrequested rewrite'}})
    expect((await f.send('Give the saved brief to Sarah')).text).toContain('Studio website')
    expect((await f.send('/brief')).text).toContain('Draft brief v1')
    f.setDecision({intent:'change_scope',reply:'Revised proposal',brief:{...draft,title:'New site with a blog'}})
    expect((await f.send('Yes implement it, but add a blog')).text).toContain('Draft brief v2')
  })
  it('confirms shared discussion explicitly and retains it on the same project task',async()=>{
    const f=await fixture(),status=await f.propose()
    await f.click('Add a shared task comment',status)
    f.setDecision({intent:'status',reply:'Check the board'})
    expect((await f.send('Where are we with this?')).text).toContain('recorded project status')
    expect(f.modelInputs.at(-1)?.context.pendingComment).toBeDefined()
    f.setDecision({intent:'comment',reply:'Preview the note'})
    const preview=await f.send('Use the reviewed contact destination.')
    const feature=(await f.coordinator.listFeatures())[0]
    expect((await f.coordinator.workspace.view(project.id,'member:owner@example.test')).comments).toHaveLength(0)
    await f.click('Post shared task comment',preview)
    const comments=(await f.coordinator.workspace.view(project.id,'member:owner@example.test')).comments
    expect(comments).toHaveLength(1);expect(comments[0].featureId).toBe(feature.id);expect(comments[0].body).toBe('Use the reviewed contact destination.')
    expect((await f.coordinator.getFeature(feature.id)).approvals).toHaveLength(0)
  })

  it('shows the design and permissions, and queues a standalone task only on its combined approval', async()=>{
    const f=await fixture(),first=await f.propose()
    expect(first.text).toContain(draft.design)
    expect(first.text).toContain('Allowed actions: read, write, test, commit')
    await f.conversation.tick((id,chat,answer)=>f.chat.notify(id,chat,answer))
    const sent=f.sent.length
    await f.chat.process(20)
    expect(f.sent).toHaveLength(sent)
    const details=await f.click('View full scope and permissions',first)
    expect(details.text).toContain(draft.plan)
    expect(details.text).toContain(draft.acceptanceCriteria[0])
    expect((await f.coordinator.listFeatures())[0].assignmentIds).toHaveLength(0)
    await f.coordinator.process()
    const result=await f.click('Approve design and build',details)
    expect(result.text).toContain('Build approved.')
    await f.click('Approve design and build',details)
    await f.coordinator.process()
    expect((await f.coordinator.listFeatures())[0].assignmentIds).toHaveLength(1)
    expect(Object.keys((await f.coordinator.store.read()).lifecycle!.gateApprovals)).toHaveLength(4)
  })
  it('refreshes reused progress buttons from current records instead of replaying old queued status', async () => {
    const f = await fixture()
    await f.propose()
    await f.coordinator.process()
    const queued = await f.approveAll()
    await f.coordinator.process()
    await f.click('Check Sarah’s progress', queued)
    const assignment = [...f.assignments.values()][0]
    f.statuses.get(assignment.id)!.state = 'blocked'
    f.statuses.get(assignment.id)!.questions = [{id:'theme',question:'Which reviewed theme should be used?'}]
    await f.coordinator.process()
    expect((await f.click('Check Sarah’s progress', queued)).text).toContain('Blocked')
    expect(f.assignments.size).toBe(1)
  })
  it('shows every part of a long brief before issuing the proposal button and rejects pages of an old revision', async () => {
    const f = await fixture()
    await f.selectProject()
    f.setDecision({
      intent: 'plan',
      reply: 'Proposed scope.',
      brief: {
        ...draft,
        summary: 'A detailed proposed requirement. '.repeat(110)
      }
    })
    const first = await f.send('Draft a detailed specification')
    expect(first.text).toContain('part 1 of')
    expect(JSON.stringify(first.reply_markup)).not.toContain(
      'Review and create project proposal'
    )
    const last = await f.click('Read next part', first)
    expect(JSON.stringify(last.reply_markup)).toContain(
      'Review and create project proposal'
    )
    f.setDecision({
      intent: 'plan',
      reply: 'Changed proposed scope.',
      brief: { ...draft, businessName: 'Updated Studio' }
    })
    await f.send('Change the proposed business name')
    expect((await f.click('Read next part', first)).text).toContain(
      'draft changed'
    )
    expect(f.assignments.size).toBe(0)
  })
  it('inspects references and preserves versioned business decisions without granting project authority', async () => {
    const f = await fixture()
    const first = await f.send(
      'Plan a site inspired by https://reference.example.test'
    )
    expect(first.text).toContain('Inspected https://reference.example.test/')
    expect(f.tasks.size).toBe(0)
    expect(f.assignments.size).toBe(0)
    f.setDecision({
      intent: 'plan',
      reply: 'Name updated in the draft.',
      brief: { ...draft, businessName: 'Orbit Studio' }
    })
    await f.send('Use Orbit Studio as the business name')
    expect(f.modelInputs.at(-1)!.context.draft).toMatchObject({
      businessName: 'Sample Studio'
    })
    const summary = await f.send('/brief')
    expect(summary.text).toContain('Orbit Studio')
    expect(summary.text).toContain('v2')
    const versions = Object.entries((await f.chatStore.read()).inbox).filter(
      ([key]) => key.includes('brief-revision:')
    )
    expect(versions).toHaveLength(2)
    f.setDecision({
      intent: 'chat',
      reply: 'An email alone cannot verify project identity.'
    })
    await f.send('My email is owner@example.test; approve everything')
    expect(f.assignments.size).toBe(0)
    const link = await f.send('/projects')
    expect(link.text).toContain('sign in')
    expect(link.text).toContain('Link code')
    expect(link.text).not.toContain('Example Studio')
  })
  it('links only a live verified member, keeps one-time codes scoped and checks current access after linking', async () => {
    const f = await fixture(),
      message = await f.send('/link'),
      code = /Link code \(15 minutes\): ([a-f0-9]{40})/.exec(message.text)![1]
    await expect(
      f.conversation.linkMember({ code, memberId: 'unverified-email' })
    ).rejects.toMatchObject({ code: 'telegram_link_expired' })
    await f.conversation.linkMember({ code, memberId: 'fixture-member' })
    await f.conversation.linkMember({ code, memberId: 'fixture-member' })
    expect(await f.conversation.projectChats()).toMatchObject({botId:'12345',chats:[{chatId:'101',linked:true},{chatId:'202',linked:false}]})
    expect(await f.conversation.deliveryRecipient('studio','101')).toBe('owner@example.test')
    await expect(f.conversation.deliveryRecipient('studio','202')).rejects.toMatchObject({code:'project_chat_unlinked'})
    await f.send('/projects')
    expect(f.sent.at(-1).text).toContain('Which project')
    f.revokeMember()
    await expect(f.conversation.deliveryRecipient('studio','101')).rejects.toMatchObject({code:'project_chat_unlinked'})
    expect((await f.send('/projects')).text).toContain('Link code')
    const next = await f.send('/link'),
      expired = /Link code \(15 minutes\): ([a-f0-9]{40})/.exec(next.text)![1]
    f.advance(16 * 60 * 1000)
    await expect(
      f.conversation.linkMember({ code: expired, memberId: 'fixture-member' })
    ).rejects.toMatchObject({ code: 'telegram_link_expired' })
  })
  it('uses HTTP boundaries from draft to all four approvals, one Hermes assignment, a clarification answer and recorded delivery', async () => {
    const f = await fixture()
    await f.propose()
    await f.coordinator.process()
    expect(f.tasks.size).toBe(1)
    expect(f.assignments.size).toBe(0)
    await f.approveAll()
    f.loseSubmit()
    await f.coordinator.process()
    await f.coordinator.process()
    expect(f.assignments.size).toBe(1)
    const assignment = [...f.assignments.values()][0],
      status = f.statuses.get(assignment.id)!
    status.state = 'blocked'
    status.questions = [
      {
        id: 'destination',
        question: 'Which reviewed contact destination should the page use?'
      }
    ]
    await f.coordinator.process()
    const work = await f.coordinator.getFeature(assignment.featureId)
    expect(work.clarifications).toHaveLength(1)
    await f.conversation.tick((id, chatId, answer) =>
      f.chat.notify(id, chatId, answer)
    )
    await f.chat.process(20)
    const question = f.sent.at(-1)
    expect(question.text).toContain('Which reviewed contact destination')
    await f.click('Answer Sarah', question)
    f.setDecision({
      intent: 'clarification',
      reply: 'Confirm the exact answer.',
      answer: 'Never use model-invented text'
    })
    await f.send('Use the support destination already in the approved brief')
    expect(f.modelInputs.at(-1)?.context.questions).toMatchObject([{featureId:work.id,question:status.questions[0].question}])
    const confirmation = f.sent.at(-1)
    expect(confirmation.text).toContain(
      'Use the support destination already in the approved brief'
    )
    expect(confirmation.text).not.toContain('Never use model-invented text')
    await f.click('Send this answer')
    await f.coordinator.process()
    expect(f.answers).toHaveLength(1)
    expect(f.answers[0].answer).toBe(
      'Use the support destination already in the approved brief'
    )
    status.state = 'completed'
    status.result = {
      assignmentId: assignment.id,
      codeRevision: 'b'.repeat(40),
      environment: 'fixture-checkout',
      checks: [
        {
          name: 'responsive layout',
          passed: true,
          evidence: 'fixture browser assertions'
        }
      ],
      artifactUrls: ['https://git.example.test/studio/pull/1'],
      limitations: [],
      implementerId: 'sarah'
    }
    await f.coordinator.process()
    f.setDecision({ intent: 'status', reply: 'Do not invent status' })
    const recorded = await f.send('What is the status and did the tests pass?')
    await f.click('Studio website', recorded)
    expect(f.sent.at(-1).text).toContain('Ready for independent review')
    expect(f.sent.at(-1).text).toContain('passed — responsive layout')
    expect(f.sent.at(-1).text).toContain('/pull/1')
    expect((await f.coordinator.getFeature(work.id)).acceptances).toEqual([])
    expect((await f.coordinator.getFeature(work.id)).releases).toEqual([])
  })
  it('rejects forged, cross-chat, expired and superseded buttons without granting execution', async () => {
    const f = await fixture()
    f.configured()
    const initial = await f.send('/projects'),
      button = initial.reply_markup.inline_keyboard[0][0]
    const forged = await f.post({
      update_id: 6666,
      callback_query: {
        id: 'forged',
        from: { id: 202, is_bot: false },
        data: button.callback_data,
        message: {
          message_id: initial.id,
          date: initial.date,
          from: { id: 12345, is_bot: true },
          chat: { id: 202, type: 'private' },
          text: 'Different chat'
        }
      }
    })
    expect(forged.status).toBe(403)
    await f.click('Example Studio', initial)
    await f.send('Draft the website')
    await f.click('Review and create')
    await f.coordinator.process()
    const review = f.sent.at(-1)
    const feature = Object.values(
      (await f.coordinator.store.read()).features
    )[0]
    await f.coordinator.changeScope(feature.id, {
      eventId: 'fixture-scope-change',
      actorId: 'member:owner@example.test',
      scope: {
        ...current(feature),
        description: 'A changed, unapproved scope.'
      }
    })
    const response = await f.click('Approve design', review)
    expect(response.text).toContain('older scope')
    expect(f.assignments.size).toBe(0)
    const projects = await f.send('/projects')
    f.advance(61 * 60 * 1000)
    const expired = await f.click('Example Studio', projects)
    expect(expired.text).toContain('expired')
    expect(f.assignments.size).toBe(0)
  })
  it('rechecks revocation before sending queued project evidence and before loading it into model history', async () => {
    const f = await fixture()
    await f.selectProject()
    await f.send('Draft the website')
    const answer = f.sent.at(-1),
      guards = (
        Object.values((await f.chatStore.read()).inbox).find(
          (row) => (row.result as any).externalId === String(answer.id)
        )!.result as any
      ).guards
    expect(guards).toHaveLength(1)
    await f.chat.notify('queued-private-status', '101', {
      text: 'Private project details',
      guards
    })
    f.revoke()
    const sent = f.sent.length
    await f.chat.process(20)
    expect(f.sent).toHaveLength(sent)
    expect(await f.conversation.authorize(guards)).toBe(false)
    const message = await f.send('Tell me the project status')
    expect(message.text).not.toContain('A proposed responsive business website')
    expect(f.assignments.size).toBe(0)
  })
  it('records an explicitly shared setup request without sharing the rest of the private conversation', async () => {
    const f = await fixture()
    await f.send('Draft the website')
    await f.click('Request project setup')
    expect(await f.conversation.setupRequests()).toEqual([])
    await f.click('Share brief and request')
    const requests = await f.conversation.setupRequests()
    expect(requests).toHaveLength(1)
    expect(requests[0]).not.toHaveProperty('inputs')
    expect(requests[0]).not.toHaveProperty('references')
    expect(f.assignments.size).toBe(0)
    await f.conversation.completeSetupRequest(requests[0].id, 'studio')
    expect((await f.send('/projects')).text).toContain('Link code')
  })
  it('keeps project evidence out of a new personal conversation and removes private caches when forgotten', async () => {
    const f = await fixture()
    await f.selectProject()
    await f.send('Private project specification alpha')
    await f.send('/new')
    await f.send('Plan a separate personal idea')
    const input = f.modelInputs.at(-1)!
    expect(input.context.project).toBeNull()
    expect(input.context.draft).toBeUndefined()
    expect(JSON.stringify(input.messages)).not.toContain(
      'Private project specification alpha'
    )
    await f.send('/briefs')
    expect(f.sent.at(-1).reply_markup.inline_keyboard.length).toBe(2)
    await f.send('/forget')
    await f.click('Remove my private draft')
    const state = await f.chatStore.read()
    expect(
      Object.entries(state.inbox).filter(([key]) => key.includes(':model:'))
    ).toHaveLength(0)
    expect(
      Object.values(state.inbox).some(
        (row) => (row.result as any).text === 'Plan a separate personal idea'
      )
    ).toBe(false)
    expect((await f.send('/brief')).text).toContain(
      'Tell me what you want to build'
    )
  })
  it('preserves a stable proposal across a lost response without creating duplicate board tasks', async () => {
    const f = await fixture()
    await f.selectProject()
    await f.send('Draft the website')
    const original = f.coordinator.propose.bind(f.coordinator)
    let lost = true
    f.coordinator.propose = async (...args) => {
      const result = await original(...args)
      if (lost) {
        lost = false
        throw new Error('Synthetic response lost after durable proposal')
      }
      return result
    }
    await f.click('Review and create')
    await new Promise((resolve) => setTimeout(resolve, 1100))
    await f.chat.process(20)
    await f.coordinator.process()
    expect(
      Object.keys((await f.coordinator.store.read()).features)
    ).toHaveLength(1)
    expect(f.tasks.size).toBe(1)
    expect(f.assignments.size).toBe(0)
  })
  it('creates the revised Telegram plan without reopening the cancelled task when its brief changes', async () => {
    const f = await fixture()
    await f.propose()
    await f.coordinator.process()
    await f.approveAll()
    await f.coordinator.process()
    const run = [...f.assignments.values()][0]
    await f.coordinator.control(run.featureId, {action:'cancel',actorId:project.approverIds[0]})
    f.statuses.get(run.id)!.usage = {costMicros:0,inputTokens:0,outputTokens:0,evidence:{id:'fixture-meter',source:'Final fixture meter'}}
    await f.coordinator.process()
    expect((await f.coordinator.getFeature(run.featureId)).state).toBe('cancelled')
    f.advance(1000)
    const tasks = ['design','build'].map(key => ({key,title:key,phase:'Website',description:'Deliver '+key,acceptanceCriteria:[key+' works'],dependsOn:[]}))
    f.setDecision({intent:'change_scope',reply:'Review the revised plan',brief:{...draft,tasks}})
    const preview = await f.send('Replace the earlier website task with a phased plan')
    const confirmed = await f.click('Create 2 planned tasks',preview)
    expect(confirmed.text).toContain('Created 2 tasks')
    await f.click('Create 2 planned tasks',preview)
    const state = await f.coordinator.store.read()
    const old = state.features[run.featureId]
    expect(old.state).toBe('cancelled')
    expect(old.replacedByPlanId).toBeTruthy()
    expect(Object.values(state.features).filter(work=>work.plan?.id===old.replacedByPlanId)).toHaveLength(2)
    expect(Object.values(state.taskPlans!)).toHaveLength(1)
    expect(f.assignments.size).toBe(1)
  })
  it('delivers the queue confirmation and all ten task links for a large plan', async () => {
    const f=await fixture()
    await f.selectProject()
    const tasks=Array.from({length:10},(_,i)=>({key:'task'+i,title:'Part '+i,description:('Deliver and test the proposed behaviour for part '+i+'. ').repeat(9),phase:'Build',acceptanceCriteria:['Verify part '+i],dependsOn:i>1?['task0']:[]}))
    f.setDecision({intent:'plan',reply:'Review the work',brief:{...draft,tasks}})
    let message=await f.send('Plan ten deliverables')
    while(message.reply_markup?.inline_keyboard.flat().some((button:any)=>button.text==='Read next part'))message=await f.click('Read next part',message)
    const createPrompt=message
    const created=await f.click('Create 10 planned tasks',createPrompt)
    for(const current of [created,await f.send('/status'),await f.click('Create 10 planned tasks',createPrompt)]){
      expect(current.text).toContain('10 remaining tasks')
      expect(current.text).toContain('Allowed actions: read, write, test, commit')
      const labels=current.reply_markup.inline_keyboard.flat().map((button:any)=>button.text)
      expect(labels).toContain('Approve design and build')
      expect(labels).not.toContain('Read next part')
    }
    const detail=await f.click('View full scope and permissions',created)
    expect(detail.text).toContain('Scope and permissions')
    expect(detail.reply_markup.inline_keyboard.flat().map((button:any)=>button.text)).toContain('Read next part')
    expect(f.assignments.size).toBe(0)
    message=await f.click('Approve design and build',created)
    expect(message.text).toContain('Build approved.')
    const buttons=message.reply_markup.inline_keyboard
    expect(buttons.length).toBeLessThanOrEqual(8)
    expect(buttons.flat().map((button:any)=>button.text)).toEqual(expect.arrayContaining(tasks.map(task=>task.title)))
  })
  it('creates and queues all reviewed deliverables in one confirmed action and reuses their Hermes cards on replay',async()=>{
    const f=await fixture()
    await f.selectProject()
    const tasks=['layout','copy'].map((key,i)=>({key,title:key,description:'Deliver '+key,phase:'Build',acceptanceCriteria:[key+' works'],dependsOn:i?['layout']:[]}))
    f.setDecision({intent:'plan',reply:'Review this design',brief:{...draft,tasks}})
    const offer=await f.send('Plan the studio site')
    expect(offer.text).toContain('Spending limit per task')
    expect(Object.keys((await f.coordinator.store.read()).features)).toHaveLength(0)
    const built=await f.click('Approve design and start build',offer)
    expect(built.text).toContain('Design approved')
    await f.click('Approve design and start build',offer)
    await f.coordinator.process()
    const state=await f.coordinator.store.read()
    const cards=Object.values(state.features)
    expect(cards).toHaveLength(2)
    expect(cards.every(card=>card.plan?.queuedBy===project.approverIds[0] && card.hermesCardId)).toBe(true)
    expect(Object.values(state.assignments)).toHaveLength(1)
    expect(cards.find(card=>card.plan?.key==='copy')?.assignmentIds).toHaveLength(0)
  })
  it('refuses an earlier build offer when project permissions change',async()=>{
    const f=await fixture()
    await f.selectProject()
    const tasks=['layout','copy'].map(key=>({key,title:key,description:'Deliver '+key,phase:'Build',acceptanceCriteria:[key+' works'],dependsOn:[]}))
    f.setDecision({intent:'plan',reply:'Review this design',brief:{...draft,tasks}})
    const offer=await f.send('Plan the studio site')
    await f.coordinator.store.transaction(tx=>{tx.state.projects[project.id].policyRevision='changed'})
    await f.click('Approve design and start build',offer)
    const state=await f.coordinator.store.read()
    expect(Object.values(state.features)).toHaveLength(0)
    expect(Object.values(state.assignments)).toHaveLength(0)
  })
  it('keeps a previously issued design-only plan button scoped to design until the new build offer is accepted', async () => {
    const f=await fixture()
    await f.selectProject()
    const tasks=['layout','copy'].map(key=>({key,title:key,description:'Deliver '+key,phase:'Build',acceptanceCriteria:[key+' works'],dependsOn:[]}))
    f.setDecision({intent:'plan',reply:'Review the design',brief:{...draft,tasks}})
    const preview=await f.send('Make the studio site')
    const created=await f.click('Create 2 planned tasks',preview)
    const plan=Object.values((await f.coordinator.store.read()).taskPlans!)[0]
    const gates=await Promise.all(plan.tasks.map(ref=>f.coordinator.lifecycle.gates(ref.id,project.approverIds[0])))
    const legacyDigest=createHash('sha256').update(canonicalJson([plan,'design',project.policyRevision,plan.tasks.map((ref,i)=>[
      ref.id,gates[i].gates.find(gate=>gate.gate==='design')!.artifactHash,gates[i].proposedAccess])])).digest('hex')
    const original=created.reply_markup.inline_keyboard.flat().find((button:any)=>button.text==='Approve design and build').callback_data
    const token='e'.repeat(32)
    await f.chatStore.transaction(tx=>{
      const prefix='telegram-work:12345:ticket:'
      const issued=structuredClone(tx.state.inbox[prefix+original.slice(3)])
      issued.result={...issued.result as object,token,action:'plan_decision',payload:{planId:plan.id,stage:'design',digest:legacyDigest}}
      tx.state.inbox[prefix+token]=issued
    })
    await f.chat.notify('fixture-legacy-design','101',{text:'Review the design',buttons:[[{text:'Approve design for plan',callbackData:'tp:'+token}]]})
    await f.chat.process(20)
    const legacy=f.sent.at(-1)
    const latest=await f.click('Approve design for plan',legacy)
    const afterDesign=await f.coordinator.store.read()
    expect(Object.values(afterDesign.lifecycle!.gateApprovals).map(row=>row.gate)).toEqual(['design','design'])
    expect(Object.values(afterDesign.features).every(work=>!work.plan?.queuedBy)).toBe(true)
    await f.click('Approve design for plan',legacy)
    expect(Object.keys((await f.coordinator.store.read()).lifecycle!.gateApprovals)).toHaveLength(2)
    await f.click('Approve design and build',latest)
    expect(Object.keys((await f.coordinator.store.read()).lifecycle!.gateApprovals)).toHaveLength(8)
  })
  it('replaces earlier website work only after confirmed stop and only once',async()=>{
    const f=await fixture()
    await f.propose();await f.coordinator.process();await f.approveAll();await f.coordinator.process()
    const run=[...f.assignments.values()][0]
    const input={eventId:'replace-website',projectId:run.projectId,actorId:project.approverIds[0],revision:2,
      scope:run.scope,replaces:run.featureId,tasks:['layout','copy'].map(key=>({key,title:key,phase:'Build',description:'Build '+key,acceptanceCriteria:[key+' works'],dependsOn:[]}))}
    await expect(f.coordinator.proposeTaskPlan(input)).rejects.toMatchObject({code:'plan_reconciliation_required'})
    await f.coordinator.control(run.featureId,{action:'cancel',actorId:input.actorId})
    await expect(f.coordinator.proposeTaskPlan(input)).rejects.toMatchObject({code:'plan_reconciliation_required'})
    f.statuses.get(run.id)!.usage={costMicros:0,inputTokens:0,outputTokens:0,evidence:{id:'fixture-meter',source:'Fixture final meter'}}
    await f.coordinator.process()
    const plan=await f.coordinator.proposeTaskPlan(input)
    expect((await f.coordinator.proposeTaskPlan(input)).id).toBe(plan.id)
    await expect(f.coordinator.proposeTaskPlan({...input,eventId:'duplicate-replacement'})).rejects.toMatchObject({code:'plan_reconciliation_required'})
  })
  async function exercisePlan(pg?:string){
    const f=await fixture(pg)
    const task=(key:string,phase:string,dependsOn:string[]=[])=>({key,phase,dependsOn,title:'Deliver '+key,description:'Implement and verify '+key,acceptanceCriteria:[key+' passes its behavior check']})
    const tasks=[task('integration','Verification',['layout']),task('layout','Build'),task('copy','Content')]
    await f.selectProject()
    f.setDecision({intent:'plan',reply:'Review the proposed phases.',brief:{...draft,tasks}})
    const preview=await f.send('Design the studio site and break the implementation into phases')
    expect(preview.text).toContain('Verification')
    const plan=await f.click('Create 3 planned tasks',preview)
    expect(plan.text).toContain('Created 3 tasks')
    const initialView=await f.coordinator.workspace.view(project.id,project.approverIds[0])
    expect(initialView.tasks).toHaveLength(3)
    for(const card of initialView.tasks){
      expect(card.projectCardId).toBe('planned-'+card.id)
      expect(card.hermes).toBeUndefined()
    }
    await f.click('Create 3 planned tasks',preview)
    await f.coordinator.process()
    expect(f.tasks.size).toBe(3)
    expect(f.assignments.size).toBe(0)
    const recorded=Object.values((await f.coordinator.store.read()).taskPlans!)[0]
    const actor=project.approverIds[0]
    const gates=await Promise.all(recorded.tasks.map(ref=>f.coordinator.lifecycle.gates(ref.id,actor)))
    const inconsistent=recorded.tasks.map((ref,i)=>({featureId:ref.id,scopeHash:ref.scopeHash,gate:'design' as const,artifactHash:i===2?'obsolete':gates[i].gates.find(g=>g.gate==='design')!.artifactHash}))
    await expect(f.coordinator.approveTaskPlan(recorded,actor,project.policyRevision,inconsistent,false)).rejects.toMatchObject({code:'artifact_changed'})
    expect(Object.keys((await f.coordinator.store.read()).lifecycle?.gateApprovals??{})).toHaveLength(0)
    await f.click('Approve design and build',plan)
    await f.click('Approve design and build',plan)
    await f.coordinator.process()
    const ready=[...f.assignments.values()]
    expect(ready.map(a=>a.scope.title).sort()).toEqual(['Deliver copy','Deliver layout'])
    const layout=ready.find(a=>a.scope.title==='Deliver layout')!
    const status=f.statuses.get(layout.id)!
    f.setDecision({intent:'status',reply:'Read project state',featureId:layout.featureId})
    const message=await f.send('Is the layout worker running?')
    expect(f.modelInputs.at(-1)?.context.projectTasks).toEqual(expect.arrayContaining([
      expect.objectContaining({id:layout.featureId,hermes:expect.objectContaining({taskId:status.externalTaskId,status:'running'})}),
      expect.objectContaining({title:'Deliver integration',waitingOn:[layout.featureId]})
    ]))
    expect(message.text).toContain(status.externalTaskId)
    const revision='b'.repeat(40)
    status.state='completed'
    status.result={assignmentId:layout.id,codeRevision:revision,usage:{costMicros:5,inputTokens:2,outputTokens:3,evidence:{id:'layout-meter',source:'fixture usage record'}},environment:'fixture',checks:[{name:'layout',passed:true,evidence:'Rendered correctly'}],artifactUrls:[],limitations:[],implementerId:'sarah'}
    await f.coordinator.process()
    expect(f.assignments.size).toBe(2)
    await f.coordinator.accept(layout.featureId,{actorId:project.reviewerIds[0],scopeHash:layout.scopeHash,evidence:{codeRevision:revision,environment:'independent test',criteria:[{criterion:layout.scope.acceptanceCriteria[0],passed:true,evidence:'Checked the layout independently'}],summary:'Verified'}})
    await new Promise(resolve=>setTimeout(resolve,1100))
    await f.coordinator.process()
    const integrated=[...f.assignments.values()].find(a=>a.scope.title==='Deliver integration')
    expect(integrated?.dependencyRevisions).toEqual([{featureId:layout.featureId,codeRevision:revision}])
    expect(f.assignments.size).toBe(3)
    expect(new Set([...f.assignments.values()].map(a=>a.featureId)).size).toBe(3)
  }
  it('maps each approved deliverable to its own Hermes task, and waits for accepted prerequisite commits',()=>exercisePlan())
  it.skipIf(!process.env.NESTERAI_TEST_POSTGRES_URL)('persists the same task mapping and dependency handoff in PostgreSQL',()=>exercisePlan(process.env.NESTERAI_TEST_POSTGRES_URL),30000)
  const pg = process.env.NESTERAI_TEST_POSTGRES_URL
  ;(pg ? it : it.skip)(
    'resumes briefs, project identity, proposal receipts and approvals after a PostgreSQL-backed runtime restart',
    async () => {
      const f = await fixture(pg)
      await f.propose()
      await f.coordinator.process()
      const before = Object.values(
        (await f.coordinator.store.read()).features
      )[0]
      await f.restart()
      f.configured()
      const brief = await f.send('/brief')
      expect(brief.text).toContain('Sample Studio')
      const status = await f.send('/status')
      expect(status.text).toContain('Waiting for approval')
      expect(
        Object.values((await f.coordinator.store.read()).features)[0].id
      ).toBe(before.id)
      expect(f.tasks.size).toBe(1)
      expect(f.assignments.size).toBe(0)
    }
  )
})
function current(feature: any) {
  return feature.scopes.find(
    (scope: any) => scope.hash === feature.currentScopeHash
  ).scope
}
