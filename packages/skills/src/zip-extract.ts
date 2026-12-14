import { inflateRawSync } from 'node:zlib'

import { isSkillPackageIgnoredPath, SKILL_IMPORT_LIMITS } from './import-limits'

// A dependency-free ZIP reader: parses the central directory + each local file header and inflates the
// entries with node:zlib. Supports the two methods a skill bundle ever uses — STORE (0) and DEFLATE
// (8); directory entries, other methods, and unsafe paths are skipped rather than throwing.
// Resource caps (SKILL_IMPORT_LIMITS) bound the file count and per-file/total decompressed size so a
// zip bomb can't exhaust memory during import.

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const EOCD_MIN_SIZE = 22
const EOCD_MAX_SIZE = EOCD_MIN_SIZE + 0xffff
type EntryRange = { start: number; end: number }

function hasOverlappingEntryRanges(ranges: EntryRange[]): boolean {
  ranges.sort((left, right) => left.start - right.start)
  return ranges.some((entry, index) => index > 0 && entry.start < ranges[index - 1].end)
}

function assertDisjointEntryRanges(ranges: EntryRange[]): void {
  if (hasOverlappingEntryRanges(ranges)) {
    throw new InvalidSkillZipError('Overlapping ZIP entry data.')
  }
}

// An extracted file: its posix-style path within the archive plus its decompressed bytes.
export type ExtractedZipFile = { path: string; content: Buffer }

// One entry the lenient extractor declined to unpack, with a plain-English reason (for surfacing to
// the user as a skipped item rather than failing the whole import).
export type SkippedZipEntry = { path: string; reason: string }

// The lenient extractor's outcome: the entries it did unpack, plus the ones it skipped and why.
export type LenientExtractOutcome = { files: ExtractedZipFile[]; skipped: SkippedZipEntry[] }

// Caps the lenient extractor enforces per call. Split out so the OUTER bundle walk can allow larger
// single entries (nested skill archives) than the per-file cap used for a single skill's own files.
export type LenientExtractLimits = {
  maxFiles: number
  maxFileBytes: number
  maxTotalBytes: number
  maxDepth: number
}

// Rounds a byte count to whole MB for a user-facing size-limit reason.
const mb = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MB`

// Rejects paths that would escape the extraction root (zip-slip) or aren't real bundle files.
export const isUnsafeSkillArchivePath = (path: string): boolean => {
  if (!path || path.includes('\0')) return true
  // ZIP entry names are required to use forward slashes. A backslash is never legitimate and is a
  // known zip-slip vector on Windows (where `\` is a real separator), so reject the raw name rather
  // than normalizing it — normalizing would also silently collapse `a\b` and `a/b` onto one target.
  if (path.includes('\\')) return true
  // Absolute paths (posix or a Windows drive letter) must never be trusted.
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return true
  // Any `..` segment could climb out of the target directory.
  if (path.split('/').some((segment) => segment === '..' || segment === '.' || segment === ''))
    return true
  // macOS archive metadata and root-level dotfiles aren't part of a skill bundle.
  if (path.startsWith('__MACOSX/')) return true
  if (path.startsWith('.')) return true
  return false
}

// Scans backwards for the End Of Central Directory record; its trailing comment is variable-length so
// it can't be read from a fixed offset. Returns its start offset, or -1 when absent.
const findEocd = (buffer: Buffer): number => {
  for (
    let offset = buffer.length - EOCD_MIN_SIZE;
    offset >= Math.max(0, buffer.length - EOCD_MAX_SIZE);
    offset -= 1
  ) {
    if (
      buffer.readUInt32LE(offset) === EOCD_SIGNATURE &&
      offset + EOCD_MIN_SIZE + buffer.readUInt16LE(offset + 20) === buffer.length
    )
      return offset
  }
  return -1
}

// Extracts every supported file from a ZIP buffer. Directory entries, unsupported compression methods,
// and unsafe paths are skipped; a buffer with no central directory throws.
const extractZip = (
  buffer: Buffer,
  budget = { remaining: SKILL_IMPORT_LIMITS.maxTotalBytes }
): ExtractedZipFile[] => {
  const eocd = findEocd(buffer)
  if (eocd < 0) throw new Error('Not a valid ZIP archive.')

  const entryCount = buffer.readUInt16LE(eocd + 10)
  const centralStart = buffer.readUInt32LE(eocd + 16)
  const centralEnd = centralStart + buffer.readUInt32LE(eocd + 12)
  if (
    centralEnd !== eocd ||
    buffer.readUInt16LE(eocd + 4) ||
    buffer.readUInt16LE(eocd + 6) ||
    buffer.readUInt16LE(eocd + 8) !== entryCount
  )
    throw new InvalidSkillZipError('Invalid ZIP central directory.')
  let pointer = centralStart
  const occupied: EntryRange[] = []
  const localOffsets = new Set<number>()
  const files: ExtractedZipFile[] = []
  let totalBytes = 0

  for (let index = 0; index < entryCount; index += 1) {
    if (pointer + 46 > centralEnd || buffer.readUInt32LE(pointer) !== CENTRAL_SIGNATURE)
      throw new InvalidSkillZipError('Invalid ZIP central directory entry.')

    const method = buffer.readUInt16LE(pointer + 10)
    const compressedSize = buffer.readUInt32LE(pointer + 20)
    const advertisedSize = buffer.readUInt32LE(pointer + 24)
    const nameLength = buffer.readUInt16LE(pointer + 28)
    const extraLength = buffer.readUInt16LE(pointer + 30)
    const commentLength = buffer.readUInt16LE(pointer + 32)
    const localOffset = buffer.readUInt32LE(pointer + 42)
    const name = buffer.toString('utf8', pointer + 46, pointer + 46 + nameLength)

    // Advance to the next central-directory record before any skip.
    pointer += 46 + nameLength + extraLength + commentLength
    if (pointer > centralEnd) throw new InvalidSkillZipError('Invalid ZIP central directory entry.')

    if (name.endsWith('/')) continue
    if (isUnsafeSkillArchivePath(name) || isSkillPackageIgnoredPath(name)) continue
    if (method !== 0 && method !== 8) continue

    // Bound directory nesting the same way the GitHub walk does. Depth counts directory levels, not
    // the file itself, so `a/b/.../file` with N leading directories matches GitHub's "N deep".
    if (name.split('/').length - 1 > SKILL_IMPORT_LIMITS.maxDepth) {
      throw new Error(
        `ZIP entry ${name} is nested deeper than ${SKILL_IMPORT_LIMITS.maxDepth} levels.`
      )
    }

    if (files.length >= SKILL_IMPORT_LIMITS.maxFiles) {
      throw new Error(`ZIP bundle has too many files (limit ${SKILL_IMPORT_LIMITS.maxFiles}).`)
    }

    // Read the local header to find where the data actually starts: its filename/extra-field lengths
    // can differ from the central directory's, so the offset must be recomputed from it.
    if (localOffset + 30 > centralStart || buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE)
      throw new InvalidSkillZipError('Malformed local ZIP header.')
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > centralStart || localOffsets.has(localOffset))
      throw new InvalidSkillZipError('Invalid or overlapping ZIP entry data.')
    localOffsets.add(localOffset)
    occupied.push({ start: localOffset, end: dataEnd })
    const data = buffer.subarray(dataStart, dataEnd)

    // A STORE entry is verbatim, so its size is known up front; a DEFLATE entry is bounded by
    // maxOutputLength, which makes inflateRawSync throw rather than expand a bomb into memory.
    if (method === 0 && data.length > SKILL_IMPORT_LIMITS.maxFileBytes) {
      throw new Error(
        `ZIP entry ${name} exceeds the ${SKILL_IMPORT_LIMITS.maxFileBytes}-byte limit.`
      )
    }
    const remaining = Math.min(budget.remaining, SKILL_IMPORT_LIMITS.maxTotalBytes - totalBytes)
    if (
      Math.max(advertisedSize, method === 0 ? data.length : 0) > remaining ||
      (method === 8 && remaining === 0)
    )
      throw new Error(
        `ZIP bundle exceeds the ${SKILL_IMPORT_LIMITS.maxTotalBytes}-byte decompressed limit.`
      )
    const content =
      method === 0
        ? Buffer.from(data)
        : inflateRawSync(data, {
            maxOutputLength: Math.min(SKILL_IMPORT_LIMITS.maxFileBytes, remaining)
          })

    totalBytes += content.length
    budget.remaining -= content.length
    if (totalBytes > SKILL_IMPORT_LIMITS.maxTotalBytes) {
      throw new Error(
        `ZIP bundle exceeds the ${SKILL_IMPORT_LIMITS.maxTotalBytes}-byte decompressed limit.`
      )
    }
    files.push({ path: name, content })
  }

  if (pointer !== centralEnd)
    throw new InvalidSkillZipError('Invalid ZIP central directory length.')
  assertDisjointEntryRanges(occupied)
  return files
}

class InvalidSkillZipError extends Error {}

// Lenient sibling of extractZip: instead of throwing when a single entry violates a cap, it SKIPS that
// entry (recording a plain-English reason) and keeps going, so one oversized/unsupported/too-deep
// entry can't sink an otherwise-importable bundle. Only a structurally invalid archive (no central
// directory) still throws. Used for the OUTER walk of a multi-skill bundle, where each entry is
// either a nested skill archive or a loose skill file and failures should be reported, not fatal.
const extractZipLenient = (buffer: Buffer, limits: LenientExtractLimits): LenientExtractOutcome => {
  const eocd = findEocd(buffer)
  if (eocd < 0) throw new InvalidSkillZipError('Not a valid ZIP archive.')

  const entryCount = buffer.readUInt16LE(eocd + 10)
  const centralStart = buffer.readUInt32LE(eocd + 16)
  const centralEnd = centralStart + buffer.readUInt32LE(eocd + 12)
  if (
    centralEnd !== eocd ||
    buffer.readUInt16LE(eocd + 4) ||
    buffer.readUInt16LE(eocd + 6) ||
    buffer.readUInt16LE(eocd + 8) !== entryCount
  )
    throw new InvalidSkillZipError('Invalid ZIP central directory.')
  let pointer = centralStart
  const occupied: EntryRange[] = []
  const localOffsets = new Set<number>()
  const files: ExtractedZipFile[] = []
  const skipped: SkippedZipEntry[] = []
  let totalBytes = 0

  for (let index = 0; index < entryCount; index += 1) {
    if (pointer + 46 > centralEnd || buffer.readUInt32LE(pointer) !== CENTRAL_SIGNATURE)
      throw new InvalidSkillZipError('Invalid ZIP central directory entry.')

    const method = buffer.readUInt16LE(pointer + 10)
    const compressedSize = buffer.readUInt32LE(pointer + 20)
    const advertisedSize = buffer.readUInt32LE(pointer + 24)
    const nameLength = buffer.readUInt16LE(pointer + 28)
    const extraLength = buffer.readUInt16LE(pointer + 30)
    const commentLength = buffer.readUInt16LE(pointer + 32)
    const localOffset = buffer.readUInt32LE(pointer + 42)
    const name = buffer.toString('utf8', pointer + 46, pointer + 46 + nameLength)

    // Advance to the next central-directory record before any skip.
    pointer += 46 + nameLength + extraLength + commentLength
    if (pointer > centralEnd) throw new InvalidSkillZipError('Invalid ZIP central directory entry.')

    // Directory records and archive metadata carry no importable content — drop them silently.
    if (name.endsWith('/')) continue
    if (isUnsafeSkillArchivePath(name)) {
      // Metadata entries were never part of a skill. Real unsafe paths, though, must be recorded so a
      // loose skill root that owned one is rejected instead of imported silently incomplete.
      if (!name.startsWith('__MACOSX/') && !name.startsWith('.')) {
        skipped.push({ path: name, reason: 'unsafe path' })
      }
      continue
    }
    if (isSkillPackageIgnoredPath(name)) continue
    if (method !== 0 && method !== 8) {
      skipped.push({ path: name, reason: 'unsupported compression method' })
      continue
    }
    if (name.split('/').length - 1 > limits.maxDepth) {
      skipped.push({ path: name, reason: `nested deeper than ${limits.maxDepth} levels` })
      continue
    }
    if (files.length >= limits.maxFiles) {
      skipped.push({ path: name, reason: `bundle has too many entries (limit ${limits.maxFiles})` })
      continue
    }

    // Read the local header to find where the data starts. A malformed/out-of-range offset must be
    // RECORDED as skipped, never left to throw a RangeError (which would abort the whole bundle) and
    // never silently dropped (which would let a loose skill root import missing this file).
    if (localOffset + 30 > centralStart || buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      skipped.push({ path: name, reason: 'malformed local header' })
      continue
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    if (dataStart + compressedSize > centralStart) {
      skipped.push({ path: name, reason: 'entry data extends past end of archive' })
      continue
    }
    const dataEnd = dataStart + compressedSize
    if (localOffsets.has(localOffset))
      throw new InvalidSkillZipError('Invalid or overlapping ZIP entry data.')
    localOffsets.add(localOffset)
    occupied.push({ start: localOffset, end: dataEnd })
    const data = buffer.subarray(dataStart, dataEnd)

    // For a STORE entry the decompressed size is known up front, so an oversized one is skipped
    // WITHOUT copying its bytes into memory (the common case for a nested, already-compressed .zip).
    if (method === 0 && data.length > limits.maxFileBytes) {
      skipped.push({ path: name, reason: `too large (limit ${mb(limits.maxFileBytes)})` })
      continue
    }
    const remaining = limits.maxTotalBytes - totalBytes
    if (
      Math.max(advertisedSize, method === 0 ? data.length : 0) > remaining ||
      (method === 8 && remaining === 0)
    ) {
      skipped.push({ path: name, reason: `bundle exceeds the ${mb(limits.maxTotalBytes)} limit` })
      continue
    }
    let content: Buffer
    try {
      content =
        method === 0
          ? Buffer.from(data)
          : inflateRawSync(data, { maxOutputLength: Math.min(limits.maxFileBytes, remaining) })
    } catch (error) {
      const exceedsLimit =
        error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE'
      skipped.push({
        path: name,
        reason: exceedsLimit
          ? `too large (limit ${mb(limits.maxFileBytes)})`
          : 'invalid DEFLATE data'
      })
      continue
    }

    if (totalBytes + content.length > limits.maxTotalBytes) {
      skipped.push({ path: name, reason: `bundle exceeds the ${mb(limits.maxTotalBytes)} limit` })
      continue
    }
    totalBytes += content.length
    files.push({ path: name, content })
  }

  if (pointer !== centralEnd)
    throw new InvalidSkillZipError('Invalid ZIP central directory length.')
  assertDisjointEntryRanges(occupied)
  return { files, skipped }
}

export {
  EOCD_MAX_SIZE,
  extractZip,
  extractZipLenient,
  findEocd,
  hasOverlappingEntryRanges,
  InvalidSkillZipError
}
