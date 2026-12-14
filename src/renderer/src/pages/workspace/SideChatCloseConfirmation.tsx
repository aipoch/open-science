import { useEffect, useState } from 'react'
import * as AlertDialog from '@/components/ui/alert-dialog'
import { useTranslation } from 'react-i18next'
import { ErrorNotice } from '@/components/error-notice'
import { Button } from '@/components/ui/button'
import {
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName,
  dialogDescriptionClassName,
  dialogFooterClassName
} from '@/components/ui/dialog-chrome'
import { previewCloseGuards } from '@/stores/preview-close-guard'
import { sideChatTabId } from '@/stores/preview-workbench-store'

const sideChatCloseDismissedKey = 'open-science:side-chat-close-confirmation-dismissed'

function shouldConfirmSideChatClose(): boolean {
  try {
    return window.localStorage.getItem(sideChatCloseDismissedKey) !== 'true'
  } catch {
    return true
  }
}

function setSideChatCloseConfirmation(enabled: boolean): boolean {
  try {
    if (enabled) window.localStorage.removeItem(sideChatCloseDismissedKey)
    else window.localStorage.setItem(sideChatCloseDismissedKey, 'true')
    return true
  } catch {
    return false
  }
}

export function SideChatCloseConfirmation({ sessionId }: { sessionId: string }): React.JSX.Element {
  const { t } = useTranslation()
  const [approve, setApprove] = useState<(() => void) | undefined>()
  const [remember, setRemember] = useState(false)
  const [saveError, setSaveError] = useState<string | undefined>()
  useEffect(
    () =>
      previewCloseGuards.register(
        sideChatTabId(sessionId),
        (action) => {
          setRemember(false)
          setSaveError(undefined)
          setApprove(() => action)
        },
        shouldConfirmSideChatClose
      ),
    [sessionId]
  )
  return (
    <AlertDialog.Root
      open={Boolean(approve)}
      onOpenChange={(open) => {
        if (!open) {
          setApprove(undefined)
          setRemember(false)
          setSaveError(undefined)
        }
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={dialogOverlayClassName} />
        <AlertDialog.Content
          className={dialogPanelClassName('w-[min(420px,calc(100vw-2rem))] p-6')}
        >
          <AlertDialog.Title className={dialogTitleClassName}>
            {t('Close Side chat?')}
          </AlertDialog.Title>
          <AlertDialog.Description className={dialogDescriptionClassName}>
            {t(
              'Closing this Side chat tab will stop it and delete its saved conversation. This cannot be undone.'
            )}
          </AlertDialog.Description>
          <label className="mt-4 mb-4 flex cursor-pointer select-none items-center gap-2 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => {
                setRemember(event.target.checked)
                setSaveError(undefined)
              }}
              className="size-4 shrink-0 accent-primary"
            />
            <span>{t("Don't ask again")}</span>
          </label>
          {saveError ? (
            <ErrorNotice tone="red" inline role="alert" className="mb-4" title={saveError} />
          ) : null}
          <div className={dialogFooterClassName}>
            <AlertDialog.Cancel asChild>
              <Button variant="outline">{t('Cancel')}</Button>
            </AlertDialog.Cancel>
            <Button
              type="button"
              onClick={() => {
                if (remember && !setSideChatCloseConfirmation(false)) {
                  setSaveError(t('Settings could not be saved'))
                  return
                }
                setRemember(false)
                setSaveError(undefined)
                setApprove(undefined)
                approve?.()
              }}
            >
              {t('Close Side chat')}
            </Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  )
}
