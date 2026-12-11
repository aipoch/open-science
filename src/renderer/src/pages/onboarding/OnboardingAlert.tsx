import { useTranslation } from 'react-i18next'
import { Alert, type AlertAction, type AlertDismissReason } from '@/components/ui/alert'

export type OnboardingFailure = { summary: string; details: string }

export function OnboardingAlert({
  className,
  failure,
  onDismiss,
  retry
}: {
  className?: string
  failure: OnboardingFailure
  onDismiss: (reason: AlertDismissReason) => void
  retry?: AlertAction
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <Alert
      level="warning"
      variant="inline"
      key={failure.details}
      className={className}
      role="alert"
      description={failure.summary}
      diagnostics={{ mode: 'disclosure', label: t('Error details'), text: failure.details }}
      dismissLabel={t('Dismiss')}
      onDismiss={onDismiss}
      actions={{ primary: retry }}
    />
  )
}
