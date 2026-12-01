import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { request } from 'node:https'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { DeliveryError } from '@nester/delivery'

const MAX_BYTES = 1_000_000
const denied = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
] as const)
  denied.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20]
] as const)
  denied.addSubnet(address, prefix, 'ipv6')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
export function publicWebsiteAddress(address: string): boolean {
  const family = isIP(address)
  return family === 4
    ? !denied.check(address, 'ipv4')
    : family === 6 &&
        globalV6.check(address, 'ipv6') &&
        !denied.check(address, 'ipv6')
}
function websiteUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new DeliveryError(
      'invalid_website',
      'Use a public HTTPS website address.',
      400
    )
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port && url.port !== '443') ||
    url.search ||
    url.href.length > 2000 ||
    (!url.hostname.includes('.') && !isIP(url.hostname.replace(/^\[|\]$/g, '')))
  )
    throw new DeliveryError(
      'invalid_website',
      'Use a public HTTPS page without credentials, special ports or sign-in parameters.',
      400
    )
  url.hash = ''
  return url
}
interface PageResponse {
  status: number
  headers: Record<string, string | undefined>
  body: Buffer
}
interface Address {
  address: string
  family: number
}
export interface WebsitePage {
  url: string
  title: string
  headings: string[]
  text: string
  links: string[]
  revision: string
  capturedAt: string
}
export interface WebsiteInspection {
  requestedUrl: string
  pages: WebsitePage[]
  limitations: string[]
}
interface Options {
  resolveHost?: (host: string) => Promise<Address[]>
  readPage?: (url: URL, address: Address) => Promise<PageResponse>
  now?: () => number
}

async function resolveWithin(
  resolve: () => Promise<Address[]>
): Promise<Address[]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      resolve(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new DeliveryError(
                'website_unavailable',
                'Website address lookup timed out.',
                502
              )
            ),
          4000
        )
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// Connect to the checked IP itself. TLS still verifies the original hostname;
// redirects run through DNS/IP validation again and never inherit credentials.
async function readPage(url: URL, address: Address): Promise<PageResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: address.address,
        family: address.family,
        port: 443,
        servername: url.hostname.replace(/^\[|\]$/g, ''),
        path: url.pathname,
        agent: false,
        maxHeaderSize: 16384,
        headers: {
          host: url.host,
          accept: 'text/html,text/plain;q=0.8',
          'accept-encoding': 'identity',
          'user-agent': 'IntentPod reference inspector'
        },
        signal: AbortSignal.timeout(8000)
      },
      (response) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk) => {
          size += chunk.length
          if (size > MAX_BYTES) {
            response.destroy()
            reject(
              new DeliveryError(
                'website_too_large',
                'The reference page exceeds the inspection limit.',
                400
              )
            )
          } else chunks.push(chunk)
        })
        response.on('error', () =>
          reject(
            new DeliveryError(
              'website_unavailable',
              'The public reference could not be read.',
              502
            )
          )
        )
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: {
              location: response.headers.location,
              'content-type': response.headers['content-type'],
              'content-encoding': response.headers['content-encoding']
            },
            body: Buffer.concat(chunks)
          })
        )
      }
    )
    req.on('error', () =>
      reject(
        new DeliveryError(
          'website_unavailable',
          'The public reference could not be read. No private address was accessed.',
          502
        )
      )
    )
    req.end()
  })
}
const entities = (text: string) =>
  text.replace(
    /&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,
    (_whole, key: string) => {
      if (key[0] === '#') {
        const value =
          key[1].toLowerCase() === 'x'
            ? parseInt(key.slice(2), 16)
            : Number(key.slice(1))
        return value > 0 &&
          value <= 0x10ffff &&
          !(value >= 0xd800 && value <= 0xdfff)
          ? String.fromCodePoint(value)
          : ' '
      }
      return (
        (
          {
            amp: '&',
            lt: '<',
            gt: '>',
            quot: '"',
            apos: "'",
            nbsp: ' '
          } as Record<string, string>
        )[key.toLowerCase()] ?? ' '
      )
    }
  )
const plain = (html: string) =>
  entities(html.replace(/<[^>]*>/g, ' '))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
export function parseWebsitePage(
  url: URL,
  html: string,
  capturedAt: string
): WebsitePage {
  const cleaned = html
    .replace(/<!--[^]*?-->/g, ' ')
    .replace(
      /<(script|style|svg|noscript|template)\b[^>]*>[^]*?<\/\1\s*>/gi,
      ' '
    )
  const headings = [
    ...cleaned.matchAll(/<h[1-3]\b[^>]*>([^]*?)<\/h[1-3]\s*>/gi)
  ]
    .slice(0, 30)
    .map((match) => plain(match[1]).slice(0, 300))
    .filter(Boolean)
  const links: string[] = []
  for (const match of cleaned.matchAll(
    /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi
  )) {
    try {
      const link = websiteUrl(new URL(entities(match[1]), url).href)
      if (
        link.origin === url.origin &&
        !links.includes(link.href) &&
        !/[.](?:pdf|zip|png|jpe?g|webp|gif|svg|mp4|css|js)$/i.test(
          link.pathname
        )
      )
        links.push(link.href)
    } catch {}
    if (links.length === 20) break
  }
  return {
    url: url.href,
    title: plain(
      /<title\b[^>]*>([^]*?)<\/title\s*>/i.exec(cleaned)?.[1] ?? ''
    ).slice(0, 300),
    headings,
    text: plain(cleaned).slice(0, 12000),
    links,
    revision: createHash('sha256').update(html).digest('hex'),
    capturedAt
  }
}
export class WebsiteInspector {
  constructor(private options: Options = {}) {}
  async inspect(value: string): Promise<WebsiteInspection> {
    const initial = websiteUrl(value),
      pages: WebsitePage[] = [],
      limitations = [
        'Read-only HTML inspection; screenshots, visual layout and JavaScript-only content are not verified.'
      ],
      started = Date.now()
    const load = async (value: URL): Promise<WebsitePage> => {
      let current = value
      for (let redirect = 0; redirect <= 3; redirect++) {
        if (Date.now() - started > 24000)
          throw new DeliveryError(
            'website_unavailable',
            'Reference inspection timed out.',
            502
          )
        const host = current.hostname.replace(/^\[|\]$/g, ''),
          addresses = isIP(host)
            ? [{ address: host, family: isIP(host) }]
            : await resolveWithin(() =>
                (
                  this.options.resolveHost ??
                  ((name) => lookup(name, { all: true, verbatim: true }))
                )(host)
              )
        if (
          !addresses.length ||
          addresses.length > 16 ||
          addresses.some((item) => !publicWebsiteAddress(item.address))
        )
          throw new DeliveryError(
            'unsafe_website',
            'Only public internet websites can be inspected. Local, private and cloud metadata addresses are blocked.',
            400
          )
        const response = await (this.options.readPage ?? readPage)(
          current,
          addresses[0]
        )
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          if (!response.headers.location) break
          current = websiteUrl(new URL(response.headers.location, current).href)
          continue
        }
        if (response.status !== 200)
          throw new DeliveryError(
            'website_unavailable',
            'The website did not return a readable public page.',
            502
          )
        if (
          !/^(text\/html|text\/plain)(?:;|$)/i.test(
            response.headers['content-type'] ?? ''
          )
        )
          throw new DeliveryError(
            'unsupported_website',
            'Reference inspection supports HTML and plain text pages.',
            400
          )
        let body = response.body
        if (body.length > MAX_BYTES)
          throw new DeliveryError(
            'website_too_large',
            'The reference page exceeds the inspection limit.',
            400
          )
        const encoding = response.headers['content-encoding']?.toLowerCase()
        try {
          if (encoding === 'gzip')
            body = gunzipSync(body, { maxOutputLength: MAX_BYTES })
          else if (encoding === 'br')
            body = brotliDecompressSync(body, { maxOutputLength: MAX_BYTES })
          else if (encoding === 'deflate')
            body = inflateSync(body, { maxOutputLength: MAX_BYTES })
          else if (encoding && encoding !== 'identity')
            throw new Error('encoding')
        } catch {
          throw new DeliveryError(
            'website_too_large',
            'The reference cannot be decoded within the inspection limit.',
            400
          )
        }
        return parseWebsitePage(
          current,
          body.toString('utf8'),
          new Date(this.options.now?.() ?? Date.now()).toISOString()
        )
      }
      throw new DeliveryError(
        'website_redirect_limit',
        'The website redirected too many times.',
        400
      )
    }
    pages.push(await load(initial))
    for (const link of pages[0].links
      .filter((link) => link !== pages[0].url)
      .slice(0, 2)) {
      try {
        if (Date.now() - started < 16000) pages.push(await load(new URL(link)))
      } catch {
        limitations.push(
          'An additional linked page was unavailable or unsafe; its contents are not inferred.'
        )
      }
    }
    if (pages[0].text.length < 150)
      limitations.push(
        'The public HTML contains little text; supply screenshots or page copy for a more detailed brief.'
      )
    return { requestedUrl: initial.href, pages, limitations }
  }
}
