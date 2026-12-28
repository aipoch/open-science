import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import type { PackageIntroductionAttachment } from '@/lib/package-attachments/package-introduction-images'
import { PACKAGE_HTML_INTRODUCTION_FILENAME } from '../../../../../shared/package-attachment'
import { acquireIntroductionResource } from '@/lib/package-attachments/package-introduction-content'

type DownloadProps = { attachment: PackageIntroductionAttachment; description?: string }

export function PackageIntroductionDownloadNotice(props: DownloadProps): React.JSX.Element {
  return <IntroductionDownload key={JSON.stringify(props.attachment)} {...props} />
}

function IntroductionDownload({ attachment, description }: DownloadProps): React.JSX.Element {
  const { t } = useTranslation()
  const [status, setStatus] = useState<'idle' | 'saving' | 'error'>('idle')
  const active = useRef<{ controller: AbortController; url?: string }>(undefined)
  useEffect(() => () => active.current?.controller.abort(), [])

  const download = async (): Promise<void> => {
    if (active.current && !active.current.url) return
    active.current ??= { controller: new AbortController() }
    const attempt = active.current
    setStatus('saving')
    const { signal } = attempt.controller
    try {
      if (!attempt.url) {
        const resource = await acquireIntroductionResource(
          { ...attachment, purpose: 'download' },
          signal
        )
        if (signal.aborted) return
        if (resource.mimeType !== 'application/octet-stream')
          throw new Error('Introduction download is unavailable.')
        attempt.url = resource.url
      }
      const link = document.createElement('a')
      link.href = attempt.url
      link.download = PACKAGE_HTML_INTRODUCTION_FILENAME
      link.click()
      setStatus('idle')
    } catch {
      if (signal.aborted) return
      attempt.controller.abort()
      active.current = undefined
      setStatus('error')
    }
  }

  return (
    <Alert
      variant="inline"
      level="warning"
      description={description ?? t('This HTML introduction is too large to preview.')}
      actions={{
        primary: {
          label: t('Download'),
          onClick: () => void download(),
          loading: status === 'saving'
        }
      }}
    >
      {status === 'error' && <p role="alert">{t('Download failed. Try again')}</p>}
    </Alert>
  )
}
