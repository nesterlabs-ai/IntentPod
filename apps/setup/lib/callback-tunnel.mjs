import { createServer, request } from 'node:http'
import { spawn } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { SetupError } from './config.mjs'

const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port) })
})
const closeServer = server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })

export async function createTelegramCallbackProxy({ coordinatorPort }) {
  if (!Number.isInteger(coordinatorPort) || coordinatorPort < 1 || coordinatorPort > 65535) throw new SetupError('invalid_callback_port', 'Deploy the Pod API before creating its public address.')
  const server = createServer(async (incoming, response) => {
    const send = (status, code) => { if(response.destroyed||response.writableEnded)return;response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); response.end(JSON.stringify({ code })) }
    // Match the raw target. Encoded paths, queries and all internal APIs stay private.
    if (incoming.method !== 'POST' || incoming.url !== '/webhooks/telegram') { incoming.resume(); send(404, 'callback_route_only'); return }
    const secret = incoming.headers['x-telegram-bot-api-secret-token']
    if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(secret)) { incoming.resume(); send(403, 'telegram_callback_secret_required'); return }
    if (!/^application\/json(?:\s*;|$)/i.test(incoming.headers['content-type'] ?? '')) { incoming.resume(); send(415, 'json_required'); return }
    try {
      const chunks = []; let bytes = 0
      for await (const chunk of incoming) { bytes += chunk.length; if (bytes > 262144) { send(413, 'callback_too_large'); return } chunks.push(chunk) }
      const body = Buffer.concat(chunks)
      const outgoing = request({ hostname: '127.0.0.1', port: coordinatorPort, path: '/webhooks/telegram', method: 'POST', timeout: 15000,
        headers: { 'content-type': 'application/json', 'content-length': body.length, 'x-telegram-bot-api-secret-token': secret } }, upstream => {
        response.writeHead(upstream.statusCode ?? 502, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        upstream.on('error', () => response.destroy()); upstream.pipe(response)
      })
      outgoing.on('timeout', () => outgoing.destroy(new Error('Callback timeout')))
      outgoing.on('error', () => { if (!response.headersSent) send(502, 'local_pod_unavailable'); else response.destroy() })
      outgoing.end(body)
    } catch { if (!response.headersSent) send(400, 'invalid_callback') }
  })
  server.requestTimeout = 20000; server.headersTimeout = 10000
  const port = await listen(server)
  return { port, origin: `http://127.0.0.1:${port}`, close: () => closeServer(server) }
}

async function ngrokConfiguration(home, env) {
  const candidates = [join(home, 'Library/Application Support/ngrok/ngrok.yml'), join(home, '.config/ngrok/ngrok.yml'), join(home, '.ngrok2/ngrok.yml')]
  if (env.XDG_CONFIG_HOME) candidates.unshift(join(env.XDG_CONFIG_HOME, 'ngrok/ngrok.yml'))
  if (env.LOCALAPPDATA) candidates.unshift(join(env.LOCALAPPDATA, 'ngrok/ngrok.yml'))
  for (const path of candidates) { try { await access(path); return path } catch {} }
  throw new SetupError('ngrok_setup_required', 'Install ngrok and connect your ngrok account first. Use the ngrok setup link in this panel, then retry.', 409)
}

export async function startTelegramNgrok({ directory, coordinatorPort, env = process.env, home = homedir(), configPath, spawnClient = spawn, fetchClient = fetch, timeoutMs = 25000 } = {}) {
  if (!Number.isInteger(coordinatorPort) || coordinatorPort < 1 || coordinatorPort > 65535) throw new SetupError('invalid_callback_port', 'Deploy the Pod API before creating its public address.')
  const configuration = configPath ?? await ngrokConfiguration(home, env)
  const configText = await readFile(configuration, 'utf8')
  const version = configText.match(/^version:\s*["']?([23])/m)?.[1]
  if (!version) throw new SetupError('unsupported_ngrok_configuration', 'Use an ngrok version 2 or 3 configuration, then retry.', 409)
  const health = await fetchClient(`http://127.0.0.1:${coordinatorPort}/health`, { signal: AbortSignal.timeout(3000) }).catch(() => null)
  if (!health?.ok) throw new SetupError('pod_api_unavailable', 'Start the Pod services before creating a public Telegram address.', 409)
  const proxy = await createTelegramCallbackProxy({ coordinatorPort })
  let child, closed = false, active = false, publicOrigin, childExited = false, failureCode
  const close = async () => { if (closed) return; closed = true; active = false; if (child && !childExited) child.kill('SIGTERM'); await proxy.close() }
  try {
    const reservation = createServer(); const agentPort = await listen(reservation); await closeServer(reservation)
    const settings = join(directory, 'telegram-ngrok'); await mkdir(settings, { recursive: true, mode: 0o700 })
    const overlay = join(settings, `agent-${agentPort}.yml`)
    await writeFile(overlay, version === '3' ? `version: "3"\nagent:\n  web_addr: 127.0.0.1:${agentPort}\n` : `version: "2"\nweb_addr: 127.0.0.1:${agentPort}\n`, { mode: 0o600 })
    const childEnv = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'LANG', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'].filter(key => env[key] !== undefined).map(key => [key, env[key]]))
    child = spawnClient('ngrok', ['http', proxy.origin, '--config', `${configuration},${overlay}`, '--inspect=false', '--log=false'], { env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] })
    child.on('error', error => { childExited = true; failureCode = error.code === 'ENOENT' ? 'ngrok_not_installed' : 'ngrok_start_failed' })
    child.on('exit', () => { childExited = true; active = false; if (publicOrigin) void close() })
    // Retain only the public error identifier, never ngrok output or account credentials.
    child.stderr?.on('data', chunk => { failureCode ??= String(chunk).match(/ERR_NGROK_\d+/)?.[0] })
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (childExited) throw new SetupError('ngrok_start_failed', `Ngrok could not start${failureCode ? ` (${failureCode})` : ''}. Check its installation/account and whether another endpoint is already using your account.`, 409)
      try {
        const response = await fetchClient(`http://127.0.0.1:${agentPort}/api/tunnels`, { signal: AbortSignal.timeout(1000) })
        const data = await response.json()
        const tunnel = data.tunnels?.find(row => row.proto === 'https' && row.config?.addr === proxy.origin)
        if (tunnel) {
          const url = new URL(tunnel.public_url)
          if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new SetupError('invalid_ngrok_origin', 'Ngrok did not return a public HTTPS origin.', 502)
          publicOrigin = url.origin; active = true; break
        }
      } catch (error) { if (error instanceof SetupError) throw error }
      await delay(200)
    }
    if (!active) throw new SetupError('ngrok_start_timeout', 'Ngrok did not create an address in time. Check your account and network, then retry.', 504)
    return { origin: publicOrigin, status: () => ({ active, temporary: true, provider: 'ngrok', origin: publicOrigin, callback: publicOrigin + '/webhooks/telegram', requestInspection: false }), close }
  } catch (error) { await close(); throw error }
}
