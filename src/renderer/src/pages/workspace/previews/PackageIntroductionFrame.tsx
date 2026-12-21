import { useContext, useEffect, useEffectEvent, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BrowserSurface } from './BrowserSurface'
import { BrowserFileContext } from './browser-file-context'
import { HtmlModeToggle } from './renderers/HtmlPreview'
import { SourcePreviewContent } from './renderers/SourcePreview'
import { PreviewLoadingContent } from './PreviewFallback'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import type {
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
import { introductionDocumentParts } from '@/lib/package-attachments/package-introduction-document'
import { Alert } from '@/components/ui/alert'

function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

export function PackageIntroductionFrame({
  content,
  attachmentsKey,
  attachment,
  onOpenLink,
  resolveImage,
  item,
  draftId
}: {
  content: string
  attachmentsKey: number | PackageAttachmentDraft['files']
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
    () => ({ content, attachmentsKey, path, projectId, sessionId, draftId: draftId ?? id }),
    [content, attachmentsKey, path, projectId, sessionId, draftId, id]
  )
  const [result, setResult] = useState<{
    frameInput: typeof frameInput
    resource?: ManagedPreviewResource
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
      const parts = await introductionDocumentParts(content, resolve, signal)
      const assets = new Map<Blob, { id: string; path: string }>()
      const chunks: string[] = []
      for (const part of parts) {
        if (typeof part === 'string') {
          chunks.push(part)
          continue
        }
        const { blob, destination } = part
        let asset = assets.get(blob)
        if (!asset) {
          const data = await base64(blob)
          signal.throwIfAborted()
          const image = await acquireIntroductionResource(
            { ...request, browserAsset: { mime: blob.type, data } },
            signal
          )
          asset = { id: image.id, path: 'figure-' + assets.size + '.' + blob.type.slice(6) }
          assets.set(blob, asset)
        }
        const escaped = destination
          .replaceAll('&', '&amp;')
          .replaceAll('"', '&quot;')
          .replaceAll('<', '&lt;')
        chunks.push('src="' + asset.path + '" data-package-link="' + escaped + '"')
      }
      signal.throwIfAborted()
      const resource = await acquireIntroductionResource(
        {
          ...request,
          browserDocument: {
            html: chunks.join(''),
            assets: [...assets.values()]
          }
        },
        signal
      )
      if (!signal.aborted) setResult({ frameInput, resource })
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
        open: (destination) => {
          if (parsePackageNoteDestination(destination)) onOpenLink(destination)
        }
      }}
      toolbar={
        <div
          data-browser-file-tools=""
          role="group"
          aria-label={t('HTML file actions')}
          className="flex min-w-0 shrink-0 flex-wrap items-center gap-1 border-b border-border-300 bg-bg-000 px-2 py-1.5 @container"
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
