import { Button } from '@/components/ui/button'
import * as Dialog from '@/components/ui/dialog'
import {
  dialogBodyClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { FolderOpen, LoaderCircle } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'

// Pass only the project ID. The team IPC handler saves the reference locally.
export function TeamProjectDialog({
  open,
  projects,
  busy,
  resetKey,
  title,
  confirmLabel,
  onClose,
  onSubmit
}: Readonly<{
  open: boolean
  projects: readonly { id: string; name: string }[]
  busy: boolean
  resetKey?: string
  title?: string
  confirmLabel?: string
  onClose: () => void
  onSubmit: (projectId: string) => void
}>): React.JSX.Element {
  const { t } = useTranslation()
  const [selected, setSelected] = useState<string>()

  useEffect(() => {
    // Clear the previous project to avoid linking a different reference to it.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Reset the selection when the dialog or target changes.
    setSelected(undefined)
  }, [open, resetKey])

  const validSelected =
    selected && projects.some((project) => project.id === selected) ? selected : undefined

  const handleClose = (): void => {
    setSelected(undefined)
    onClose()
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) handleClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName(
            'flex w-[min(420px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
          )}
          onInteractOutside={(event) => {
            if (busy) event.preventDefault()
          }}
        >
          <div className={dialogHeaderClassName}>
            <Dialog.Title className={dialogTitleClassName}>
              {title ?? t('Link to project')}
            </Dialog.Title>
          </div>
          <div className={`${dialogBodyClassName} min-h-0 overflow-y-auto`}>
            {projects.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('No active projects')}</p>
            ) : (
              <div role="listbox" aria-label={t('Projects')} className="grid gap-1">
                {projects.map((project) => (
                  <button
                    key={project.id}
                    type="button"
                    role="option"
                    aria-selected={validSelected === project.id}
                    disabled={busy}
                    className={cn(
                      'flex min-h-9 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                      validSelected === project.id && 'bg-muted font-medium'
                    )}
                    onClick={() => setSelected(project.id)}
                  >
                    <FolderOpen
                      className="size-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">{project.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className={dialogFooterClassName}>
            <Button type="button" variant="ghost" disabled={busy} onClick={handleClose}>
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              disabled={busy || !validSelected}
              aria-busy={busy}
              onClick={() => {
                if (validSelected) onSubmit(validSelected)
              }}
            >
              <span key={String(busy)} className="button-feedback">
                {busy ? (
                  <LoaderCircle
                    className="size-4 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                ) : null}
                {confirmLabel ?? t('Link')}
              </span>
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
