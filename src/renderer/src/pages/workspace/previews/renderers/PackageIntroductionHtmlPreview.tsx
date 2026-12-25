import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PackageIntroductionFrame } from '../PackageIntroductionFrame'
import { PackageIntroductionDownloadNotice } from '../PackageIntroductionDownloadNotice'
import { Alert } from '@/components/ui/alert'
import {
  decodeIntroduction,
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES
} from '@/lib/package-attachments/package-introduction-content'
import type { PackageIntroductionAttachment } from '@/lib/package-attachments/package-introduction-images'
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
  attachment,
  introduction
}: {
  item: PreviewFileItem
  attachment: PackageIntroductionAttachment
  introduction: PackageIntroductionReader
}): React.JSX.Element {
  const { t } = useTranslation()
  const [missingLink, setMissingLink] = useState(false)
  // A JSON RPC response can exceed its transport limit when quoted HTML expands during encoding.
  const state = usePreviewFileContent({
    ...item,
    isPackageNote: false,
    encoding: 'base64',
    maxBytes: PACKAGE_INTRODUCTION_HTML_MAX_BYTES
  })
  const preview = state.status === 'ready' ? state.preview : undefined
  const content = useMemo(() => decodeIntroduction(preview), [preview])
  if (state.status === 'loading') return <PreviewLoadingContent />
  if (preview && preview.size > PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
    return <PackageIntroductionDownloadNotice attachment={attachment} />
  if (content === undefined)
    return (
      <PreviewErrorCard
        name={item.name}
        error={state.status === 'error' ? state.error : undefined}
        fallbackMessage={t("HTML couldn't be read for preview")}
      />
    )

  return (
    <div className="flex size-full min-h-0 flex-col">
      {missingLink && (
        <Alert
          role="alert"
          level="warning"
          description={t('The linked attachment could not be found in this package.')}
          dismissLabel={t('Dismiss')}
          onDismiss={() => setMissingLink(false)}
        />
      )}
      <div className="min-h-0 flex-1">
        <PackageIntroductionFrame
          item={item}
          attachment={attachment}
          content={content}
          attachmentsKey={introduction.revision ?? 0}
          assets={introduction.assets}
          resolveImage={introduction.resolveImage}
          onOpenLink={(destination) => setMissingLink(!introduction.onOpenLink(destination))}
        />
      </div>
    </div>
  )
}

export function PackageIntroductionHtmlPreview(props: PreviewFileRendererProps): React.JSX.Element {
  const { t } = useTranslation()
  const { item } = props
  const introduction = usePackageIntroduction(item, props.caseIntroduction)
  if (introduction === 'loading') return <PreviewLoadingContent />
  if (!introduction) return <HtmlPreviewRenderer {...props} />
  if (introduction === 'unavailable')
    return <Alert variant="inline" level="warning" description={t('Preview unavailable.')} />

  const { source, projectId, sessionId, path } = item
  let attachment: PackageIntroductionAttachment
  if (source === 'caseAttachment') attachment = { source, path }
  else if (source === 'packageAttachment' && projectId)
    attachment = { source, projectId, sessionId, path }
  else return <Alert variant="inline" level="warning" description={t('Preview unavailable.')} />

  if ((introduction.size ?? item.size ?? 0) > PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
    return <PackageIntroductionDownloadNotice attachment={attachment} />
  return (
    <IntroductionFile
      key={item.id}
      item={item}
      attachment={attachment}
      introduction={introduction}
    />
  )
}
