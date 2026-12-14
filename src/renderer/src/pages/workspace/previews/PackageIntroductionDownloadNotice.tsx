import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ErrorNotice } from '@/components/error-notice'
import type { PackageIntroductionAttachment } from '@/lib/package-attachments/package-introduction-images'
import { PACKAGE_HTML_INTRODUCTION_FILENAME } from '../../../../../shared/package-attachment'
import type { ManagedPreviewResource } from '../../../../../shared/preview-resources'

export function PackageIntroductionDownloadNotice({
  attachment,
  description
}: {
  attachment: PackageIntroductionAttachment
  description?: string
}): React.JSX.Element {
  const key =
    attachment.source === 'packageAttachment'
      ? JSON.stringify([
          attachment.source,
          attachment.projectId,
          attachment.sessionId,
          attachment.path
        ])
      : attachment.path
  return <IntroductionDownload key={key} attachment={attachment} description={description} />
}

function IntroductionDownload({
  attachment,
  description
}: {
  attachment: PackageIntroductionAttachment
  description?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const [status, setStatus] = useState<'idle' | 'saving' | 'error'>('idle')
  const lifetime = useRef<AbortSignal | null>(null)
  const resource = useRef<ManagedPreviewResource | null>(null)
  const pending = useRef(false)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller.signal
    return () => {
      controller.abort()
      if (resource.current) {
        void window.api.previewResources
          .release({ resourceId: resource.current.id })
          .catch(() => undefined)
        resource.current = null
      }
    }
  }, [])

  const download = async (): Promise<void> => {
    const signal = lifetime.current
    if (!signal || signal.aborted || pending.current) return
    pending.current = true
    setStatus('saving')
    try {
      const api = window.api.previewResources
      if (!resource.current) {
        const acquired = await api.acquire({ ...attachment, purpose: 'download' })
        if (signal.aborted || acquired.mimeType !== 'application/octet-stream') {
          await api.release({ resourceId: acquired.id }).catch(() => undefined)
          if (signal.aborted) return
          throw new Error('Introduction download is unavailable.')
        }
        resource.current = acquired
      }
      const link = document.createElement('a')
      link.href = resource.current.url
      link.download = PACKAGE_HTML_INTRODUCTION_FILENAME
      link.click()
      // The browser opens the capability after the click. Keep it alive while this notice is open.
      setStatus('idle')
    } catch {
      if (!signal.aborted) setStatus('error')
    } finally {
      pending.current = false
    }
  }

  return (
    <ErrorNotice
      inline
      description={description ?? t('This HTML introduction is too large to preview.')}
      primaryButton={{
        label: t('Download'),
        onClick: () => void download(),
        loading: status === 'saving'
      }}
    >
      {status === 'error' && <p role="alert">{t('Download failed. Try again')}</p>}
    </ErrorNotice>
  )
}
