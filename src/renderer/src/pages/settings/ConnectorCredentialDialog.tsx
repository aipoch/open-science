import { ExternalTextLink } from '@/components/ExternalTextLink'
import { Alert } from '@/components/ui/alert'
import { fieldErrorClassName } from '@/components/ui/notice-chrome'
import { useFileCredentialNotice } from './use-file-credential-notice'
import { KeyRound, X } from 'lucide-react'
import * as Dialog from '@/components/ui/dialog'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { ConnectorCredentialRequest } from '../../../../shared/settings'
import { Button } from '@/components/ui/button'
import {
  dialogBodyClassName,
  dialogCloseButtonClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { cn } from '@/lib/utils'
import { useSettingsStore } from '@/stores/settings-store'
import { MaskedPasswordField } from './MaskedPasswordField'

type ConnectorCredentialControlsProps = {
  request: ConnectorCredentialRequest
  embedded?: boolean
}

// Shared recovery controls for a Connector call whose declared credential is absent. Saving goes
// through the same Connector settings owner as the Credentials page; only then is the parked call
// resumed. Session calls embed these controls in the Composer lane; sessionless calls use the
// dialog fallback below.
export function ConnectorCredentialControls({
  request,
  embedded = false
}: ConnectorCredentialControlsProps): React.JSX.Element {
  const { t } = useTranslation()
  const fileCredentialNotice = useFileCredentialNotice()
  const configure = useSettingsStore((state) => state.configureCredentialRequest)
  const pending = useSettingsStore((state) =>
    state.pendingCredentialRequests.find((item) => item.id === request.id)
  )
  const respond = useSettingsStore((state) => state.respondCredentialRequest)
  const close = useSettingsStore((state) => state.closeCredentialRequest)
  const encryptionAvailable = useSettingsStore((state) => state.encryptionAvailable)
  const inputId = useId()
  const [draft, setDraft] = useState<{ requestId: string; value: string }>()
  const [busyRequestId, setBusyRequestId] = useState<string>()
  const busy = pending?.responding || busyRequestId === request.id
  const [failedRequestId, setFailedRequestId] = useState<string>()
  const apiKey = draft?.requestId === request.id ? draft.value : ''
  const candidate = apiKey.trim()
  const validCandidate = candidate.length > 0 && !/\s/u.test(candidate)

  const cancel = (): void => {
    if (busy) return
    setBusyRequestId(request.id)
    void respond(request.id, false)
      .catch(() => setFailedRequestId(request.id))
      .finally(() => setBusyRequestId((current) => (current === request.id ? undefined : current)))
  }

  const save = (): void => {
    if (busy || !validCandidate || !encryptionAvailable) return
    const requestId = request.id
    setBusyRequestId(request.id)
    setFailedRequestId(undefined)
    void configure(requestId, candidate)
      .catch(() => setFailedRequestId(requestId))
      .finally(() => setBusyRequestId((current) => (current === request.id ? undefined : current)))
  }

  const currentValidation = pending?.validation
  const validationError =
    currentValidation?.valid === false
      ? currentValidation.reason === 'invalid-format'
        ? t('Enter a valid OpenAlex API key without spaces.')
        : currentValidation.reason === 'rejected'
          ? t('OpenAlex rejected this API key.')
          : t('OpenAlex validation is temporarily unavailable. Try again.')
      : undefined

  return (
    <div
      data-testid="connector-credential-controls"
      role={embedded ? 'group' : undefined}
      aria-label={embedded ? t('Add your OpenAlex API key') : undefined}
      aria-busy={busy}
      className={cn(embedded && 'flex min-h-full flex-col bg-card text-card-foreground')}
    >
      <div
        className={cn(
          dialogHeaderClassName,
          'items-start justify-start',
          embedded && 'sticky top-0 z-10 bg-card'
        )}
      >
        <KeyRound
          className="mt-0.5 size-5 shrink-0 text-status-warning-foreground dark:text-status-warning-dark-foreground"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          {embedded ? (
            <h2 className={dialogTitleClassName}>{t('Add your OpenAlex API key')}</h2>
          ) : (
            <Dialog.Title className={dialogTitleClassName}>
              {t('Add your OpenAlex API key')}
            </Dialog.Title>
          )}
          {embedded ? (
            <p className={cn(dialogDescriptionClassName, 'text-xs [text-wrap:pretty]')}>
              {t(
                'OpenAlex API keys are optional for basic queries. Add one after a rate limit and the waiting call will continue automatically.'
              )}
            </p>
          ) : (
            <Dialog.Description
              className={cn(dialogDescriptionClassName, 'text-xs [text-wrap:pretty]')}
            >
              {t(
                'OpenAlex API keys are optional for basic queries. Add one after a rate limit and the waiting call will continue automatically.'
              )}
            </Dialog.Description>
          )}
        </div>
        {!embedded ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('Close')}
            className={cn(dialogCloseButtonClassName, 'shrink-0')}
            onClick={() => close(request.id)}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        ) : null}
      </div>

      <div className={cn(dialogBodyClassName, 'space-y-2')}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={inputId} className="text-sm font-medium">
            {t('API key')}
          </label>
          <ExternalTextLink
            href="https://openalex.org/settings/api"
            className="whitespace-nowrap text-xs"
          >
            {t('Get an API key')}
          </ExternalTextLink>
        </div>
        <MaskedPasswordField
          id={inputId}
          value={apiKey}
          onChange={(value) => setDraft({ requestId: request.id, value })}
          placeholder={t('Paste your OpenAlex API key')}
          autoFocus
          disabled={busy}
        />
        <p className="text-xs text-muted-foreground">
          {fileCredentialNotice ??
            t('Stored encrypted on this computer and sent only to api.openalex.org.')}
        </p>
        {!encryptionAvailable ? (
          <Alert
            level="error"
            variant="inline"
            role="note"
            description={t(
              'Secure key storage is unavailable. Unlock the system keychain and try again.'
            )}
          />
        ) : null}
        {pending?.responseFailed || failedRequestId === request.id ? (
          <Alert
            level="error"
            variant="inline"
            role="alert"
            description={t('Could not save this credential. Try again.')}
          />
        ) : null}
        {validationError ? (
          <p role="alert" className={fieldErrorClassName}>
            {validationError}
          </p>
        ) : null}
      </div>

      <div className={cn(dialogFooterClassName, embedded && 'sticky bottom-0 z-10 bg-card')}>
        <Button type="button" variant="outline" disabled={busy} onClick={cancel}>
          {t('Not now')}
        </Button>
        <Button
          type="button"
          disabled={busy || !validCandidate || !encryptionAvailable}
          onClick={save}
        >
          {busy ? t('Saving…') : t('Save key')}
        </Button>
      </div>
    </div>
  )
}

// Calls without a Session cannot own a Composer lane, so they retain the blocking dialog fallback.
export function ConnectorCredentialDialog({
  active = true
}: {
  active?: boolean
}): React.JSX.Element | null {
  const request = useSettingsStore((state) =>
    state.pendingCredentialRequests.find((candidate) => !candidate.sessionId && !candidate.closed)
  )

  const close = useSettingsStore((state) => state.closeCredentialRequest)

  if (!request) return null

  return (
    <Dialog.Root
      open={active}
      onOpenChange={(open) => {
        if (!open) close(request.id)
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={cn(dialogOverlayClassName, 'z-[60]')} />
        <Dialog.Content
          onInteractOutside={(event) => event.preventDefault()}
          className={dialogPanelClassName(
            'z-[60] w-[min(460px,calc(100vw-2rem))] overscroll-contain p-0'
          )}
        >
          <ConnectorCredentialControls key={request.id} request={request} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
