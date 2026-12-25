import { introductionRequests } from '../../../../../shared/introduction-runtime'
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  INTRODUCTION_PROTOCOL,
  introductionOpens,
  supportsIntroduction
} from '../../../../../shared/introduction-bootstrap'
import { HtmlPreviewFrame } from './HtmlPreviewFrame'
import { PreviewLoadingContent } from './PreviewFallback'
import type {
  IntroductionImage,
  PackageIntroductionAttachment,
  ResolvePackageIntroductionImage
} from '@/lib/package-attachments/package-introduction-images'
import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import {
  type PackageAttachmentDraft,
  parsePackageNoteDestination
} from '../../../../../shared/package-attachment'
import {
  MANAGED_PREVIEW_LOAD_ERROR,
  type AcquireManagedPreviewRequest
} from '../../../../../shared/preview-resources'
import { acquireIntroductionResource } from '@/lib/package-attachments/package-introduction-content'
import {
  directoryReader,
  INTRODUCTION_ASSET_READ_CONCURRENCY,
  type IntroductionSources
} from '@/lib/package-attachments/package-introduction-assets'
import { introductionDocumentParts } from '@/lib/package-attachments/package-introduction-document'
import { PackageIntroductionImages } from '@/lib/package-attachments/package-introduction-images'
import { Alert } from '@/components/ui/alert'

const INTRODUCTION_FRAME_TIMEOUT_MS = 60_000
const INTRODUCTION_FRAME_TIMEOUT_MAX_MS = 5 * 60_000

function introductionFrameTimeoutMs(assetCount: number): number {
  const batches = Math.ceil(assetCount / INTRODUCTION_ASSET_READ_CONCURRENCY)
  return Math.min(
    INTRODUCTION_FRAME_TIMEOUT_MAX_MS,
    INTRODUCTION_FRAME_TIMEOUT_MS + batches * 5_000
  )
}

type ImageRequest = { id: string; requestId: number }
export type FrameImageMessage = ImageRequest & {
  type: 'package-image-request' | 'package-image-release'
}
type ImageReply = ImageRequest &
  ({ type: 'package-image-response'; blob: Blob } | { type: 'package-image-error' })

function isImageMessage(data: Partial<FrameImageMessage> | null): data is FrameImageMessage {
  return (
    (data?.type === 'package-image-request' || data?.type === 'package-image-release') &&
    typeof data.id === 'string' &&
    typeof data.requestId === 'number' &&
    Number.isSafeInteger(data.requestId) &&
    data.requestId > 0
  )
}

export function PackageIntroductionFrame({
  content,
  attachmentsKey,
  assets,
  attachment,
  onOpenLink,
  resolveImage,
  onPrepared
}: {
  onPrepared?: (ok: boolean) => void
  content: string
  attachmentsKey: number | PackageAttachmentDraft['files']
  assets?: IntroductionSources
  attachment?: PackageIntroductionAttachment
  onOpenLink: (destination: string) => void
  resolveImage?: ResolvePackageIntroductionImage
}): React.JSX.Element {
  const { t } = useTranslation()
  const frame = useRef<HTMLIFrameElement>(null)
  const remotePackage =
    attachment?.source === 'packageAttachment' && isRemoteWebSurface() ? attachment : undefined
  const { path, projectId, sessionId } = remotePackage ?? {}
  const request = useMemo<AcquireManagedPreviewRequest>(() => {
    if (path && projectId && sessionId)
      return { source: 'packageAttachment', introductionFrame: true, projectId, sessionId, path }
    return { source: 'html-draft-frame', path: 'draft.html' }
  }, [path, projectId, sessionId])
  const frameInput = useMemo(
    () => ({ content, attachmentsKey, request, assets }),
    [content, attachmentsKey, request, assets]
  )
  const [result, setResult] = useState<{ frameInput: typeof frameInput; src?: string }>()
  const prepared = useEffectEvent((ok: boolean) => onPrepared?.(ok))
  const open = useEffectEvent(onOpenLink)
  const resolve = useEffectEvent((destination: string) => resolveImage?.(destination))

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const nonce = crypto.randomUUID()
    let port: MessagePort | undefined
    const images = new PackageIntroductionImages()
    const imageById = new Map<string, IntroductionImage>()
    const leases = new Map<string, { requestId: number; release: () => void }>()
    signal.addEventListener(
      'abort',
      () => {
        for (const lease of leases.values()) lease.release()
        leases.clear()
      },
      { once: true }
    )
    const { content, request, assets } = frameInput
    const fail = (): void => {
      if (signal.aborted) return
      controller.abort()
      port?.close()
      port = undefined
      prepared(false)
      setResult({ frameInput })
    }
    let timeout = window.setTimeout(fail, introductionFrameTimeoutMs(0))
    signal.addEventListener('abort', () => window.clearTimeout(timeout), { once: true })

    const receive = (event: MessageEvent): void => {
      if (
        signal.aborted ||
        event.source !== frame.current?.contentWindow ||
        event.origin !== 'null'
      )
        return
      if (!port && event.data === MANAGED_PREVIEW_LOAD_ERROR) {
        fail()
        return
      }
      if (port || event.data?.htmlDraftFrame !== nonce || event.ports.length !== 1) return
      window.removeEventListener('message', receive)
      frame.current?.setAttribute('data-package-introduction', '')
      port = event.ports[0]
      if (!supportsIntroduction(event.data)) return fail()
      const acceptOpen = introductionOpens(nonce)
      const readAsset = directoryReader(assets)
      const requestAsset = introductionRequests(nonce, signal, readAsset)
      let ready = false
      const channel = port
      const reply = (message: ImageReply): void => channel.postMessage(message)
      channel.onmessage = ({ data }) => {
        if (signal.aborted || port !== channel) return
        if (isImageMessage(data)) {
          const { id, requestId } = data
          if (data.type === 'package-image-release') {
            const active = leases.get(id)
            if (active?.requestId === requestId) {
              active.release()
              leases.delete(id)
            }
            return
          }
          const image = imageById.get(id)
          if (!image || leases.has(id)) return
          const lease = images.retain(image)
          if (!lease) {
            reply({ type: 'package-image-error', id, requestId })
            return
          }
          const active = { requestId, release: lease.release }
          leases.set(id, active)
          void lease.blob.then((blob) => {
            if (signal.aborted || leases.get(id) !== active) return
            if (!blob) {
              lease.release()
              leases.delete(id)
              reply({ type: 'package-image-error', id, requestId })
              return
            }
            reply({ type: 'package-image-response', id, requestId, blob })
          })
          return
        }
        if (requestAsset(data, channel)) return
        if (!ready) {
          if (data?.introductionReady !== INTRODUCTION_PROTOCOL.version || data.nonce !== nonce)
            return fail()
          ready = true
          prepared(true)
          window.clearTimeout(timeout)
          return
        }
        if (
          ['dragenter', 'dragover', 'dragleave', 'drop'].includes(data?.phase) &&
          Array.isArray(data.types)
        ) {
          frame.current?.dispatchEvent(
            new CustomEvent('package-frame-drag', { bubbles: true, detail: data })
          )
          return
        }
        const href = acceptOpen(data)?.href
        if (href && parsePackageNoteDestination(href)) open(href)
      }
      void introductionDocumentParts(content, resolve, signal, readAsset, (count) => {
        window.clearTimeout(timeout)
        timeout = window.setTimeout(fail, introductionFrameTimeoutMs(count))
      })
        .then((parts) => {
          if (signal.aborted) return
          window.clearTimeout(timeout)
          timeout = window.setTimeout(fail, INTRODUCTION_FRAME_TIMEOUT_MS)
          const payload = parts.map((part) => {
            if (typeof part === 'string' || 'asset' in part) return part
            imageById.set(part.id, part.image)
            return { id: part.id, destination: part.destination }
          })
          channel.postMessage({ parts: payload, nonce })
        })
        .catch(fail)
    }
    window.addEventListener('message', receive)
    void acquireIntroductionResource(request, signal)
      .then(({ url }) => {
        if (!signal.aborted) setResult({ frameInput, src: url + '#' + nonce })
      })
      .catch(fail)

    return () => {
      controller.abort()
      window.removeEventListener('message', receive)
      port?.close()
    }
  }, [frameInput])

  if (result?.frameInput !== frameInput) return <PreviewLoadingContent />
  if (!result.src)
    return (
      <Alert
        variant="inline"
        level="warning"
        description={t("HTML couldn't be read for preview")}
      />
    )
  return (
    <div className="flex size-full min-h-0 flex-col">
      <HtmlPreviewFrame
        ref={frame}
        src={result.src}
        title={t('Preview of {{name}}', { name: 'introduction.html' })}
      />
    </div>
  )
}
