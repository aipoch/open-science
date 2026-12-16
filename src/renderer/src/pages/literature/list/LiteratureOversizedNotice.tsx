import { useLiteratureClient } from '../literature-read-pages'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LiteratureAlert } from '../LiteratureAlert'

export function LiteratureOversizedNotice({ itemId }: { itemId: string }): React.JSX.Element {
  const { downloadLiteratureRecord } = useLiteratureClient()

  const { t } = useTranslation()
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  return (
    <LiteratureAlert
      title={t('This reference is too large to display. Download the complete record as JSON.')}
      description={failed ? t('References could not be exported.') : undefined}
      actions={{
        primary: {
          label: t('Download JSON'),
          loading,
          onClick: () => {
            if (loading) return
            setLoading(true)
            setFailed(false)
            void downloadLiteratureRecord(itemId)
              .catch(() => setFailed(true))
              .finally(() => setLoading(false))
          }
        }
      }}
    />
  )
}
