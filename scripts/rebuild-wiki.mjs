/**
 * Rebuilds the compiled wiki from the original meeting transcripts.
 *
 * Articles written before the grounding and polarity checks are model prose
 * that was never held to a source. Reindexing the Markdown would carry that
 * prose forward and mark it declarative again, so the only honest rebuild
 * starts from the transcripts.
 *
 * Attendee holds those transcripts; the Space document says which project the
 * meeting was filed under, which is the routing a human confirmed. Neither is
 * read from the existing wiki.
 *
 * Writes into a shadow directory and never touches the published checkout. The
 * swap is a separate, deliberate step.
 *
 *   node scripts/rebuild-wiki.mjs --out /path/to/shadow [--limit N] [--dry-run]
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

import { attendeeBotToMeetingTranscript } from '../packages/attendee/dist/src/index.js'
import { FileWikiStore } from '../packages/wiki/dist/src/index.js'
import { connectHuly } from '../packages/huly/dist/src/huly-client.js'
import { compileModelFromEnv, createWikiPublisher } from '../services/meeting-ingest/dist/src/wiki-publish.js'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const at = args.indexOf(name)
  return at === -1 ? fallback : args[at + 1]
}
const out = flag('--out')
const limit = Number(flag('--limit', '0')) || Infinity
const dryRun = args.includes('--dry-run')
if (!out) { console.error('--out <shadow directory> is required'); process.exit(2) }

const base = (process.env.ATTENDEE_BASE_URL ?? '').replace(/\/+$/, '')
const key = process.env.ATTENDEE_API_KEY
if (!base || !key) { console.error('ATTENDEE_BASE_URL and ATTENDEE_API_KEY are required'); process.exit(2) }

const attendee = async (path) => {
  const response = await fetch(`${base}${path}`, {
    headers: { authorization: `Token ${key}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(60_000)
  })
  if (!response.ok) throw new Error(`attendee ${path} → ${response.status}`)
  return await response.json()
}

// The same derivation the writer uses, so a bot can be matched to its document.
const documentIdFor = (botId) =>
  createHash('sha256').update(`huly-meeting-document:${botId}`).digest('hex').slice(0, 24)

const registry = JSON.parse(
  await (await import('node:fs/promises')).readFile(process.env.PROJECT_REGISTRY_FILE, 'utf8')
)
const projects = Array.isArray(registry) ? registry : (registry.projects ?? Object.values(registry))
const cellByTeamspace = new Map(projects.map((p) => [p.teamspaceId, p.identifier]))

if (!process.env.HULY_URL || !process.env.HULY_WORKSPACE) throw new Error('HULY_URL and HULY_WORKSPACE are required')
const huly = await connectHuly(process.env.HULY_URL, {
  email: process.env.HULY_EMAIL, password: process.env.HULY_PASSWORD,
  workspace: process.env.HULY_WORKSPACE
})
const client = huly.client ?? huly

const model = compileModelFromEnv(process.env)
if (!model) { console.error('a compile model is required (OPENAI_BASE_URL / OPENAI_API_KEY)'); process.exit(2) }
await mkdir(out, { recursive: true })
const store = new FileWikiStore({ root: out })
const publisher = createWikiPublisher(store, model, {
  info: () => undefined,
  error: (event, fields = {}) => console.error(' ', event, JSON.stringify(fields))
})

let url = '/api/v1/bots?states=ended'
const bots = []
while (url && bots.length < limit) {
  const page = await attendee(url)
  for (const bot of page.results ?? []) bots.push(bot)
  url = page.next ? new URL(page.next).pathname + new URL(page.next).search : null
}
console.log(`ended bots: ${bots.length}`)

const report = { rebuilt: [], skipped: [], failed: [] }
for (const bot of bots.slice(0, limit === Infinity ? undefined : limit)) {
  const document = await client.findOne('document:class:Document', { _id: documentIdFor(bot.id) })
  if (!document) { report.skipped.push({ bot: bot.id, why: 'no meeting document in Space' }); continue }
  const cell = cellByTeamspace.get(document.space)
  if (!cell) { report.skipped.push({ bot: bot.id, why: `filed outside a project teamspace (${document.space})` }); continue }

  try {
    const raw = await attendee(`/api/v1/bots/${encodeURIComponent(bot.id)}/transcript`)
    const meeting = attendeeBotToMeetingTranscript(bot, raw)
    const utterances = meeting.utterances?.length ?? 0
    if (utterances === 0) { report.skipped.push({ bot: bot.id, why: 'no utterances' }); continue }
    if (dryRun) {
      report.rebuilt.push({ bot: bot.id, cell, utterances, topic: meeting.topic })
      console.log(`  ${cell.padEnd(6)} ${bot.id}  ${utterances} utterances  ${meeting.topic.slice(0, 55)}`)
      continue
    }
    await publisher.publish(cell, meeting, cell)
    report.rebuilt.push({ bot: bot.id, cell, utterances, topic: meeting.topic })
    console.log(`  ${cell.padEnd(6)} ${bot.id}  ${utterances} utterances  ${meeting.topic.slice(0, 60)}`)
  } catch (error) {
    report.failed.push({ bot: bot.id, cell, error: error?.message })
    console.error(`  FAILED ${bot.id}: ${error?.message}`)
  }
}
await huly.close?.()
await writeFile(`${out}/rebuild-report.json`, JSON.stringify(report, null, 2))
console.log(`\nrebuilt ${report.rebuilt.length} · skipped ${report.skipped.length} · failed ${report.failed.length}`)
for (const s of report.skipped) console.log(`  skip ${s.bot}: ${s.why}`)
process.exitCode = report.failed.length > 0 ? 1 : 0
