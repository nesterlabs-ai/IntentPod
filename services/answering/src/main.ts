import { AnsweringService, createAnsweringHttpService } from './index.js'
import { FileConversationStore } from './conversation.js'
import type { GraphObserverEvent } from './conversational-graph.js'
import { loadModelRuntime, OpenAICompatibleAnswerGenerator, OpenAICompatibleIntentPlanner, type ModelProviderHealth } from './model-runtime.js'
import { ExtractiveAnswerGenerator, FileIdentityResolver, loadAnsweringConfig, loadCheckpointIndex } from './runtime.js'
import { HttpMembershipReader, MembershipIdentityResolver } from './membership.js'
import { FileChannelProjectStore } from './channel-projects.js'
import { HttpProjectRecordReader, LinkedProjectSync } from './project-sync.js'
import { wikiCellReaderFromEnv } from '@nester/wiki'
import { WikiIndexSync } from './wiki-sync.js'
import { CellSelector } from './cell-selector.js'
import { createSpineAnswerer } from './spine-answer.js'
import { DurableIncrementalKnowledgeIndexer, HttpKnowledgeAuthorityReader } from './incremental-indexing.js'

const observeGraph = (event: GraphObserverEvent): void => {
  console.log(JSON.stringify({ level: 'info', event: 'answering_graph_node', stage: event.stage, outcome: event.outcome }))
}

async function main(): Promise<void> {
  const config = loadAnsweringConfig()
  const index = await loadCheckpointIndex(config.indexCheckpointFile)
  const incrementalIndexer = config.incrementalKnowledge ? new DurableIncrementalKnowledgeIndexer(
    config.incrementalKnowledge.inboxFile,
    index,
    new HttpKnowledgeAuthorityReader(config.incrementalKnowledge.authorityUrl, config.incrementalKnowledge.authoritySecret)
  ) : undefined
  const processKnowledge = async (): Promise<void> => {
    if (!incrementalIndexer) return
    try {
      const result = await incrementalIndexer.process()
      if (result.indexed > 0) console.log(JSON.stringify({ event: 'knowledge_indexed', ...result }))
    } catch {
      const status = await incrementalIndexer.status().catch(() => undefined)
      console.error(JSON.stringify({ event: 'knowledge_indexing_deferred', ...status }))
    }
  }
  if (incrementalIndexer) {
    await incrementalIndexer.restore()
    await processKnowledge()
  }
  // Who is asking is answered from Huly project membership, read through the
  // knowledge-authority service because it is the only component on the Huly
  // network. Without that hop there is no live membership to check, so the
  // generated identity file remains the fallback.
  const authority = config.incrementalKnowledge
    ? new HttpMembershipReader(config.incrementalKnowledge.authorityUrl, config.incrementalKnowledge.authoritySecret)
    : undefined
  const identities = authority
    ? new MembershipIdentityResolver(config.internalSecret, authority)
    : new FileIdentityResolver(config.identityFile, config.internalSecret)
  const channels = new FileChannelProjectStore(config.channelLinkFile)
  const model = loadModelRuntime()
  const modelProvider: ModelProviderHealth | undefined = model
    ? {
        enabled: true, model: model.model,
        ...(model.lightModel && model.lightModel !== model.model ? { lightModel: model.lightModel } : {}),
        ...(model.thinking ? { thinking: model.thinking } : {}),
        ...(model.lightThinking ? { lightThinking: model.lightThinking } : {}),
        healthCategory: 'configured'
      }
    : undefined
  const generator = model ? new OpenAICompatibleAnswerGenerator(model, undefined, modelProvider) : new ExtractiveAnswerGenerator()
  const planner = model ? new OpenAICompatibleIntentPlanner(model, fetch, modelProvider) : undefined
  // Keeps linked projects current between deploys: new documents and issue changes
  // reach the index on a timer rather than waiting for the next release.
  const projectSync = config.incrementalKnowledge
    ? new LinkedProjectSync(channels,
        new HttpProjectRecordReader(config.incrementalKnowledge.authorityUrl, config.incrementalKnowledge.authoritySecret),
        index,
        { info: (event, fields = {}) => console.log(JSON.stringify({ level: 'info', event, ...fields })) })
    : undefined

  // Compiled articles replace a project's transcript chunks once its cell
  // exists. A cell is named for its project identifier, which is what maps it
  // back to Space; a cell naming no known project is skipped rather than guessed.
  const wikiReader = wikiCellReaderFromEnv(process.env)
  const wikiSync = wikiReader && authority
    ? new WikiIndexSync(wikiReader, {
        async projectIdFor(cellIdentifier: string): Promise<string | undefined> {
          const match = (await authority.activeProjects())
            .find(({ identifier }) => identifier.toLowerCase() === cellIdentifier.toLowerCase())
          return match?.projectId
        }
      }, index, { info: (event, fields = {}) => console.log(JSON.stringify({ level: 'info', event, ...fields })) })
    : undefined

  // Reading the cell index replaces ranking text. Needs a model and a checkout;
  // without either, projects fall back to the lexical path unchanged.
  const cellByProject = new Map<string, string>()
  const selector = wikiReader && model
    ? new CellSelector(wikiReader, {
        async complete(system: string, user: string): Promise<string> {
          const res = await fetch(`${model.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${model.credential}` },
            body: JSON.stringify({
              model: model.lightModel ?? model.model,
              ...(model.lightThinking ? { thinking: { type: model.lightThinking } } : {}),
              response_format: { type: 'json_object' },
              messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
            }),
            signal: AbortSignal.timeout(model.lightTimeoutMs)
          })
          if (!res.ok) throw new Error(`cell_selection_${res.status}`)
          const payload = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
          const content = payload.choices?.[0]?.message?.content
          if (typeof content !== 'string') throw new Error('cell_selection_empty')
          return content
        }
      }, { info: (event, fields = {}) => console.log(JSON.stringify({ level: 'info', event, ...fields })) })
    : undefined
  const selectCell = selector && authority
    ? async (projectId: string, question: string) => {
        if (cellByProject.size === 0) {
          for (const project of await authority.activeProjects()) cellByProject.set(project.projectId, project.identifier)
        }
        const cell = cellByProject.get(projectId)
        return cell === undefined ? undefined : selector.select(cell, projectId, question)
      }
    : undefined

  const service = createAnsweringHttpService(
    new AnsweringService(
      index,
      identities,
      generator,
      planner,
      new FileConversationStore(config.conversationFile),
      Date.now, observeGraph, channels, authority, selectCell,
      wikiReader ? createSpineAnswerer(wikiReader) : undefined,
      // A flag rather than the upload secret itself: this service only needs to
      // know whether the path exists, and handing it a credential it never uses
      // widens the blast radius for nothing. Claiming a capability that is not
      // wired is the same failure as denying one that is.
      { transcriptUpload: process.env.TRANSCRIPT_UPLOAD_ENABLED === 'true' },
      config.timeZones
    ),
    {
      ...config,
      ...(modelProvider === undefined ? {} : { modelProvider }),
      ...(incrementalIndexer && config.incrementalKnowledge ? {
        knowledgeEvents: { secret: config.incrementalKnowledge.handoffSecret, indexer: incrementalIndexer }
      } : {})
    }
  )
  await service.start()
  if (projectSync) {
    await projectSync.sweep().catch(() => undefined)
    projectSync.start(config.projectSyncIntervalMs)
  }
  // Runs after the project sweep so compiled articles replace the chunks that
  // sweep just wrote, rather than being overwritten by them.
  const wikiTimer = wikiSync ? await (async () => {
    await wikiSync.sweep().catch(() => undefined)
    const timer = setInterval(() => { void wikiSync.sweep().catch(() => undefined) }, config.projectSyncIntervalMs)
    timer.unref()
    return timer
  })() : undefined
  const incrementalTimer = incrementalIndexer
    ? setInterval(() => { void processKnowledge() }, 30_000)
    : undefined
  incrementalTimer?.unref()
  console.log(JSON.stringify({
    level: 'info', event: 'answering_started',
    modelProvider: modelProvider ?? { enabled: false, model: 'none', healthCategory: 'disabled' }
  }))
  let stopping = false
  const stop = async (signal: string): Promise<void> => {
    if (stopping) return
    stopping = true
    if (incrementalTimer) clearInterval(incrementalTimer)
    projectSync?.stop()
    console.log(JSON.stringify({ level: 'info', event: 'shutdown_requested', signal }))
    await service.stop()
  }
  process.once('SIGTERM', () => { void stop('SIGTERM') })
  process.once('SIGINT', () => { void stop('SIGINT') })
}

main().catch((error) => {
  console.error(JSON.stringify({ level: 'error', event: 'startup_failed', error: error instanceof Error ? error.message : 'unknown' }))
  process.exitCode = 1
})
