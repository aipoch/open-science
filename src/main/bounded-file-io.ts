import { createHash } from 'node:crypto'
import { constants, createReadStream, createWriteStream, type BigIntStats } from 'node:fs'
import { chmod, copyFile, lstat, open, rm, stat, type FileHandle } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { paceFileIo, pacedFileTransform } from './file-io-pacing'

import { ResourceBudgetExceededError, assertWithinResourceBudget } from './resource-budget'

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

const isFileExistsError = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST'

// Mode a fresh `createWriteStream(path, { flags: 'wx' })` target receives. `copyFile` copies the
// source mode instead (and on macOS `copyfile(COPYFILE_ALL)` its metadata), so normalize it back.
// Read the umask once: a no-argument `process.umask()` briefly resets it, which races other threads.
let cachedCreatedFileMode: number | undefined
const createdFileMode = (): number => (cachedCreatedFileMode ??= 0o666 & ~process.umask())

// libuv ignores COPYFILE_FICLONE on Windows and always performs a full CopyFileW copy, so the
// clone path there would only add a second read pass for hashing. Keep the single-pass stream.
const canCloneFiles = (): boolean => process.platform !== 'win32'

/**
 * Clone-first copy: `copyFile(EXCL | FICLONE)` shares extents on APFS/btrfs/XFS (reflink) and
 * falls back to an in-kernel copy elsewhere. The digest is taken from the written target, so it
 * describes exactly the bytes the caller will publish, and the budget applies to both the source
 * observed before copying and the bytes actually written.
 */
const cloneFileWithinBudget = async (
  sourcePath: string,
  targetPath: string,
  maxBytes: number,
  sourceSizeBytes: number,
  signal?: AbortSignal,
  onProgress?: (sizeBytes: number) => void
): Promise<FileDigest> => {
  assertWithinResourceBudget('file', sourceSizeBytes, maxBytes)
  signal?.throwIfAborted()
  // copyFile can fail on the source (e.g. ENOENT) before EXCL inspects the target, so the error
  // code alone cannot prove the target is ours. Never remove an entry that predates this copy.
  const targetPreexisted = await lstat(targetPath).then(
    () => true,
    () => false
  )
  try {
    await copyFile(sourcePath, targetPath, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  } catch (error) {
    if (!targetPreexisted && !isFileExistsError(error)) {
      await rm(targetPath, { force: true }).catch(() => undefined)
    }
    signal?.throwIfAborted()
    // copyFile reports `path` = source for every failure, including target-side ones (EEXIST,
    // ENOTDIR, EACCES), and callers attribute errors by `error.path`. Replay through the stream
    // copy, which fails on the side that is actually broken (or succeeds where copyFile cannot).
    return streamFileWithinBudget(sourcePath, targetPath, maxBytes, signal, onProgress)
  }
  try {
    await chmod(targetPath, createdFileMode())
    const hash = createHash('sha256')
    let sizeBytes = 0
    for await (const chunk of createReadStream(targetPath, { signal }) as AsyncIterable<Buffer>) {
      // The stream path charges read + write bytes per chunk; keep the same long-run transfer rate.
      await paceFileIo(chunk.byteLength * 2, signal)
      sizeBytes += chunk.byteLength
      assertWithinResourceBudget('file', sizeBytes, maxBytes)
      hash.update(chunk)
      onProgress?.(sizeBytes)
    }
    signal?.throwIfAborted()
    return { sizeBytes, checksum: hash.digest('hex') }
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
  onChunk?: (chunk: Buffer) => void
): Promise<FileDigest> => {
  // `onChunk` observes source bytes as they stream, which a clone cannot provide.
  if (canCloneFiles() && !onChunk) {
    signal?.throwIfAborted()
    const source = await stat(sourcePath)
    if (source.isFile()) {
      return cloneFileWithinBudget(
        sourcePath,
        targetPath,
        maxBytes,
        source.size,
        signal,
        onProgress
      )
    }
  }
  return streamFileWithinBudget(sourcePath, targetPath, maxBytes, signal, onProgress, onChunk)
}

const streamFileWithinBudget = async (
  sourcePath: string,
  targetPath: string,
  maxBytes: number,
  signal?: AbortSignal,
  onProgress?: (sizeBytes: number) => void,
  onChunk?: (chunk: Buffer) => void
): Promise<FileDigest> => {
  let digest: FileDigest | undefined
  let targetOpened = false
  const target = createWriteStream(targetPath, { flags: 'wx' })
  target.once('open', () => {
    targetOpened = true
  })
  try {
    await pipeline(
      createReadStream(sourcePath),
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
  } catch (error) {
    if (targetOpened) await rm(targetPath, { force: true }).catch(() => undefined)
    throw error
  }
  if (!digest) throw new Error('Artifact file copy completed without a digest.')
  return digest
}

const copyOpenFileWithinBudget = async (
  sourceHandle: Pick<FileHandle, 'read'>,
  targetPath: string,
  maxBytes: number,
  signal?: AbortSignal
): Promise<FileDigest> => {
  let digest: FileDigest | undefined
  let targetOpened = false
  const target = createWriteStream(targetPath, { flags: 'wx' })
  target.once('open', () => {
    targetOpened = true
  })
  try {
    await pipeline(
      Readable.from(readOpenFileChunks(sourceHandle)),
      countingHashTransform(maxBytes, (value) => {
        digest = value
      }),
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
  signal?: AbortSignal
): AsyncGenerator<Buffer> {
  const chunkBytes = 64 * 1024
  let position = 0
  while (true) {
    signal?.throwIfAborted()
    const chunk = Buffer.allocUnsafe(chunkBytes)
    const { bytesRead } = await sourceHandle.read(chunk, 0, chunk.byteLength, position)
    await paceFileIo(bytesRead, signal)
    signal?.throwIfAborted()
    if (bytesRead === 0) return
    position += bytesRead
    yield chunk.subarray(0, bytesRead)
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
  for (let offset = 0; offset < content.length; offset += 64 * 1024) {
    const normalized = carry + content.slice(offset, offset + 64 * 1024).replace(/\s/gu, '')
    const completeLength = normalized.length - (normalized.length % 4)
    if (completeLength > 0) {
      yield Buffer.from(normalized.slice(0, completeLength), 'base64')
    }
    carry = normalized.slice(completeLength)
  }
  if (carry) yield Buffer.from(carry, 'base64')
}

const inlineDecodedSize = (content: string | Buffer, encoding: 'utf8' | 'base64'): number => {
  if (typeof content !== 'string') return content.length
  let sizeBytes = 0
  for (const chunk of inlineChunks(content, encoding)) sizeBytes += chunk.byteLength
  return sizeBytes
}

const writeInlineWithinBudget = async (
  targetPath: string,
  content: string | Buffer,
  encoding: 'utf8' | 'base64',
  maxBytes: number,
  signal?: AbortSignal
): Promise<FileDigest> => {
  const declaredBytes = inlineDecodedSize(content, encoding)
  assertWithinResourceBudget('file', declaredBytes, maxBytes)

  let digest: FileDigest | undefined
  let targetOpened = false
  const target = createWriteStream(targetPath, { flags: 'wx' })
  target.once('open', () => {
    targetOpened = true
  })
  try {
    await pipeline(
      Readable.from(inlineChunks(content, encoding)),
      countingHashTransform(maxBytes, (value) => {
        digest = value
      }),
      target,
      { signal }
    )
  } catch (error) {
    if (targetOpened) await rm(targetPath, { force: true }).catch(() => undefined)
    throw error
  }
  if (!digest) throw new Error('Artifact inline write completed without a digest.')
  return digest
}

const digestFileWithinBudget = async (
  path: string,
  maxBytes: number,
  signal?: AbortSignal
): Promise<FileDigest> => {
  const hash = createHash('sha256')
  let sizeBytes = 0
  for await (const chunk of createReadStream(path, { signal })) {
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
  digestFileWithinBudget,
  FileObservationMismatchError,
  inlineDecodedSize,
  observeFile,
  sameFileObservation,
  readFilePageAndDigest,
  readVerifiedFilePage,
  writeInlineWithinBudget
}
export type { FileDigest, FileObservation, FilePage }
