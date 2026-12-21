import { useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useRetainedDialogValue } from '@/components/ui/use-retained-dialog-value'
import { ProviderKindIcon } from './provider-icons'
import { SettingsIconAction, SettingsSection } from './SettingsLayout'

type SpeechServiceListRow = {
  id: string
  name: string
  configured: boolean
  vendorId?: string
  models: string
}

export function SpeechServiceList({
  title,
  description,
  addLabel,
  services,
  busy,
  notice,
  onAdd,
  onEdit,
  onRemove,
  confirmation
}: {
  title: string
  description?: string
  addLabel: string
  services: SpeechServiceListRow[]
  busy: boolean
  notice?: ReactNode
  onAdd: () => void
  onEdit: (id: string) => void
  onRemove: (id: string) => Promise<boolean>
  confirmation: (service: SpeechServiceListRow) => { title: string; description: string }
}): React.JSX.Element {
  const { t } = useTranslation()
  const [pending, setPending] = useState<SpeechServiceListRow>()
  const retained = useRetainedDialogValue(pending)
  const trigger = useRef<HTMLButtonElement>(null)
  const add = useRef<HTMLButtonElement>(null)
  return (
    <>
      {!pending && notice}
      <SettingsSection
        title={title}
        description={description}
        actionClassName="ml-auto max-w-full"
        action={
          <Button
            ref={add}
            type="button"
            variant="outline"
            size="sm"
            className="h-auto min-h-7 max-w-full whitespace-normal"
            disabled={busy || services.length >= 16}
            onClick={onAdd}
          >
            <Plus aria-hidden="true" />
            {addLabel}
          </Button>
        }
      >
        <TooltipProvider delayDuration={200}>
          {services.length === 0 ? (
            <p className="py-3 text-sm text-muted-foreground">{t('No model services added')}</p>
          ) : (
            <ul className="space-y-2">
              {services.map((service) => (
                <li
                  key={service.id}
                  data-slot="settings-list-row"
                  className="rounded-lg border border-border bg-card p-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <ProviderKindIcon
                            kindKey={service.vendorId ? `official:${service.vendorId}` : 'custom'}
                          />
                          <span
                            className="truncate text-sm font-medium text-foreground"
                            title={service.name}
                          >
                            {service.name}
                          </span>
                        </div>
                        {!service.configured && (
                          <span className="max-w-full break-words text-xs text-muted-foreground">
                            {t('Not configured')}
                          </span>
                        )}
                      </div>
                      <p
                        className="mt-1 truncate text-xs text-muted-foreground"
                        title={service.models}
                      >
                        {service.models}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <SettingsIconAction
                        label={t('Edit {{name}}', { name: service.name })}
                        icon={Pencil}
                        className="border border-border text-foreground"
                        disabled={busy}
                        onClick={() => onEdit(service.id)}
                      />
                      <SettingsIconAction
                        label={t('Delete')}
                        icon={Trash2}
                        danger
                        disabled={busy}
                        className="border border-border"
                        onFocus={(event) => {
                          if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
                        }}
                        onClick={(event) => {
                          trigger.current = event.currentTarget
                          setPending(service)
                        }}
                      />
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </TooltipProvider>
      </SettingsSection>
      {retained && (
        <ConfirmActionDialog
          open={!!pending}
          {...confirmation(retained)}
          cancelLabel={t('Cancel')}
          confirmLabel={t('Delete')}
          loading={busy}
          destructive
          onCancel={() => setPending(undefined)}
          onConfirm={async () => {
            if (pending && (await onRemove(pending.id))) setPending(undefined)
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const button = trigger.current
            ;(button?.isConnected ? button : add.current)?.focus()
          }}
        >
          {pending && notice}
        </ConfirmActionDialog>
      )}
    </>
  )
}
