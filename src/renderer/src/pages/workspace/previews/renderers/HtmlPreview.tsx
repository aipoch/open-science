import { blobToBase64 } from '@/lib/browser/blob-to-base64'
import { copyText } from '@/lib/clipboard'
import type { ResearchVideoProgress } from '@aipoch/research-film/contracts'
import {
  RESEARCH_VIDEO_EXPORT_OPTIONS,
  RESEARCH_VIDEO_PLAYER_SIZE_ERROR,
  researchVideoResolutionSchema,
  researchVideoExportEstimate,
  type ResearchVideoResolution
} from '@aipoch/research-film/contracts'
import {
  localModelDownloadProgress,
  type LocalModelSnapshot
} from '../../../../../../shared/local-models'
import { previewRangeBytes } from '../../../../../../shared/preview-resources'
import { DownloadProgressLine } from '../../../../components/DownloadProgressLine'
import { ResearchVideoProgressLine } from '../../../../components/research-video-progress'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator
} from '@/components/ui/dropdown-menu'
import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import { useContext, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'

import { BrowserFileContext } from '@/components/browser/browser-file-context'
import { BrowserSurface } from '@/components/browser/BrowserSurface'
import { PreviewErrorCard, PreviewLoadingContent } from '../PreviewFallback'
import { usePreviewResourceKey } from '../usePreviewResourceGeneration'
import type { PreviewFileRendererProps } from '../preview-types'
import { useManagedPreviewResource, pinPreviewResource } from '../useManagedPreviewResource'
import { usePreviewFileContent } from '../usePreviewFileContent'
import { PreviewTextAnnotationSurface } from '../PreviewTextAnnotationSurface'
import { SourcePreviewContent } from './SourcePreview'
import { useManagedFileDownload } from '../../use-managed-file-download'
import { isLocalFilmPreview } from '../../preview-support'
import { Check, Download, Loader2, Video, Copy, Eye, CodeXml } from 'lucide-react'
import { ResearchVideoExportComplete } from './ResearchVideoExportComplete'

type HtmlPreviewMode = 'render' | 'source'

const HTML_PREVIEW_MODES = [
  { id: 'render', label: 'Show rendered HTML', Icon: Eye },
  { id: 'source', label: 'Show HTML source', Icon: CodeXml }
] as const

export function HtmlModeToggle({
  mode,
  onChange
}: {
  mode: HtmlPreviewMode
  onChange: (value: HtmlPreviewMode) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="flex items-center gap-1 rounded-md bg-bg-200 p-0.5">
      {HTML_PREVIEW_MODES.map(({ id, label, Icon }) => (
        <Button
          key={id}
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={t(label)}
          title={t(label)}
          aria-pressed={mode === id}
          className={cn(
            'text-text-300 hover:bg-bg-000 hover:text-text-000',
            mode === id && 'bg-bg-000 text-text-000 shadow-sm'
          )}
          onClick={() => onChange(id)}
        >
          <Icon className="size-3.5" />
        </Button>
      ))}
    </div>
  )
}

const HtmlSourceContent = ({
  item,
  topContent,
  ...annotationProps
}: PreviewFileRendererProps & { topContent: React.ReactNode }): React.JSX.Element => {
  const { t } = useTranslation()
  const state = usePreviewFileContent(item)
  const renderStatus = (content: React.ReactNode): React.JSX.Element => (
    <div className="flex size-full flex-col overflow-hidden bg-bg-10">
      {topContent}
      <div className="min-h-0 flex-1">{content}</div>
    </div>
  )

  if (state.status === 'loading') return renderStatus(<PreviewLoadingContent />)
  if (state.status === 'error' || state.preview.encoding !== 'utf8') {
    return renderStatus(
      <PreviewErrorCard
        name={item.name}
        error={state.status === 'error' ? state.error : undefined}
        fallbackMessage={t("HTML couldn't be read for preview")}
      />
    )
  }

  return (
    <PreviewTextAnnotationSurface item={item} {...annotationProps}>
      <SourcePreviewContent
        language="html"
        content={state.preview.content}
        pagination={state.pagination}
        topContent={topContent}
      />
    </PreviewTextAnnotationSurface>
  )
}

export const HtmlPreviewRenderer = (props: PreviewFileRendererProps): React.JSX.Element => {
  const requestKey = usePreviewResourceKey(props.item)
  return <HtmlPreviewContent key={requestKey} {...props} />
}

const HtmlPreviewContent = (props: PreviewFileRendererProps): React.JSX.Element => {
  const { item } = props
  const { t } = useTranslation()
  const sharingDescriptionId = useId()
  const htmlDownload = useManagedFileDownload({
    compactResearchFilm: true,
    source: item.source ?? 'artifact',
    path: item.path,
    projectId: item.projectId,
    fileId: item.managedFileId,
    versionId: item.selectedVersionId,
    suggestedName: item.name
  })
  const [video, setVideo] = useState<{ key: string; duration?: number }>()
  const [exportResolution, setExportResolution] = useState<ResearchVideoResolution>('720p')
  const [browserZip, setBrowserZip] = useState(item.browserChapter?.zip)
  const [candidate, setCandidate] = useState<string>()
  const [zipFailed, setZipFailed] = useState(false)
  const chooseResources = (folder: boolean): void => {
    const picker = document.createElement('input')
    picker.type = 'file'
    if (folder) picker.webkitdirectory = true
    else picker.accept = '.zip'
    picker.onchange = async () => {
      const files = Array.from(picker.files ?? [])
      if (!files.length) return
      try {
        if (
          files.length > 2048 ||
          files.reduce((size, file) => size + file.size, 0) > 40 * 1024 ** 2
        )
          throw Error()
        let archive: Blob = files[0]
        if (folder) {
          const { zipSync } = await import('fflate')
          const members: Record<string, Uint8Array> = Object.create(null)
          for (const file of files) {
            const path = file.webkitRelativePath.split('/').slice(1)
            if (path.some((p) => p.startsWith('.') || !p)) continue
            members[path.join('/')] = new Uint8Array(await file.arrayBuffer())
          }
          archive = new Blob([new Uint8Array(zipSync(members, { level: 0 }))])
        }
        const data = await blobToBase64(archive)
        setCandidate(data)
      } catch {
        setZipFailed(true)
      }
    }
    picker.click()
  }
  const [exporting, setExporting] = useState(false)
  const [exportProgress, setExportProgress] = useState<ResearchVideoProgress>()
  const [installBytes, setInstallBytes] = useState<number>()
  const [installSnapshot, setInstallSnapshot] = useState<LocalModelSnapshot>()
  const [exportError, setExportError] = useState<string>()
  const [exportedPath, setExportedPath] = useState<string>()
  const exportButtonRef = useRef<HTMLButtonElement>(null)
  const activeExport = useRef<
    { resourceId: string; cancelled: boolean; installing: boolean } | undefined
  >(undefined)
  const [mode, setMode] = useState<HtmlPreviewMode>('render')
  const requestKey = usePreviewResourceKey(item)
  const resourceState = useManagedPreviewResource(item, true, browserZip)
  const sceneFilm =
    resourceState.status === 'ready' && resourceState.resource.sceneFilmPlayer === true
  const restoredFilm = isLocalFilmPreview(item) && item.researchFilmDuration === undefined
  useEffect(() => {
    if (isRemoteWebSurface() || !restoredFilm || resourceState.status !== 'ready') return

    // Restored Film tabs retain their identity. Check the same file header as the exporter.
    const { id, size } = resourceState.resource
    if (size <= 0) return
    let current = true
    void window.api.previewResources
      .readRange({ resourceId: id, begin: 0, end: Math.min(size, 4096) })
      .then(({ data, end }) => {
        const bytes = previewRangeBytes(data, end)
        if (
          current &&
          bytes &&
          new TextDecoder()
            .decode(bytes)
            .includes('<meta name="open-science-research-video" content="1">')
        ) {
          setVideo((previous) => (previous?.key === requestKey ? previous : { key: requestKey }))
        }
      })
      .catch(() => {}) // Playback readiness can still enable export if this read fails.
    return () => {
      current = false
    }
  }, [restoredFilm, requestKey, resourceState])

  useEffect(() => {
    return () => {
      // Detach the progress UI. Only explicit cancellation or loss of the
      // owner lease stops a job that the export service has accepted.
      activeExport.current = undefined
      setInstallBytes(undefined)
      setInstallSnapshot(undefined)
      setExportProgress(undefined)
      setExporting(false)
    }
  }, [requestKey])

  const exportVideo = async (
    resolution: ResearchVideoResolution,
    install = false
  ): Promise<void> => {
    if (resourceState.status !== 'ready' || activeExport.current) return
    const resourceId = resourceState.resource.id
    const unpin = pinPreviewResource(resourceState.resource)
    const attempt = { resourceId, cancelled: false, installing: install }
    activeExport.current = attempt
    setExportResolution(resolution)
    setExporting(true)
    setExportError(undefined)
    setExportedPath(undefined)
    setExportProgress(undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const current = (): boolean => activeExport.current === attempt && !attempt.cancelled
    const poll = async (): Promise<void> => {
      try {
        const progress = await window.api.previewResources.researchVideoExportProgress({
          resourceId
        })
        if (current()) setExportProgress(progress ?? undefined)
      } catch {
        /* Keep the export result authoritative during a transient status failure. */
      }
      if (current()) timer = setTimeout(() => void poll(), 500)
    }
    try {
      if (install) {
        let snapshot = await window.api.localModels.install('video-export')
        while (current() && snapshot.availability === 'installing') {
          setInstallSnapshot(snapshot)
          await new Promise((resolve) => setTimeout(resolve, 500))
          if (!current()) return
          snapshot = await window.api.localModels.getSnapshot('video-export')
        }
        if (!current()) return
        if (snapshot.availability !== 'ready')
          throw new Error(t('Video export component installation failed. Retry to continue.'))
        setInstallBytes(undefined)
        setInstallSnapshot(undefined)
        attempt.installing = false
      }
      if (!current()) return
      void poll()
      const result = await window.api.previewResources.exportResearchVideo({
        resourceId,
        resolution
      })
      if (!attempt.cancelled && result.download) {
        const link = document.createElement('a')
        link.href = result.download.url
        link.download = result.download.filename
        link.click()
      }
      if (current()) {
        setInstallBytes(result.needsInstallation?.downloadBytes)
        if (!result.canceled && !result.needsInstallation && result.filePath)
          setExportedPath(result.filePath)
      }
    } catch (error) {
      if (current()) setExportError(error instanceof Error ? error.message : String(error))
    } finally {
      unpin()
      clearTimeout(timer)
      if (activeExport.current === attempt) {
        activeExport.current = undefined
        setInstallSnapshot(undefined)
        setExportProgress(undefined)
        setExporting(false)
      }
    }
  }
  const cancelExport = async (): Promise<void> => {
    const attempt = activeExport.current
    if (attempt) {
      attempt.cancelled = true
      // The component download is shared by every preview. Cancel only this export.
      if (!attempt.installing)
        await window.api.previewResources.cancelResearchVideoExport({
          resourceId: attempt.resourceId
        })
    }
  }
  // Historical scene players can be exported directly from their receipt. Playback in the
  // preview iframe is independent of the isolated renderer that produces the actual frames.
  const savedFilmDuration = isRemoteWebSurface() ? undefined : item.researchFilmDuration
  const canExportFilm = sceneFilm || video?.key === requestKey || savedFilmDuration !== undefined
  const resolutionLabel = (resolution: ResearchVideoResolution): string => {
    const estimate = researchVideoExportEstimate(resolution, savedFilmDuration ?? video?.duration)
    const values = { ...estimate, resolution: RESEARCH_VIDEO_EXPORT_OPTIONS[resolution].label }
    return estimate.perMinute
      ? t('{{resolution}} (allow {{min}}–{{max}} min per minute of film)', values)
      : t('{{resolution}} (allow {{min}}–{{max}} min)', values)
  }
  const tools = useContext(BrowserFileContext)
  const [copied, setCopied] = useState<'success' | 'failure'>()
  const [sourceVisited, setSourceVisited] = useState(false)
  const copySource = async (): Promise<void> => {
    if (resourceState.status !== 'ready') return
    try {
      const { id, size } = resourceState.resource
      const decoder = new TextDecoder()
      let text = ''
      for (let begin = 0; begin < size;) {
        const end = Math.min(size, begin + 512 * 1024)
        const range = await window.api.previewResources.readRange({ resourceId: id, begin, end })
        const bytes = previewRangeBytes(range.data, end - begin)
        if (
          range.begin !== begin ||
          range.end !== end ||
          range.total !== size ||
          bytes?.length !== end - begin
        )
          throw Error()
        text += decoder.decode(bytes, { stream: true })
        begin = end
      }
      await copyText(text + decoder.decode())
      setCopied('success')
      window.setTimeout(() => setCopied(undefined), 1600)
    } catch {
      setCopied('failure')
    }
  }
  const modeToggle = (
    <div
      data-browser-file-tools=""
      role="group"
      aria-label={t('HTML file actions')}
      data-research-video-export-toolbar
      className="flex min-w-0 shrink-0 flex-wrap items-center gap-1 border-b border-border-300 bg-bg-000 px-2 py-1.5"
    >
      <HtmlModeToggle
        mode={mode}
        onChange={(value) => {
          if (value === 'source') setSourceVisited(true)
          setMode(value)
        }}
      />
      {tools?.versions}
      <div className="flex-1" />
      {mode === 'source' && (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t('Copy source')}
          title={t('Copy source')}
          onClick={() => void copySource()}
        >
          {copied === 'success' ? <Check /> : <Copy />}
        </Button>
      )}
      {tools?.actions(mode === 'source')}
      {!exporting &&
        item.source !== 'caseAttachment' &&
        mode === 'render' &&
        canExportFilm &&
        resourceState.status === 'ready' &&
        !isRemoteWebSurface() && (
          <div className="ml-auto flex min-w-0 flex-wrap justify-end gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  ref={exportButtonRef}
                  size="icon-xs"
                  variant="ghost"
                  title={t('Render video (MP4)')}
                  disabled={htmlDownload.status === 'saving'}
                >
                  <Video aria-hidden="true" />
                  <span className="sr-only">{t('Render video (MP4)')}</span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                {researchVideoResolutionSchema.options.map((resolution) => (
                  <DropdownMenuItem
                    key={resolution}
                    onSelect={() => {
                      if (installBytes !== undefined) setExportResolution(resolution)
                      else void exportVideo(resolution)
                    }}
                  >
                    {resolutionLabel(resolution)}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <p className="px-2 py-1.5 text-xs text-muted-foreground">
                  {t(
                    'MP4 uses landscape (16:9). If export is interrupted, it restarts from the beginning.'
                  )}
                </p>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              size="icon-xs"
              variant="ghost"
              title={t('Save shareable HTML')}
              disabled={htmlDownload.status === 'saving'}
              aria-busy={htmlDownload.status === 'saving'}
              aria-label={t('Save shareable HTML')}
              aria-describedby={sharingDescriptionId}
              onClick={() => void htmlDownload.execute()}
            >
              {htmlDownload.status === 'saving' ? (
                <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : htmlDownload.status === 'saved' ? (
                <Check aria-hidden="true" />
              ) : (
                <Download aria-hidden="true" />
              )}
              <span className="sr-only" role="status">
                {htmlDownload.status === 'saving'
                  ? t('Saving...')
                  : htmlDownload.status === 'saved'
                    ? t('Saved')
                    : null}
              </span>
            </Button>
            <p
              id={sharingDescriptionId}
              className="basis-full text-right text-xs text-muted-foreground"
            >
              {t(
                'Shared HTML can include the conversation on this branch, entire CSV files, embedded media, and runnable app code.'
              )}
            </p>
          </div>
        )}
    </div>
  )
  const exportStatus = exporting && (
    <div className="shrink-0 border-b border-border-300 bg-bg-000 px-3 py-2">
      <p className="mb-2 text-xs text-muted-foreground">{resolutionLabel(exportResolution)}</p>
      <div data-research-video-export-status className="flex min-w-0 items-center gap-3">
        {installSnapshot ? (
          <DownloadProgressLine compact progress={localModelDownloadProgress(installSnapshot)} />
        ) : exportProgress ? (
          <ResearchVideoProgressLine compact progress={exportProgress} />
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <span role="status" className="truncate">
              {t('Exporting MP4…')}
            </span>
          </div>
        )}
        <Button
          size="xs"
          variant="ghost"
          className="shrink-0"
          onClick={() => void cancelExport().catch((error) => setExportError(String(error)))}
        >
          {t('Cancel')}
        </Button>
      </div>
    </div>
  )
  const installPrompt = !exporting &&
    installBytes !== undefined &&
    mode === 'render' &&
    canExportFilm &&
    !isRemoteWebSurface() && (
      <div className="flex min-w-0 shrink-0 items-center gap-3 border-b border-border-300 bg-bg-000 px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {RESEARCH_VIDEO_EXPORT_OPTIONS[exportResolution].label} ·{' '}
          {t('Video export components required: {{size}} MiB', {
            size: (installBytes / 1024 / 1024).toFixed(1)
          })}
        </span>
        <Button
          size="xs"
          variant="secondary"
          className="shrink-0"
          onClick={() => void exportVideo(exportResolution, true)}
        >
          <Video aria-hidden="true" />
          {t('Install and export')}
        </Button>
      </div>
    )
  const topContent = (
    <>
      {modeToggle}
      {candidate && (
        <ConfirmActionDialog
          open
          title={t('Reload with these resources?')}
          description={t(
            'This page can read the selected files until you close it. Reloading discards unsaved changes.'
          )}
          confirmLabel={t('Reload')}
          cancelLabel={t('Cancel')}
          onCancel={() => setCandidate(undefined)}
          onConfirm={() => {
            setBrowserZip(candidate)
            setCandidate(undefined)
            setZipFailed(false)
          }}
        />
      )}
      {(zipFailed || (browserZip && resourceState.status === 'error')) && (
        <Alert
          variant="inline"
          role="alert"
          level="warning"
          description={t('Could not add resources. Choose a folder or ZIP up to 40 MiB.')}
          onDismiss={() => {
            setZipFailed(false)
            if (resourceState.status === 'error') setBrowserZip(undefined)
          }}
        />
      )}
      {copied === 'failure' && (
        <Alert
          role="alert"
          level="warning"
          variant="inline"
          title={t('Could not copy code. Try again.')}
          onDismiss={() => setCopied(undefined)}
        />
      )}
      {exportStatus}
      {installPrompt}
      {exportError && (
        <Alert
          role="alert"
          onDismiss={() => setExportError(undefined)}
          level="warning"
          variant="inline"
          description={
            exportError === RESEARCH_VIDEO_PLAYER_SIZE_ERROR
              ? t('The film exceeds 200 MiB. Shorten it or use smaller media.')
              : exportError
          }
        />
      )}
      {htmlDownload.status === 'error' && (
        <Alert
          role="alert"
          onDismiss={htmlDownload.dismissError}
          level="warning"
          variant="inline"
          description={t('Download failed. Try again')}
        />
      )}
      {exportedPath && (
        <ResearchVideoExportComplete
          filePath={exportedPath}
          resolution={RESEARCH_VIDEO_EXPORT_OPTIONS[exportResolution].label}
          onClose={() => setExportedPath(undefined)}
          onRestoreFocus={() => exportButtonRef.current?.focus()}
        />
      )}
    </>
  )

  if (resourceState.status === 'ready' && resourceState.resource.application) {
    return (
      <BrowserSurface
        key={resourceState.resource.id}
        item={item}
        resource={resourceState.resource}
        browserZip={browserZip}
        toolbar={topContent}
        addResources={
          !canExportFilm &&
          !exporting &&
          ['artifact', 'upload', 'local'].includes(item.source ?? 'artifact')
            ? chooseResources
            : undefined
        }
        onFilmReady={(duration) =>
          setVideo((previous) => ({ key: requestKey, duration: duration ?? previous?.duration }))
        }
        sourceVisible={mode === 'source'}
        source={sourceVisited ? <HtmlSourceContent {...props} topContent={null} /> : undefined}
      />
    )
  }

  if (mode === 'source') {
    return <HtmlSourceContent {...props} topContent={topContent} />
  }

  if (resourceState.status === 'loading') return <PreviewLoadingContent />
  return (
    <div className="flex size-full flex-col overflow-hidden bg-bg-10">
      {topContent}
      <div className="min-h-0 flex-1">
        <PreviewErrorCard
          name={item.name}
          error={resourceState.status === 'error' ? resourceState.error : undefined}
          fallbackMessage={t("HTML couldn't be read for preview")}
        />
      </div>
    </div>
  )
}
