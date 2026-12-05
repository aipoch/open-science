import type { LocalModelApi, LocalModelCapability, OcrLanguage } from '../../shared/local-models'
import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, link, lstat, mkdir, readdir, rename, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import { LOCAL_MODEL_NOT_INSTALLED, type LocalModelSnapshot } from '../../shared/local-models'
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
  requireRecommendedRevision?: boolean
  download?: typeof resilientDownload
}
class IncompatibleReceiptError extends Error {}
class CorruptModelReceiptError extends Error {}
class UnsafeModelPathError extends Error {}
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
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
} => {
  const namespace = dependencies.namespace ?? 'pdf-tables'
  const revisions = dependencies.revisions ?? PDF_TABLE_MODEL_REVISIONS
  const recommended = revisions[0]
  if (!recommended) throw new Error('A local model revision is required.')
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
  const root = dependencies.dataRoot ?? resolveDataRoot
  const acquire = dependencies.acquireWriter ?? acquireDataRootWriter
  const download = dependencies.download
  let snapshot: Omit<LocalModelSnapshot, 'inUse'> = {
    availability: 'notInstalled',
    recommendedRevision: recommended.revision,
    downloadBytes: bytes(recommended),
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

  const directory = async (parts: string[], create = false): Promise<string | undefined> => {
    let path = root()
    if (create) await mkdir(path, { recursive: true })
    for (const part of ['models', namespace, ...parts]) {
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
  const regularFile = async (path: string): Promise<boolean> => {
    const info = await lstat(path).catch((error) => {
      if (missing(error)) return undefined
      throw error
    })
    if (!info) return false
    if (!info.isFile() || info.isSymbolicLink())
      throw new UnsafeModelPathError('Unsafe model file.')
    return true
  }
  const validAsset = async (
    path: string,
    asset: LocalModelRevision['assets'][number]
  ): Promise<boolean> => {
    if (!(await regularFile(path))) return false
    if ((await lstat(path)).size !== asset.size) return false
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return hash.digest('hex') === asset.sha256
  }
  const readReceipt = async (): Promise<LocalModelRevision | undefined> => {
    const base = await directory([])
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
    const revision = revisions.find((entry) => entry.revision === receipt.revision)
    if (!revision) throw new IncompatibleReceiptError()
    return revision
  }
  const readInstalled = async (): Promise<LocalModelRevision | undefined> => {
    const revision = await readReceipt()
    if (!revision) return undefined
    const folder = await directory(['revisions', revision.revision])
    if (!folder) throw new DownloadChecksumError()
    for (const asset of revision.assets) {
      if (!(await validAsset(join(folder, asset.file), asset))) throw new DownloadChecksumError()
    }
    return revision
  }
  const applyInstalled = (revision: LocalModelRevision | undefined): void => {
    snapshot = {
      ...snapshot,
      availability: revision ? 'ready' : 'notInstalled',
      installedRevision: revision?.revision,
      installedBytes: revision ? bytes(revision) : 0,
      updateAvailable: Boolean(revision && revision.revision !== recommended.revision),
      downloadProgress: undefined,
      error: undefined
    }
  }
  // Removes only catalog-owned names in one revision folder: assets, resumable partials, their
  // metadata and the metadata temp files an interrupted commit leaves. Other names keep the folder.
  const removeOwnedFiles = async (parent: string, revision: LocalModelRevision): Promise<void> => {
    const folder = await directory([parent, revision.revision])
    if (!folder) return
    const owned = new Set(
      revision.assets.flatMap((asset) =>
        ['', '.part', '.part.meta'].map((suffix) => asset.file + suffix)
      )
    )
    const entries = await readdir(folder).catch((error: unknown) => {
      ignoreMissing(error)
      return [] as string[]
    })
    for (const entry of entries) {
      if (
        !owned.has(entry) &&
        !revision.assets.some((asset) => isResumeMetadataTempPath(asset.file, entry))
      )
        continue
      const path = join(folder, entry)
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
      if (active.revision !== recommended.revision) return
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
        const installed = await readReceipt()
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
  // Another catalog revision may already hold a byte-identical asset. Its file is re-hashed (names
  // are never trusted) and hardlinked, or copied where links are unsupported, instead of downloaded.
  // An old revision in use is only read here, and its files keep their names until reclamation.
  const reuseInstalledAsset = async (
    asset: LocalModelRevision['assets'][number],
    target: string
  ): Promise<boolean> => {
    for (const revision of revisions) {
      if (revision.revision === recommended.revision) continue
      const match = revision.assets.find(
        (candidate) => candidate.sha256 === asset.sha256 && candidate.size === asset.size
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
          : error instanceof DownloadChecksumError
            ? 'integrity'
            : downloading &&
                !(error instanceof CorruptModelReceiptError) &&
                !(error instanceof UnsafeModelPathError) &&
                !(error as NodeJS.ErrnoException)?.code
              ? 'download'
              : 'storage'
    }
  }
  const initialize = (): Promise<void> => {
    initialized ??= (async () => {
      let release: (() => void) | undefined
      try {
        release = acquire()
        for (const revision of revisions)
          for (const parent of ['revisions', 'staging']) {
            const folder = await directory([parent, revision.revision])
            if (!folder) continue
            for (const asset of revision.assets)
              for (const suffix of ['', '.part', '.part.meta']) {
                if (await regularFile(join(folder, asset.file + suffix))) {
                  snapshot = { ...snapshot, hasFiles: true }
                }
              }
          }
        const installed = await readInstalled()
        applyInstalled(installed)
        // The safest startup hook: it already holds the writer and verified the receipt, and no use
        // can register before it settles. It reclaims revisions superseded by any earlier install,
        // including installs from before reclamation existed and reclamations deferred at exit.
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
  const acquireUse = async (): Promise<LocalModelUse> => {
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
        installed = await readInstalled()
      } catch (error) {
        // A failed old reader must not overwrite download state, even if publication finished
        // before its verification failed. A pending use prevents any new install from starting.
        if (!managementAtAcquisition) fail(error)
        throw error
      }
      if (closed) throw new Error('Local model owner is closed.')
      if (!installed) throw new Error(LOCAL_MODEL_NOT_INSTALLED)
      if (dependencies.requireRecommendedRevision && installed.revision !== recommended.revision)
        throw new Error('Install or update Research narration in Settings before generating.')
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
  const startInstall = async (signal?: AbortSignal): Promise<LocalModelSnapshot> => {
    await initialize()
    signal?.throwIfAborted()
    if (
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
      error: undefined,
      transferredBytes: 0,
      downloadProgress: undefined
    }
    const run = async (): Promise<void> => {
      try {
        await reclaiming
        // Re-read the receipt before mutation. A newer app's receipt is never overwritten.
        let installed: LocalModelRevision | undefined
        try {
          installed = await readInstalled()
        } catch (error) {
          if (!(error instanceof DownloadChecksumError)) throw error
          snapshot = {
            ...snapshot,
            installedRevision: undefined,
            installedBytes: 0,
            updateAvailable: false
          }
        }
        if (installed?.revision === recommended.revision) {
          // Reclaim before publishing readiness: uses are refused until this operation ends.
          await reclaim(installed)
          applyInstalled(installed)
          return
        }
        const staging = (await directory(['staging', recommended.revision], true))!
        snapshot = { ...snapshot, hasFiles: true }
        let completed = 0
        for (const asset of recommended.assets) {
          const target = join(staging, asset.file)
          for (const suffix of ['', '.part', '.part.meta']) await regularFile(target + suffix)
          if (!(await validAsset(target, asset)) && !(await reuseInstalledAsset(asset, target))) {
            const options = {
              expectedSha256: asset.sha256,
              expectedSize: asset.size,
              signal: controller.signal,
              fetchImpl: netFetchStandard,
              onProgress: (progress: NonNullable<LocalModelSnapshot['downloadProgress']>) => {
                const transferred = completed + progress.transferred
                const total = snapshot.downloadBytes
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
          }
          if (controller.signal.aborted) return
          if (!(await validAsset(target, asset))) throw new DownloadChecksumError()
          completed += asset.size
          snapshot = { ...snapshot, transferredBytes: completed, downloadProgress: undefined }
        }
        const destination = (await directory(['revisions', recommended.revision], true))!
        for (const asset of recommended.assets) {
          await regularFile(join(destination, asset.file))
          await rename(join(staging, asset.file), join(destination, asset.file))
        }
        const base = (await directory([]))!
        if (controller.signal.aborted) return
        await regularFile(join(base, 'active.json'))
        await writeDurableJsonFile(
          join(base, 'active.json'),
          JSON.stringify({
            schemaVersion: 1,
            revision: recommended.revision,
            installedAt: Date.now()
          })
        )
        await reclaim(recommended)
        applyInstalled(recommended)
      } catch (error) {
        if (!controller.signal.aborted) fail(error, true)
      } finally {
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
    await initialize()
    // Only yield when a deferred reclamation runs, so removal admission stays synchronous.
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
      try {
        // A recognized receipt proves the active revision; an unknown schema is a removal barrier.
        try {
          await readInstalled()
        } catch (error) {
          if (!(error instanceof DownloadChecksumError)) throw error
        }
        const base = await directory([])
        if (!base) {
          applyInstalled(undefined)
          return
        }
        if (await regularFile(join(base, 'active.json'))) await unlink(join(base, 'active.json'))
        applyInstalled(undefined)
        // Only catalog-owned files are removed. Unknown revisions and unrelated files are retained.
        for (const revision of revisions)
          for (const parent of ['revisions', 'staging']) await removeOwnedFiles(parent, revision)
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
    install: () => startInstall(),
    installForUse,
    cancel,
    remove,
    acquireUse,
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
  install(): Promise<LocalModelSnapshot>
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
  videoExport?: Pick<LocalModelOwner, 'getSnapshot' | 'install' | 'cancel' | 'remove'>
): LocalModelApi => {
  const owner = (capability?: LocalModelCapability): typeof tables => {
    if (capability === undefined || capability === 'pdf-tables') return tables
    if (capability === 'pdf-translation') return translation
    if (capability === 'ocr' && ocr) return ocr
    if (capability === 'research-narration' && narration) return narration
    if (capability === 'video-export' && videoExport) return videoExport
    throw new Error('Unsupported local model capability.')
  }
  return {
    getSnapshot: (capability) => owner(capability).getSnapshot(),
    install: (capability) => {
      const target = owner(capability)
      // Retain historical model management, but do not download weights with no app runtime.
      if (capability === 'pdf-translation')
        return Promise.reject(new Error('Local translation is unavailable.'))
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
