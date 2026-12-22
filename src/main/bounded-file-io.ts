import { createHash } from 'node:crypto'
import {
  constants,
  createReadStream,
  createWriteStream,
  type BigIntStats,
  type Stats
} from 'node:fs'
import { chmod, copyFile, lstat, open, rm, stat, type FileHandle } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import type { FileDurability } from '@aipoch/durable-files'
import { isFileIoPaced, paceFileIo, pacedFileTransform } from './file-io-pacing'

import { ResourceBudgetExceededError, assertWithinResourceBudget } from './resource-budget'

// Node 24 does not implement FICLONE_FORCE on Darwin. The native operation has the same
// exclusive-create contract; each caller already owns its fallback when cloning is unavailable.
export async function cloneFileExclusive(
  source: string,
  destination: string,
  flags: number
): Promise<void> {
  if (process.platform === 'darwin') {
    const { default: native } = await import('@aipoch/safe-file-publisher-native')
    return native.cloneRegularFile(source, destination)
  }
  return copyFile(source, destination, flags)
}

type FileDigest = {
  sizeBytes: number
  checksum: string
}

type FileObservation = {
  device: string
  inode: string
  sizeBytes: number
  modifiedAtMs: number
  changedAtMs: number
}

class FileObservationMismatchError extends Error {
  readonly name = 'FileObservationMismatchError'
}

type FilePage = {
  page: Buffer
  offset: number
  returnedBytes: number
  truncated: boolean
}

// Windows file identifiers can exceed the safe integer range; never round identity through Number.
const observeFile = (stats: BigIntStats): FileObservation => ({
  device: stats.dev.toString(),
  inode: stats.ino.toString(),
  sizeBytes: Number(stats.size),
  modifiedAtMs: Number(stats.mtimeNs) / 1_000_000,
  changedAtMs: Number(stats.ctimeNs) / 1_000_000
})

const sameFileObservation = (left: FileObservation, right: FileObservation): boolean =>
  left.device === right.device &&
  left.inode === right.inode &&
  left.sizeBytes === right.sizeBytes &&
  left.modifiedAtMs === right.modifiedAtMs &&
  left.changedAtMs === right.changedAtMs

// Coarse timestamps and Windows change times cannot reliably distinguish
// a same-size rewrite from an unchanged file.
export const canTrackFileDigest = (stats: BigIntStats): boolean =>
  process.platform !== 'win32' &&
  stats.isFile() &&
  stats.ino !== 0n &&
  stats.ctimeNs % 1_000_000n !== 0n

export const canReuseFileDigest = (before: BigIntStats, after: BigIntStats): boolean =>
  canTrackFileDigest(before) &&
  after.isFile() &&
  before.dev === after.dev &&
  before.ino === after.ino &&
  before.size === after.size &&
  before.mtimeNs === after.mtimeNs &&
  before.ctimeNs === after.ctimeNs

const assertFileObservation = (
  actual: FileObservation,
  expected: FileObservation,
  message: string
): void => {
  if (!sameFileObservation(actual, expected)) throw new Error(message)
}

const countingHashTransform = (
  maxBytes: number,
  onComplete: (digest: FileDigest) => void,
  onProgress?: (sizeBytes: number) => void,
  onChunk?: (chunk: Buffer) => void
): Transform => {
  const hash = createHash('sha256')
  let sizeBytes = 0

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      sizeBytes += chunk.byteLength
      try {
        assertWithinResourceBudget('file', sizeBytes, maxBytes)
        hash.update(chunk)
        onChunk?.(chunk)
        onProgress?.(sizeBytes)
        callback(null, chunk)
      } catch (error) {
        callback(error as Error)
      }
    },
    flush(callback) {
      onComplete({ sizeBytes, checksum: hash.digest('hex') })
      callback()
    }
  })
}

// Mode a fresh `createWriteStream(path, { flags: 'wx' })` target receives. `copyFile` copies the
// source mode instead (and on macOS `copyfile(COPYFILE_ALL)` its metadata), so normalize it back.
// Read the umask once: a no-argument `process.umask()` briefly resets it, which races other threads.
let cachedCreatedFileMode: number | undefined
const createdFileMode = (): number => (cachedCreatedFileMode ??= 0o666 & ~process.umask())

// libuv ignores COPYFILE_FICLONE on Windows and always performs a full CopyFileW copy, so the
// clone path there would only add a second read pass for hashing. Keep the single-pass stream.
const canCloneFiles = (): boolean => process.platform !== 'win32'

// Amortize async reads and writes for large copies. Paced transfers bound their
// burst by one chunk, so keep their original granularity.
const DEFAULT_CHUNK_BYTES = 64 * 1024
const LARGE_COPY_CHUNK_BYTES = 512 * 1024
const STAGED_READ_BYTES = 2 * 1024 * 1024
const HINTED_READ_MAX_BYTES = 16 * 1024 * 1024

// Size hints only select a buffer. Read to EOF and charge the actual bytes.
const copyChunkBytes = (size: number): number =>
  size >= LARGE_COPY_CHUNK_BYTES && !isFileIoPaced() ? LARGE_COPY_CHUNK_BYTES : DEFAULT_CHUNK_BYTES

/**
 * Clone-first copy shares extents on APFS/btrfs/XFS where supported and
 * falls back to an ordinary copy elsewhere. Only reuse a verified digest for
 * an unchanged source. Otherwise hash the staged target within the budget.
 */
const cloneFileWithinBudget = async (
  sourcePath: string,
  targetPath: string,
  maxBytes: number,
  source: Stats | BigIntStats,
  signal?: AbortSignal,
  onProgress?: (sizeBytes: number) => void,
  durability?: Pick<FileDurability, 'syncFile'>,
  expectedDigest?: FileDigest
): Promise<FileDigest | undefined> => {
  const sourceSizeBytes = Number(source.size)
  assertWithinResourceBudget('file', sourceSizeBytes, maxBytes)
  signal?.throwIfAborted()
  try {
    await cloneFileExclusive(
      sourcePath,
      targetPath,
      constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
    )
  } catch {
    signal?.throwIfAborted()
    // copyFile reports `path` = source for every failure, including target-side ones (EEXIST,
    // ENOTDIR, EACCES), and callers attribute errors by `error.path`. Replay through the stream
    // copy, which fails on the side that is actually broken (or succeeds where copyFile cannot).
    return undefined
  }
  try {
    const mode = createdFileMode()
    if (
      !onProgress &&
      !isFileIoPaced() &&
      expectedDigest &&
      typeof source.size === 'bigint' &&
      expectedDigest.sizeBytes === sourceSizeBytes &&
      canTrackFileDigest(source as BigIntStats)
    ) {
      const currentSource = await lstat(sourcePath, { bigint: true })
      const cloned = await lstat(targetPath, { bigint: true })
      signal?.throwIfAborted()
      if (
        canReuseFileDigest(source as BigIntStats, currentSource) &&
        cloned.isFile() &&
        Number(cloned.size) === expectedDigest.sizeBytes
      ) {
        if ((Number(cloned.mode) & 0o7777) !== mode) await chmod(targetPath, mode)
        await durability?.syncFile(targetPath)
        return expectedDigest
      }
      await rm(targetPath, { force: true })
      return undefined
    }
    await chmod(targetPath, mode)
    const file = await open(targetPath, durability ? 'r+' : 'r')
    try {
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(DEFAULT_CHUNK_BYTES)
      let sizeBytes = 0
      while (true) {
        signal?.throwIfAborted()
        const { bytesRead } = await file.read(buffer)
        signal?.throwIfAborted()
        if (!bytesRead) break
        // Charge both the read and write, as for the streaming fallback.
        await paceFileIo(bytesRead * 2, signal)
        sizeBytes += bytesRead
        assertWithinResourceBudget('file', sizeBytes, maxBytes)
        hash.update(buffer.subarray(0, bytesRead))
        onProgress?.(sizeBytes)
      }
      if (durability) await durability.syncFile(targetPath, file)
      return { sizeBytes, checksum: hash.digest('hex') }
    } finally {
      await file.close()
    }
  } catch (error) {
    await rm(targetPath, { force: true }).catch(() => undefined)
    throw error
  }
}

const copyFileWithinBudget = async (
  sourcePath: string,
  targetPath: string,
  maxBytes: number,
  signal?: AbortSignal,
  onProgress?: (sizeBytes: number) => void,
  onChunk?: (chunk: Buffer) => void,
  // Only supply the source stat from immediately before this call, with no intervening I/O.
  sourceStat?: Stats | BigIntStats,
  durability?: Pick<FileDurability, 'syncFile'>,
  expectedDigest?: FileDigest
): Promise<FileDigest> => {
  let sourceSizeBytes = Number(sourceStat?.size ?? 0)
  // `onChunk` observes source bytes as they stream, which a clone cannot provide.
  if (canCloneFiles() && !onChunk) {
    signal?.throwIfAborted()
    const source = sourceStat ?? (await stat(sourcePath))
    if (source.isFile()) {
      sourceSizeBytes = Number(source.size)
      const cloned = await cloneFileWithinBudget(
        sourcePath,
        targetPath,
        maxBytes,
        source,
        signal,
        onProgress,
        durability,
        expectedDigest
      )
      if (cloned) return cloned
    }
  }

  const highWaterMark =
    onProgress || onChunk ? DEFAULT_CHUNK_BYTES : copyChunkBytes(sourceSizeBytes)
  let digest: FileDigest | undefined
  let targetOpened = false
  const target = createWriteStream(targetPath, { flags: 'wx' })
  target.once('open', () => {
    targetOpened = true
  })
  try {
    await pipeline(
      createReadStream(sourcePath, { highWaterMark }),
      pacedFileTransform(signal, 2),
      countingHashTransform(
        maxBytes,
        (value) => {
          digest = value
        },
        onProgress,
        onChunk
      ),
      target,
      { signal }
    )
    await durability?.syncFile(targetPath)
  } catch (error) {
    if (targetOpened) await rm(targetPath, { force: true }).catch(() => undefined)
    throw error
  }
  if (!digest) throw new Error('Artifact file copy completed without a digest.')
  return digest
}

// A numeric hint only sizes buffers. The checked form requires the caller to
// revalidate the same handle's size, mtime and copied byte count before publication.
type OpenFileSize = number | { recheckedSizeBytes: number }

const copyOpenFileWithinBudget = async (
  sourceHandle: Pick<FileHandle, 'read'>,
  targetPath: string,
  maxBytes: number,
  signal?: AbortSignal,
  onChunk?: (chunk: Buffer) => void,
  sourceSize: OpenFileSize = 0
): Promise<FileDigest> => {
  let digest: FileDigest | undefined
  let targetOpened = false
  const target = createWriteStream(targetPath, { flags: 'wx' })
  target.once('open', () => {
    targetOpened = true
  })
  try {
    await pipeline(
      Readable.from(readOpenFileChunks(sourceHandle, signal, sourceSize)),
      countingHashTransform(
        maxBytes,
        (value) => {
          digest = value
        },
        undefined,
        onChunk
      ),
      target,
      { signal }
    )
  } catch (error) {
    if (targetOpened) await rm(targetPath, { force: true }).catch(() => undefined)
    throw error
  }
  if (!digest) throw new Error('Artifact file copy completed without a digest.')
  return digest
}

const readOpenFileChunks = async function* (
  sourceHandle: Pick<FileHandle, 'read'>,
  signal?: AbortSignal,
  sourceSize: OpenFileSize = 0
): AsyncGenerator<Buffer> {
  const sourceSizeBytes =
    typeof sourceSize === 'number' ? sourceSize : sourceSize.recheckedSizeBytes
  const paced = isFileIoPaced()
  // A hint only sizes buffers; a stale hint still has to reach EOF before the copy ends.
  const hinted =
    typeof sourceSize !== 'number' && !paced && sourceSizeBytes > 0 ? sourceSizeBytes : 0
  const chunkBytes = hinted
    ? Math.min(hinted, HINTED_READ_MAX_BYTES)
    : copyChunkBytes(sourceSizeBytes)
  const single = hinted > 0 && hinted <= HINTED_READ_MAX_BYTES
  let position = 0
  while (true) {
    signal?.throwIfAborted()
    const length = single && position === 0 ? hinted + 1 : chunkBytes
    const chunk = Buffer.allocUnsafe(length)
    const { bytesRead } = await sourceHandle.read(chunk, 0, length, position)
    await paceFileIo(bytesRead, signal)
    signal?.throwIfAborted()
    if (bytesRead === 0) return
    position += bytesRead
    yield chunk.subarray(0, bytesRead)
    if (hinted && position === hinted && bytesRead < length) return
    if (position === hinted) {
      // Confirm EOF without another full chunk.
      const probe = Buffer.allocUnsafe(1)
      const next = await sourceHandle.read(probe, 0, 1, position)
      if (next.bytesRead) {
        position += next.bytesRead
        yield probe.subarray(0, next.bytesRead)
      }
      return
    }
  }
}

const inlineChunks = function* (
  content: string | Buffer,
  encoding: 'utf8' | 'base64'
): Generator<Buffer> {
  if (typeof content !== 'string') {
    for (let offset = 0; offset < content.length; offset += 64 * 1024)
      yield content.subarray(offset, offset + 64 * 1024)
    return
  }
  if (encoding === 'utf8') {
    const chunkCharacters = 16 * 1024
    for (let offset = 0; offset < content.length;) {
      let end = Math.min(offset + chunkCharacters, content.length)
      if (end < content.length && end > offset && /[\uD800-\uDBFF]/u.test(content[end - 1]!)) {
        end += 1
      }
      yield Buffer.from(content.slice(offset, end), 'utf8')
      offset = end
    }
    return
  }

  let carry = ''
  for (let offset = 0; offset < content.length; offset += DEFAULT_CHUNK_BYTES) {
    const normalized =
      carry + content.slice(offset, offset + DEFAULT_CHUNK_BYTES).replace(/\s/gu, '')
    const completeLength = normalized.length - (normalized.length % 4)
    if (completeLength > 0) {
      yield Buffer.from(normalized.slice(0, completeLength), 'base64')
    }
    carry = normalized.slice(completeLength)
  }
  if (carry) yield Buffer.from(carry, 'base64')
}

const countInlineBytes = (chunks: Iterable<Buffer>, onChunk?: (chunk: Buffer) => void): number => {
  let sizeBytes = 0
  for (const chunk of chunks) {
    sizeBytes += chunk.byteLength
    onChunk?.(chunk)
  }
  return sizeBytes
}

const digestInlineContent = (
  content: string | Buffer,
  encoding: 'utf8' | 'base64',
  onChunk?: (chunk: Buffer) => void
): FileDigest => {
  const hash = createHash('sha256')
  const sizeBytes = countInlineBytes(inlineChunks(content, encoding), (chunk) => {
    hash.update(chunk)
    onChunk?.(chunk)
  })
  return { sizeBytes, checksum: hash.digest('hex') }
}

const inlineDecodedSize = (
  content: string | Buffer,
  encoding: 'utf8' | 'base64',
  onChunk?: (chunk: Buffer) => void
): number => {
  if (!onChunk) {
    if (typeof content !== 'string') return content.length
    if (encoding === 'utf8' && content.isWellFormed()) return Buffer.byteLength(content)
    if (
      encoding === 'base64' &&
      content.length % 4 === 0 &&
      /^[A-Za-z0-9+/]*={0,2}$/u.test(content)
    )
      return Buffer.byteLength(content, 'base64')
  }
  return countInlineBytes(inlineChunks(content, encoding), onChunk)
}

const writeInlineWithinBudget = async (
  targetPath: string,
  content: string | Buffer,
  encoding: 'utf8' | 'base64',
  maxBytes: number,
  signal?: AbortSignal,
  onChunk?: (chunk: Buffer) => void
): Promise<FileDigest> => {
  const declaredBytes = inlineDecodedSize(content, encoding)
  assertWithinResourceBudget('file', declaredBytes, maxBytes)

  // Batch decoded chunks into a few large writes without extra copies.
  const batchLimit = STAGED_READ_BYTES + 256 * 1024
  const batches = Math.max(1, Math.ceil(declaredBytes / (batchLimit + DEFAULT_CHUNK_BYTES)))
  const batchBytes = Math.max(1, Math.min(batchLimit, Math.ceil(declaredBytes / batches)))
  const hash = createHash('sha256')
  let sizeBytes = 0
  const target = await open(targetPath, 'wx')
  try {
    const pending = Buffer.allocUnsafe(Math.min(declaredBytes, batchBytes))
    let filled = 0
    const flush = async (): Promise<void> => {
      let written = 0
      while (written < filled) {
        signal?.throwIfAborted()
        const result = await target.write(pending, written, filled - written)
        if (!result.bytesWritten) throw new Error('Artifact inline write made no progress.')
        written += result.bytesWritten
      }
      filled = 0
    }
    for (const chunk of inlineChunks(content, encoding)) {
      signal?.throwIfAborted()
      sizeBytes += chunk.byteLength
      assertWithinResourceBudget('file', sizeBytes, maxBytes)
      hash.update(chunk)
      onChunk?.(chunk)
      let offset = 0
      while (offset < chunk.length) {
        const take = Math.min(pending.length - filled, chunk.length - offset)
        chunk.copy(pending, filled, offset, offset + take)
        filled += take
        offset += take
        if (filled === pending.length) await flush()
      }
    }
    if (filled) await flush()
  } catch (error) {
    await target.close().catch(() => undefined)
    await rm(targetPath, { force: true }).catch(() => undefined)
    throw error
  }
  await target.close()
  return { sizeBytes, checksum: hash.digest('hex') }
}

const digestFileWithinBudget = async (
  path: string,
  maxBytes: number,
  signal?: AbortSignal,
  sourceSizeBytes = 0
): Promise<FileDigest> => {
  const hash = createHash('sha256')
  let sizeBytes = 0
  for await (const chunk of createReadStream(path, {
    signal,
    highWaterMark: copyChunkBytes(sourceSizeBytes)
  })) {
    await paceFileIo(chunk.byteLength, signal)
    sizeBytes += chunk.byteLength
    assertWithinResourceBudget('file', sizeBytes, maxBytes)
    hash.update(chunk)
  }
  return { sizeBytes, checksum: hash.digest('hex') }
}

const readFilePageAndDigest = async (
  path: string,
  offset: number,
  maxReturnedBytes: number,
  signal?: AbortSignal
): Promise<
  FileDigest & {
    page: Buffer
    sample: Buffer
    observation: FileObservation
    offset: number
    returnedBytes: number
    truncated: boolean
  }
> => {
  const hash = createHash('sha256')
  const chunks: Buffer[] = []
  const sampleChunks: Buffer[] = []
  let sizeBytes = 0
  let returnedBytes = 0
  let sampleBytes = 0

  const sourceHandle = await open(path, 'r')
  try {
    const observation = observeFile(await sourceHandle.stat({ bigint: true }))
    for await (const chunk of readOpenFileChunks(sourceHandle, signal)) {
      const chunkStart = sizeBytes
      sizeBytes += chunk.byteLength
      hash.update(chunk)
      if (sampleBytes < 512) {
        const sample = chunk.subarray(0, Math.min(chunk.byteLength, 512 - sampleBytes))
        sampleChunks.push(sample)
        sampleBytes += sample.byteLength
      }
      const chunkEnd = sizeBytes
      const pageEnd = offset + maxReturnedBytes
      if (chunkEnd > offset && chunkStart < pageEnd) {
        const retained = chunk.subarray(
          Math.max(0, offset - chunkStart),
          Math.min(chunk.byteLength, pageEnd - chunkStart)
        )
        chunks.push(retained)
        returnedBytes += retained.byteLength
      }
    }

    const completedObservation = observeFile(await sourceHandle.stat({ bigint: true }))
    assertFileObservation(
      completedObservation,
      observation,
      'Artifact file changed while being verified.'
    )
    if (sizeBytes !== completedObservation.sizeBytes) {
      throw new Error('Artifact file size changed while being verified.')
    }

    return {
      page: Buffer.concat(chunks, returnedBytes),
      sample: Buffer.concat(sampleChunks, sampleBytes),
      sizeBytes,
      observation: completedObservation,
      offset,
      returnedBytes,
      truncated: offset + returnedBytes < sizeBytes,
      checksum: hash.digest('hex')
    }
  } finally {
    await sourceHandle.close()
  }
}

const readVerifiedFilePage = async (
  path: string,
  offset: number,
  maxReturnedBytes: number,
  observation: FileObservation,
  signal?: AbortSignal
): Promise<FilePage> => {
  const sourceHandle = await open(path, 'r')
  try {
    assertFileObservation(
      observeFile(await sourceHandle.stat({ bigint: true })),
      observation,
      'Artifact file changed since verification.'
    )
    const returnedLimit = Math.min(maxReturnedBytes, Math.max(0, observation.sizeBytes - offset))
    const page = Buffer.allocUnsafe(returnedLimit)
    let returnedBytes = 0
    while (returnedBytes < returnedLimit) {
      signal?.throwIfAborted()
      const read = await sourceHandle.read(
        page,
        returnedBytes,
        returnedLimit - returnedBytes,
        offset + returnedBytes
      )
      signal?.throwIfAborted()
      if (read.bytesRead === 0) break
      returnedBytes += read.bytesRead
    }
    assertFileObservation(
      observeFile(await sourceHandle.stat({ bigint: true })),
      observation,
      'Artifact file changed while reading a verified page.'
    )
    if (returnedBytes !== returnedLimit) {
      throw new Error('Artifact file ended before the verified page was read.')
    }
    return {
      page: page.subarray(0, returnedBytes),
      offset,
      returnedBytes,
      truncated: offset + returnedBytes < observation.sizeBytes
    }
  } finally {
    await sourceHandle.close()
  }
}

const assertDiskReserve = (
  availableBytes: number,
  writeBytes: number,
  reserveBytes: number
): void => {
  const requiredBytes = writeBytes + reserveBytes
  if (availableBytes < requiredBytes) {
    throw new ResourceBudgetExceededError('disk-reserve', requiredBytes, availableBytes)
  }
}

export {
  assertDiskReserve,
  copyFileWithinBudget,
  copyOpenFileWithinBudget,
  createdFileMode,
  digestFileWithinBudget,
  digestInlineContent,
  FileObservationMismatchError,
  inlineDecodedSize,
  observeFile,
  sameFileObservation,
  readFilePageAndDigest,
  readVerifiedFilePage,
  writeInlineWithinBudget
}
export type { FileDigest, FileObservation, FilePage }
