import { X } from 'lucide-react'
import * as AlertDialog from '@/components/ui/alert-dialog'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  dialogBodyClassName,
  dialogCancelButtonClassName,
  dialogCloseButtonClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { useRetainedDialogValue } from '@/components/ui/use-retained-dialog-value'
import { useSessionStore } from '@/stores/session-store'
import type { ChatSession } from '@/stores/session-store-contract'

type DeleteSessionDialogProps = {
  session: ChatSession | undefined
  projectName?: string
  canDelete: boolean
  isDeleting?: boolean
  error?: 'runtime' | 'detached' | 'persistence' | 'unknown'
  onCancel: () => void
  onConfirmDelete: () => void
}

const deleteDialogConfirmButtonClassName =
  'border-transparent bg-danger-000 text-danger-foreground hover:bg-danger-000/90 hover:text-danger-foreground'

// Destructive deletion requires confirmation before the session is removed from memory.
const DeleteSessionDialog = ({
  session,
  projectName,
  canDelete,
  isDeleting = false,
  error,
  onCancel,
  onConfirmDelete
}: DeleteSessionDialogProps): React.JSX.Element => {
  const { t } = useTranslation()
  const errorMessage =
    error &&
    {
      unknown: t('Could not confirm the deletion result. Please try again.'),
      persistence: t(
        "The agent was stopped, but Open-Science couldn't delete the saved Session. The Session, draft, and attachments were kept. Please try again."
      ),
      detached: t(
        'The Session was not deleted. Your messages are still available. You can retry or cancel.'
      ),
      runtime: t(
        "Open-Science couldn't stop the agent for this Session. The Session was not deleted. Please try again."
      )
    }[error]
  const dialogSession = useRetainedDialogValue(session)
  const childCount = useSessionStore((state) =>
    dialogSession
      ? state.sessions.filter(
          (child) =>
            child.parentSessionId === dialogSession.id &&
            child.projectId === dialogSession.projectId
        ).length
      : 0
  )
  const dialogProjectName = useRetainedDialogValue(session ? (projectName ?? '') : undefined)

  return (
    <AlertDialog.Root
      open={Boolean(session)}
      onOpenChange={(open) => {
        if (!open && !isDeleting) onCancel()
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={dialogOverlayClassName} />
        <AlertDialog.Content
          className={dialogPanelClassName('w-[min(420px,calc(100vw-2rem))] p-0')}
          aria-busy={isDeleting}
        >
          <div className={dialogHeaderClassName}>
            <div className="min-w-0">
              <AlertDialog.Title className={dialogTitleClassName}>
                {t('Delete Session?')}
              </AlertDialog.Title>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('Close')}
              className={dialogCloseButtonClassName}
              disabled={isDeleting}
              onClick={onCancel}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
          <div className={dialogBodyClassName}>
            <AlertDialog.Description asChild>
              <div className={dialogDescriptionClassName}>
                {dialogProjectName ? (
                  <p className="mb-2 break-words font-medium">
                    {t('Project: {{name}}', { name: dialogProjectName })}
                  </p>
                ) : null}
                {dialogSession?.packageOrigin || dialogSession?.id.startsWith('import-')
                  ? t(
                      'This will permanently delete "{{title}}". Imported files will be checked for cleanup the next time Open-Science starts. The entire package is kept if other research references it or references cannot be verified. Exported .science files are not deleted. This action cannot be undone.',
                      { title: dialogSession?.title ?? '' }
                    )
                  : t(
                      'This will permanently delete "{{title}}". Artifacts created in this session will remain in the project. Messages and execution evidence attached to those Artifacts will remain available in Provenance. Files in its working folder are not deleted. This action cannot be undone.',
                      { title: dialogSession?.title ?? '' }
                    )}
                {childCount > 0 && (
                  <p className="mt-2">
                    {t(
                      '{{count}} child discussions will become ordinary conversations. Their messages and references will be kept.',
                      {
                        count: childCount,
                        defaultValue_one:
                          '{{count}} child discussion will become an ordinary conversation. Its messages and references will be kept.'
                      }
                    )}
                  </p>
                )}
                {dialogSession?.packageOrigin || dialogSession?.id.startsWith('import-') ? (
                  <p className="mt-2">
                    {t(
                      'If package ownership cannot be verified, the conversation is deleted but its files are kept.'
                    )}
                  </p>
                ) : null}
              </div>
            </AlertDialog.Description>
            {isDeleting ? (
              <p className="mt-3 text-sm text-muted-foreground" role="status" aria-live="polite">
                {t('Deleting…')}
              </p>
            ) : null}
            {error ? (
              <p className="mt-3 text-sm text-destructive" role="alert">
                {errorMessage}
              </p>
            ) : null}
          </div>
          <div className={dialogFooterClassName}>
            <AlertDialog.Cancel asChild>
              <Button
                type="button"
                variant="ghost"
                className={dialogCancelButtonClassName}
                disabled={isDeleting}
              >
                {t('Cancel')}
              </Button>
            </AlertDialog.Cancel>
            <Button
              type="button"
              className={deleteDialogConfirmButtonClassName}
              disabled={!canDelete || isDeleting}
              onClick={onConfirmDelete}
            >
              {isDeleting ? t('Deleting…') : error ? t('Retry') : t('Delete')}
            </Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  )
}

export { DeleteSessionDialog }
