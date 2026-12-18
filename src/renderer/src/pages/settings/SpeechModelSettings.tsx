import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowRight, Pencil, Trash2 } from 'lucide-react'
import { narrationStatus, useVoiceModelSnapshot } from '@/hooks/useVoiceModelSnapshot'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Alert } from '@/components/ui/alert'
import { filmLanguageName } from '@/lib/film-language'
import { useSpeechModels } from './use-speech-models'
import { speechLanguages, speechLanguageSchema } from '@aipoch/speech/contracts'
import type { SpeechServicesView } from '@/lib/settings-navigation'
import { customProviderRequiresKey } from '../../../../shared/provider-url-policy'
import {
  speechBaseUrl,
  speechMutationSchema,
  type SpeechServiceRecord as SpeechService,
  type SpeechSnapshot
} from '../../../../shared/speech-model-settings'
import {
  SettingsSection,
  SettingsFormFooter,
  SettingsListAddAction,
  SettingsIconAction
} from './SettingsLayout'
import { useSpeechPreview } from './SpeechServiceTest'
import { SelectedProviderCard } from './ProviderKindPicker'
import { ModelServiceKey, fieldLabelClassName } from './ModelServiceFields'

type State = ReturnType<typeof useSpeechModels>
export function SpeechSelector({
  state,
  onManage
}: {
  state: State
  onManage: (target: 'local' | 'services') => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { snapshot, run, busy, notice, choiceLabel } = state
  const options =
    snapshot?.services.flatMap((s) =>
      s.choices.map((c) => ({
        id: `${s.id}:${c.id}`,
        label: choiceLabel(s, c),
        binding: { serviceId: s.id, choiceId: c.id },
        disabled: !s.configured || !speechLanguageSchema.safeParse(c.language).success
      }))
    ) ?? []
  const value = snapshot?.binding
    ? `${snapshot.binding.serviceId}:${snapshot.binding.choiceId}`
    : 'local'
  const local = !!snapshot && !snapshot.binding
  const model = useVoiceModelSnapshot(local ? 'research-narration' : undefined)
  const status = narrationStatus(t, model.snapshot, model.failed)
  return (
    <div className="space-y-3 py-3">
      {notice}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Select
          disabled={!snapshot || busy}
          value={value}
          onValueChange={(id) => {
            const option = options.find((o) => o.id === id)
            if (snapshot && (id === 'local' || (option && !option.disabled)))
              void run({ kind: 'bind', revision: snapshot.revision, binding: option?.binding })
          }}
        >
          <SelectTrigger className="min-w-0 flex-1 basis-48" aria-label={t('Text to speech')}>
            <SelectValue>{state.label}</SelectValue>
            {local && (
              <span
                role="status"
                className={cn(
                  'ml-auto max-w-[50%] shrink-0 rounded px-2 py-0.5 text-xs',
                  status.needsInstall
                    ? 'bg-status-warning-surface text-status-warning-foreground dark:bg-status-warning-dark-surface dark:text-status-warning-dark-foreground'
                    : 'bg-muted text-muted-foreground'
                )}
              >
                {status.label}
              </span>
            )}
          </SelectTrigger>
          <SelectContent className="max-w-[var(--radix-select-content-available-width)]">
            <SelectItem value="local">{t('Local Kokoro · English')}</SelectItem>
            {options.map((o) => (
              <SelectItem key={o.id} disabled={o.disabled} value={o.id}>
                <span className="min-w-0 [overflow-wrap:anywhere]">{o.label}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          variant="outline"
          className="h-auto min-h-8 max-w-full whitespace-normal"
          disabled={busy}
          onClick={() => onManage('services')}
        >
          {t('Speech services')}
        </Button>
      </div>
      {local ? (
        <div className="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
          {status.needsInstall && <span>{t('Install before first use.')}</span>}
          <Button
            variant="link"
            size="xs"
            className="h-auto max-w-full whitespace-normal px-0"
            disabled={busy}
            onClick={() => onManage('local')}
          >
            {t('Manage local model')} <ArrowRight aria-hidden="true" />
          </Button>
        </div>
      ) : snapshot && !notice ? (
        state.externalAvailable ? (
          <p className="text-xs text-muted-foreground">
            {t(
              'External voices do not require a local model. The service receives the text to read aloud and may charge for it.'
            )}
          </p>
        ) : (
          <Alert
            level="warning"
            variant="inline"
            description={t('Check the speech service and API key in Settings.')}
          />
        )
      ) : null}
    </div>
  )
}

export function SpeechServicesPanel({
  view,
  navigate
}: {
  view: SpeechServicesView
  navigate: (v: SpeechServicesView) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const state = useSpeechModels(view.kind === 'speech-services')
  const { snapshot, run, notice, busy } = state
  const [deleting, setDeleting] = useState<SpeechService>()
  if (!state.available)
    return <Alert level="warning" variant="inline" description={t('Unavailable')} />
  if (!snapshot)
    return (
      notice ?? (
        <p role="status" className="p-5">
          {t('Loading…')}
        </p>
      )
    )
  if (view.kind !== 'speech-services') {
    const existing =
      view.kind === 'speech-service-edit'
        ? snapshot.services.find((s) => s.id === view.serviceId)
        : undefined
    if (view.kind === 'speech-service-edit' && !existing)
      return (
        <Alert
          level="warning"
          variant="inline"
          description={t('This model service has been removed.')}
        />
      )
    return (
      <SpeechEditor
        key={existing?.id ?? 'new'}
        state={state}
        snapshot={snapshot}
        existing={existing}
        close={() => navigate({ kind: 'speech-services' })}
      />
    )
  }
  return (
    <div className="space-y-4 p-5">
      <TooltipProvider>
        {!deleting && notice}
        <SettingsSection
          title={t('Speech services')}
          description={t('Save a service, then select a voice under Scenario models to use it.')}
        >
          {snapshot.services.map((service) => (
            <div key={service.id} className="flex items-center gap-2 border-b border-border py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{service.name}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {service.baseUrl} {service.maskedKey}
                </p>
              </div>
              <SettingsIconAction
                label={t('Edit')}
                icon={Pencil}
                disabled={busy}
                onClick={() => navigate({ kind: 'speech-service-edit', serviceId: service.id })}
              />
              <SettingsIconAction
                label={t('Delete')}
                icon={Trash2}
                danger
                disabled={busy}
                onClick={() => setDeleting(service)}
              />
            </div>
          ))}
          <SettingsListAddAction
            disabled={busy || snapshot.services.length >= 16}
            onClick={() => navigate({ kind: 'speech-service-create' })}
          >
            {t('Add speech service')}
          </SettingsListAddAction>
        </SettingsSection>
      </TooltipProvider>
      <ConfirmActionDialog
        open={!!deleting}
        title={t('Delete speech service?')}
        description={
          deleting && snapshot.binding?.serviceId === deleting.id
            ? t('New tasks will use local Kokoro. Tasks in progress will keep their current voice.')
            : (deleting?.name ?? '')
        }
        cancelLabel={t('Cancel')}
        confirmLabel={t('Delete')}
        destructive
        loading={busy}
        onCancel={() => setDeleting(undefined)}
        onConfirm={() => {
          if (deleting)
            void run({ kind: 'remove', id: deleting.id, revision: snapshot.revision }).then(
              (ok) => {
                if (ok) setDeleting(undefined)
              }
            )
        }}
      >
        {deleting && notice}
      </ConfirmActionDialog>
    </div>
  )
}
const newChoice = (): SpeechService['choices'][number] => ({
  id: crypto.randomUUID(),
  modelId: '',
  language: 'en',
  voiceId: ''
})
function SpeechEditor({
  state,
  snapshot,
  existing,
  close
}: {
  state: State
  snapshot: SpeechSnapshot
  existing?: SpeechSnapshot['services'][number]
  close: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [service, setService] = useState<SpeechService>(() =>
    existing
      ? {
          id: existing.id,
          name: existing.name,
          baseUrl: existing.baseUrl,
          choices: existing.choices
        }
      : { id: crypto.randomUUID(), name: '', baseUrl: '', choices: [newChoice()] }
  )
  const [key, setKey] = useState('')
  const [visible, show] = useState(false)
  const [clear, setClear] = useState(false)
  const base = speechBaseUrl.safeParse(service.baseUrl).data
  const reuse = existing?.maskedKey && existing.baseUrl === base && !clear
  const draft = speechMutationSchema.safeParse({
    kind: 'save',
    service,
    key: key ? { replace: key } : reuse ? 'keep' : 'clear',
    revision: snapshot.revision
  }).data
  const duplicateName = snapshot.services.some(
    (other) => other.id !== service.id && other.name === service.name.trim()
  )
  const keyRequired = !reuse && (!base || customProviderRequiresKey(base))
  const valid = draft?.kind === 'save' && !!base && (!keyRequired || !!key.trim()) && !duplicateName
  const showInvalid =
    duplicateName ||
    (!valid &&
      !!service.name &&
      !!service.baseUrl &&
      service.choices.every((c) => c.modelId && c.voiceId))
  const { renderPreview, clearPreview } = useSpeechPreview(valid ? draft : undefined)
  const update = (next: SpeechService): void => {
    clearPreview()
    setService(next)
  }
  const updateChoice = (id: string, patch: Partial<SpeechService['choices'][number]>): void =>
    update({
      ...service,
      choices: service.choices.map((item) => (item.id === id ? { ...item, ...patch } : item))
    })
  const unbind =
    snapshot.binding?.serviceId === service.id &&
    (existing?.baseUrl !== base ||
      !service.choices.some((c) => c.id === snapshot.binding?.choiceId))
  return (
    <TooltipProvider>
      <form
        className="flex h-full min-h-0 flex-col"
        onSubmit={(e) => {
          e.preventDefault()
          if (valid && !state.busy)
            void state.run(draft).then((ok) => {
              if (ok) close()
            })
        }}
      >
        <fieldset
          disabled={state.busy}
          className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto p-5"
        >
          <SelectedProviderCard
            iconKey="custom"
            label={t('Custom HTTP service')}
            description={`${t('API format')}: Audio Speech / WAV`}
          />
          <div className="space-y-1.5">
            <Label className={fieldLabelClassName} htmlFor="speech-name">
              {t('Service name')}
            </Label>
            <Input
              id="speech-name"
              required
              aria-invalid={duplicateName}
              value={service.name}
              maxLength={80}
              onChange={(e) => update({ ...service, name: e.target.value })}
            />
          </div>
          <div className="space-y-1.5">
            <Label className={fieldLabelClassName} htmlFor="speech-url">
              {t('Base URL')}
            </Label>
            <Input
              id="speech-url"
              required
              maxLength={2048}
              aria-invalid={!!service.baseUrl && !base}
              placeholder="https://example.test/v1"
              value={service.baseUrl}
              onChange={(e) => {
                setKey('')
                setClear(false)
                show(false)
                update({ ...service, baseUrl: e.target.value })
              }}
            />
            <p className="break-all text-xs text-muted-foreground">
              {base
                ? `${base}/audio/speech`
                : t(
                    'Enter a secure base URL without /audio/speech, credentials or query parameters.'
                  )}
            </p>
          </div>
          <div className="space-y-1.5">
            <ModelServiceKey
              id="speech-key"
              visible={visible}
              setVisible={show}
              value={key}
              maxLength={4096}
              required={keyRequired}
              stored={reuse ? existing?.maskedKey : undefined}
              onChange={(value) => {
                clearPreview()
                setKey(value)
              }}
            />
            {base && !customProviderRequiresKey(base) && (
              <p className="text-xs text-muted-foreground">
                {t('Local model servers do not require an API key.')}
                {reuse && !key && (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      clearPreview()
                      setClear(true)
                    }}
                  >
                    {t('Remove')}
                  </Button>
                )}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <span className={fieldLabelClassName}>{t('Models')}</span>
            <div data-slot="speech-voice-configurations" className="@container/voices space-y-3">
              {service.choices.map((c) => (
                <div key={c.id} className="min-w-0 space-y-2">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
                    <div className="grid min-w-0 items-end gap-2 @min-[24rem]/voices:grid-cols-2 @min-[36rem]/voices:grid-cols-4">
                      {(['modelId', 'voiceId', 'label'] as const).map((field) => (
                        <div key={field} className="grid min-w-0 gap-1.5">
                          <Label className={fieldLabelClassName} htmlFor={`${c.id}-${field}`}>
                            {field === 'modelId'
                              ? t('Model ID')
                              : field === 'voiceId'
                                ? t('Voice ID')
                                : t('Display name')}
                          </Label>
                          <Input
                            id={`${c.id}-${field}`}
                            required={field !== 'label'}
                            placeholder={field === 'label' ? t('Optional display name') : undefined}
                            maxLength={field === 'label' ? 80 : 128}
                            value={c[field] ?? ''}
                            onChange={({ target: { value } }) =>
                              updateChoice(c.id, {
                                [field]: field === 'label' && !value ? undefined : value
                              })
                            }
                          />
                        </div>
                      ))}
                      <div className="grid min-w-0 gap-1.5">
                        <Label className={fieldLabelClassName} htmlFor={`${c.id}-language`}>
                          {t('Voice language')}
                        </Label>
                        <Select
                          value={speechLanguageSchema.safeParse(c.language).data ?? ''}
                          onValueChange={(language) => updateChoice(c.id, { language })}
                        >
                          <SelectTrigger className="w-full" id={`${c.id}-language`}>
                            <SelectValue placeholder={t('Unavailable')} />
                          </SelectTrigger>
                          <SelectContent>
                            {speechLanguages.map((lang) => (
                              <SelectItem key={lang} value={lang}>
                                {filmLanguageName(lang, t)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    <SettingsIconAction
                      label={t('Remove model')}
                      icon={Trash2}
                      disabled={service.choices.length === 1}
                      onClick={() =>
                        update({
                          ...service,
                          choices: service.choices.filter((item) => item.id !== c.id)
                        })
                      }
                    />
                  </div>
                  {renderPreview(c.id)}
                </div>
              ))}
            </div>
            <SettingsListAddAction
              disabled={service.choices.length >= 32}
              onClick={() => update({ ...service, choices: [...service.choices, newChoice()] })}
            >
              {t('Add voice configuration')}
            </SettingsListAddAction>
          </div>
          <p className="text-xs text-muted-foreground">
            {t('Preview the voice before saving to check that it supports the selected language.')}{' '}
            {t('A preview sends a sample in the selected language and may incur charges.')}
          </p>
        </fieldset>
        <SettingsFormFooter>
          {state.notice}
          {showInvalid && (
            <Alert
              level="warning"
              variant="inline"
              description={t(
                'Check the service name, URL, API key and model, voice and language combinations.'
              )}
            />
          )}
          {unbind && (
            <p className="text-sm">
              {t(
                'New tasks will use local Kokoro. Tasks in progress will keep their current voice.'
              )}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={state.busy} onClick={close}>
              {t('Cancel')}
            </Button>
            <Button type="submit" disabled={state.busy || !valid}>
              {state.busy ? t('Saving…') : t('Save')}
            </Button>
          </div>
        </SettingsFormFooter>
      </form>
    </TooltipProvider>
  )
}
