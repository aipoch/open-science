import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'

// This notice belongs to the Specialist picker's attempted-send popover, not the composer queue.
export const SpecialistUnavailableNotice = ({
  onDismiss
}: {
  onDismiss: () => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  return (
    <Alert
      level="warning"
      variant="inline"
      role="status"
      data-testid="specialist-unavailable-notice"
      title={t('This Specialist is no longer available')}
      description={`${t('Choose another Specialist before sending a message.')} ${t('Your draft is preserved.')}`}
      dismissLabel={t('Close')}
      onDismiss={onDismiss}
    />
  )
}
