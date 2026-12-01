import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { startSetupServer } from '../../../apps/setup/server.mjs'
import { startMemberServer } from '../../../apps/member-portal/server.mjs'

const sourceRoot = resolve(import.meta.dirname, '../../..')

for (const kind of ['setup', 'member']) {
  test(`${kind} serves the branded interface and local font through its existing host boundary`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'nesterai-brand-'))
    let server
    try {
      server = kind === 'setup'
        ? await startSetupServer({ sourceRoot, configDirectory: directory, port: 0 })
        : await startMemberServer({ sourceRoot, port: 0, env: {
          MEMBER_PORTAL_INTERNAL_TOKEN: 'brand-fixture-internal-token-00000000',
          MEMBER_PORTAL_STATE_DIRECTORY: directory
        } })
      const page = await fetch(server.origin + (kind === 'setup' ? '/' : '/members'))
      assert.equal(page.status, 200)
      const html = await page.text()
      assert.match(html, /href="\/brand\/theme\.css"/)
      assert.match(html, /src="\/brand\/wordmark\.svg"/)
      assert.match(page.headers.get('content-security-policy'), /font-src 'self'/)
      for (const [asset, mime] of [['theme.css', 'text/css'], ['wordmark.svg', 'image/svg+xml'], ['trace.svg', 'image/svg+xml'], ['favicon.svg', 'image/svg+xml'], ['instrument-sans.woff2', 'font/woff2'], ['instrument-sans-ext.woff2', 'font/woff2'], ['ibm-plex-mono-400.woff2', 'font/woff2'], ['ibm-plex-mono-500.woff2', 'font/woff2'], ['dm-sans.ttf', 'font/ttf'], ['inter.woff2', 'font/woff2'], ['jakarta.woff2', 'font/woff2']]) {
        const response = await fetch(`${server.origin}/brand/${asset}`)
        assert.equal(response.status, 200, asset)
        assert.ok(response.headers.get('content-type').startsWith(mime))
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(join(sourceRoot, 'tools/brand/public', asset)))
      }
      const theme=await (await fetch(server.origin+'/brand/theme.css')).text()
      for(const [family,file] of [['Instrument Sans','instrument-sans.woff2'],['IBM Plex Mono','ibm-plex-mono-400.woff2']]){
        const face=theme.match(new RegExp(`@font-face\\s*\\{[^}]*?font-family:\\s*"${family}";[^}]*?url\\("([^"]+)"\\)`))
        assert.ok(face,`The shared theme declares the ${family} face`)
        assert.equal(new URL(face[1],server.origin).href,server.origin+'/brand/'+file)
      }
      for(const [,source] of theme.matchAll(/src:\s*([^;]+);/g))for(const [,url] of source.matchAll(/url\("([^"]+)"\)/g))assert.match(url,/^\/brand\/[a-z0-9-]+\.woff2$/,'Fonts are served by this installation, not an external service')
      assert.match(theme,/--type-family-sans:\s*"Instrument Sans"/);assert.match(theme,/--type-family-code:\s*"IBM Plex Mono"/)
      if(kind==='member'){
        const original=await fetch(server.origin+'/members/fonts/InterVariable.woff2')
        assert.equal(original.status,200)
        assert.deepEqual(Buffer.from(await original.arrayBuffer()),await readFile(join(sourceRoot,'tools/brand/public/inter.woff2')))
      }
      assert.equal((await fetch(`${server.origin}/brand/dm-sans.ttf`, { headers: { origin: 'https://untrusted.example' } })).status, 403)
      assert.equal((await fetch(`${server.origin}/brand/assets.mjs`)).status, 404)
    } finally {
      await server?.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
}
