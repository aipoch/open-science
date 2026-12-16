import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { defaultFileDurability, retryFileReplacement } from '@aipoch/durable-files'
import type {
  TeamLiteratureErrorCode,
  TeamLiteratureWireResponse
} from '../../shared/team-literature'
import { isAllowedTeamDownloadUrlForServer } from '../../shared/team-cases'

export type TeamBlobDownload = (
  url: string,
  signal: AbortSignal,
  serverUrl: string
) => Promise<Response>

export class TeamLiteratureFailure extends Error {
  constructor(readonly code: TeamLiteratureErrorCode) {
    super(code)
  }
}

const downloadTimeoutMs = 5 * 60_000

export function digest(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function inspectTeamFile(
  path: string,
  maxBytes: number,
  signal: AbortSignal
): Promise<{ sha256: string; sizeBytes: number }> {
  signal.throwIfAborted()
  try {
    const file = await lstat(path)
    if (!file.isFile()) throw new TeamLiteratureFailure('local-file-unavailable')
    if (file.size > maxBytes) throw new TeamLiteratureFailure('ASSET_TOO_LARGE')
    const hash = createHash('sha256')
    let sizeBytes = 0
    for await (const chunk of createReadStream(path, { signal })) {
      sizeBytes += chunk.length
      if (sizeBytes > maxBytes) throw new TeamLiteratureFailure('ASSET_TOO_LARGE')
      hash.update(chunk)
    }
    return { sha256: hash.digest('hex'), sizeBytes }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof TeamLiteratureFailure) throw error
    throw new TeamLiteratureFailure('local-file-unavailable')
  }
}

export async function hasTeamFile(path: string, sizeBytes: number): Promise<boolean> {
  const file = await lstat(path).catch(() => undefined)
  return !!file?.isFile() && file.size === sizeBytes
}

export async function hasVerifiedTeamFile(
  path: string,
  expected: { sha256: string; size_bytes: number },
  signal: AbortSignal
): Promise<boolean> {
  if (!(await hasTeamFile(path, expected.size_bytes))) return false
  const file = await inspectTeamFile(path, expected.size_bytes, signal).catch(() => undefined)
  signal.throwIfAborted()
  return file?.sha256 === expected.sha256 && file.sizeBytes === expected.size_bytes
}

type ReplaceCacheFileOps = {
  rename: (source: string, destination: string) => Promise<void>
  rm: (path: string, options: { force: boolean }) => Promise<void>
  syncFile: (path: string) => Promise<void>
  syncDirectory: (path: string) => Promise<void>
  wait?: (delayMs: number) => Promise<void>
}

const defaultReplaceCacheFileOps: ReplaceCacheFileOps = {
  rename: (source, destination) => rename(source, destination),
  rm: (path, options) => rm(path, options),
  syncFile: (path) => defaultFileDurability.syncFile(path),
  syncDirectory: (path) => defaultFileDurability.syncDirectory(path)
}

/**
 * Replace the cache entry with the verified temporary file.
 * If the target blocks replacement, remove the stale file and retry with backoff.
 */
export async function replaceTeamCacheFile(
  temporaryPath: string,
  destinationPath: string,
  overrides: Partial<ReplaceCacheFileOps> = {}
): Promise<void> {
  const ops = { ...defaultReplaceCacheFileOps, ...overrides }
  await ops.syncFile(temporaryPath)
  await retryFileReplacement(async () => {
    try {
      await ops.rename(temporaryPath, destinationPath)
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String(error.code)
          : undefined
      if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') {
        await ops.rm(destinationPath, { force: true })
        await ops.rename(temporaryPath, destinationPath)
        return
      }
      throw error
    }
  }, ops.wait)
  await ops.syncDirectory(dirname(destinationPath))
}

async function publishTeamFile(
  path: string,
  signal: AbortSignal,
  write: (temporaryPath: string) => Promise<void>
): Promise<void> {
  signal.throwIfAborted()
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporaryPath = path + '.tmp-' + randomUUID()
  try {
    await write(temporaryPath)
    signal.throwIfAborted()
    // Publish only verified files. Discard the temporary copy on cancellation or verification failure.
    await replaceTeamCacheFile(temporaryPath, path)
  } finally {
    await rm(temporaryPath, { force: true })
  }
}

export async function cacheTeamBlob(
  path: string,
  ticket: TeamLiteratureWireResponse['downloadBlob'],
  expected: { sha256: string; size_bytes: number },
  serverUrl: string,
  signal: AbortSignal,
  download: TeamBlobDownload
): Promise<void> {
  if (
    ticket.sha256 !== expected.sha256 ||
    ticket.size_bytes !== expected.size_bytes ||
    !isAllowedTeamDownloadUrlForServer(ticket.url, serverUrl)
  )
    throw new TeamLiteratureFailure('invalid-download')

  if (Date.parse(ticket.expires_at) <= Date.now()) throw new TeamLiteratureFailure('timeout')

  const timeout = AbortSignal.timeout(downloadTimeoutMs)
  const transfer = AbortSignal.any([signal, timeout])
  try {
    const response = await download(ticket.url, transfer, serverUrl)
    if (!response.ok || !response.body || response.redirected) {
      await response.body?.cancel()
      throw new TeamLiteratureFailure('invalid-download')
    }
    const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)
    try {
      await publishTeamFile(path, transfer, async (temporaryPath) => {
        let bytes = 0
        const hash = createHash('sha256')
        await pipeline(
          body,
          new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              bytes += chunk.length
              if (bytes > expected.size_bytes) {
                callback(new TeamLiteratureFailure('invalid-download'))
                return
              }
              hash.update(chunk)
              callback(null, chunk)
            }
          }),
          createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 }),
          { signal: transfer }
        )
        if (bytes !== expected.size_bytes || hash.digest('hex') !== expected.sha256)
          throw new TeamLiteratureFailure('invalid-download')
      })
    } finally {
      body.destroy()
    }
  } catch {
    signal.throwIfAborted()
    throw new TeamLiteratureFailure(timeout.aborted ? 'timeout' : 'invalid-download')
  }
}

export async function cacheTeamStyle(
  path: string,
  content: string,
  expected: { sha256: string; size_bytes: number },
  signal: AbortSignal
): Promise<void> {
  const bytes = Buffer.from(content, 'utf8')
  if (bytes.length !== expected.size_bytes || digest(bytes) !== expected.sha256)
    throw new TeamLiteratureFailure('invalid-download')
  await publishTeamFile(path, signal, (temporaryPath) =>
    writeFile(temporaryPath, bytes, { flag: 'wx', mode: 0o600, signal })
  )
}
