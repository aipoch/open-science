import type { LocalModelApi, LocalModelCapability, OcrLanguage } from '../../shared/local-models'
import { createHash } from 'node:crypto'
import { constants, createReadStream, type BigIntStats } from 'node:fs'
import { copyFile, link, lstat, mkdir, readdir, rename, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import {
  compatibleEnglishNarration,
  LOCAL_MODEL_NOT_INSTALLED,
  type LocalModelSnapshot
} from '../../shared/local-models'
import {
  DownloadChecksumError,
  isResumeMetadataTempPath,
  resilientDownload
} from '@aipoch/resilient-download'
import { netFetchStandard } from '../network-fetch'
import { readFileWithinLimit, writeDurableJsonFile } from '@aipoch/durable-files'
import { acquireDataRootWriter } from '../storage/migration-state'
import { resolveDataRoot } from '../storage-root'
import { PDF_TABLE_MODEL_REVISIONS, type LocalModelRevision } from './catalog'
import { downloadLocalModelAsset } from './download'

type Dependencies = {
  namespace?: string
  dataRoot?: () => string
  acquireWriter?: () => () => void
  revisions?: readonly LocalModelRevision[]
  // Known receipts can outlive engine compatibility. They authorize cleanup, not execution.
  recognizedRevisions?: readonly LocalModelRevision[]
  requireRecommendedRevision?: boolean
  // Only the other narration pack's active, catalogued runtime is eligible.
  reuseNarrationRuntime?: readonly LocalModelRevision[]
  download?: typeof resilientDownload
}
class IncompatibleReceiptError extends Error {}
class CorruptModelReceiptError extends Error {}
class UnsafeModelPathError extends Error {}
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const isInstallAttemptId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
const ignoreMissing = (error: unknown): void => {
  if (!missing(error)) throw error
}
const bytes = (revision: LocalModelRevision): number =>
  revision.assets.reduce((total, asset) => total + asset.size, 0)

// One owner per application process. No renderer-provided paths, URLs or revisions are accepted.
export const createLocalModelOwner = (
  dependencies: Dependencies = {}
): LocalModelOwner & {
  installForUse(signal: AbortSignal): Promise<LocalModelSnapshot>
  acquireFiles(select?: (file: string) => boolean): Promise<LocalModelUse>
} => {
  const namespace = dependencies.namespace ?? 'pdf-tables'
  const runnable = dependencies.revisions ?? PDF_TABLE_MODEL_REVISIONS
  const revisions = dependencies.recognizedRevisions ?? runnable
  const recommended = runnable[0]
  if (!revisions.length) throw new Error('A local model revision is required.')
  for (const revision of revisions) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(revision.revision)) throw new Error('Invalid model revision.')
    for (const asset of revision.assets) {
      if (
        !/^[a-z0-9][a-z0-9._-]*\.(?:onnx|mjs|cjs|js|wasm|txt|json|bin|node|dylib|dll|so(?:\.[0-9.]+)?|(?:traineddata|bin)\.gz)$/.test(
          asset.file
        )
      )
        throw new Error('Invalid model asset.')
    }
  }
  const speech = namespace === 'speech-recognition' || namespace === 'speech-recognition-whisper'
  const chinese = namespace === 'kokoro-zh-quantized'
  const repairable = (error: unknown): boolean =>
    error instanceof DownloadChecksumError ||
    ((speech || chinese || namespace === 'research-narration') &&
      error instanceof CorruptModelReceiptError)
  const root = dependencies.dataRoot ?? resolveDataRoot
  const acquire = dependencies.acquireWriter ?? acquireDataRootWriter
  const download = dependencies.download
  let snapshot: Omit<LocalModelSnapshot, 'inUse'> = {
    availability: 'notInstalled',
    recommendedRevision: recommended?.revision ?? '',
    downloadBytes: recommended ? bytes(recommended) : 0,
    installedBytes: 0,
    hasFiles: false,
    transferredBytes: 0,
    updateAvailable: false
  }
  let closed = false
  let initialized: Promise<void> | undefined
  let operation:
    { kind: 'install' | 'remove'; controller: AbortController; done: Promise<void> } | undefined
  const uses = new Set<{ revision?: string }>()
  let usesDrained = Promise.resolve()
  let finishUses: (() => void) | undefined
  // Active revision whose superseded revisions still wait for their last use to be released.
  let reclaimPendingFor: string | undefined
  let reclaiming: Promise<void> | undefined
  const currentSnapshot = (): LocalModelSnapshot => ({ ...snapshot, inUse: uses.size > 0 })

  const directory = async (
    parts: string[],
    create = false,
    scope = namespace
  ): Promise<string | undefined> => {
    let path = root()
    if (create) await mkdir(path, { recursive: true })
    for (const part of ['models', scope, ...parts]) {
      path = join(path, part)
      if (create)
        await mkdir(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
        })
      const info = await lstat(path).catch((error) => {
        if (missing(error)) return undefined
        throw error
      })
      if (!info) return undefined
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new UnsafeModelPathError('Unsafe model directory.')
    }
    return path
  }
  const regularFileStat = async (path: string): Promise<BigIntStats | undefined> => {
    const info = await lstat(path, { bigint: true }).catch((error) => {
      if (missing(error)) return undefined
      throw error
    })
    if (info && (!info.isFile() || info.isSymbolicLink()))
      throw new UnsafeModelPathError('Unsafe model file.')
    return info
  }
  const regularFile = async (path: string): Promise<boolean> => Boolean(await regularFileStat(path))
  // Only installed speech weights are memoized. Native libraries, staging and
  // repair checks always read and authenticate the complete file.
  const verifiedWeights = new Map<string, string>()
  const validAsset = async (
    path: string,
    asset: LocalModelRevision['assets'][number],
    installedWeight = false
  ): Promise<boolean> => {
    const info = await regularFileStat(path)
    if (!info || info.size !== BigInt(asset.size)) return false
    const stamp = (s?: BigIntStats): string | undefined => {
      if (!s?.ino || !s.ctimeNs || !s.mtimeNs) return undefined
      return `${path}:${asset.sha256}:${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`
    }
    const cacheable = installedWeight && (speech || chinese) && asset.file.endsWith('.onnx')
    const before = cacheable ? stamp(info) : undefined
    if (before && verifiedWeights.get(asset.file) === before) return true
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    if (hash.digest('hex') !== asset.sha256) return false
    if (before) {
      if (before !== stamp(await regularFileStat(path))) return false
      verifiedWeights.set(asset.file, before)
    }
    return true
  }
  const readReceipt = async (
    scope = namespace,
    catalog = revisions
  ): Promise<{ revision: LocalModelRevision; installAttemptId?: string } | undefined> => {
    const base = await directory([], false, scope)
    if (!base || !(await regularFile(join(base, 'active.json')))) return undefined
    const text = await readFileWithinLimit(join(base, 'active.json'), 4096)
    let receipt: unknown
    try {
      receipt = JSON.parse(text)
    } catch (error) {
      throw new CorruptModelReceiptError('Invalid local model receipt JSON.', { cause: error })
    }
    if (
      !receipt ||
      typeof receipt !== 'object' ||
      !('schemaVersion' in receipt) ||
      receipt.schemaVersion !== 1 ||
      !('revision' in receipt)
    )
      throw new IncompatibleReceiptError()
    const revision = catalog.find((entry) => entry.revision === receipt.revision)
    if (!revision) throw new IncompatibleReceiptError()
    return {
      revision,
      installAttemptId:
        namespace === 'speech-recognition-whisper' &&
        'installAttemptId' in receipt &&
        isInstallAttemptId(receipt.installAttemptId)
          ? receipt.installAttemptId
          : undefined
    }
  }
  const verifyRevision = async (
    revision: LocalModelRevision | undefined,
    select?: (file: string) => boolean,
    reuseWeights = false
  ): Promise<LocalModelRevision | undefined> => {
    if (!revision) return undefined
    const folder = await directory(['revisions', revision.revision])
    if (!folder) throw new DownloadChecksumError()
    const assets = select ? revision.assets.filter((asset) => select(asset.file)) : revision.assets
    for (const asset of assets) {
      if (!(await validAsset(join(folder, asset.file), asset, reuseWeights)))
        throw new DownloadChecksumError()
    }
    return select ? { ...revision, assets } : revision
  }
  const readInstalled = async (
    select?: (file: string) => boolean,
    reuseWeights = false
  ): Promise<LocalModelRevision | undefined> =>
    verifyRevision((await readReceipt())?.revision, select, reuseWeights)
  const applyInstalled = (
    revision: LocalModelRevision | undefined,
    installAttemptId?: string
  ): void => {
    snapshot = {
      ...snapshot,
      availability: revision ? 'ready' : 'notInstalled',
      installedRevision: revision?.revision,
      ...(namespace === 'speech-recognition-whisper' && { installAttemptId }),
      installedBytes: revision ? bytes(revision) : 0,
      updateAvailable: Boolean(
        revision && recommended && revision.revision !== recommended.revision
      ),
      downloadProgress: undefined,
      error: undefined
    }
  }
  // Removes only catalog-owned names in one revision folder: assets, resumable partials, their
  // metadata and the metadata temp files an interrupted commit leaves. Other names keep the folder.
  const listOwnedFiles = async (
    parent: string,
    revision: LocalModelRevision
  ): Promise<string[] | undefined> => {
    const folder = await directory([parent, revision.revision])
    if (!folder) return
    // Old development packages may still contain these files. Recognize them only for
    // cleanup on uninstall or supersession, never as downloads or required assets.
    const filesForCleanup = revision.assets.map((asset) => asset.file)
    if (namespace === 'research-narration' && /^kokoro-node-v[35]-/.test(revision.revision)) {
      filesForCleanup.push(
        'runtime-kokoro-js-voices-zm_yunyang.bin',
        'kokoro-zh-lexicon.txt',
        'kokoro-zh-license.txt'
      )
    }
    const owned = new Set(
      filesForCleanup.flatMap((file) => ['', '.part', '.part.meta'].map((suffix) => file + suffix))
    )
    const entries = await readdir(folder).catch((error: unknown) => {
      ignoreMissing(error)
      return [] as string[]
    })
    const files: string[] = []
    for (const entry of entries) {
      if (
        !owned.has(entry) &&
        !filesForCleanup.some((file) => isResumeMetadataTempPath(file, entry))
      )
        continue
      const path = join(folder, entry)
      if (await regularFile(path)) files.push(entry)
    }
    return files
  }
  const removeOwnedFiles = async (parent: string, revision: LocalModelRevision): Promise<void> => {
    const files = await listOwnedFiles(parent, revision)
    if (!files) return
    const folder = await directory([parent, revision.revision])
    if (!folder) return
    for (const file of files) {
      const path = join(folder, file)
      if (await regularFile(path)) await unlink(path).catch(ignoreMissing)
    }
    await removeEmptyDirectory(folder)
  }
  const removeEmptyDirectory = async (path: string): Promise<void> => {
    await rmdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST' && !missing(error)) throw error
    })
  }
  // A use without a revision is still verifying and may have read the previous receipt.
  const blocksReclaim = (active: string): boolean =>
    [...uses].some((use) => use.revision !== active)
  // Best effort, with the data-root writer held by the caller. Staging leftovers of the active
  // revision are always removed; once the recommended revision is active, catalog revisions it
  // superseded are removed when no use can still read them. Reused assets are hardlinks, so
  // unlinking the old name keeps the active revision's bytes. Failures never change the snapshot
  // and are retried by the next initialization or install.
  const reclaim = async (active: LocalModelRevision): Promise<void> => {
    try {
      await removeOwnedFiles('staging', active)
      if (active.revision !== recommended?.revision) return
      if (blocksReclaim(active.revision)) {
        reclaimPendingFor = active.revision
        return
      }
      reclaimPendingFor = undefined
      for (const revision of revisions) {
        if (revision.revision === active.revision) continue
        for (const parent of ['revisions', 'staging']) await removeOwnedFiles(parent, revision)
      }
      const staging = await directory(['staging'])
      if (staging) await removeEmptyDirectory(staging)
    } catch {
      reclaimPendingFor = undefined
    }
  }
  // Runs a reclamation deferred by an old-revision use once the last such use is released.
  const resumeReclaim = (): void => {
    const active = reclaimPendingFor
    if (!active || closed || operation || reclaiming || blocksReclaim(active)) return
    let releaseWriter: () => void
    try {
      releaseWriter = acquire()
    } catch {
      // Migration owns the data root now; the next initialization reclaims instead.
      reclaimPendingFor = undefined
      return
    }
    reclaiming = (async () => {
      try {
        // Only the receipt matters: a superseded revision is never read once it names another.
        const installed = (await readReceipt())?.revision
        if (installed?.revision === active) await reclaim(installed)
        else reclaimPendingFor = undefined
      } catch {
        reclaimPendingFor = undefined
      } finally {
        releaseWriter()
      }
    })().finally(() => {
      reclaiming = undefined
    })
  }
  const peerRuntime = async (): Promise<
    { folder: string; revision: LocalModelRevision } | undefined
  > => {
    const peer = chinese
      ? 'research-narration'
      : namespace === 'research-narration'
        ? 'kokoro-zh-quantized'
        : undefined
    if (!peer || !dependencies.reuseNarrationRuntime) return
    try {
      const active = await readReceipt(peer, dependencies.reuseNarrationRuntime)
      if (!active || !/^[a-z0-9-]+$/.test(active.revision.revision)) return
      const folder = await directory(['revisions', active.revision.revision], false, peer)
      if (folder) return { folder, revision: active.revision }
    } catch {
      /* A missing, unsafe or unreadable peer must never prevent an independent install. */
    }
    return undefined
  }
  // Another catalog revision may already hold a byte-identical asset. Its file is re-hashed (names
  // are never trusted) and hardlinked, or copied where links are unsupported, instead of downloaded.
  // An old revision in use is only read here, and its files keep their names until reclamation.
  const reuseInstalledAsset = async (
    asset: LocalModelRevision['assets'][number],
    target: string,
    peer: Awaited<ReturnType<typeof peerRuntime>>
  ): Promise<boolean> => {
    // A speech engine is platform-specific; only carry forward same-name model weights.
    if (speech && !asset.file.endsWith('.onnx')) return false
    for (const revision of revisions) {
      if (revision.revision === recommended?.revision) continue
      const match = revision.assets.find(
        (candidate) =>
          (!speech || candidate.file === asset.file) &&
          candidate.sha256 === asset.sha256 &&
          candidate.size === asset.size
      )
      if (!match) continue
      let source: string
      try {
        const folder = await directory(['revisions', revision.revision])
        if (!folder) continue
        source = join(folder, match.file)
        if (!(await validAsset(source, asset))) continue
      } catch {
        continue
      }
      for (const suffix of ['', '.part', '.part.meta'])
        if (await regularFile(target + suffix)) await unlink(target + suffix)
      try {
        await link(source, target)
      } catch {
        try {
          await copyFile(source, target, constants.COPYFILE_EXCL)
        } catch {
          await unlink(target).catch(ignoreMissing)
          continue
        }
      }
      return true
    }
    // Never hard-link across separately removable packs. A concurrent uninstall can
    // invalidate the source, in which case we use the verified network fallback.
    if (
      peer &&
      asset.file.startsWith('runtime-onnx') &&
      peer.revision.assets.some(
        (candidate) =>
          candidate.file === asset.file &&
          candidate.sha256 === asset.sha256 &&
          candidate.size === asset.size
      )
    ) {
      const source = join(peer.folder, asset.file)
      try {
        if (!(await validAsset(source, asset))) return false
      } catch {
        return false
      }
      if (await regularFile(target)) await unlink(target)
      try {
        await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
        if (await validAsset(target, asset)) return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error
      }
      await unlink(target).catch(ignoreMissing)
    }
    return false
  }
  const fail = (error: unknown, downloading = false): void => {
    snapshot = {
      ...snapshot,
      availability: snapshot.installedRevision ? 'ready' : 'error',
      downloadProgress: undefined,
      error:
        error instanceof IncompatibleReceiptError
          ? 'incompatible'
          : repairable(error)
            ? 'integrity'
            : downloading &&
                !(error instanceof CorruptModelReceiptError) &&
                !(error instanceof UnsafeModelPathError) &&
                !(error as NodeJS.ErrnoException)?.code
              ? 'download'
              : 'storage'
    }
  }
  type OwnedDirectory = { parts: string[]; files: string[] }
  const ownedDirectories = async (): Promise<OwnedDirectory[]> => {
    const groups: OwnedDirectory[] = []
    for (const revision of revisions)
      for (const parent of ['revisions', 'staging']) {
        const parts = [parent, revision.revision]
        const files = await listOwnedFiles(parent, revision)
        if (files) groups.push({ parts, files })
      }
    return groups
  }
  const initialize = (): Promise<void> => {
    if (!initialized && operation?.kind === 'remove') return operation.done
    initialized ??= (async () => {
      let release: (() => void) | undefined
      try {
        release = acquire()
        snapshot = {
          ...snapshot,
          hasFiles: (await ownedDirectories()).some((group) => group.files.length > 0)
        }
        const receipt = await readReceipt()
        const installed = await verifyRevision(receipt?.revision, undefined, true)
        applyInstalled(installed, receipt?.installAttemptId)
        if (installed) await reclaim(installed)
      } catch (error) {
        fail(error)
      } finally {
        release?.()
      }
    })()
    return initialized
  }
  const getSnapshot = async (): Promise<LocalModelSnapshot> => {
    await initialize()
    return currentSnapshot()
  }
  const acquireFiles = async (select?: (file: string) => boolean): Promise<LocalModelUse> => {
    if (!recommended) throw new Error('No compatible model revision is available.')
    if (closed) throw new Error('Local model owner is closed.')
    // Initialization owns its own short writer. Never acquire an outer writer before this await.
    await initialize()
    if (closed) throw new Error('Local model owner is closed.')
    // Reuse the install-and-retry contract so parsing joins an initial download already in flight.
    if (operation?.kind === 'install' && !snapshot.installedRevision)
      throw new Error(LOCAL_MODEL_NOT_INSTALLED)
    if (
      operation?.kind === 'remove' ||
      (operation &&
        (!snapshot.installedRevision || snapshot.installedRevision === recommended.revision))
    )
      throw new Error('Local model management is in progress.')

    // Reserve both protections before the first asynchronous verification. Migration may drain
    // this single writer, but a task using this lease must not reacquire the migration gate.
    const releaseWriter = acquire()
    const use: { revision?: string } = {}
    if (uses.size === 0)
      usesDrained = new Promise<void>((resolve) => {
        finishUses = resolve
      })
    uses.add(use)
    const managementAtAcquisition = operation
    const release = (): void => {
      if (!uses.delete(use)) return
      releaseWriter()
      if (uses.size === 0) finishUses?.()
      resumeReclaim()
    }
    try {
      let installed: LocalModelRevision | undefined
      try {
        installed = await readInstalled(select, true)
      } catch (error) {
        // A failed old reader must not overwrite download state, even if publication finished
        // before its verification failed. A pending use prevents any new install from starting.
        if (!managementAtAcquisition) {
          if (speech || chinese) applyInstalled(undefined)
          fail(error)
        }
        throw error
      }
      if (closed) throw new Error('Local model owner is closed.')
      if (!installed) {
        if ((speech || chinese) && !managementAtAcquisition) applyInstalled(undefined)
        throw new Error(LOCAL_MODEL_NOT_INSTALLED)
      }
      if (
        dependencies.requireRecommendedRevision &&
        installed.revision !== recommended.revision &&
        !(
          namespace === 'research-narration' &&
          compatibleEnglishNarration(installed.revision, recommended.revision)
        )
      )
        throw new Error(
          speech
            ? 'Update the speech engine before recording.'
            : 'Install or update Research narration in Settings before generating.'
        )
      use.revision = installed.revision
      return {
        revision: installed.revision,
        assets: installed.assets.map((asset) => ({
          file: asset.file,
          path: join(root(), 'models', namespace, 'revisions', installed.revision, asset.file),
          size: asset.size,
          sha256: asset.sha256
        })),
        release
      }
    } catch (error) {
      release()
      throw error
    }
  }
  const startInstall = async (
    signal?: AbortSignal,
    installAttemptId?: string
  ): Promise<LocalModelSnapshot> => {
    await initialize()
    signal?.throwIfAborted()
    if (
      !recommended ||
      closed ||
      operation ||
      snapshot.error === 'incompatible' ||
      [...uses].some((use) => !use.revision || use.revision === recommended.revision)
    )
      return currentSnapshot()
    const controller = new AbortController()
    let release: () => void
    try {
      release = acquire()
    } catch (error) {
      fail(error)
      return currentSnapshot()
    }
    snapshot = {
      ...snapshot,
      availability: 'installing',
      ...(speech && { downloadBytes: 0 }), // Unknown until local assets have been verified.
      ...(namespace === 'speech-recognition-whisper' && { installAttemptId }),
      error: undefined,
      transferredBytes: 0,
      downloadProgress: undefined
    }
    const run = async (): Promise<void> => {
      verifiedWeights.clear()
      try {
        await reclaiming
        // Re-read the receipt before mutation. A newer app's receipt is never overwritten.
        let installed: LocalModelRevision | undefined
        let previousAttemptId: string | undefined
        try {
          const active = await readReceipt()
          previousAttemptId = active?.installAttemptId
          installed = await verifyRevision(active?.revision)
        } catch (error) {
          if (!repairable(error)) throw error
          snapshot = {
            ...snapshot,
            installedRevision: undefined,
            installedBytes: 0,
            updateAvailable: false
          }
        }
        if (installed?.revision === recommended.revision) {
          await reclaim(installed)
          applyInstalled(installed, previousAttemptId)
          return
        }
        const staging = (await directory(['staging', recommended.revision], true))!
        const destination = (await directory(['revisions', recommended.revision], true))!
        const peer = await peerRuntime()
        const staged: LocalModelRevision['assets'][number][] = []
        const missingAssets: LocalModelRevision['assets'][number][] = []
        snapshot = { ...snapshot, hasFiles: true }
        for (const asset of recommended.assets) {
          if (controller.signal.aborted) return
          // A broken receipt or an interrupted publish can leave complete speech assets in place.
          if (
            (speech || chinese || namespace === 'research-narration') &&
            (await validAsset(join(destination, asset.file), asset))
          ) {
            continue
          }
          const target = join(staging, asset.file)
          for (const suffix of ['', '.part', '.part.meta']) await regularFile(target + suffix)
          if (
            !(await validAsset(target, asset)) &&
            !(await reuseInstalledAsset(asset, target, peer))
          )
            missingAssets.push(asset)
          staged.push(asset)
        }
        const missingBytes = missingAssets.reduce((sum, asset) => sum + asset.size, 0)
        const total =
          speech || chinese || namespace === 'research-narration'
            ? missingBytes
            : bytes(recommended)
        let completed = total - missingBytes
        snapshot = { ...snapshot, downloadBytes: total, transferredBytes: completed }
        for (const asset of missingAssets) {
          if (controller.signal.aborted) return
          const target = join(staging, asset.file)
          const options = {
            expectedSha256: asset.sha256,
            expectedSize: asset.size,
            signal: controller.signal,
            fetchImpl: netFetchStandard,
            onProgress: (progress: NonNullable<LocalModelSnapshot['downloadProgress']>) => {
              const transferred = completed + progress.transferred
              snapshot = {
                ...snapshot,
                transferredBytes: transferred,
                downloadProgress: {
                  ...progress,
                  transferred,
                  total,
                  percent: Math.min(100, Math.round((transferred / total) * 100)),
                  etaSeconds:
                    progress.bytesPerSecond > 0
                      ? Math.ceil(Math.max(0, total - transferred) / progress.bytesPerSecond)
                      : undefined
                }
              }
            }
          }
          if (download) await download(asset.url, target, options)
          else await downloadLocalModelAsset(asset, target, { ...options, namespace })
          if (controller.signal.aborted) return
          completed += asset.size
          snapshot = { ...snapshot, transferredBytes: completed, downloadProgress: undefined }
        }
        // Verify all staged bytes, including local links, before publishing any files.
        for (const asset of staged) {
          if (controller.signal.aborted) return
          if (!(await validAsset(join(staging, asset.file), asset)))
            throw new DownloadChecksumError()
        }
        for (const { file } of staged) {
          await regularFile(join(destination, file))
          await rename(join(staging, file), join(destination, file))
        }
        const base = (await directory([]))!
        if (controller.signal.aborted) return
        await regularFile(join(base, 'active.json'))
        await writeDurableJsonFile(
          join(base, 'active.json'),
          JSON.stringify({
            schemaVersion: 1,
            revision: recommended.revision,
            ...(namespace === 'speech-recognition-whisper' && { installAttemptId }),
            installedAt: Date.now()
          })
        )
        await reclaim(recommended)
        snapshot = { ...snapshot, transferredBytes: completed }
        applyInstalled(recommended, installAttemptId)
      } catch (error) {
        if (!controller.signal.aborted) fail(error, true)
      } finally {
        snapshot = { ...snapshot, downloadBytes: bytes(recommended) }
        if (snapshot.availability === 'installing') {
          snapshot = {
            ...snapshot,
            downloadProgress: undefined,
            availability: snapshot.installedRevision ? 'ready' : 'notInstalled'
          }
        }
        release()
      }
    }
    const done = run().finally(() => {
      operation = undefined
    })
    operation = { kind: 'install', controller, done }
    return currentSnapshot()
  }
  const cancel = async (): Promise<LocalModelSnapshot> => {
    operation?.controller.abort()
    await operation?.done
    return getSnapshot()
  }
  const remove = async (): Promise<LocalModelSnapshot> => {
    // Join an existing scan, but don't start an integrity check just to delete files.
    if (initialized) await initialized
    if (reclaiming) await reclaiming
    if (closed || operation || uses.size > 0 || snapshot.error === 'incompatible')
      return currentSnapshot()
    let release: () => void
    try {
      release = acquire()
    } catch (error) {
      fail(error)
      return currentSnapshot()
    }
    const run = async (): Promise<void> => {
      verifiedWeights.clear()
      try {
        // A recognized receipt proves the active revision; an unknown schema is a removal barrier.
        try {
          await readReceipt()
        } catch (error) {
          if (!repairable(error)) throw error
        }
        const base = await directory([])
        if (!base) {
          applyInstalled(undefined)
          snapshot = { ...snapshot, hasFiles: false }
          return
        }
        const groups = await ownedDirectories()
        if (await regularFile(join(base, 'active.json'))) await unlink(join(base, 'active.json'))
        applyInstalled(undefined)
        // Only catalog-owned files are removed. Unknown revisions and unrelated files are retained.
        for (const { parts, files } of groups) {
          const folder = await directory(parts)
          if (!folder) continue
          for (const file of files) {
            const path = join(folder, file)
            if (await regularFile(path)) await unlink(path)
          }
          await removeEmptyDirectory(folder)
        }
        snapshot = { ...snapshot, hasFiles: false }
      } catch (error) {
        fail(error)
      } finally {
        release()
      }
    }
    const done = run().finally(() => {
      operation = undefined
    })
    operation = { kind: 'remove', controller: new AbortController(), done }
    await done
    return currentSnapshot()
  }
  const close = async (): Promise<void> => {
    closed = true
    operation?.controller.abort()
    await initialized
    await operation?.done
    // Application module disposal may time out and continue to this owner. Only the worker
    // owner can release its use after verified termination; a timeout must not revoke it.
    await usesDrained
    await reclaiming
  }
  const installForUse = async (signal: AbortSignal): Promise<LocalModelSnapshot> => {
    signal.throwIfAborted()
    if (!recommended) throw new Error('No compatible model revision is available.')
    const existing = operation?.kind === 'install' ? operation : undefined
    if (!existing) await startInstall(signal)
    const download = existing ?? operation
    if (download?.kind === 'install') {
      const abort = (): void => download.controller.abort()
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
      try {
        await download.done
      } finally {
        signal.removeEventListener('abort', abort)
      }
    }
    signal.throwIfAborted()
    return currentSnapshot()
  }
  return {
    getSnapshot,
    install: (attemptId) => startInstall(undefined, attemptId),
    installForUse,
    cancel,
    remove,
    acquireUse: () => acquireFiles(),
    acquireFiles,
    close
  }
}

export type LocalModelUse = Readonly<{
  revision: string
  assets: readonly Readonly<{ file: string; path: string; size: number; sha256: string }>[]
  languages?: readonly OcrLanguage[]
  release(): void
}>

export type LocalModelOwner = {
  acquireUse(languages?: readonly OcrLanguage[]): Promise<LocalModelUse>
  close(): Promise<void>
  getSnapshot(): Promise<LocalModelSnapshot>
  install(attemptId?: string): Promise<LocalModelSnapshot>
  cancel(): Promise<LocalModelSnapshot>
  remove(): Promise<LocalModelSnapshot>
  setOcrLanguages?: (languages: readonly OcrLanguage[]) => Promise<LocalModelSnapshot>
}

// Both Electron and host commands use the same capability validation and owner routing.
export const createLocalModelApi = (
  tables: Pick<LocalModelOwner, 'getSnapshot' | 'install' | 'cancel' | 'remove'>,
  translation: Pick<LocalModelOwner, 'getSnapshot' | 'install' | 'cancel' | 'remove'>,
  ocr?: Pick<LocalModelOwner, 'getSnapshot' | 'install' | 'cancel' | 'remove'> &
    Pick<LocalModelOwner, 'setOcrLanguages'>,
  narration?: Pick<LocalModelOwner, 'getSnapshot' | 'install' | 'cancel' | 'remove'>,
  videoExport?: Pick<LocalModelOwner, 'getSnapshot' | 'install' | 'cancel' | 'remove'>,
  speech?: Pick<LocalModelOwner, 'getSnapshot' | 'install' | 'cancel' | 'remove'>,
  whisper?: Pick<LocalModelOwner, 'getSnapshot' | 'install' | 'cancel' | 'remove'>,
  chinese?: Pick<LocalModelOwner, 'getSnapshot' | 'install' | 'cancel' | 'remove'>
): LocalModelApi => {
  const owner = (capability?: LocalModelCapability): typeof tables => {
    if (capability === undefined || capability === 'pdf-tables') return tables
    if (capability === 'pdf-translation') return translation
    if (capability === 'ocr' && ocr) return ocr
    if (capability === 'kokoro-zh' && chinese) return chinese
    if (capability === 'research-narration' && narration) return narration
    if (capability === 'video-export' && videoExport) return videoExport
    if (capability === 'speech-recognition-whisper' && whisper) return whisper
    if (capability === 'speech-recognition' && speech) return speech
    throw new Error('Unsupported local model capability.')
  }
  return {
    getSnapshot: (capability) =>
      (capability === 'speech-recognition' && !speech) ||
      (capability === 'speech-recognition-whisper' && !whisper)
        ? Promise.resolve({
            availability: 'notInstalled',
            recommendedRevision: '',
            downloadBytes: 0,
            installedBytes: 0,
            hasFiles: false,
            inUse: false,
            transferredBytes: 0,
            updateAvailable: false
          })
        : owner(capability).getSnapshot(),
    install: (capability, attemptId) => {
      const target = owner(capability)
      // Retain historical model management, but do not download weights with no app runtime.
      if (capability === 'pdf-translation')
        return Promise.reject(new Error('Local translation is unavailable.'))
      if (attemptId !== undefined) {
        if (capability !== 'speech-recognition-whisper' || !isInstallAttemptId(attemptId))
          throw new Error('Invalid model installation identifier.')
        return target.install(attemptId)
      }
      return target.install()
    },
    cancel: (capability) => owner(capability).cancel(),
    remove: (capability) => owner(capability).remove(),
    setOcrLanguages: (languages) => {
      if (!ocr?.setOcrLanguages) throw new Error('OCR language selection is unavailable.')
      return ocr.setOcrLanguages(languages)
    }
  }
}
