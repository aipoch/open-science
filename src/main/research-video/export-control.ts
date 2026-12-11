import { parseFragment } from 'parse5'
import { researchVideoFilename } from '../../shared/research-video-presentation'
import type {
  ResearchVideoProgress,
  ResearchVideoExportResult,
  ResearchVideoResolution
} from '@aipoch/research-film/contracts'
import {
  assertResearchVideoPlayerSize,
  researchVideoResolutionSchema
} from '@aipoch/research-film/contracts'
import type { LocalModelSnapshot } from '../../shared/local-models'
import type { createVideoExportTools } from '@aipoch/research-film'
import { createWriteStream } from 'node:fs'
import { rm, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import type { ManagedPreviewOwnerRegistry } from '../managed-preview-owner-registry'
import type { LocalPreviewFile } from '../managed-preview-resources'
import type { ApplicationCallerLease } from '../application-command-router'
import { callerLeaseOwnershipKey } from '../caller-lifecycle'
import { desktopFileInteraction } from '../desktop-interaction'
import { currentDesktopCaller, withDesktopCaller } from '../desktop-native-contract'
import { publishUserFile } from '../user-file-publisher'
import { OS_TEMPORARY_PREFIXES, createOwnedTemporaryDirectory } from '../owned-temporary-directory'
import { waitForFilmStep } from './wait'

const requestSchema = z.object({ resourceId: z.string().min(1).max(200) })
const exportRequestSchema = requestSchema
  .extend({
    resolution: researchVideoResolutionSchema.default('720p')
  })
  .strict()
export function createResearchVideoExportControl(
  previews: Pick<ManagedPreviewOwnerRegistry, 'readRange' | 'getLocalFile'> &
    Partial<Pick<ManagedPreviewOwnerRegistry, 'acquire' | 'release'>>,
  tools?: ReturnType<typeof createVideoExportTools<LocalModelSnapshot>>,
  isSceneVideoFile?: (file: LocalPreviewFile) => Promise<boolean>
): {
  export(
    lease: ApplicationCallerLease,
    request: { resourceId: string; resolution?: ResearchVideoResolution },
    callerId?: string,
    web?: boolean
  ): Promise<ResearchVideoExportResult>
  progress(
    lease: ApplicationCallerLease,
    request: { resourceId: string }
  ): Promise<ResearchVideoProgress | null>
  cancel(lease: ApplicationCallerLease, request: { resourceId: string }): void
  close(): Promise<void>
} {
  const active = new Map<
    string,
    {
      id: string
      controller: AbortController
      done: Promise<void>
      progress: ResearchVideoProgress
      htmlPath?: string
    }
  >()
  // Keep at most one completed download per caller. A revoked preview lease or expiry
  // removes both its capability and its private output directory.
  const downloads = new Map<string, () => Promise<void>>()
  const pendingSourceReads = new Set<string>()
  return {
    async progress(lease, rawRequest) {
      const { resourceId } = requestSchema.parse(rawRequest)
      const current = active.get(callerLeaseOwnershipKey(lease))
      if (lease.signal.aborted || !lease.isCurrent() || current?.id !== resourceId) return null
      const native = current.htmlPath
        ? await desktopFileInteraction().researchVideoProgress?.({ htmlPath: current.htmlPath })
        : undefined
      if (active.get(callerLeaseOwnershipKey(lease)) !== current) return null
      return { ...(native ?? current.progress), startedAt: current.progress.startedAt }
    },
    async export(lease, rawRequest, callerId, web = false) {
      const { resourceId, resolution } = exportRequestSchema.parse(rawRequest)
      const key = callerLeaseOwnershipKey(lease)
      if (active.has(key)) throw new Error('A research video export is already running')
      if (pendingSourceReads.has(key))
        throw new Error('The previous Film export is still waiting for its source file.')
      const controller = new AbortController()
      const signal = AbortSignal.any([lease.signal, controller.signal])
      let settle!: () => void
      const done = new Promise<void>((resolve) => {
        settle = resolve
      })
      const current = {
        id: resourceId,
        controller,
        done,
        progress: { phase: 'preparing', startedAt: Date.now() } as ResearchVideoProgress,
        htmlPath: undefined as string | undefined
      }
      active.set(key, current)
      let directory: string | undefined
      let releaseTools: (() => void) | undefined
      try {
        const readRange = (begin: number, end: number): ReturnType<typeof previews.readRange> => {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
          return waitForFilmStep(deadline, () => {
            pendingSourceReads.add(key)
            return Promise.resolve()
              .then(() => previews.readRange(lease, { resourceId, begin, end }))
              .finally(() => pendingSourceReads.delete(key))
          })
        }
        const { total } = await readRange(0, 1)
        assertResearchVideoPlayerSize(total)
        const read = async (begin: number, end: number): Promise<Uint8Array> => {
          signal.throwIfAborted()
          const chunk = await readRange(begin, end)
          if (chunk.total !== total || chunk.data.byteLength !== end - begin)
            throw new Error('Research video source changed')
          return chunk.data
        }
        const prefix = await read(0, Math.min(total, 4096))
        const header = Buffer.from(prefix).toString()
        if (!header.includes('<meta name="open-science-research-video" content="1">'))
          throw new Error('Not a supported research video player')
        const desktop = web ? undefined : desktopFileInteraction()
        if (!web && !desktop?.renderResearchVideo)
          throw new Error('MP4 export requires the desktop app')
        if (!tools) throw new Error('Video export components are unavailable')
        if (!(await tools.available(signal)))
          return {
            canceled: false,
            needsInstallation: { downloadBytes: (await tools.snapshot()).downloadBytes }
          }
        const titleNode = parseFragment(header).childNodes.find(
          (node) => 'tagName' in node && node.tagName === 'title'
        )
        const title =
          titleNode && 'childNodes' in titleNode
            ? titleNode.childNodes.flatMap((node) => ('value' in node ? [node.value] : [])).join('')
            : ''
        const filename = researchVideoFilename(title, 'mp4')
        const selected = await desktop?.chooseSavePath(
          {
            defaultPath: filename,
            filters: [{ name: 'MP4', extensions: ['mp4'] }]
          },
          callerId
        )
        signal.throwIfAborted()
        if (!web && (selected?.canceled || !selected?.filePath)) return { canceled: true }
        directory = await createOwnedTemporaryDirectory(
          tmpdir(),
          OS_TEMPORARY_PREFIXES.researchVideoExport
        )
        const htmlPath = join(directory, 'player.html')
        async function* playerBytes(): AsyncGenerator<Uint8Array> {
          yield prefix
          for (let begin = prefix.byteLength; begin < total; begin += 1024 * 1024) {
            yield await read(begin, Math.min(total, begin + 1024 * 1024))
          }
        }
        await pipeline(playerBytes(), createWriteStream(htmlPath, { flags: 'wx' }), { signal })
        const localFile = previews.getLocalFile?.(lease, resourceId)
        const sceneVideo =
          localFile &&
          isSceneVideoFile &&
          (await waitForFilmStep(signal, () => isSceneVideoFile(localFile).catch(() => false)))
        const encoders = await tools.acquire(directory, signal)
        releaseTools = encoders.release
        if (web) {
          if (!previews.acquire || !previews.release)
            throw new Error('Film downloads are unavailable.')
          await downloads.get(key)?.()
          if (downloads.size >= 4) throw new Error('Film downloads are busy. Try again later.')
          const renderer = await import('@aipoch/research-film/chromium')
          await waitForFilmStep(signal, renderer.prepareFilmBrowser)
          const output = await renderer.renderFilmInChromium(
            {
              htmlPath,
              resolution,
              ...(sceneVideo && { sceneVideo: true as const }),
              encoderPath: encoders.encoderPath,
              probePath: encoders.probePath
            },
            signal,
            (step) => {
              current.progress = { ...step, startedAt: current.progress.startedAt }
            }
          )
          signal.throwIfAborted()
          const resource = await previews.acquire(lease, {
            source: 'local',
            path: output,
            purpose: 'download'
          })
          const owned = directory
          const cleanup = async (): Promise<void> => {
            if (downloads.get(key) !== cleanup) return
            downloads.delete(key)
            clearTimeout(timer)
            lease.signal.removeEventListener('abort', expired)
            try {
              if (lease.isCurrent() && !lease.signal.aborted)
                previews.release?.(lease, { resourceId: resource.id })
            } finally {
              await rm(owned, { recursive: true, force: true, maxRetries: 3 })
            }
          }
          const expired = (): void => {
            void cleanup().catch(() => {})
          }
          const timer = setTimeout(expired, 10 * 60_000)
          timer.unref()
          downloads.set(key, cleanup)
          directory = undefined
          lease.signal.addEventListener('abort', expired, { once: true })
          if (signal.aborted) {
            await cleanup()
            signal.throwIfAborted()
          }
          return { canceled: false, download: { url: resource.url, filename } }
        }
        if (!desktop?.renderResearchVideo || !selected?.filePath)
          throw new Error('No MP4 destination was selected.')
        current.htmlPath = htmlPath
        const caller = currentDesktopCaller()
        const render = (): Promise<string> =>
          desktop.renderResearchVideo!(
            {
              htmlPath,
              resolution,
              ...(sceneVideo && { sceneVideo: true as const }),
              encoderPath: encoders.encoderPath,
              probePath: encoders.probePath
            },
            signal
          )
        const output = await (caller ? withDesktopCaller({ ...caller, signal }, render) : render())
        signal.throwIfAborted()
        current.htmlPath = undefined
        current.progress = { phase: 'publishing', startedAt: current.progress.startedAt }
        await publishUserFile(selected.filePath, (temporary) => copyFile(output, temporary), {
          signal
        })
        return { canceled: false, filePath: selected.filePath }
      } finally {
        try {
          if (directory) await rm(directory, { recursive: true, force: true })
        } finally {
          releaseTools?.()
          active.delete(key)
          settle()
        }
      }
    },
    cancel(lease, rawRequest) {
      const { resourceId } = requestSchema.parse(rawRequest)
      const current = active.get(callerLeaseOwnershipKey(lease))
      if (current?.id === resourceId) current.controller.abort(new Error('Video export cancelled'))
    },
    async close() {
      const running = [...active.values()]
      for (const current of running) current.controller.abort(new Error('Application is closing'))
      await Promise.all(running.map((current) => current.done))
      await Promise.all([...downloads.values()].map((release) => release()))
    }
  }
}
