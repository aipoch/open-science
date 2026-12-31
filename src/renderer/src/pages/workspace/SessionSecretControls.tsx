import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import * as Dialog from '@/components/ui/dialog'
import {
  dialogHeaderClassName,
  dialogTitleClassName,
  dialogBodyClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogOverlayClassName,
  dialogPanelClassName
} from '@/components/ui/dialog-chrome'
import { MaskedPasswordField } from '../settings/MaskedPasswordField'
import { useFileCredentialNotice } from '../settings/use-file-credential-notice'
import { useSessionSecrets, sendSecretCommand } from '@/stores/session-secrets'
import type {
  PendingSecret,
  SessionSecretScope,
  SecretCommand
} from '../../../../shared/session-secrets'

function useDecision(): {
  busy: boolean
  failed: boolean
  decide: (command: SecretCommand) => void
} {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const decide = (command: SecretCommand): void => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    void sendSecretCommand(command)
      .catch(() => setFailed(true))
      .finally(() => setBusy(false))
  }
  return { busy, failed, decide }
}

export function SessionSecretControls({
  request,
  sessionTitle
}: {
  request: PendingSecret
  sessionTitle: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const input = useId()
  const [value, setValue] = useState('')
  const { busy, failed, decide } = useDecision()
  const fileMode = useFileCredentialNotice()
  const respond = (allow: boolean): void => {
    decide({ action: 'respond', id: request.id, ...(allow ? { value: value.trim() } : {}) })
    setValue('')
  }
  return (
    <div
      className="flex min-h-full flex-col bg-card text-card-foreground"
      role="group"
      aria-label={t('Session credential request')}
      aria-busy={busy}
    >
      <div className={`${dialogHeaderClassName} sticky top-0 z-10 bg-card`}>
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
          <h2 className={dialogTitleClassName}>{t('Session credential request')}</h2>
          <bdi className="truncate text-sm text-muted-foreground" title={sessionTitle}>
            {sessionTitle}
          </bdi>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={busy}
          onClick={() => respond(false)}
          aria-label={t('Close')}
        >
          <X aria-hidden="true" />
        </Button>
      </div>
      <div className={dialogBodyClassName}>
        <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
          <bdi>{request.purpose}</bdi>
          {request.hostHint && <code className="text-muted-foreground">{request.hostHint}</code>}
        </div>
        <label className="my-2 block text-sm font-medium" htmlFor={input}>
          <code>{request.envVar}</code>
        </label>
        <MaskedPasswordField
          id={input}
          value={value}
          onChange={setValue}
          disabled={busy}
          autoFocus
          autoComplete="off"
          maxLength={8192}
          placeholder={t('Enter at least 4 characters')}
        />
        {request.persistent ? (
          <p className={dialogDescriptionClassName}>
            {t('Encrypted locally. The credential store is excluded from exports.')}
          </p>
        ) : (
          <Alert
            level={fileMode ? 'warning' : 'info'}
            variant="inline"
            role="note"
            description={t('Kept in memory only. Re-enter after restart.')}
          />
        )}
        {failed && (
          <Alert
            level="error"
            variant="inline"
            role="alert"
            description={t('Could not update session credentials. Try again.')}
          />
        )}
      </div>
      <div className={`${dialogFooterClassName} sticky bottom-0 z-10 bg-card`}>
        <Button type="button" variant="outline" disabled={busy} onClick={() => respond(false)}>
          {t('Deny')}
        </Button>
        <Button
          type="button"
          disabled={busy || value.trim().length < 4}
          onClick={() => respond(true)}
        >
          {t('Allow')}
        </Button>
      </div>
    </div>
  )
}

export function SessionSecretGrants({
  projectId,
  sessionId
}: SessionSecretScope): React.JSX.Element | null {
  const { t } = useTranslation()
  const { busy, failed, decide } = useDecision()
  const grants = useSessionSecrets((state) => state.grants).filter(
    (item) => item.projectId === projectId && item.sessionId === sessionId
  )
  if (!grants.length) return null
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button variant="ghost" size="sm">
          {t('Session credentials')}
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName('w-[min(460px,calc(100vw-2rem))] p-0')}
          aria-describedby={undefined}
        >
          <div className={dialogHeaderClassName}>
            <Dialog.Title className={dialogTitleClassName}>{t('Session credentials')}</Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="ghost" size="icon-sm" aria-label={t('Close')}>
                <X aria-hidden="true" />
              </Button>
            </Dialog.Close>
          </div>
          <div className={dialogBodyClassName}>
            {grants.map((grant) => (
              <div className="flex items-center justify-between gap-3 py-1" key={grant.envVar}>
                <code className="text-sm">{grant.envVar}</code>
                <Button
                  size="sm"
                  disabled={busy}
                  variant="outline"
                  onClick={() => decide({ ...grant, action: 'revoke' })}
                >
                  {t('Revoke')}
                </Button>
              </div>
            ))}
            {failed && (
              <Alert
                level="error"
                variant="inline"
                role="alert"
                description={t('Could not update session credentials. Try again.')}
              />
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
