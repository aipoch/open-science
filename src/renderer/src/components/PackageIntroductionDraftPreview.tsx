import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { HtmlPreviewFrame } from '@/pages/workspace/previews/HtmlPreviewFrame'
import { PreviewLoadingContent } from '@/pages/workspace/previews/PreviewFallback'
import type { ResolvePackageIntroductionImage } from '@/pages/workspace/previews/PackageIntroductionImage'
import { createManagedPreviewRequest } from '@/pages/workspace/previews/preview-file-reader'
import { readIntroductionRasterBlob } from '@/lib/package-attachments/package-introduction-content'
import {
  type PackageAttachmentDraft,
  parsePackageNoteDestination
} from '../../../shared/package-attachment'
import {
  MANAGED_PREVIEW_LOAD_ERROR,
  type ManagedPreviewResource
} from '../../../shared/preview-resources'
import { introductionDraftParts } from './package-introduction-draft-document'
import { ErrorNotice } from './error-notice'

export function PackageIntroductionDraftPreview({
  content,
  files,
  onOpenLink,
  resolveImage
}: {
  content: string
  files: PackageAttachmentDraft['files']
  onOpenLink: (destination: string) => boolean
  resolveImage: ResolvePackageIntroductionImage
}): React.JSX.Element {
  const { t } = useTranslation()
  const frame = useRef<HTMLIFrameElement>(null)
  const [result, setResult] = useState<{
    content: string
    files: PackageAttachmentDraft['files']
    src?: string
  }>()
  const [missingLink, setMissingLink] = useState(false)
  const open = useEffectEvent(onOpenLink)
  const resolve = useEffectEvent(resolveImage)

  useEffect(() => {
    const api = window.api.previewResources
    const controller = new AbortController()
    const { signal } = controller
    const nonce = crypto.randomUUID()
    let resource: ManagedPreviewResource | undefined
    let port: MessagePort | undefined

    // Read only image sources already present in this draft. The guest gets blobs, never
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
        setResult({ content, files })
        return
      }
      if (port || event.data?.htmlDraftFrame !== nonce || event.ports.length !== 1) return
      port = event.ports[0]
      port.onmessage = ({ data }) => {
        if (typeof data === 'string' && parsePackageNoteDestination(data))
          setMissingLink(!open(data))
      }
      const channel = port
      void introductionDraftParts(content, readImage, signal)
        .then((parts) => {
          if (!signal.aborted) channel.postMessage({ parts })
        })
        .catch(() => {
          if (!signal.aborted) setResult({ content, files })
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
        setMissingLink(false)
        setResult({ content, files, src: acquired.url + '#' + nonce })
      })
      .catch(() => {
        if (!signal.aborted) setResult({ content, files })
      })

    return () => {
      controller.abort()
      window.removeEventListener('message', receive)
      port?.close()
      if (resource) void api.release({ resourceId: resource.id }).catch(() => undefined)
    }
  }, [content, files])

  if (result?.content !== content || result.files !== files) return <PreviewLoadingContent />
  if (!result.src)
    return <ErrorNotice inline description={t("HTML couldn't be read for preview")} />
  return (
    <div className="flex size-full min-h-0 flex-col">
      {missingLink && (
        <ErrorNotice
          inline
          description={t('The linked attachment could not be found in this package.')}
        />
      )}
      <HtmlPreviewFrame
        ref={frame}
        src={result.src}
        title={t('Preview of {{name}}', { name: 'introduction.html' })}
      />
    </div>
  )
}
