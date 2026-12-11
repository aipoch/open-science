import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { HtmlPreviewFrame } from './HtmlPreviewFrame'
import { PreviewLoadingContent } from './PreviewFallback'
import type { ResolvePackageIntroductionImage } from './PackageIntroductionImage'
import { createManagedPreviewRequest } from './preview-file-reader'
import { readIntroductionRasterBlob } from '@/lib/package-attachments/package-introduction-content'
import {
  type PackageAttachmentDraft,
  parsePackageNoteDestination
} from '../../../../../shared/package-attachment'
import {
  MANAGED_PREVIEW_LOAD_ERROR,
  type ManagedPreviewResource
} from '../../../../../shared/preview-resources'
import { introductionDocumentParts } from '@/lib/package-attachments/package-introduction-document'
import { ErrorNotice } from '@/components/error-notice'

export function PackageIntroductionFrame({
  content,
  attachmentsKey,
  onOpenLink,
  resolveImage
}: {
  content: string
  attachmentsKey: number | PackageAttachmentDraft['files']
  onOpenLink: (destination: string) => void
  resolveImage?: ResolvePackageIntroductionImage
}): React.JSX.Element {
  const { t } = useTranslation()
  const frame = useRef<HTMLIFrameElement>(null)
  const [result, setResult] = useState<{
    content: string
    attachmentsKey: number | PackageAttachmentDraft['files']
    src?: string
  }>()
  const open = useEffectEvent(onOpenLink)
  const resolve = useEffectEvent((destination: string) => resolveImage?.(destination))

  useEffect(() => {
    const api = window.api.previewResources
    const controller = new AbortController()
    const { signal } = controller
    const nonce = crypto.randomUUID()
    let resource: ManagedPreviewResource | undefined
    let port: MessagePort | undefined

    // Read only image sources already present in this introduction. The guest gets blobs, never
    // capability URLs, file paths, or an API for requesting more attachments.
    const readImage = async (destination: string): Promise<Blob | undefined> => {
      const image = resolve(destination)
      if (!image) return undefined
      if ('file' in image) return image.file.slice(0, image.file.size, image.mimeType)
      let stored: ManagedPreviewResource | undefined
      try {
        stored = await api.acquire(createManagedPreviewRequest(image))
        return await readIntroductionRasterBlob(stored, signal)
      } catch {
        return undefined
      } finally {
        if (stored) await api.release({ resourceId: stored.id }).catch(() => undefined)
      }
    }
    const receive = (event: MessageEvent): void => {
      if (event.source !== frame.current?.contentWindow || event.origin !== 'null') return
      if (!port && event.data === MANAGED_PREVIEW_LOAD_ERROR) {
        setResult({ content, attachmentsKey })
        return
      }
      if (port || event.data?.htmlDraftFrame !== nonce || event.ports.length !== 1) return
      port = event.ports[0]
      port.onmessage = ({ data }) => {
        if (typeof data === 'string' && parsePackageNoteDestination(data)) open(data)
      }
      const channel = port
      void introductionDocumentParts(content, readImage, signal)
        .then((parts) => {
          if (!signal.aborted) channel.postMessage({ parts })
        })
        .catch(() => {
          if (!signal.aborted) setResult({ content, attachmentsKey })
        })
    }
    window.addEventListener('message', receive)
    void api
      .acquire({ source: 'html-draft-frame', path: 'draft.html' })
      .then((acquired) => {
        if (signal.aborted) {
          void api.release({ resourceId: acquired.id }).catch(() => undefined)
          return
        }
        resource = acquired
        setResult({ content, attachmentsKey, src: acquired.url + '#' + nonce })
      })
      .catch(() => {
        if (!signal.aborted) setResult({ content, attachmentsKey })
      })

    return () => {
      controller.abort()
      window.removeEventListener('message', receive)
      port?.close()
      if (resource) void api.release({ resourceId: resource.id }).catch(() => undefined)
    }
  }, [content, attachmentsKey])

  if (result?.content !== content || result.attachmentsKey !== attachmentsKey)
    return <PreviewLoadingContent />
  if (!result.src)
    return <ErrorNotice inline description={t("HTML couldn't be read for preview")} />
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
