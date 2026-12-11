import { useState } from 'react'
import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import { PackageIntroductionFrame } from '../PackageIntroductionFrame'
import { useTranslation } from 'react-i18next'
import {
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  PackageIntroductionHtml
} from '../PackageIntroductionHtml'
import { ErrorNotice } from '@/components/error-notice'
import {
  usePackageIntroduction,
  type PackageIntroductionReader
} from '@/lib/package-attachments/use-package-introduction'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import { PreviewErrorCard, PreviewLoadingContent } from '../PreviewFallback'
import { usePreviewFileContent } from '../usePreviewFileContent'
import { HtmlPreviewRenderer } from './HtmlPreview'
import type { PreviewFileRendererProps } from '../preview-types'

function IntroductionFile({
  item,
  introduction
}: {
  item: PreviewFileItem
  introduction: PackageIntroductionReader
}): React.JSX.Element {
  const { t } = useTranslation()
  const [missingLink, setMissingLink] = useState(false)
  const state = usePreviewFileContent({
    ...item,
    isPackageNote: false,
    maxBytes: PACKAGE_INTRODUCTION_HTML_MAX_BYTES
  })
  if (state.status === 'loading') return <PreviewLoadingContent />
  if (state.status === 'error' || state.preview.encoding !== 'utf8')
    return (
      <PreviewErrorCard
        name={item.name}
        error={state.status === 'error' ? state.error : undefined}
        fallbackMessage={t("HTML couldn't be read for preview")}
      />
    )
  if (state.preview.truncated || state.preview.size > PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
    return <ErrorNotice inline description={t('This HTML introduction is too large to preview.')} />
  if (
    item.source === 'packageAttachment' &&
    introduction.importedRevision !== undefined &&
    !isRemoteWebSurface()
  ) {
    return (
      <div className="flex size-full min-h-0 flex-col">
        {missingLink && (
          <ErrorNotice
            role="alert"
            level="warning"
            description={t('The linked attachment could not be found in this package.')}
            dismissButton={{ label: t('Dismiss'), onClick: () => setMissingLink(false) }}
          />
        )}
        <div className="min-h-0 flex-1">
          <PackageIntroductionFrame
            content={state.preview.content}
            attachmentsKey={introduction.importedRevision}
            resolveImage={introduction.resolveImage}
            onOpenLink={(destination) => setMissingLink(!introduction.onOpenLink(destination))}
          />
        </div>
      </div>
    )
  }
  return (
    <div className="relative size-full overflow-auto bg-bg-10 p-4">
      <PackageIntroductionHtml key={item.path} content={state.preview.content} {...introduction} />
    </div>
  )
}

export function PackageIntroductionHtmlPreview(props: PreviewFileRendererProps): React.JSX.Element {
  const { t } = useTranslation()
  const introduction = usePackageIntroduction(props.item, props.caseIntroduction)
  if (introduction === 'loading') return <PreviewLoadingContent />
  if (introduction === 'unavailable')
    return <ErrorNotice inline description={t('Preview unavailable.')} />
  if (!introduction) return <HtmlPreviewRenderer {...props} />
  if ((props.item.size ?? 0) > PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
    return <ErrorNotice inline description={t('This HTML introduction is too large to preview.')} />
  return <IntroductionFile key={props.item.id} item={props.item} introduction={introduction} />
}
