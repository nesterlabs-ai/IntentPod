import { inflateRawSync } from 'node:zlib'
import { textFromDocxXml } from './file-types.js'

export interface DocxLimits { maxArchiveBytes?: number; maxXmlBytes?: number; maxEntries?: number }
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0) }
  return (crc ^ 0xffffffff) >>> 0
}

/** Read just the document XML; never extract archive paths onto the filesystem. */
export function textFromDocx(bytes: Uint8Array, limits: DocxLimits = {}): string {
  const data = Buffer.from(bytes)
  const maxXml = limits.maxXmlBytes ?? 8 * 1024 * 1024
  if (data.length > (limits.maxArchiveBytes ?? 16 * 1024 * 1024) || data.length < 22) throw new Error('docx_archive_size')
  let end = -1
  for (let offset = data.length - 22; offset >= Math.max(0, data.length - 65557); offset--) {
    if (data.readUInt32LE(offset) === 0x06054b50 && offset + 22 + data.readUInt16LE(offset + 20) === data.length) { end = offset; break }
  }
  if (end < 0 || data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6)) throw new Error('docx_invalid_archive')
  const count = data.readUInt16LE(end + 10), centralSize = data.readUInt32LE(end + 12), central = data.readUInt32LE(end + 16)
  if (count !== data.readUInt16LE(end + 8) || count > (limits.maxEntries ?? 2000) || central + centralSize !== end) throw new Error('docx_invalid_directory')
  let offset = central
  let document: Buffer | undefined
  const names = new Set<string>()
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || data.readUInt32LE(offset) !== 0x02014b50) throw new Error('docx_invalid_entry')
    const flags = data.readUInt16LE(offset + 8), method = data.readUInt16LE(offset + 10), crc = data.readUInt32LE(offset + 16)
    const compressed = data.readUInt32LE(offset + 20), size = data.readUInt32LE(offset + 24), length = data.readUInt16LE(offset + 28)
    const next = offset + 46 + length + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32)
    const local = data.readUInt32LE(offset + 42)
    if (next > end || flags & 1 || [compressed, size, local].includes(0xffffffff)) throw new Error('docx_unsupported_archive')
    const name = data.subarray(offset + 46, offset + 46 + length).toString('utf8')
    if (names.has(name) || name.includes('\\') || name.startsWith('/') || name.split('/').includes('..')) throw new Error('docx_unsafe_entry')
    names.add(name)
    if (name === 'word/document.xml') {
      if (size > maxXml || local + 30 > central || data.readUInt32LE(local) !== 0x04034b50 || data.readUInt16LE(local + 6) !== flags || data.readUInt16LE(local + 8) !== method) throw new Error('docx_invalid_document')
      const localNameLength = data.readUInt16LE(local + 26)
      const start = local + 30 + localNameLength + data.readUInt16LE(local + 28)
      if (start + compressed > central || data.subarray(local + 30, local + 30 + localNameLength).toString('utf8') !== name) throw new Error('docx_invalid_document')
      const payload = data.subarray(start, start + compressed)
      document = method === 0 ? payload : method === 8 ? inflateRawSync(payload, { maxOutputLength: maxXml }) : undefined
      if (!document || document.length !== size || crc32(document) !== crc) throw new Error('docx_document_integrity')
    }
    offset = next
  }
  if (offset !== end || !document) throw new Error('docx_missing_document')
  const xml = document.toString('utf8')
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('docx_external_entities')
  const text = textFromDocxXml(xml)
  if (!text.trim()) throw new Error('docx_empty_document')
  return text
}
