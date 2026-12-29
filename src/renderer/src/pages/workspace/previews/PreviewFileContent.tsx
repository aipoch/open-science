import { renderPreviewFile } from './preview-registry'
import { Suspense } from 'react'
import { PreviewUnsupportedContent } from './PreviewFallback'
import { PreviewRuntimeBoundary } from './preview-runtime'
import type { PreviewDownloadVersionContext } from './preview-runtime-context'
import type { PreviewFileRendererProps } from './preview-types'

export const PreviewFileContent = ({
  item,
  imageEditPresentation,
  onPinImageSource,
  onImageEditorVersionChange,
  onImageEditActionChange,
  presentation,
  readOnly,
  caseIntroduction,
  downloadVersionContext,
  onRetry,
  annotationVersionId,
  annotationBlockedByHistoricalVersion,
  annotationVersionPending,
  activeAnnotations,
  onAddAnnotation,
  onUpdateAnnotationNote,
  onRemoveAnnotation,
  onUndoAnnotation,
  onRedoAnnotation,
  onAnnotationError,
  onPdfReadingPositionChange,
  pdfProseRegions,
  pdfProseRegionIdentityKey,
  onPdfProseRegionsChange,
  onPdfTranslationChange,
  suppressFailure
}: PreviewFileRendererProps & {
  downloadVersionContext?: PreviewDownloadVersionContext
  onRetry?: () => Promise<void>
  // The managed-version owner already renders the authoritative recovery surface.
  // Avoid mounting a second renderer-level failure card underneath it.
  suppressFailure?: boolean
}): React.JSX.Element | null => {
  if (suppressFailure) return null

  const content = renderPreviewFile({
    item,
    imageEditPresentation,
    onPinImageSource,
    onImageEditorVersionChange,
    onImageEditActionChange,
    presentation,
    readOnly: item.source === 'compute-output' || item.source === 'caseAttachment' || readOnly,
    caseIntroduction,
    annotationVersionId,
    annotationBlockedByHistoricalVersion,
    annotationVersionPending,
    activeAnnotations,
    onAddAnnotation,
    onUpdateAnnotationNote,
    onRemoveAnnotation,
    onUndoAnnotation,
    onRedoAnnotation,
    onAnnotationError,
    onPdfReadingPositionChange,
    pdfProseRegions,
    pdfProseRegionIdentityKey,
    onPdfProseRegionsChange,
    onPdfTranslationChange
  })

  return (
    <PreviewRuntimeBoundary
      item={item}
      downloadVersionContext={downloadVersionContext}
      onRetry={onRetry}
    >
      <Suspense fallback={null}>
        {content ?? (
          <PreviewUnsupportedContent
            path={item.path}
            name={item.name}
            source={item.source}
            projectId={item.projectId}
            fileId={item.managedFileId}
            versionId={item.selectedVersionId}
          />
        )}
      </Suspense>
    </PreviewRuntimeBoundary>
  )
}
