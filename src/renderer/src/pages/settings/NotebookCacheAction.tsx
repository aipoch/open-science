import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import * as AlertDialog from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { ErrorNotice } from '@/components/error-notice'
import { useStorageInfoStore } from '@/stores/storage-info-store'
import {
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogHeaderClassName,
  dialogTitleClassName,
  dialogDescriptionClassName,
  dialogFooterClassName
} from '@/components/ui/dialog-chrome'
import type { NotebookCacheClearRefusal } from '../../../../shared/storage'

type NotebookCacheActionProps = {
  formatBytes: (bytes: number) => string
}

// Clears `<dataRoot>/runtime/cache/notebook` (package, model and dataset downloads reused by Notebook
// runs). Main refuses while any Notebook workload may use the cache; refusals and failures stay
// inline beside the action because they only affect this maintenance task.
export const NotebookCacheAction = ({
  formatBytes
}: NotebookCacheActionProps): React.JSX.Element => {
  const { t } = useTranslation()
  const [clearStatus, setClearStatus] = useState<string>()
  const [problem, setProblem] = useState<NotebookCacheClearRefusal | 'failed'>()
  const [busy, setBusy] = useState(false)

  const problemTitle = (value: NotebookCacheClearRefusal | 'failed'): string => {
    switch (value) {
      case 'notebook-active':
        return t(
          'Notebook kernels, shells or package installs are still active. Stop them, then try again.'
        )
      case 'data-root-busy':
        return t('The data folder is being moved or is unavailable. Try again when it is ready.')
      case 'in-progress':
        return t('Notebook caches are already being cleared.')
      case 'failed':
        return t('Could not clear Notebook caches.')
    }
  }

  const clear = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setProblem(undefined)
    setClearStatus(undefined)
    try {
      const result = await window.api.storage.clearNotebookCache()
      if (!result.ok) {
        setProblem(result.reason)
        return
      }
      // Storage owns scan failures; successful cleanup must still be reported as successful.
      await useStorageInfoStore
        .getState()
        .refresh()
        .catch(() => undefined)
      const size = formatBytes(result.removedBytes)
      setClearStatus(
        result.retainedEntries
          ? t('Notebook caches partly cleared. {{size}} freed; some files in use were kept.', {
              size
            })
          : t('Notebook caches cleared. {{size}} freed.', { size })
      )
    } catch {
      setProblem('failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <AlertDialog.Root>
        <AlertDialog.Trigger asChild>
          <Button size="sm" variant="outline" disabled={busy}>
            {busy ? t('Clearing Notebook caches…') : t('Clear Notebook caches')}
          </Button>
        </AlertDialog.Trigger>
        <AlertDialog.Portal>
          <AlertDialog.Overlay className={dialogOverlayClassName} />
          <AlertDialog.Content className={dialogPanelClassName('max-w-lg p-0')}>
            <div className={dialogHeaderClassName}>
              <div>
                <AlertDialog.Title className={dialogTitleClassName}>
                  {t('Clear Notebook caches?')}
                </AlertDialog.Title>
                <AlertDialog.Description className={dialogDescriptionClassName}>
                  {t(
                    'This removes package, model and dataset downloads cached for Notebook runs. They will be downloaded again the next time they are needed, which can take a while. Notebook environments, files and results are kept.'
                  )}
                </AlertDialog.Description>
              </div>
            </div>
            <div className={dialogFooterClassName}>
              <AlertDialog.Cancel asChild>
                <Button variant="ghost">{t('Cancel')}</Button>
              </AlertDialog.Cancel>
              <AlertDialog.Action asChild>
                <Button variant="destructive" onClick={() => void clear()}>
                  {t('Clear')}
                </Button>
              </AlertDialog.Action>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>
      <p role="status" className="text-xs text-muted-foreground">
        {clearStatus}
      </p>
      {problem ? (
        <ErrorNotice inline role="alert" title={problemTitle(problem)} tone="amber" />
      ) : null}
    </div>
  )
}
