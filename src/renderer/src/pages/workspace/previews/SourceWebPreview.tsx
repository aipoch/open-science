import { BrowserSurface } from '@/components/browser/BrowserSurface'
import { browserAddress } from '../../../../../shared/browser-navigation'
import { useTranslation } from 'react-i18next'
import type { PreviewSourceItem } from '@/stores/preview-workbench-contract'

const SourceWebPreview = ({
  item,
  onClose,
  isActive = true
}: {
  item: PreviewSourceItem
  onClose?: () => void
  isActive?: boolean
}): React.JSX.Element => {
  const { t } = useTranslation()
  if (item.url && !browserAddress(item.url)) {
    return (
      <div className="flex size-full items-center justify-center px-6 text-center text-sm text-text-300">
        {t('Enter a valid HTTP or HTTPS address.')}
      </div>
    )
  }
  return <BrowserSurface key={item.url} item={item} activeTab={isActive} onClose={onClose} />
}

export { SourceWebPreview }
