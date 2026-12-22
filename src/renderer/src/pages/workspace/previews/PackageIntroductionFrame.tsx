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
import { Alert } from '@/components/ui/alert'

export function PackageIntroductionFrame({
  content,
  attachmentsKey,
  attachment,
  onOpenLink,
  resolveImage,
  onPrepared
}: {
  onPrepared?: (ok: boolean) => void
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
  const prepared = useEffectEvent((ok: boolean) => onPrepared?.(ok))
  const open = useEffectEvent(onOpenLink)
  const resolve = useEffectEvent((destination: string) => resolveImage?.(destination))

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const nonce = crypto.randomUUID()
    let port: MessagePort | undefined
    const { content, request } = frameInput

    const receive = (event: MessageEvent): void => {
      if (event.source !== frame.current?.contentWindow || event.origin !== 'null') return
      if (!port && event.data === MANAGED_PREVIEW_LOAD_ERROR) {
        prepared(false)
        setResult({ frameInput })
        return
      }
      if (port || event.data?.htmlDraftFrame !== nonce || event.ports.length !== 1) return
      frame.current?.setAttribute('data-package-introduction', '')
      port = event.ports[0]
      port.onmessage = ({ data }) => {
        if (data?.phase && Array.isArray(data.types)) {
          frame.current?.dispatchEvent(
            new CustomEvent('package-frame-drag', { bubbles: true, detail: data })
          )
          return
        }
        if (typeof data === 'string' && parsePackageNoteDestination(data.trim())) open(data.trim())
      }
      const channel = port
      // The guest gets image blobs already referenced in the source and no attachment read API.
      void introductionDocumentParts(content, resolve, signal)
        .then((parts) => {
          if (!signal.aborted) {
            channel.postMessage({ parts })
            prepared(true)
          }
        })
        .catch(() => {
          if (!signal.aborted) {
            prepared(false)
            setResult({ frameInput })
          }
        })
    }
    window.addEventListener('message', receive)
    void acquireIntroductionResource(request, signal)
      .then(({ url }) => {
        if (!signal.aborted) setResult({ frameInput, src: url + '#' + nonce })
      })
      .catch(() => {
        if (!signal.aborted) {
          prepared(false)
          setResult({ frameInput })
        }
      })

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
