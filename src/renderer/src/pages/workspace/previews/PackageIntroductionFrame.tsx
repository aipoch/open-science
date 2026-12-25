import { useContext, useEffect, useEffectEvent, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BrowserSurface } from './BrowserSurface'
import { BrowserFileContext } from './browser-file-context'
import { HtmlModeToggle } from './renderers/HtmlPreview'
import { SourcePreviewContent } from './renderers/SourcePreview'
import { PreviewLoadingContent } from './PreviewFallback'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import type {
  IntroductionImage,
  PackageIntroductionAttachment,
  ResolvePackageIntroductionImage
} from '@/lib/package-attachments/package-introduction-images'
import {
  type PackageAttachmentDraft,
  parsePackageNoteDestination
} from '../../../../../shared/package-attachment'
import type {
  AcquireManagedPreviewRequest,
  ManagedPreviewResource
} from '../../../../../shared/preview-resources'
import { acquireIntroductionResource } from '@/lib/package-attachments/package-introduction-content'
import {
  directoryReader,
  type IntroductionSources
} from '@/lib/package-attachments/package-introduction-assets'
import {
  introductionAssetMime,
  validIntroductionAsset,
  introductionQueue
} from '../../../../../shared/introduction-assets'
import { prepareIntroductionImage } from '../../../../../shared/introduction-runtime'
import { introductionDocumentParts } from '@/lib/package-attachments/package-introduction-document'
import { PackageIntroductionImages } from '@/lib/package-attachments/package-introduction-images'
import { Alert } from '@/components/ui/alert'

import type { FrameImageMessage } from '../../../../../shared/source-preview'
import type { ImageChunk } from '../../../../../shared/browser-command'

function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

type HandleImage = (message: FrameImageMessage, reply: (chunk: ImageChunk) => Promise<void>) => void

// Only identifiers parsed from this document can retain images. A stale release
// or a late read cannot interfere with the next request for the same image.
function imageHandler(
  imagesById: Map<string, IntroductionImage>,
  assets: Map<string, Blob>,
  reader: ReturnType<typeof directoryReader>,
  signal: AbortSignal
): HandleImage {
  const queue = introductionQueue()
  const images = new PackageIntroductionImages()
  const leases = new Map<string, { requestId: number; release: () => void }>()
  signal.addEventListener(
    'abort',
    () => {
      for (const lease of leases.values()) lease.release()
      leases.clear()
    },
    { once: true }
  )
  // Only prevalidated dependencies and image/text lookups inside this revision
  // can be requested. Never pass a guest path to the filesystem.
  const readAsset = async (path: string): Promise<Blob> => {
    const prepared = assets.get(path)
    if (prepared) return prepared
    const mimeType = introductionAssetMime(path)
    if (!reader || !mimeType || !validIntroductionAsset(path)) throw Error()
    const image = mimeType.startsWith('image/')
    if (!image && mimeType !== 'application/json' && mimeType !== 'text/plain') throw Error()
    return queue(signal, () =>
      reader.prepare(path, signal, async (blob) => {
        const value = image ? await prepareIntroductionImage({ path, mimeType, blob }) : blob
        assets.set(path, value)
        return value
      })
    )
  }
  return (message, reply) => {
    const { id, requestId, type } = message
    if (signal.aborted || !Number.isSafeInteger(requestId) || requestId <= 0) return
    const previous = leases.get(id)
    if (type === 'package-image-release') {
      if (previous?.requestId === requestId) {
        previous.release()
        leases.delete(id)
      }
      return
    }
    if (previous?.requestId === requestId) return
    const image = imagesById.get(id)
    const lease =
      message.type === 'package-asset-request'
        ? { blob: readAsset(message.path), release: () => {} }
        : image && images.retain(image)
    if (!lease) return
    previous?.release()
    const active = { requestId, release: lease.release }
    leases.set(id, active)
    const deliver = async (): Promise<void> => {
      const blob = await lease.blob
      if (!blob?.size) throw Error()
      // Bound both IPC and WebSocket frames, including previews larger than 8 MiB.
      const size = 768 * 1024
      for (let i = 0; i < blob.size; i += size) {
        if (leases.get(id) !== active) return
        const data = await base64(blob.slice(i, i + size))
        if (leases.get(id) !== active) return
        await reply({
          type: 'image-chunk',
          id,
          requestId,
          data,
          mime: blob.type,
          last: i + size >= blob.size
        })
      }
    }
    void deliver()
      .then(() => {
        if (type === 'package-asset-request' && leases.get(id) === active) leases.delete(id)
      })
      .catch(() => {
        if (leases.get(id) !== active) return
        lease.release()
        leases.delete(id)
        void reply({ type: 'image-chunk', id, requestId, data: '', mime: '', last: true }).catch(
          () => {}
        )
      })
  }
}

export function PackageIntroductionFrame({
  content,
  attachmentsKey,
  assets,
  attachment,
  onOpenLink,
  resolveImage,
  item,
  draftId
}: {
  content: string
  attachmentsKey: number | PackageAttachmentDraft['files']
  assets?: IntroductionSources
  attachment?: PackageIntroductionAttachment
  onOpenLink: (destination: string) => void
  resolveImage?: ResolvePackageIntroductionImage
  item?: PreviewFileItem
  draftId?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const tools = useContext(BrowserFileContext)
  const [mode, setMode] = useState<'render' | 'source'>('render')
  const [visited, setVisited] = useState(false)
  const [id] = useState(() => crypto.randomUUID())
  const path = attachment?.path
  const { projectId, sessionId } =
    attachment?.source === 'packageAttachment'
      ? attachment
      : { projectId: undefined, sessionId: undefined }
  const frameInput = useMemo(
    () => ({ content, attachmentsKey, assets, path, projectId, sessionId, draftId: draftId ?? id }),
    [content, attachmentsKey, assets, path, projectId, sessionId, draftId, id]
  )
  const [result, setResult] = useState<{
    frameInput: typeof frameInput
    resource?: ManagedPreviewResource
    image?: HandleImage
  }>()
  const resolve = useEffectEvent((destination: string) => resolveImage?.(destination))
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const { projectId, sessionId, path, content, draftId } = frameInput
    const request: Extract<
      AcquireManagedPreviewRequest,
      { source: 'packageAttachment' | 'html-draft-frame' }
    > =
      path && projectId && sessionId
        ? { source: 'packageAttachment', introductionFrame: true, projectId, sessionId, path }
        : {
            source: 'html-draft-frame',
            path: 'draft.html',
            sessionId: path ? 'case:' + path.slice(path.indexOf('/') + 1) : 'draft:' + draftId
          }
    async function prepare(): Promise<void> {
      const images = new Map<string, IntroductionImage>()
      const reader = directoryReader(frameInput.assets)
      const prepared = new Map<string, Blob>()
      const parts = await introductionDocumentParts(content, resolve, signal, reader)
      const markup = parts.map((part) => {
        if (typeof part === 'string') return part
        if ('asset' in part) {
          const { blob, ...reference } = part
          prepared.set(part.asset, blob)
          return reference
        }
        images.set(part.id, part.image)
        const escaped = part.destination
          .replaceAll('&', '&amp;')
          .replaceAll('"', '&quot;')
          .replaceAll('<', '&lt;')
        return 'data-open-science-image-id="' + part.id + '" data-package-link="' + escaped + '"'
      })
      // The guest owns its blob URLs. Transfer the manifest through the same
      // bounded channel as the assets so large notes do not grow the IPC request.
      if (reader) prepared.set('', new Blob([JSON.stringify(markup)], { type: 'application/json' }))
      const html = reader
        ? '<!doctype html><meta name="open-science-introduction-directory" content="1">'
        : markup.join('')
      const resource = await acquireIntroductionResource(
        { ...request, browserDocument: { html, assets: [] } },
        signal
      )
      if (!signal.aborted)
        setResult({ frameInput, resource, image: imageHandler(images, prepared, reader, signal) })
    }
    void prepare().catch(() => {
      if (!signal.aborted) {
        controller.abort()
        setResult({ frameInput })
      }
    })
    return () => controller.abort()
  }, [frameInput])
  if (result?.frameInput !== frameInput) return <PreviewLoadingContent />
  if (!result.resource?.application)
    return (
      <Alert
        variant="inline"
        level="warning"
        description={t("HTML couldn't be read for preview")}
      />
    )
  return (
    <BrowserSurface
      key={result.resource.id}
      resource={result.resource}
      item={
        item ?? {
          type: 'file',
          id,
          sessionId: '',
          format: 'html',
          name: 'introduction.html',
          path: 'introduction.html',
          title: 'introduction.html'
        }
      }
      introduction={{
        image: result.image,
        open: (destination) => {
          if (parsePackageNoteDestination(destination.trim())) onOpenLink(destination.trim())
        }
      }}
      toolbar={
        <div
          data-browser-file-tools=""
          role="group"
          aria-label={t('HTML file actions')}
          className="flex min-w-0 shrink-0 flex-wrap items-center gap-1 border-b border-border-300 bg-bg-000 px-2 py-1.5"
        >
          <HtmlModeToggle
            mode={mode}
            onChange={(value) => {
              setMode(value)
              if (value === 'source') setVisited(true)
            }}
          />
          {tools?.versions}
          <div className="flex-1" />
          {tools?.actions(mode === 'source')}
        </div>
      }
      sourceVisible={mode === 'source'}
      source={visited ? <SourcePreviewContent language="html" content={content} /> : undefined}
    />
  )
}
