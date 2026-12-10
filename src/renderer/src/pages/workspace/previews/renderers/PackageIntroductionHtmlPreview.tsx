import { useTranslation } from 'react-i18next'
import {
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  PackageIntroductionHtml
} from '@/components/PackageIntroductionHtml'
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

function StaticHtmlFile({
  item,
  introduction
}: {
  item: PreviewFileItem
  introduction: PackageIntroductionReader
}): React.JSX.Element {
  const { t } = useTranslation()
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
  return state.preview.truncated || state.preview.size > PACKAGE_INTRODUCTION_HTML_MAX_BYTES ? (
    <ErrorNotice inline description={t('This HTML introduction is too large to preview.')} />
  ) : (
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
  return <StaticHtmlFile item={props.item} introduction={introduction} />
}
