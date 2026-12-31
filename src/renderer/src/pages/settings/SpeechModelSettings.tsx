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
  bailianBaseUrl,
  bailianWorkspace,
  bailianSpeechRegion,
  bailianSpeech,
  volcengineSpeech,
  speechVendors,
  speechLanguages,
  speechLanguageSchema,
  type BailianSpeechRegionId,
  type SpeechLanguage
} from '@aipoch/speech/contracts'
import type { SpeechServicesView } from '@/lib/settings-navigation'
import { customProviderRequiresKey } from '../../../../shared/provider-url-policy'
import {
  hasDuplicateSpeechChoices,
  speechBaseUrl,
  speechMutationSchema,
  supportsSpeechModel,
  resolveSpeechFilmOverride,
  speechSnapshotBindings,
  speechSnapshotUsesService,
  type SpeechBinding,
  type SpeechBindingTarget,
  type SpeechVendorId,
  type SpeechServiceRecord as SpeechService,
  type SpeechSnapshot,
  type LocalSpeechLanguage,
  localSpeechLanguageSchema
} from '../../../../shared/speech-model-settings'
import { SettingsFormFooter, SettingsListAddAction, SettingsIconAction } from './SettingsLayout'
import { useSpeechPreview } from './SpeechServiceTest'
import { editorModels, nextChoiceDefaults, voicesFor } from './speech-voice-presets'
import { ProviderPicker, SelectedProviderCard } from './ProviderKindPicker'
import { ModelServiceKey, fieldLabelClassName } from './ModelServiceFields'

type State = ReturnType<typeof useSpeechModels>
const compactModelNames = new Map([
  ['qwen-audio-3.1-tts-flash', 'Qwen 3.1 Flash'],
  ['qwen-audio-3.1-tts-plus', 'Qwen 3.1 Plus'],
  ['doubao-seed-tts-3.0', 'Seed TTS 3.0']
])
export function SpeechSelector({
  state,
  onManage,
  active = true
}: {
  state: State
  onManage: (target: 'local' | 'services') => void
  active?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const { snapshot, run, busy, notice, choiceLabel } = state
  const optionKey = (binding?: SpeechBinding): string =>
    binding ? `${binding.serviceId}:${binding.choiceId}` : 'local:en'
  const defaultBinding = snapshot?.defaultBinding ?? undefined
  const filmBinding = resolveSpeechFilmOverride(snapshot)
  const defaultLocalLanguage = snapshot?.defaultLocalLanguage ?? 'en'
  const assistantBinding = snapshot?.assistantBinding
  const localLabel = (language: LocalSpeechLanguage): string =>
    `${t('Local Kokoro')} · ${filmLanguageName(language, t)}`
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
  const externalOptions: Array<{
    id: string
    label: string
    binding?: SpeechBinding
    disabled?: boolean
  }> = options
  const languages: LocalSpeechLanguage[] = snapshot?.availableLocalLanguages
    ? [...snapshot.availableLocalLanguages]
    : ['en']
  const defaultOptions = [
    ...(defaultLocalLanguage === 'unavailable'
      ? [{ id: 'local:unavailable', label: t('Unavailable'), binding: undefined, disabled: true }]
      : []),
    ...languages.map((language) => ({
      id: `local:${language}`,
      label: localLabel(language),
      binding: undefined,
      disabled: false
    })),
    ...externalOptions
  ]
  const scenarioOptions = [
    { id: 'default', label: t('Same as default voice'), binding: undefined, disabled: false },
    ...externalOptions
  ]
  const saveBinding = (target: SpeechBindingTarget, value: string): void => {
    if (!snapshot) return
    if (target === 'default' && value.startsWith('local:')) {
      const language = localSpeechLanguageSchema.safeParse(value.slice(6))
      if (language.success)
        void run({
          kind: 'set-default-local-language',
          language: language.data,
          revision: snapshot.revision
        })
      return
    }
    const option = options.find((o) => o.id === value)
    if (value !== 'default' && (!option || option.disabled)) return
    void run({
      kind: 'bind',
      target,
      revision: snapshot.revision,
      binding: option?.binding
    })
  }
  const value = defaultBinding ? optionKey(defaultBinding) : `local:${defaultLocalLanguage}`
  const filmValue = filmBinding ? optionKey(filmBinding) : 'default'
  const assistantValue = assistantBinding ? optionKey(assistantBinding) : 'default'
  const local = !!snapshot && !defaultBinding && defaultLocalLanguage !== 'unavailable'
  const chinese = defaultLocalLanguage === 'zh'
  const model = useVoiceModelSnapshot(
    active && local ? (chinese ? 'kokoro-zh' : 'research-narration') : undefined
  )
  const status = narrationStatus(t, model.snapshot, model.failed)
  return (
    <div className="space-y-3 py-3">
      {notice}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Select
          disabled={!snapshot || busy}
          value={value}
          onValueChange={(id) => saveBinding('default', id)}
        >
          <SelectTrigger className="min-w-0 flex-1 basis-48" aria-label={t('Default voice')}>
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
            {defaultOptions.map((o) => (
              <SelectItem key={o.id} disabled={o.disabled ?? false} value={o.id}>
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
      ) : defaultBinding && !notice ? (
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
      {snapshot ? (
        <div className="grid gap-2 border-t border-border-200 pt-3">
          <p className="text-xs font-medium text-text-000">{t('Scenario voice overrides')}</p>
          <div className="grid gap-1.5">
            <Label className={fieldLabelClassName}>{t('AI answer voice')}</Label>
            <Select
              disabled={busy}
              value={assistantValue}
              onValueChange={(id) => saveBinding('assistant', id)}
            >
              <SelectTrigger aria-label={t('AI answer voice')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-w-[var(--radix-select-content-available-width)]">
                {scenarioOptions.map((o) => (
                  <SelectItem key={o.id} disabled={o.disabled ?? false} value={o.id}>
                    <span className="min-w-0 [overflow-wrap:anywhere]">{o.label}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {(assistantBinding
              ? options.some((o) => o.id === assistantValue && !o.disabled)
              : state.externalAvailable) && (
              <p className="text-xs text-muted-foreground">
                {t(
                  'Reading aloud sends the AI answer text to the selected speech service and may incur charges.'
                )}
              </p>
            )}
          </div>
          <div className="grid gap-1.5">
            <Label className={fieldLabelClassName}>{t('Research film voice')}</Label>
            <Select
              disabled={busy}
              value={filmValue}
              onValueChange={(id) => saveBinding('film', id)}
            >
              <SelectTrigger aria-label={t('Research film voice')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-w-[var(--radix-select-content-available-width)]">
                {scenarioOptions.map((o) => (
                  <SelectItem key={o.id} disabled={o.disabled ?? false} value={o.id}>
                    <span className="min-w-0 [overflow-wrap:anywhere]">{o.label}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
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
            },
            ...[bailianSpeech, volcengineSpeech].map((vendor) => ({
              key: vendor.id,
              iconKey: `official:${vendor.id}`,
              label: vendor.label,
              category: 'vendor' as const,
              disabled: false,
              host: vendor.id === 'bailian' ? vendor.host : new URL(vendor.baseUrl).host,
              ...(vendor.id === 'bailian' && { regionCount: vendor.regions.length }),
              searchText: [
                vendor.id,
                vendor.id === 'bailian' ? '阿里云百炼qwen' : '火山引擎豆包seed',
                ...vendor.models
              ].join('')
            }))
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
          description: speechSnapshotUsesService(snapshot, id)
            ? name +
              ' · ' +
              t(
                'Affected voice selections will be reset. Tasks in progress will keep their current voice.'
              )
            : name
        })}
      />
    </div>
  )
}

function PresetVoice({
  vendor,
  id,
  base,
  manual,
  value,
  onChange
}: {
  id: string
  vendor: SpeechVendorId
  base: string
  manual: boolean
  value: string
  onChange: (value: string, language?: SpeechLanguage) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const voices = voicesFor(base, vendor)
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
          onChange(next === 'custom' ? '' : next, vendor === 'minimax' ? preset?.[1] : undefined)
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
              : vendor === 'minimax'
                ? `${filmLanguageName(preset[1], t)} · ${value.replace(/^[^_]+_/, '').replaceAll('_', ' ')}`
                : value}
          </SelectValue>
        </SelectTrigger>
        <SelectContent className="max-w-[var(--radix-select-content-available-width)]">
          {voices.map(([name, lang]) => (
            <SelectItem key={name} value={name} textValue={name}>
              <span className="[overflow-wrap:anywhere]">
                {vendor === 'minimax' ? `${name} · ${filmLanguageName(lang, t)}` : name}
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
  const vendor = vendorId && vendorId !== 'custom' ? speechVendors[vendorId] : undefined
  const initialBase =
    vendor?.id === 'minimax'
      ? vendor.regions[0].baseUrl
      : vendor?.id === 'volcengine'
        ? vendor.baseUrl
        : ''
  const [workspace, setWorkspace] = useState(() => bailianWorkspace(existing?.baseUrl ?? ''))
  const [bailianRegion, setBailianRegion] = useState<BailianSpeechRegionId>(
    () => bailianSpeechRegion(existing?.baseUrl ?? '')?.id ?? 'beijing'
  )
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
          ...(vendor && { vendorId: vendor.id }),
          baseUrl: initialBase,
          choices: [
            {
              id: crypto.randomUUID(),
              ...nextChoiceDefaults(initialBase, [], vendor?.id)
            }
          ]
        }
  )
  const [key, setKey] = useState('')
  const [visible, show] = useState(false)
  const [clear, setClear] = useState(false)
  const [replacedVoices, setReplacedVoices] = useState<string[]>([])
  const [replacedModels, setReplacedModels] = useState<string[]>([])
  // Keep the input mounted even when a typed ID temporarily matches a preset.
  const [manualIds, setManualIds] = useState<string[]>(() =>
    vendor
      ? service.choices
          .filter((c) => !voicesFor(service.baseUrl, vendor.id).some(([id]) => id === c.voiceId))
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
  const savedName = service.name.trim() || vendor?.label || ''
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
  const nextChoice = nextChoiceDefaults(
    vendor ? service.baseUrl : undefined,
    service.choices,
    vendor?.id,
    bailianRegion
  )
  const models = vendor
    ? editorModels(vendor.id, service.baseUrl, vendor.id === 'bailian' ? bailianRegion : undefined)
    : []
  const canAdd = service.choices.length < 32
  let validationError: string | undefined
  if (!draft && !duplicateName) {
    const missingVoice = service.choices.some((c) => (!vendor || isManual(c)) && !c.voiceId.trim())
    if (missingVoice) {
      if (vendor || existing || service.choices.length > 1 || service.choices[0].modelId.trim())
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
    if (!vendor) {
      update({ ...service, baseUrl })
      return
    }
    const presets = voicesFor(baseUrl, vendor.id)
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
  const changeBailianRegion = (nextRegion: typeof bailianRegion): void => {
    setBailianRegion(nextRegion)
    setWorkspace('')
    setKey('')
    setClear(false)
    show(false)
    setReplacedVoices([])
    const nextModels = editorModels('bailian', '', nextRegion)
    const replaced: string[] = []
    const presets = voicesFor('', 'bailian')
    const choices = service.choices.map((choice) => {
      if (nextModels.includes(choice.modelId)) return choice
      replaced.push(choice.id)
      return { ...choice, modelId: nextModels[0] ?? choice.modelId }
    })
    const cleared = choices.map((choice) =>
      presets.some(([voiceId]) => voiceId === choice.voiceId) ? choice : { ...choice, voiceId: '' }
    )
    setManualIds((ids) => [
      ...ids.filter((id) => cleared.some((choice) => choice.id === id && choice.voiceId)),
      ...cleared.filter((choice) => !choice.voiceId).map((choice) => choice.id)
    ])
    setReplacedModels(replaced)
    update({
      ...service,
      baseUrl: '',
      choices: cleared
    })
  }
  const updateChoice = (id: string, patch: Partial<SpeechService['choices'][number]>): void =>
    update({
      ...service,
      choices: service.choices.map((item) => (item.id === id ? { ...item, ...patch } : item))
    })
  const unbind = speechSnapshotBindings(snapshot).some(
    (binding) =>
      binding.serviceId === service.id &&
      (existing?.baseUrl !== base || !service.choices.some((c) => c.id === binding.choiceId))
  )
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
            iconKey={vendor ? `official:${vendor.id}` : 'custom'}
            label={vendor?.label ?? t('Custom HTTP service')}
            description={vendor ? undefined : `${t('API format')}: Audio Speech / WAV`}
            onChange={onChangeVendor}
            disabled={state.busy}
          />
          <div className="space-y-1.5">
            <Label className={fieldLabelClassName} htmlFor="speech-name">
              {t('Service name')}
            </Label>
            <Input
              id="speech-name"
              required={!vendor}
              aria-invalid={duplicateName}
              aria-describedby={duplicateName ? 'speech-name-error' : undefined}
              value={service.name}
              maxLength={80}
              placeholder={vendor?.label}
              onChange={(e) => update({ ...service, name: e.target.value })}
            />
            {duplicateName && (
              <p id="speech-name-error" role="alert" className="text-xs text-destructive">
                {t('A speech service with this name already exists.')}
              </p>
            )}
          </div>
          {vendor?.id === 'bailian' && (
            <>
              <div className="space-y-1.5">
                <Label className={fieldLabelClassName} htmlFor="speech-region">
                  {t('Region')}
                </Label>
                <Select value={bailianRegion} onValueChange={changeBailianRegion}>
                  <SelectTrigger id="speech-region">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {bailianSpeech.regions.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.id === 'beijing'
                          ? t('China (Beijing)')
                          : item.id === 'singapore'
                            ? t('Singapore')
                            : t('Germany (Frankfurt)')}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label className={fieldLabelClassName} htmlFor="speech-workspace">
                  {t('Workspace ID')}
                </Label>
                <Input
                  id="speech-workspace"
                  required
                  placeholder="llm-xxxxxxxxxxxxxxxx"
                  value={workspace}
                  onChange={(e) => {
                    setWorkspace(e.target.value)
                    const next = bailianBaseUrl(e.target.value, bailianRegion)
                    if (next !== service.baseUrl) changeEndpoint(next)
                  }}
                />
              </div>
            </>
          )}
          {vendor?.id === 'minimax' ? (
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
            !vendor && (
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
            )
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
            {vendor?.id === 'bailian' && (
              <p className="text-xs text-muted-foreground">
                {t('Use a workspace ID and API key for the selected region.')}
              </p>
            )}
            {vendor?.id === 'volcengine' && (
              <p className="text-xs text-muted-foreground">
                {t('Use a Doubao Speech API key for Beijing, not an Ark API key.')}
              </p>
            )}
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
                      {vendor && (
                        <>
                          <div className="grid min-w-0 gap-1.5">
                            <Label className={fieldLabelClassName} htmlFor={`${c.id}-modelId`}>
                              {t('Model')}
                            </Label>
                            <Select
                              value={models.includes(c.modelId) ? c.modelId : ''}
                              onValueChange={(modelId) => updateChoice(c.id, { modelId })}
                            >
                              <SelectTrigger id={`${c.id}-modelId`} className="min-w-0">
                                <SelectValue placeholder={t('Unavailable')}>
                                  {models.includes(c.modelId)
                                    ? (compactModelNames.get(c.modelId) ?? c.modelId)
                                    : undefined}
                                </SelectValue>
                              </SelectTrigger>
                              <SelectContent>
                                {models.map((model) => (
                                  <SelectItem key={model} value={model}>
                                    {model}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <PresetVoice
                            vendor={vendor.id}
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
                      {(vendor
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
                  {vendor && isManual(c) && (
                    <Input
                      aria-label={t('Custom voice ID')}
                      placeholder={t('Voice ID')}
                      value={c.voiceId}
                      required
                      maxLength={128}
                      onChange={(e) => updateChoice(c.id, { voiceId: e.target.value })}
                    />
                  )}
                  {vendor && !isManual(c) && !c.voiceId && (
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
                  {replacedModels.includes(c.id) && (
                    <p role="status" className="text-xs text-muted-foreground">
                      {t(
                        'The previous model is unavailable in this region. A compatible model was selected.'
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
                if (vendor && !nextChoice.voiceId) setManualIds((ids) => [...ids, id])
                update({
                  ...service,
                  choices: [...service.choices, { id, ...nextChoice }]
                })
              }}
            >
              {t('Add voice configuration')}
            </SettingsListAddAction>
            {vendor && canAdd && !nextChoice.voiceId && (
              <p className="text-xs text-muted-foreground">
                {t(
                  'All curated voice and model combinations are in use. New rows need a custom voice ID.'
                )}
              </p>
            )}
          </div>
          <div className="space-y-1 text-xs text-muted-foreground">
            {(!vendor || service.choices.some(isManual)) && (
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
                'Affected voice selections will be reset. Tasks in progress will keep their current voice.'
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
