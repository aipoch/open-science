import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { HtmlPreviewFrame } from './HtmlPreviewFrame'
import { PreviewLoadingContent } from './PreviewFallback'
import type {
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
import { introductionDocumentParts } from '@/lib/package-attachments/package-introduction-document'
import { PackageIntroductionImages } from '@/lib/package-attachments/package-introduction-images'
import { Alert } from '@/components/ui/alert'

export function PackageIntroductionFrame({
  content,
  attachmentsKey,
  attachment,
  onOpenLink,
  resolveImage
}: {
  content: string
  attachmentsKey: number | PackageAttachmentDraft['files']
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
    () => ({ content, attachmentsKey, request }),
    [content, attachmentsKey, request]
  )
  const [result, setResult] = useState<{ frameInput: typeof frameInput; src?: string }>()
  const open = useEffectEvent(onOpenLink)
  const resolve = useEffectEvent((destination: string) => resolveImage?.(destination))

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const nonce = crypto.randomUUID()
    let port: MessagePort | undefined
    const images = new PackageIntroductionImages()
    const imageById = new Map<string, ReturnType<NonNullable<ResolvePackageIntroductionImage>>>()
    const leases = new Map<string, ReturnType<PackageIntroductionImages['retain']>>()
    const { content, request } = frameInput

    const receive = (event: MessageEvent): void => {
      if (event.source !== frame.current?.contentWindow || event.origin !== 'null') return
      if (!port && event.data === MANAGED_PREVIEW_LOAD_ERROR) {
        setResult({ frameInput })
        return
      }
      if (port || event.data?.htmlDraftFrame !== nonce || event.ports.length !== 1) return
      frame.current?.setAttribute('data-package-introduction', '')
      port = event.ports[0]
      const channel = port
      channel.onmessage = ({ data }) => {
        if (signal.aborted || port !== channel) return
        if (data?.type === 'package-image-request' && typeof data.id === 'string') {
          const image = imageById.get(data.id)
          if (!image || leases.has(data.id)) return
          const lease = images.retain(image)
          if (!lease) {
            channel.postMessage({ type: 'package-image-error', id: data.id })
            return
          }
          leases.set(data.id, lease)
          void lease.blob.then((blob) => {
            if (signal.aborted || leases.get(data.id) !== lease) return
            if (!blob) {
              lease.release()
              leases.delete(data.id)
              channel.postMessage({ type: 'package-image-error', id: data.id })
              return
            }
            channel.postMessage({ type: 'package-image-response', id: data.id, blob })
          })
          return
        }
        if (data?.type === 'package-image-release' && typeof data.id === 'string') {
          leases.get(data.id)?.release()
          leases.delete(data.id)
          return
        }
        if (data?.phase && Array.isArray(data.types)) {
          frame.current?.dispatchEvent(
            new CustomEvent('package-frame-drag', { bubbles: true, detail: data })
          )
          return
        }
        if (typeof data === 'string' && parsePackageNoteDestination(data.trim())) open(data.trim())
      }
      void introductionDocumentParts(content, resolve, signal)
        .then((parts) => {
          const wireParts = parts.map((part) => {
            if (typeof part === 'string') return part
            imageById.set(part.id, part.image)
            return { id: part.id, destination: part.destination }
          })
          if (!signal.aborted) channel.postMessage({ parts: wireParts })
        })
        .catch(() => {
          if (!signal.aborted) setResult({ frameInput })
        })
    }
    window.addEventListener('message', receive)
    void acquireIntroductionResource(request, signal)
      .then(({ url }) => {
        if (!signal.aborted) setResult({ frameInput, src: url + '#' + nonce })
      })
      .catch(() => {
        if (!signal.aborted) setResult({ frameInput })
      })

    return () => {
      controller.abort()
      for (const lease of leases.values()) lease?.release()
      leases.clear()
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
