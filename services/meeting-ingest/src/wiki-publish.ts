import { updateCell, SubjectWikiStore, fileWikiStoreFromEnv, type CompileModel, type FileWikiStore } from '@nester/wiki'
import type { MeetingTranscript } from '@nester/core'

/**
 * Compiles a routed meeting into the knowledge base.
 *
 * Only meetings that resolved to a project are compiled: a cell is a project,
 * and an unrouted recording has no cell to belong to. Its notes still reach the
 * Meetings teamspace in Space, which is where something unfiled should sit until
 * someone files it.
 *
 * Files are written and nothing is committed. The container has no git, no ssh
 * and a read-only root filesystem, and keeping the deploy key out of it means a
 * compromised service can write articles but cannot rewrite published history.
 * A host timer commits and pushes what it finds.
 */

export interface WikiPublishLogger {
  info(event: string, fields?: Record<string, unknown>): void
  error(event: string, fields?: Record<string, unknown>): void
}

export interface WikiPublisher {
  publish(cell: string, meeting: MeetingTranscript, projectName: string): Promise<void>
}

/** Model access for compilation, reusing the summariser's configuration. */
export function compileModelFromEnv(env: NodeJS.ProcessEnv, fetchClient: typeof fetch = fetch): CompileModel | undefined {
  const apiKey = env.OPENAI_API_KEY
  const baseUrl = env.OPENAI_BASE_URL
  if (!apiKey || !baseUrl) return undefined
  const model = env.OPENAI_MODEL ?? 'deepseek-chat'
  // Compilation decides what becomes durable knowledge, so it runs on the same
  // tier as the analysis that feeds it rather than a cheaper one.
  const thinking = env.OPENAI_THINKING
  const timeoutMs = Number(env.OPENAI_TIMEOUT_MS ?? '300000')
  return {
    async complete(system: string, user: string): Promise<string> {
      const response = await fetchClient(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          ...(thinking ? { thinking: { type: thinking } } : {}),
          response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
        }),
        signal: AbortSignal.timeout(timeoutMs)
      })
      if (!response.ok) throw new Error(`wiki compilation model returned ${response.status}`)
      const payload = await response.json() as { choices?: Array<{ message?: { content?: string } }> }
      const content = payload.choices?.[0]?.message?.content
      if (typeof content !== 'string') throw new Error('wiki compilation model returned no content')
      return content
    }
  }
}

export function wikiPublisherFromEnv(
  env: NodeJS.ProcessEnv,
  logger: WikiPublishLogger,
  fetchClient: typeof fetch = fetch
): WikiPublisher | undefined {
  const store = fileWikiStoreFromEnv(env)
  const model = compileModelFromEnv(env, fetchClient)
  // Either half missing disables compilation rather than half-writing a wiki.
  if (store === undefined || model === undefined) return undefined
  return createWikiPublisher(store, model, logger)
}

export function createWikiPublisher(
  store: FileWikiStore,
  model: CompileModel,
  logger: WikiPublishLogger
): WikiPublisher {
  const subjects = new SubjectWikiStore(store.getRoot())
  return {
    async publish(cell, meeting, projectName) {
      if (!('utterances' in meeting) || meeting.utterances === undefined || meeting.id === undefined) return
      const articles = await updateCell(store.getRoot(), {
        cell,
        projectName,
        meetingId: meeting.id,
        topic: meeting.topic,
        date: meeting.start.slice(0, 10),
        utterances: meeting.utterances
      }, model)
      const result = await subjects.merge(cell, articles, meeting.id, meeting.start.slice(0,10))
      await store.writeIndex(cell)
      logger.info('wiki_compiled', {
        cell, meetingId: meeting.id, written: result.written.length, contested: result.conflicts.length
      })
    }
  }
}
