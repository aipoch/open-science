import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowRight, Trash2 } from 'lucide-react'
import { narrationStatus, useVoiceModelSnapshot } from '@/hooks/useVoiceModelSnapshot'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { SpeechServiceList } from './SpeechServiceList'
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
import {
  miniMaxSpeech,
  miniMaxSpeechRegion,
  speechLanguages,
  speechLanguageSchema,
  type SpeechLanguage
} from '@aipoch/speech/contracts'
import type { SpeechServicesView } from '@/lib/settings-navigation'
import { customProviderRequiresKey } from '../../../../shared/provider-url-policy'
import {
  hasDuplicateSpeechChoices,
  speechBaseUrl,
  speechMutationSchema,
  supportsSpeechModel,
  type SpeechVendorId,
  type SpeechServiceRecord as SpeechService,
  type SpeechSnapshot
} from '../../../../shared/speech-model-settings'
import { SettingsFormFooter, SettingsListAddAction, SettingsIconAction } from './SettingsLayout'
import { useSpeechPreview } from './SpeechServiceTest'
import { nextChoiceDefaults, voicesFor } from './speech-voice-presets'
import { ProviderPicker, SelectedProviderCard } from './ProviderKindPicker'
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
        disabled:
          !s.configured ||
          !supportsSpeechModel(s, c.modelId) ||
          !speechLanguageSchema.safeParse(c.language).success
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
  if (view.kind === 'speech-service-create' && !view.vendorId) {
    const hosts = miniMaxSpeech.regions.map(({ baseUrl }) => new URL(baseUrl).host)
    return (
      <div className="p-5">
        <ProviderPicker<SpeechVendorId | 'custom'>
          searchLabel={t('Search providers')}
          entries={[
            {
              key: 'custom',
              label: t('Custom HTTP service'),
              category: 'custom',
              disabled: false,
              searchText: 'customhttpserviceaudiospeechwav'
            },
            {
              key: miniMaxSpeech.id,
              iconKey: 'official:minimax',
              label: miniMaxSpeech.label,
              category: 'vendor',
              disabled: false,
              host: hosts[0],
              regionCount: hosts.length,
              searchText: [
                'minimax',
                '海螺',
                ...hosts,
                ...miniMaxSpeech.regions.flatMap((region) => region.models)
              ].join('')
            }
          ]}
          onSelect={(vendorId) => navigate({ kind: 'speech-service-create', vendorId })}
        />
      </div>
    )
  }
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
        key={view.kind === 'speech-service-create' ? view.vendorId : view.serviceId}
        vendorId={view.kind === 'speech-service-create' ? view.vendorId : existing?.vendorId}
        onChangeVendor={
          view.kind === 'speech-service-create'
            ? () => navigate({ kind: 'speech-service-create' })
            : undefined
        }
        state={state}
        snapshot={snapshot}
        existing={existing}
        close={() => navigate({ kind: 'speech-services' })}
      />
    )
  }
  return (
    <div className="space-y-5 p-5">
      <SpeechServiceList
        title={t('Speech services')}
        description={t('Save a service, then select a voice under Scenario models to use it.')}
        addLabel={t('Add speech service')}
        services={snapshot.services.map((service) => ({
          id: service.id,
          name: service.name,
          configured: service.configured,
          vendorId: service.vendorId,
          models: [
            ...new Set(service.choices.map((choice) => choice.label ?? choice.modelId))
          ].join(' · ')
        }))}
        busy={busy}
        notice={notice}
        onAdd={() => navigate({ kind: 'speech-service-create' })}
        onEdit={(serviceId) => navigate({ kind: 'speech-service-edit', serviceId })}
        onRemove={(id) => run({ kind: 'remove', id, revision: snapshot.revision })}
        confirmation={({ id, name }) => ({
          title: t('Delete speech service?'),
          description:
            snapshot.binding?.serviceId === id
              ? name +
                ' · ' +
                t(
                  'New tasks will use local Kokoro. Tasks in progress will keep their current voice.'
                )
              : name
        })}
      />
    </div>
  )
}

function MiniMaxVoice({
  id,
  base,
  manual,
  value,
  onChange
}: {
  id: string
  base: string
  manual: boolean
  value: string
  onChange: (value: string, language?: SpeechLanguage) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const voices = voicesFor(base)
  const preset = voices.find(([voice]) => voice === value)
  return (
    <div className="grid min-w-0 gap-1.5">
      <Label className={fieldLabelClassName} htmlFor={id}>
        {t('Voice')}
      </Label>
      <Select
        value={manual ? 'custom' : value}
        onValueChange={(next) => {
          const preset = voices.find(([voice]) => voice === next)
          onChange(next === 'custom' ? '' : next, preset?.[1])
        }}
      >
        <SelectTrigger
          id={id}
          className="min-w-0"
          aria-invalid={!manual && !value}
          aria-describedby={!manual && !value ? `${id}-error` : undefined}
        >
          <SelectValue placeholder={t('Select')}>
            {manual || !preset
              ? t('Custom voice ID')
              : `${filmLanguageName(preset[1], t)} · ${value.replace(/^[^_]+_/, '').replaceAll('_', ' ')}`}
          </SelectValue>
        </SelectTrigger>
        <SelectContent className="max-w-[var(--radix-select-content-available-width)]">
          {voices.map(([name, lang]) => (
            <SelectItem key={name} value={name} textValue={name}>
              <span className="[overflow-wrap:anywhere]">
                {name} · {filmLanguageName(lang, t)}
              </span>
            </SelectItem>
          ))}
          <SelectItem value="custom">{t('Custom voice ID')}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}

function SpeechEditor({
  state,
  snapshot,
  existing,
  vendorId,
  onChangeVendor,
  close
}: {
  state: State
  snapshot: SpeechSnapshot
  existing?: SpeechSnapshot['services'][number]
  vendorId?: SpeechVendorId | 'custom'
  onChangeVendor?: () => void
  close: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const miniMax = vendorId === 'minimax'
  const [service, setService] = useState<SpeechService>(() =>
    existing
      ? {
          id: existing.id,
          name: existing.name,
          vendorId: existing.vendorId,
          baseUrl: existing.baseUrl,
          choices: existing.choices
        }
      : {
          id: crypto.randomUUID(),
          name: '',
          ...(miniMax && { vendorId: miniMaxSpeech.id }),
          baseUrl: miniMax ? miniMaxSpeech.regions[0].baseUrl : '',
          choices: [
            {
              id: crypto.randomUUID(),
              ...nextChoiceDefaults(miniMax ? miniMaxSpeech.regions[0].baseUrl : undefined)
            }
          ]
        }
  )
  const [key, setKey] = useState('')
  const [visible, show] = useState(false)
  const [clear, setClear] = useState(false)
  const [replacedVoices, setReplacedVoices] = useState<string[]>([])
  // Keep the input mounted even when a typed ID temporarily matches a preset.
  const [manualIds, setManualIds] = useState<string[]>(() =>
    miniMax
      ? service.choices
          .filter((c) => !voicesFor(service.baseUrl).some(([id]) => id === c.voiceId))
          .map((c) => c.id)
      : []
  )
  const isManual = (choice: SpeechService['choices'][number]): boolean =>
    manualIds.includes(choice.id)
  const base = speechBaseUrl.safeParse(service.baseUrl).data
  const reuse =
    existing?.maskedKey &&
    existing.baseUrl === base &&
    existing.vendorId === service.vendorId &&
    !clear
  const savedName = service.name.trim() || (miniMax ? miniMaxSpeech.label : '')
  const keyAction = key ? { replace: key } : reuse ? 'keep' : 'clear'
  const draft = speechMutationSchema.safeParse({
    kind: 'save',
    service: { ...service, name: savedName },
    key: keyAction,
    revision: snapshot.revision
  }).data
  const duplicateName = snapshot.services.some(
    (other) => other.id !== service.id && other.name === savedName
  )
  const keyRequired = !reuse && (!base || customProviderRequiresKey(base))
  const connectionReady = !!base && (!keyRequired || !!key.trim())
  const valid = draft?.kind === 'save' && connectionReady && !duplicateName
  const nextChoice = nextChoiceDefaults(miniMax ? service.baseUrl : undefined, service.choices)
  const canAdd = service.choices.length < 32
  let validationError: string | undefined
  if (!draft && !duplicateName) {
    const missingVoice = service.choices.some((c) => (!miniMax || isManual(c)) && !c.voiceId.trim())
    if (missingVoice) {
      if (miniMax || existing || service.choices.length > 1 || service.choices[0].modelId.trim())
        validationError = t('Enter a voice ID for every configuration before saving.')
    } else if (service.choices.every((c) => c.modelId.trim() && c.voiceId.trim())) {
      if (hasDuplicateSpeechChoices(service.choices))
        validationError = t('This model, voice and language combination is already in use.')
      else if (savedName && service.baseUrl)
        validationError = t(
          'Check the service name, URL, API key and model, voice and language combinations.'
        )
    }
  }
  const { renderPreview, clearPreview, invalidatePreview } = useSpeechPreview(
    { ...service, name: savedName || t('Custom HTTP service') },
    keyAction,
    snapshot.revision,
    connectionReady
  )
  const update = (next: SpeechService): void => {
    invalidatePreview(next)
    setService(next)
  }
  const changeEndpoint = (baseUrl: string): void => {
    setKey('')
    setClear(false)
    show(false)
    if (!miniMax) {
      update({ ...service, baseUrl })
      return
    }
    const presets = voicesFor(baseUrl)
    // Reserve all compatible presets before choosing replacements, including later rows.
    const choices = service.choices.map((c) =>
      !isManual(c) && presets.some(([id]) => id === c.voiceId) ? c : { ...c, voiceId: '' }
    )
    const replaced: string[] = []
    for (const [index, choice] of choices.entries()) {
      if (choice.voiceId || isManual(choice)) continue
      const replacement = presets.find(
        ([id, language]) =>
          language === choice.language &&
          !choices.some(
            (other) =>
              other.modelId === choice.modelId &&
              other.voiceId === id &&
              other.language === language
          )
      )
      if (replacement) {
        choices[index] = { ...choice, voiceId: replacement[0] }
        replaced.push(choice.id)
      }
    }
    setReplacedVoices(replaced)
    update({ ...service, baseUrl, choices })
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
            iconKey={miniMax ? 'official:minimax' : 'custom'}
            label={miniMax ? miniMaxSpeech.label : t('Custom HTTP service')}
            description={miniMax ? undefined : `${t('API format')}: Audio Speech / WAV`}
            onChange={onChangeVendor}
            disabled={state.busy}
          />
          <div className="space-y-1.5">
            <Label className={fieldLabelClassName} htmlFor="speech-name">
              {t('Service name')}
            </Label>
            <Input
              id="speech-name"
              required={!miniMax}
              aria-invalid={duplicateName}
              aria-describedby={duplicateName ? 'speech-name-error' : undefined}
              value={service.name}
              maxLength={80}
              placeholder={miniMax ? miniMaxSpeech.label : undefined}
              onChange={(e) => update({ ...service, name: e.target.value })}
            />
            {duplicateName && (
              <p id="speech-name-error" role="alert" className="text-xs text-destructive">
                {t('A speech service with this name already exists.')}
              </p>
            )}
          </div>
          {miniMax ? (
            <div className="space-y-1.5">
              <Label className={fieldLabelClassName} htmlFor="speech-region">
                {t('Region')}
              </Label>
              <Select value={service.baseUrl} onValueChange={changeEndpoint}>
                <SelectTrigger id="speech-region">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {miniMaxSpeech.regions.map(({ id, baseUrl }) => (
                    <SelectItem key={id} value={baseUrl}>
                      {id === 'china' ? t('China') : t('Global')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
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
                onChange={(e) => changeEndpoint(e.target.value)}
              />
              <p className="break-all text-xs text-muted-foreground">
                {base
                  ? `${base}/audio/speech`
                  : t(
                      'Enter a secure base URL without /audio/speech, credentials or query parameters.'
                    )}
              </p>
            </div>
          )}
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
            <span className={fieldLabelClassName}>{t('Voice configurations')}</span>
            <div data-slot="speech-voice-configurations" className="@container/voices space-y-3">
              {service.choices.map((c) => (
                <div key={c.id} className="min-w-0 space-y-2">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
                    <div className="grid min-w-0 items-start gap-2 @min-[24rem]/voices:grid-cols-2 @min-[36rem]/voices:grid-cols-4">
                      {miniMax && (
                        <>
                          <div className="grid min-w-0 gap-1.5">
                            <Label className={fieldLabelClassName} htmlFor={`${c.id}-modelId`}>
                              {t('Model')}
                            </Label>
                            <Select
                              value={supportsSpeechModel(service, c.modelId) ? c.modelId : ''}
                              onValueChange={(modelId) => updateChoice(c.id, { modelId })}
                            >
                              <SelectTrigger id={`${c.id}-modelId`} className="min-w-0">
                                <SelectValue placeholder={t('Unavailable')} />
                              </SelectTrigger>
                              <SelectContent>
                                {miniMaxSpeechRegion(service.baseUrl)?.models.map((model) => (
                                  <SelectItem key={model} value={model}>
                                    {model}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <MiniMaxVoice
                            id={`${c.id}-voiceId`}
                            base={service.baseUrl}
                            manual={isManual(c)}
                            value={c.voiceId}
                            onChange={(voiceId, language) => {
                              setReplacedVoices((ids) => ids.filter((id) => id !== c.id))
                              setManualIds((ids) =>
                                voiceId ? ids.filter((id) => id !== c.id) : [...ids, c.id]
                              )
                              updateChoice(c.id, { voiceId, ...(language ? { language } : {}) })
                            }}
                          />
                        </>
                      )}
                      {(miniMax
                        ? (['label'] as const)
                        : (['modelId', 'voiceId', 'label'] as const)
                      ).map((field) => (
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
                      label={t('Remove voice configuration')}
                      icon={Trash2}
                      disabled={service.choices.length === 1}
                      onClick={() => {
                        setManualIds((ids) => ids.filter((id) => id !== c.id))
                        setReplacedVoices((ids) => ids.filter((id) => id !== c.id))
                        update({
                          ...service,
                          choices: service.choices.filter((item) => item.id !== c.id)
                        })
                      }}
                    />
                  </div>
                  {miniMax && isManual(c) && (
                    <Input
                      aria-label={t('Custom voice ID')}
                      placeholder={t('Voice ID')}
                      value={c.voiceId}
                      required
                      maxLength={128}
                      onChange={(e) => updateChoice(c.id, { voiceId: e.target.value })}
                    />
                  )}
                  {miniMax && !isManual(c) && !c.voiceId && (
                    <p
                      id={`${c.id}-voiceId-error`}
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {t('Select another voice for this region.')}
                    </p>
                  )}
                  {replacedVoices.includes(c.id) && (
                    <p role="status" className="text-xs text-muted-foreground">
                      {t(
                        'The previous voice is unavailable in this region. A voice in the same language was selected.'
                      )}
                    </p>
                  )}
                  {renderPreview(c)}
                </div>
              ))}
            </div>
            <SettingsListAddAction
              disabled={!canAdd}
              onClick={() => {
                const id = crypto.randomUUID()
                if (miniMax && !nextChoice.voiceId) setManualIds((ids) => [...ids, id])
                update({
                  ...service,
                  choices: [...service.choices, { id, ...nextChoice }]
                })
              }}
            >
              {t('Add voice configuration')}
            </SettingsListAddAction>
            {miniMax && canAdd && !nextChoice.voiceId && (
              <p className="text-xs text-muted-foreground">
                {t(
                  'All curated voice and model combinations are in use. New rows need a custom voice ID.'
                )}
              </p>
            )}
          </div>
          <div className="space-y-1 text-xs text-muted-foreground">
            {(!miniMax || service.choices.some(isManual)) && (
              <p>
                {t(
                  'Use an existing voice ID from your provider. For a local model, start a compatible server first.'
                )}
              </p>
            )}
            <p>
              {t('A preview sends a sample in the selected language and may incur charges.')}{' '}
              {t('Check that the voice supports this language.')}
            </p>
          </div>
        </fieldset>
        <SettingsFormFooter>
          {state.notice}
          {validationError && (
            <Alert level="warning" variant="inline" role="alert" description={validationError} />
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
