import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const assets = new Map([
  ['/brand/theme.css', ['theme.css', 'text/css; charset=utf-8']],
  ['/brand/wordmark.svg', ['wordmark.svg', 'image/svg+xml']],
  ['/brand/trace.svg', ['trace.svg', 'image/svg+xml']],
  ['/brand/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/brand/instrument-sans.woff2', ['instrument-sans.woff2', 'font/woff2']],
  ['/brand/instrument-sans-ext.woff2', ['instrument-sans-ext.woff2', 'font/woff2']],
  ['/brand/Instrument-Sans-OFL.txt', ['Instrument-Sans-OFL.txt', 'text/plain; charset=utf-8']],
  ['/brand/ibm-plex-mono-400.woff2', ['ibm-plex-mono-400.woff2', 'font/woff2']],
  ['/brand/ibm-plex-mono-500.woff2', ['ibm-plex-mono-500.woff2', 'font/woff2']],
  ['/brand/IBM-Plex-Mono-OFL.txt', ['IBM-Plex-Mono-OFL.txt', 'text/plain; charset=utf-8']],
  ['/brand/dm-sans.ttf', ['dm-sans.ttf', 'font/ttf']],
  ['/brand/DM-Sans-OFL.txt', ['DM-Sans-OFL.txt', 'text/plain; charset=utf-8']],
  ['/brand/inter.woff2', ['inter.woff2', 'font/woff2']],
  ['/brand/Inter-OFL.txt', ['Inter-OFL.txt', 'text/plain; charset=utf-8']],
  ['/brand/jakarta.woff2', ['jakarta.woff2', 'font/woff2']],
  ['/brand/OFL.txt', ['OFL.txt', 'text/plain; charset=utf-8']]
])

export async function serveBrandAsset(request, response, { sourceRoot, pathname }) {
  const asset = assets.get(pathname)
  if (!asset || !['GET', 'HEAD'].includes(request.method)) return false
  const [name, mime] = asset
  const content = await readFile(join(sourceRoot, 'tools/brand/public', name))
  response.writeHead(200, {
    'content-type': mime,
    'content-length': content.length,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff'
  })
  response.end(request.method === 'HEAD' ? undefined : content)
  return true
}
