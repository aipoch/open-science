import type { PreviewFileRendererProps } from './preview-types'
import { lazy } from 'react'
import { CodePreviewRenderer } from './renderers/CodePreview'
import { CsvPreviewRenderer } from './renderers/CsvPreview'
import { FastaPreviewRenderer } from './renderers/FastaPreview'
import { HtmlPreviewRenderer } from './renderers/HtmlPreview'
import { isPackageIntroductionCandidate } from '@/lib/package-attachments/use-package-introduction'
import { ImagePreviewRenderer } from './renderers/ImagePreview'
import { MarkdownPreviewRenderer } from './renderers/MarkdownPreview'
import { PlanJsonPreview } from './renderers/PlanJsonPreview'
import { TextPreviewRenderer } from './renderers/TextPreview'
import { getFileExtension } from '../preview-support'

const PackageIntroductionHtmlPreview = lazy(() =>
  import('./renderers/PackageIntroductionHtmlPreview').then(
    ({ PackageIntroductionHtmlPreview }) => ({
      default: PackageIntroductionHtmlPreview
    })
  )
)
const OfficePreviewRenderer = lazy(() =>
  import('./renderers/OfficePreview').then(({ OfficePreviewRenderer }) => ({
    default: OfficePreviewRenderer
  }))
)
const PptxAnnotatedPreviewRenderer = lazy(() =>
  import('./renderers/PptxAnnotatedPreview').then(({ PptxAnnotatedPreviewRenderer }) => ({
    default: PptxAnnotatedPreviewRenderer
  }))
)
const PdfPreviewRenderer = lazy(() =>
  import('./renderers/PdfPreview').then(({ PdfPreviewRenderer }) => ({
    default: PdfPreviewRenderer
  }))
)
const MoleculePreviewRenderer = lazy(() =>
  import('./renderers/MoleculePreview').then(({ MoleculePreviewRenderer }) => ({
    default: MoleculePreviewRenderer
  }))
)
const PdbPreviewRenderer = lazy(() =>
  import('./renderers/PdbPreview').then(({ PdbPreviewRenderer }) => ({
    default: PdbPreviewRenderer
  }))
)
const TiffPreviewRenderer = lazy(() =>
  import('./renderers/TiffPreview').then(({ TiffPreviewRenderer }) => ({
    default: TiffPreviewRenderer
  }))
)
const VideoPreviewRenderer = lazy(() =>
  import('./renderers/VideoPreview').then(({ VideoPreviewRenderer }) => ({
    default: VideoPreviewRenderer
  }))
)
const NotebookFilePreview = lazy(() =>
  import('./renderers/NotebookFilePreview').then(({ NotebookFilePreview }) => ({
    default: NotebookFilePreview
  }))
)

// Keeps the registry as the single routing point while avoiding dynamic component creation in render.
export const renderPreviewFile = ({
  item,
  imageEditPresentation,
  onPinImageSource,
  onImageEditorVersionChange,
  onImageEditActionChange,
  presentation,
  readOnly,
  caseIntroduction,
  annotationVersionId,
  annotationBlockedByHistoricalVersion,
  annotationVersionPending,
  activeAnnotations,
  onAddAnnotation,
  onUpdateAnnotationNote,
  onRemoveAnnotation,
  onAnnotationError,
  onPdfReadingPositionChange,
  pdfProseRegions,
  pdfProseRegionIdentityKey,
  onPdfProseRegionsChange,
  onPdfTranslationChange
}: PreviewFileRendererProps): React.JSX.Element | undefined => {
  const props = {
    item,
    presentation,
    readOnly,
    annotationVersionId,
    annotationBlockedByHistoricalVersion,
    annotationVersionPending,
    activeAnnotations,
    onAddAnnotation,
    onUpdateAnnotationNote,
    onRemoveAnnotation,
    onAnnotationError
  }
  const introductionCandidate = isPackageIntroductionCandidate(item)
  if (
    !introductionCandidate &&
    (getFileExtension(item.name) === 'ipynb' ||
      item.mimeType?.split(';')[0] === 'application/x-ipynb+json')
  )
    return <NotebookFilePreview {...props} />
  switch (item.format) {
    case 'code':
      return <CodePreviewRenderer {...props} />
    case 'csv':
      return <CsvPreviewRenderer {...props} />
    case 'fasta':
      return <FastaPreviewRenderer {...props} />
    case 'html':
      return introductionCandidate ? (
        <PackageIntroductionHtmlPreview {...props} caseIntroduction={caseIntroduction} />
      ) : (
        <HtmlPreviewRenderer {...props} />
      )
    case 'image':
      return (
        <ImagePreviewRenderer
          {...props}
          imageEditPresentation={imageEditPresentation}
          onPinImageSource={onPinImageSource}
          onImageEditorVersionChange={onImageEditorVersionChange}
          onImageEditActionChange={onImageEditActionChange}
        />
      )
    case 'json':
      return <PlanJsonPreview item={item} readOnly={readOnly} />
    case 'markdown':
      return <MarkdownPreviewRenderer {...props} caseIntroduction={caseIntroduction} />
    case 'pdb':
      return <PdbPreviewRenderer item={item} />
    case 'molecule':
      return <MoleculePreviewRenderer {...props} />
    case 'text':
      return <TextPreviewRenderer {...props} />
    case 'tiff':
      return <TiffPreviewRenderer item={item} />
    case 'video':
      return <VideoPreviewRenderer item={item} />
    case 'pdf':
      return (
        <PdfPreviewRenderer
          {...props}
          onPdfReadingPositionChange={onPdfReadingPositionChange}
          pdfProseRegions={pdfProseRegions}
          pdfProseRegionIdentityKey={pdfProseRegionIdentityKey}
          onPdfProseRegionsChange={onPdfProseRegionsChange}
          onPdfTranslationChange={onPdfTranslationChange}
        />
      )
    case 'presentation':
      return <PptxAnnotatedPreviewRenderer {...props} />
    case 'word':
    case 'spreadsheet':
      return <OfficePreviewRenderer item={item} />
    case 'unknown':
      return undefined
  }
}
