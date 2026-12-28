import { useEffect, useState } from 'react'
import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import {
  UseCaseDetailsBody,
  UseCaseDetailsHeader,
  type UseCaseDetailsContentProps
} from './UseCaseDetailsContent'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import * as Dialog from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { usePackageOperationStore } from '@/stores/package-operation-store'
import { CaseAttachmentDialogContent } from './CaseAttachmentDialogContent'
import { dialogOverlayClassName } from '@/components/ui/dialog-chrome'

type Props = UseCaseDetailsContentProps & {
  opener: HTMLElement
  onClose: () => void
}

export const UseCaseDetailsDialog = ({
  item,
  introductions,
  opener,
  onClose,
  onOpenMarketplace,
  renderImport,
  renderDownloadStatus
}: Props): React.JSX.Element => {
  const { t } = useTranslation()
  const { slug } = item
  const [check, setCheck] = useState<'pending' | 'available' | 'unavailable'>(
    isRemoteWebSurface() ? 'unavailable' : 'pending'
  )
  useEffect(() => {
    if (isRemoteWebSurface()) return
    let active = true
    void window.api.sessions
      .useCaseHasAttachments(slug)
      .catch(() => false)
      .then((present) => {
        if (active) setCheck(present ? 'available' : 'unavailable')
      })
    return () => {
      active = false
    }
  }, [slug])
  const importDialogOpen = usePackageOperationStore((state) => state.open)
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <CaseAttachmentDialogContent
          data-attachment-check={check}
          source={check === 'available' ? { kind: 'official', slug } : undefined}
          collapsedSize="h-[min(780px,88svh)] w-[min(960px,calc(100vw-2rem))]"
          onInteractOutside={(event) => {
            // The global import dialog is a sibling portal, not a child of these details.
            // Radix may deliver the closing gesture after its open state has changed.
            const fromDialog =
              event.target instanceof Element && event.target.closest('[role="dialog"]')
            if (importDialogOpen || fromDialog) event.preventDefault()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (opener?.isConnected) opener.focus({ preventScroll: true })
          }}
          aria-describedby={undefined}
          header={
            <div data-case-detail-header className="flex items-start gap-2 px-4 py-2">
              <Dialog.Title className="sr-only">{t('Case details')}</Dialog.Title>
              <Dialog.Close asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="order-last"
                  aria-label={t('Close')}
                >
                  <X className="size-4" aria-hidden="true" />
                </Button>
              </Dialog.Close>
              <div className="min-w-0 flex-1">
                <UseCaseDetailsHeader
                  item={item}
                  onOpenMarketplace={onOpenMarketplace}
                  renderImport={renderImport}
                  renderDownloadStatus={renderDownloadStatus}
                  wrapActions
                />
              </div>
            </div>
          }
        >
          <UseCaseDetailsBody key={item.slug} item={item} introductions={introductions} />
        </CaseAttachmentDialogContent>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
