import { useTranslation } from 'react-i18next'

import { PreviewErrorCard, PreviewLoadingContent } from '../PreviewFallback'
import type { PreviewFileRendererProps } from '../preview-types'
import type { PreviewFileContentLoadState } from '../usePreviewFileContent'
import { SourcePreviewContent } from './SourcePreview'

// Presentation half of the JSON preview, split from the reading half so the Plan-aware JSON
// renderer can back both its raw view and its fallback path with one loaded preview.
export const JsonPreviewBody = ({
  item,
  presentation,
  state
}: PreviewFileRendererProps &
  Readonly<{ state: PreviewFileContentLoadState }>): React.JSX.Element => {
  const { t } = useTranslation()

  if (state.status === 'loading') return <PreviewLoadingContent />

  if (state.status === 'error' || state.preview.encoding !== 'utf8') {
    return (
      <PreviewErrorCard
        name={item.name}
        error={state.status === 'error' ? state.error : undefined}
        fallbackMessage={t("JSON couldn't be read for preview")}
      />
    )
  }

  if (state.preview.truncated || state.pagination.pageNumber > 1) {
    return (
      <SourcePreviewContent
        item={item}
        presentation={presentation}
        content={state.preview.content}
        pagination={state.pagination}
      />
    )
  }

  let errorContent: React.JSX.Element | undefined
  try {
    // Validate syntax only: parsing must never replace the source shown to the user.
    JSON.parse(state.preview.content)
  } catch (error) {
    errorContent = (
      <div className="shrink-0 border-b border-border-300 bg-bg-000 px-3 py-2 text-[12px] text-danger-000">
        {error instanceof SyntaxError
          ? t('Invalid JSON: {{error}}', { error: error.message || t('Invalid JSON') })
          : t('JSON validation unavailable')}
      </div>
    )
  }

  return (
    <SourcePreviewContent
      item={item}
      presentation={presentation}
      content={state.preview.content}
      pagination={state.pagination}
      topContent={errorContent}
    />
  )
}
