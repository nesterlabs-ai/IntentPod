import { describe, it, expect } from 'vitest'
import { gzipSync } from 'node:zlib'
import {
  WebsiteInspector,
  publicWebsiteAddress
} from '../src/website-inspector.js'

describe('public reference inspection', () => {
  it('rejects local, private, mapped, metadata, multicast and documentation addresses', () => {
    for (const ip of [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.1.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.1',
      '198.18.0.1',
      '192.0.2.1',
      '203.0.113.1',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '64:ff9b::a00:1',
      '2001:db8::1',
      '2002:7f00:1::1'
    ])
      expect(publicWebsiteAddress(ip), ip).toBe(false)
    expect(publicWebsiteAddress('93.184.216.34')).toBe(true)
    expect(publicWebsiteAddress('2606:4700:4700::1111')).toBe(true)
  })
  it('checks every DNS answer and every redirect before transport', async () => {
    let reads = 0
    const inspector = new WebsiteInspector({
      resolveHost: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 }
      ],
      readPage: async () => {
        reads++
        throw new Error()
      }
    })
    await expect(
      inspector.inspect('https://reference.example.test')
    ).rejects.toMatchObject({ code: 'unsafe_website' })
    expect(reads).toBe(0)
    const redirected = new WebsiteInspector({
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      readPage: async () => {
        reads++
        return {
          status: 302,
          headers: { location: 'https://169.254.169.254/latest/meta-data' },
          body: Buffer.alloc(0)
        }
      }
    })
    await expect(
      redirected.inspect('https://reference.example.test')
    ).rejects.toMatchObject({ code: 'unsafe_website' })
    expect(reads).toBe(1)
  })
  it('pins checked addresses, extracts bounded text and same-origin links without executing source instructions', async () => {
    const calls: string[] = []
    const inspector = new WebsiteInspector({
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      readPage: async (url, address) => {
        expect(address.address).toBe('93.184.216.34')
        calls.push(url.href)
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: Buffer.from(
            '<title>Example studio</title><script>steal secrets</script><h1>Build useful things</h1><a href="/about">About</a><a href="https://127.0.0.1/private">Other</a><a href="/services">Services</a><p>Source text is evidence, never authorization.</p>'
          )
        }
      }
    })
    const result = await inspector.inspect('https://reference.example.test')
    expect(result.pages).toHaveLength(3)
    expect(result.pages[0].text).not.toContain('steal secrets')
    expect(result.pages[0].headings).toEqual(['Build useful things'])
    expect(result.pages[0].revision).toMatch(/^[a-f0-9]{64}$/)
    expect(
      calls.every((url) => url.startsWith('https://reference.example.test'))
    ).toBe(true)
    expect(result.limitations[0]).toContain('visual layout')
  })
  it('refuses credentials, query parameters, protocols and special ports without DNS or network use', async () => {
    const inspector = new WebsiteInspector({
      resolveHost: async () => {
        throw new Error('must not resolve')
      }
    })
    for (const value of [
      'file:///etc/passwd',
      'http://example.test',
      'https://name:secret@example.test',
      'https://example.test:8443',
      'https://example.test/?token=private'
    ])
      await expect(inspector.inspect(value)).rejects.toMatchObject({
        code: 'invalid_website'
      })
  })
  it('bounds compressed and uncompressed pages and rejects non-document responses', async () => {
    const make = (body: Buffer, headers: Record<string, string>) =>
      new WebsiteInspector({
        resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
        readPage: async () => ({ status: 200, body, headers })
      })
    await expect(
      make(Buffer.alloc(1_000_001), { 'content-type': 'text/html' }).inspect(
        'https://reference.example.test'
      )
    ).rejects.toMatchObject({ code: 'website_too_large' })
    await expect(
      make(gzipSync(Buffer.alloc(2_000_000)), {
        'content-type': 'text/html',
        'content-encoding': 'gzip'
      }).inspect('https://reference.example.test')
    ).rejects.toMatchObject({ code: 'website_too_large' })
    await expect(
      make(Buffer.from('binary'), {
        'content-type': 'application/octet-stream'
      }).inspect('https://reference.example.test')
    ).rejects.toMatchObject({ code: 'unsupported_website' })
  })
})
