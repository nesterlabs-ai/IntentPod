import { mkdir, chown, access } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { FileBackfillCheckpointStore } from '@nester/knowledge'

const required = ['HULY_URL', 'HULY_WORKSPACE', 'HULY_EMAIL', 'HULY_PASSWORD', 'SLACK_TEAM_ID', 'PROJECT_CONFIRMATION_AUTHORIZED_SLACK_USERS', 'ATTENDEE_BASE_URL', 'ATTENDEE_API_KEY', 'ATTENDEE_WEBHOOK_SECRET', 'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'SLACK_APP_ID', 'SLACK_APPROVED_CHANNEL_ID', 'ANSWERING_INTERNAL_SECRET', 'KNOWLEDGE_HANDOFF_SECRET', 'KNOWLEDGE_AUTHORITY_SECRET', 'INTERNAL_API_TOKEN']
const missing = required.filter((name) => !process.env[name]?.trim())
if (missing.length) throw new Error(`foundation_configuration_missing: ${missing.join(', ')}`)
for (const [path, uid] of [['/repo/.data', 10003], ['/repo/import', 10003], ['/repo/knowledge-base', 10001]]) {
  await mkdir(path, { recursive: true })
  if (process.getuid?.() === 0) await chown(path, uid, uid)
}
if (process.getuid?.() === 0) { process.setgid(10003); process.setuid(10003) }
const checkpointFile = process.env.KNOWLEDGE_CHECKPOINT_FILE
const checkpoint = await new FileBackfillCheckpointStore(checkpointFile).load()
let identitiesPresent = false
try { await access(process.env.ANSWERING_IDENTITY_FILE); identitiesPresent = true } catch (error) { if (error.code !== 'ENOENT') throw error }
if (checkpoint?.completed && Array.isArray(checkpoint.records) && identitiesPresent) {
  console.log(JSON.stringify({ event: 'foundation_checkpoint_preserved' }))
} else {
  const child = spawn(process.execPath, ['services/answering/dist/src/backfill.js'], { stdio: 'inherit', env: process.env })
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code) => resolve(code ?? 1)) })
  if (exitCode !== 0) process.exitCode = exitCode
}
