import { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import { Checkbox } from 'radix-ui'
import * as AlertDialog from '@/components/ui/alert-dialog'
import { useTranslation } from 'react-i18next'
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
import {
  setSideChatCloseConfirmation,
  shouldConfirmSideChatClose
} from './side-chat-close-preferences'

export function SideChatCloseConfirmation({ sessionId }: { sessionId: string }): React.JSX.Element {
  const { t } = useTranslation()
  const [approve, setApprove] = useState<(() => void) | undefined>()
  const [remember, setRemember] = useState(false)
  useEffect(
    () =>
      previewCloseGuards.register(
        sideChatTabId(sessionId),
        (action) => {
          setRemember(false)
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
            <Checkbox.Root
              checked={remember}
              onCheckedChange={(checked) => setRemember(checked === true)}
              className="flex size-4 shrink-0 items-center justify-center rounded border border-border-300 bg-bg-000 data-[state=checked]:border-primary data-[state=checked]:bg-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Checkbox.Indicator>
                <Check className="size-3 text-primary-foreground" aria-hidden="true" />
              </Checkbox.Indicator>
            </Checkbox.Root>
            <span>{t("Don't ask again")}</span>
          </label>
          <div className={dialogFooterClassName}>
            <AlertDialog.Cancel asChild>
              <Button variant="outline">{t('Cancel')}</Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action asChild>
              <Button
                onClick={() => {
                  if (remember) setSideChatCloseConfirmation(false)
                  setRemember(false)
                  setApprove(undefined)
                  approve?.()
                }}
              >
                {t('Close Side chat')}
              </Button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  )
}
