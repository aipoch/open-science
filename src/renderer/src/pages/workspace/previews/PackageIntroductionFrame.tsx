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
  type AcquireManagedPreviewRequest,
  type ManagedPreviewResource
} from '../../../../../shared/preview-resources'
import { introductionDocumentParts } from '@/lib/package-attachments/package-introduction-document'
import { ErrorNotice } from '@/components/error-notice'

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
  const [result, setResult] = useState<{
    content: string
    attachmentsKey: number | PackageAttachmentDraft['files']
    request: AcquireManagedPreviewRequest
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
    const current = { content, attachmentsKey, request }

    const receive = (event: MessageEvent): void => {
      if (event.source !== frame.current?.contentWindow || event.origin !== 'null') return
      if (!port && event.data === MANAGED_PREVIEW_LOAD_ERROR) {
        setResult(current)
        return
      }
      if (port || event.data?.htmlDraftFrame !== nonce || event.ports.length !== 1) return
      port = event.ports[0]
      port.onmessage = ({ data }) => {
        if (typeof data === 'string' && parsePackageNoteDestination(data)) open(data)
      }
      const channel = port
      // The guest gets image blobs already referenced in the source and no attachment read API.
      void introductionDocumentParts(content, resolve, signal)
        .then((parts) => {
          if (!signal.aborted) channel.postMessage({ parts })
        })
        .catch(() => {
          if (!signal.aborted) setResult(current)
        })
    }
    window.addEventListener('message', receive)
    void api
      .acquire(request)
      .then((acquired) => {
        if (signal.aborted) {
          void api.release({ resourceId: acquired.id }).catch(() => undefined)
          return
        }
        resource = acquired
        setResult({ ...current, src: acquired.url + '#' + nonce })
      })
      .catch(() => {
        if (!signal.aborted) setResult(current)
      })

    return () => {
      controller.abort()
      window.removeEventListener('message', receive)
      port?.close()
      if (resource) void api.release({ resourceId: resource.id }).catch(() => undefined)
    }
  }, [content, attachmentsKey, request])

  if (
    result?.content !== content ||
    result.attachmentsKey !== attachmentsKey ||
    result.request !== request
  )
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
