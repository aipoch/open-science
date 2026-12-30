import {
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  PACKAGE_MAX_ATTACHMENT_ENTRIES,
  isPackageIntroductionFilename
} from '../../../shared/package-attachment'
import { introductionAssetMime, validIntroductionPath } from '../../../shared/introduction-assets'

// The picker keeps the input and expanded files in memory until staging finishes.
export const INTRODUCTION_ZIP_MAX_BYTES = 128 * 1024 * 1024

type Entry = {
  path: string
  start: number
  compressed: number
  size: number
  method: number
  checksum: number
}

function requireValid(valid: boolean): asserts valid {
  if (!valid) throw new Error('Invalid introduction ZIP')
}

// Read the standard, single-disk ZIP directory before inflating anything. Never
// materialize archive names as filesystem paths or trust an inflater's name cleanup.
function directory(bytes: Uint8Array): Entry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = (at: number): number => view.getUint16(at, true)
  const u32 = (at: number): number => view.getUint32(at, true)
  let end = bytes.length - 22
  const min = Math.max(0, end - 65535)
  while (end >= min && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--
  requireValid(end >= min && u32(end + 4) === 0)
  const count = u16(end + 10)
  let offset = u32(end + 16)
  const limit = offset
  requireValid(
    count <= PACKAGE_MAX_ATTACHMENT_ENTRIES &&
      count === u16(end + 8) &&
      offset + u32(end + 12) === end
  )
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const entries: Entry[] = []
  const names = new Set<string>()
  let total = 0
  for (let i = 0; i < count; i++) {
    requireValid(offset + 46 <= end && u32(offset) === 0x02014b50)
    const flags = u16(offset + 8)
    const method = u16(offset + 10)
    const checksum = u32(offset + 16)
    const compressed = u32(offset + 20)
    const size = u32(offset + 24)
    const length = u16(offset + 28)
    const type = (u32(offset + 38) >>> 16) & 0o170000
    const local = u32(offset + 42)
    const next = offset + 46 + length + u16(offset + 30) + u16(offset + 32)
    requireValid(next <= end && length > 0 && length <= 1024 && u16(offset + 34) === 0)
    requireValid((flags & ~0x80e) === 0 && (method === 0 || method === 8))
    requireValid(
      local + 30 <= limit &&
        u32(local) === 0x04034b50 &&
        u16(local + 6) === flags &&
        u16(local + 8) === method &&
        u16(local + 26) === length
    )
    const start = local + 30 + length + u16(local + 28)
    requireValid(start + compressed <= limit && (method !== 0 || size === compressed))
    if (!(flags & 8))
      requireValid(
        u32(local + 14) === checksum && u32(local + 18) === compressed && u32(local + 22) === size
      )
    const name = bytes.subarray(offset + 46, offset + 46 + length)
    requireValid(name.every((byte, j) => byte === bytes[local + 30 + j]))
    const raw = decode.decode(name).normalize('NFC')
    const dir = raw.endsWith('/')
    requireValid((type === 0 || type === (dir ? 0o040000 : 0o100000)) && (!dir || !size))
    const path = dir ? raw.slice(0, -1) : raw
    const parts = path.split('/')
    requireValid(
      parts.every((part) => !!part && part !== '.' && part !== '..' && !/[\\:\p{Cc}]/u.test(part))
    )
    const key = path.toLowerCase()
    requireValid(!names.has(key))
    names.add(key)
    total += size
    requireValid(total <= INTRODUCTION_ZIP_MAX_BYTES)
    offset = next
    if (dir || parts[0] === '__MACOSX' || /^(?:\.DS_Store|Thumbs\.db)$/i.test(parts.at(-1)!))
      continue
    entries.push({ path, start, compressed, size, method, checksum })
  }
  requireValid(offset === end && entries.length > 0)
  const root = entries[0].path.split('/')[0]
  if (entries.every((entry) => entry.path.startsWith(root + '/'))) {
    requireValid(validIntroductionPath(root))
    for (const entry of entries) entry.path = entry.path.slice(root.length + 1)
  }
  return entries
}

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let j = 0; j < 8; j++) i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0)
  return i
})

async function unpack(zip: File, entry: Entry, signal: AbortSignal): Promise<File> {
  const { start, compressed, size, path } = entry
  const source = zip.slice(start, start + compressed).stream()
  const stream =
    entry.method === 8 ? source.pipeThrough(new DecompressionStream('deflate-raw')) : source
  let crc = -1
  let written = 0
  const data = new Uint8Array(size)
  await stream.pipeTo(
    new WritableStream({
      write(chunk: Uint8Array) {
        requireValid(written + chunk.length <= size)
        data.set(chunk, written)
        written += chunk.length
        for (let i = 0; i < chunk.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ chunk[i]) & 255]
      }
    }),
    { signal }
  )
  requireValid(written === size && ~crc >>> 0 === entry.checksum)
  if (isPackageIntroductionFilename(path)) {
    requireValid(new TextDecoder('utf-8', { fatal: true }).decode(data).trim().length > 0)
  }
  return new File([data], path.split('/').at(-1)!, { type: introductionAssetMime(path) ?? '' })
}

export async function readIntroductionZip(
  zip: File,
  signal: AbortSignal
): Promise<{ file: File; path: string }[]> {
  signal.throwIfAborted()
  requireValid(zip.size <= INTRODUCTION_ZIP_MAX_BYTES)
  const bytes = new Uint8Array(await zip.arrayBuffer())
  signal.throwIfAborted()
  const entries = directory(bytes)
  const files = []
  for (const entry of entries) {
    signal.throwIfAborted()
    if (entry.path.toLowerCase() === 'introduction.html')
      requireValid(entry.size <= PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
    files.push({ file: await unpack(zip, entry, signal), path: entry.path })
  }
  return files
}
