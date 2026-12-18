import { inflateRawSync } from 'node:zlib'
import { parseSkillDocument } from '@aipoch/skills/document'
import {
  isAppOwnedSkillRootFile,
  isSkillPackageIgnoredPath,
  SKILL_IMPORT_LIMITS as limits,
  type FetchedSkillFile
} from '@aipoch/skills/sources'
import { marketplacePath } from './source-package'

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const EOCD_MIN_SIZE = 22
const EOCD_MAX_SIZE = EOCD_MIN_SIZE + 0xffff

type EntryRange = { start: number; end: number }

type ParsedZipEntry = {
  path: string
  method: number
  mode: number
  compressedSize: number
  advertisedSize: number
  dataStart: number
  dataEnd: number
}

export function isSafeSkillRelativePath(path: string): boolean {
  return marketplacePath.safeParse(path).success
}

function isUnsafeArchivePath(path: string): boolean {
  if (!path || path.includes('\0') || path.includes('\\')) return true
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return true
  if (path.split('/').some((segment) => segment === '..' || segment === '.' || segment === ''))
    return true
  return false
}

function findEocd(bytes: Buffer): number {
  for (
    let offset = bytes.length - EOCD_MIN_SIZE;
    offset >= Math.max(0, bytes.length - EOCD_MAX_SIZE);
    offset -= 1
  ) {
    if (
      bytes.readUInt32LE(offset) === EOCD_SIGNATURE &&
      offset + EOCD_MIN_SIZE + bytes.readUInt16LE(offset + 20) === bytes.length
    ) {
      return offset
    }
  }
  return -1
}

function parseCentralDirectory(
  bytes: Buffer,
  options: { prefixFilter?: string } = {}
): ParsedZipEntry[] {
  if (bytes.length > limits.maxBundleBytes) {
    throw new Error('Archive exceeds maximum supported size.')
  }
  const eocd = findEocd(bytes)
  if (eocd < 0) throw new Error('Not a valid ZIP archive.')
  const count = bytes.readUInt16LE(eocd + 10)
  const centralStart = bytes.readUInt32LE(eocd + 16)
  const centralEnd = centralStart + bytes.readUInt32LE(eocd + 12)
  if (
    !count ||
    count > limits.maxBundleEntries ||
    centralEnd !== eocd ||
    bytes.readUInt16LE(eocd + 4) !== 0 ||
    bytes.readUInt16LE(eocd + 6) !== 0 ||
    bytes.readUInt16LE(eocd + 8) !== count
  ) {
    throw new Error('Invalid ZIP central directory.')
  }

  let cursor = centralStart
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const occupied: EntryRange[] = []
  const localOffsets = new Set<number>()
  const entries: ParsedZipEntry[] = []
  const prefixWithSlash = options.prefixFilter ? `${options.prefixFilter}/` : undefined

  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > centralEnd || bytes.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new Error('Invalid ZIP central directory entry.')
    }
    const flags = bytes.readUInt16LE(cursor + 8)
    const method = bytes.readUInt16LE(cursor + 10)
    const compressedSize = bytes.readUInt32LE(cursor + 20)
    const advertisedSize = bytes.readUInt32LE(cursor + 24)
    const nameLength = bytes.readUInt16LE(cursor + 28)
    const extraLength = bytes.readUInt16LE(cursor + 30)
    const commentLength = bytes.readUInt16LE(cursor + 32)
    const localOffset = bytes.readUInt32LE(cursor + 42)
    const diskNumber = bytes.readUInt16LE(cursor + 34)
    const creatorOs = bytes.readUInt16LE(cursor + 4) >>> 8
    const mode =
      creatorOs === 3 || creatorOs === 19 ? (bytes.readUInt32LE(cursor + 38) >>> 16) & 0o170000 : 0

    const next = cursor + 46 + nameLength + extraLength + commentLength
    if (next > centralEnd || diskNumber !== 0) {
      throw new Error('Invalid ZIP central directory entry.')
    }
    const rawName = bytes.subarray(cursor + 46, cursor + 46 + nameLength)
    cursor = next

    if (flags & 0x01) throw new Error('Encrypted ZIP archives are not supported.')

    if (localOffset + 30 > centralStart || bytes.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new Error('Malformed local ZIP header.')
    }
    const localNameLength = bytes.readUInt16LE(localOffset + 26)
    const localExtraLength = bytes.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > centralStart || localOffsets.has(localOffset)) {
      throw new Error('Invalid or overlapping ZIP entry data.')
    }
    localOffsets.add(localOffset)
    occupied.push({ start: localOffset, end: dataEnd })

    let path: string
    try {
      path = decoder.decode(rawName)
    } catch (decodeError) {
      if (prefixWithSlash && !Buffer.from(rawName).toString('utf8').startsWith(prefixWithSlash)) {
        continue
      }
      throw decodeError
    }

    const directory = path.endsWith('/')
    if (isUnsafeArchivePath(directory ? path.slice(0, -1) : path)) {
      throw new Error(`Unsafe ZIP entry path: ${path}`)
    }
    if (directory) continue
    if (path === '__MACOSX' || path.startsWith('__MACOSX/')) continue

    entries.push({
      path,
      method,
      mode,
      compressedSize,
      advertisedSize,
      dataStart,
      dataEnd
    })
  }

  if (cursor !== centralEnd) throw new Error('Invalid ZIP central directory length.')
  occupied.sort((left, right) => left.start - right.start)
  if (occupied.some((entry, index) => index > 0 && entry.start < occupied[index - 1].end)) {
    throw new Error('Overlapping ZIP entry data.')
  }
  return entries
}

function inflateEntry(bytes: Buffer, entry: ParsedZipEntry, remainingBudget: number): Buffer {
  const data = bytes.subarray(entry.dataStart, entry.dataEnd)
  if (entry.method === 0) {
    if (data.length > limits.maxFileBytes || data.length > remainingBudget) {
      throw new Error(`ZIP entry ${entry.path} exceeds size limits.`)
    }
    if (entry.advertisedSize !== data.length) {
      throw new Error(`ZIP entry ${entry.path} size mismatch.`)
    }
    return Buffer.from(data)
  }
  if (entry.method !== 8) {
    throw new Error(`Unsupported ZIP compression method for ${entry.path}.`)
  }
  const perFileLimit = Math.min(limits.maxFileBytes, remainingBudget)
  if (entry.advertisedSize > perFileLimit || perFileLimit <= 0) {
    throw new Error(`ZIP entry ${entry.path} exceeds size limits.`)
  }
  const inflated = inflateRawSync(data, { maxOutputLength: perFileLimit })
  if (inflated.length !== entry.advertisedSize) {
    throw new Error(`ZIP entry ${entry.path} size mismatch.`)
  }
  return inflated
}

export function listZipEntryPaths(zipBytes: Buffer): string[] {
  return parseCentralDirectory(zipBytes)
    .filter((entry) => entry.mode === 0 || entry.mode === 0o100000)
    .map((entry) => entry.path)
}

export function extractSkillFilesFromZip(
  zipBytes: Buffer,
  options: { prefix?: string } = {}
): FetchedSkillFile[] {
  let rootPrefix = options.prefix?.replace(/^\/+|\/+$/g, '')
  const entries = parseCentralDirectory(zipBytes, {
    prefixFilter: rootPrefix || undefined
  })

  if (rootPrefix === undefined) {
    const manifestCandidates = entries
      .filter((entry) => {
        const lower = entry.path.toLowerCase()
        return lower === 'skill.md' || lower.endsWith('/skill.md')
      })
      .map((entry) => {
        const lastSlash = entry.path.lastIndexOf('/')
        return lastSlash === -1 ? '' : entry.path.slice(0, lastSlash)
      })
      .filter((dir) => dir === '' || !dir.split('/').some((seg) => seg.startsWith('.')))

    if (manifestCandidates.length === 0) {
      throw new Error('ZIP archive does not contain a SKILL.md.')
    }

    const candidateSet = new Set(manifestCandidates)
    const topLevelRoots = [...candidateSet]
      .filter((dir) => {
        if (dir === '') return true
        if (candidateSet.has('')) return false
        const parts = dir.split('/')
        for (let length = 1; length < parts.length; length += 1) {
          if (candidateSet.has(parts.slice(0, length).join('/'))) return false
        }
        return true
      })
      .sort((left, right) => left.localeCompare(right))

    if (topLevelRoots.length > 1) {
      throw new Error('ZIP archive contains multiple skills.')
    }
    rootPrefix = topLevelRoots[0]
  }

  const normalizedPrefix = rootPrefix ? `${rootPrefix}/` : ''
  const selected = entries
    .map((entry) => {
      if (normalizedPrefix && !entry.path.startsWith(normalizedPrefix)) return undefined
      const relativePath = normalizedPrefix ? entry.path.slice(normalizedPrefix.length) : entry.path
      if (!relativePath) return undefined
      if (isAppOwnedSkillRootFile(relativePath) || isSkillPackageIgnoredPath(relativePath)) {
        return undefined
      }
      return { entry, relativePath }
    })
    .filter((item): item is { entry: ParsedZipEntry; relativePath: string } => Boolean(item))

  const files: FetchedSkillFile[] = []
  const seen = new Set<string>()
  let totalBytes = 0

  for (const { entry, relativePath } of selected) {
    if (entry.mode !== 0 && entry.mode !== 0o100000) {
      throw new Error(`Unsupported file type in skill archive: ${relativePath}`)
    }
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error(`Unsupported ZIP compression method for ${relativePath}.`)
    }
    if (relativePath.split('/').length - 1 > limits.maxDepth) {
      throw new Error(`ZIP entry ${relativePath} exceeds directory depth limit.`)
    }
    if (files.length >= limits.maxFiles) {
      throw new Error(`Skill archive has too many files (limit ${limits.maxFiles}).`)
    }
    const targetPath = relativePath.toLowerCase() === 'skill.md' ? 'SKILL.md' : relativePath
    if (!isSafeSkillRelativePath(targetPath)) {
      throw new Error(`Unsafe skill file path in archive: ${targetPath}`)
    }
    const normalized = targetPath.normalize('NFC').toLowerCase()
    if (seen.has(normalized)) {
      throw new Error(`Duplicate file path in skill archive: ${targetPath}`)
    }
    seen.add(normalized)

    const content = inflateEntry(zipBytes, entry, limits.maxTotalBytes - totalBytes)
    totalBytes += content.length
    if (totalBytes > limits.maxTotalBytes) {
      throw new Error('Skill archive exceeds total uncompressed size limit.')
    }
    files.push({ relativePath: targetPath, content })
  }

  for (const path of seen) {
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      if (seen.has(path.slice(0, end))) {
        throw new Error('Conflicting file and directory in skill archive.')
      }
    }
  }

  const skillMd = files.find((file) => file.relativePath === 'SKILL.md')
  if (!skillMd) {
    throw new Error('No SKILL.md found in skill package.')
  }
  parseSkillDocument(new TextDecoder('utf-8', { fatal: true }).decode(skillMd.content))

  return files.sort((left, right) =>
    Buffer.compare(Buffer.from(left.relativePath), Buffer.from(right.relativePath))
  )
}
