import { Alert } from '@/components/ui/alert'
import {
  isCatalogModelAvailable,
  resolveOfficialModelCatalog
} from '../../../../shared/provider-model-catalog'
import {
  DEFAULT_CLOUDFLARE_GATEWAY,
  LOCAL_MODEL_PRESETS,
  configuredProviderPresetModels,
  inferManualProviderProtocol,
  manualProviderDefinition,
  modelAfterManualProtocolChange,
  publishedManualProviderContextWindow,
  sameProviderCredentialScope,
  supportsConfiguredProviderModelList,
  resolveVendorModelCatalog,
  type CatalogModel,
  type CatalogSnapshot,
  type CatalogStatus
} from '@aipoch/providers'
import { modelCatalogErrorMessage } from './model-catalog-feedback'
import { fieldErrorClassName } from '@/components/ui/notice-chrome'
import { useFileCredentialNotice } from './use-file-credential-notice'
import type { TFunction } from 'i18next'
import { ChevronDown, Eye, EyeOff, Plus, ListFilter, LoaderCircle, RefreshCw } from 'lucide-react'
import { useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { ExternalTextLink } from '@/components/ExternalTextLink'
import { FieldHelp } from '@/components/FieldHelp'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import {
  getOfficialVendor,
  resolveVendorApiKeyUrl,
  type CustomReasoningEffortTransport
} from '@aipoch/providers'
import {
  CUSTOM_REASONING_EFFORT_PRESETS,
  CUSTOM_REASONING_EFFORT_TRANSPORTS,
  type ReasoningEffortPresetId
} from '../../../../shared/reasoning-effort'
import {
  customProviderRequiresKey,
  getCustomProviderBaseUrlError
} from '../../../../shared/provider-url-policy'
import { providerNetworkAuthority } from '../../../../shared/provider-network-authorization'

import { getApiKeySecurityCopyKeys } from './provider-key-security'
import { SelectedProviderCard } from './ProviderKindPicker'
import { ProviderKindIcon } from './provider-icons'
import { Button } from '@/components/ui/button'
import { GatewayModelCandidates } from './GatewayModelCandidates'
import { providerModelFormRow } from './provider-model-form'
import { ProviderModelsEditor } from './ProviderModelsEditor'
import {
  LOCAL_MODEL_KIND_PREFIX,
  PROVIDER_KIND_GROUPS,
  PROVIDER_KINDS,
  isProviderKindAvailable,
  localModelPresetPatch,
  providerFormApiEndpoints,
  cloudflareModePatch,
  cloudModelRoutePatch,
  providerKindPatch,
  selectedKindKey,
  type ProviderFormErrors,
  type ProviderFormValue,
  type ProviderKind
} from './provider-form-value'

import type { AgentFrameworkView } from '../../../../shared/settings'
import { ENDPOINT_PATHS, isProviderUsableByFramework } from '../../../../shared/settings-runtime'

type ProviderFormProps = {
  value: ProviderFormValue
  onChange: (patch: Partial<ProviderFormValue>) => void
  // Whether a stored key already exists (drives the "leave blank to keep" affordance).
  hasStoredKey?: boolean
  catalogHasStoredKey?: boolean
  // Masked hint for the stored key; never the plaintext value.
  maskedKey?: string
  // True when the stored key could not be decrypted and must be re-entered.
  needsKey?: boolean
  // Per-field required-field errors to display inline.
  errors?: ProviderFormErrors
  // Effective supported-model list to show as tags (defaults to the vendor's bundled catalog). Passed
  // in edit mode so live-fetched models are reflected.
  supportedModels?: string[]
  modelCatalog?: CatalogSnapshot
  modelCatalogStatus?: CatalogStatus
  // A successful draft preview still needs the form to be saved; a saved-provider refresh is
  // already persisted and should not show this reminder.
  catalogNeedsSave?: boolean
  catalogError?: string
  // When provided (a saved official provider with a key), renders a "refresh from vendor" control.
  onRefreshModels?: () => void
  isRefreshingModels?: boolean
  disabled?: boolean
  // Whether Electron can protect new keys with the operating system's secure storage.
  encryptionAvailable?: boolean
  codeBuddyProviders?: readonly string[]
  showCodexSubscriptions?: boolean
  // Whether to surface the Claude subscription option in the provider-kind picker. Mirrors
  // showCodexSubscriptions: claude-isolated is only meaningful while Claude Code is the active
  // framework, so the wizard/settings page toggles this rather than showing it unconditionally.
  showClaudeIsolated?: boolean
  // Preferred protocol for a newly selected Custom Gateway, derived from the active framework.
  defaultCustomApiEndpoint?: ProviderFormValue['apiEndpoint']
  // Active agent framework context. When supplied and the draft's API format cannot drive the
  // framework, the custom-gateway form explains the pairing (still savable) instead of staying
  // silent until the post-save validation reports it.
  framework?: AgentFrameworkView
  // When supplied, the provider kind was chosen before the form opened: the type dropdown becomes a
  // summary of that choice with a control that returns to the picker.
  onChangeProviderKind?: () => void
}

const fieldLabelClassName = 'text-xs font-medium text-muted-foreground'
const CUSTOM_PROVIDER_CONTEXT_WINDOW_PRESETS = [
  32_000, 64_000, 128_000, 200_000, 256_000, 1_000_000
] as const
const CUSTOM_PROVIDER_MAX_INPUT_TOKEN_PRESETS = CUSTOM_PROVIDER_CONTEXT_WINDOW_PRESETS
const CUSTOM_PROVIDER_MAX_OUTPUT_TOKEN_PRESETS = [
  4_000, 8_000, 16_000, 32_000, 64_000, 128_000
] as const

// API format labels name the wire protocol and its literal path, so they read the same in every
// locale and stay out of the catalog — translating `Messages API (/v1/messages)` would make it harder
// to match against a gateway's own documentation.
const API_FORMAT_LABELS: Record<ProviderFormValue['apiEndpoint'], string> = {
  'chat-completions':
    'Chat Completions (/v1/chat/completions) — GPT / DeepSeek / OpenAI-compatible',
  messages: 'Messages (/v1/messages) — Claude / Anthropic-compatible',
  responses: 'Responses (/v1/responses) — GPT / OpenAI'
}

// Custom gateways declare exactly one protocol. Official vendors may serve several endpoints; that
// multi-endpoint set lives in the registry and is not a selectable custom option.
const selectableApiFormats = (): ProviderFormValue['apiEndpoint'][] => [
  'chat-completions',
  'messages',
  'responses'
]

// A kind's dropdown label: a registry proper noun passes through untranslated, the custom gateway
// resolves from the catalog. Exhaustive over the ProviderKind union, so adding a third shape is a
// typecheck failure rather than a blank label.
const kindLabel = (kind: ProviderKind, t: TFunction): string =>
  kind.labelKey === undefined ? kind.label : t(kind.labelKey)

// Marks a required field next to its label. Purely visual; the actual guard lives in the form errors.
const RequiredMark = (): React.JSX.Element => (
  <span aria-hidden="true" className="ml-0.5 text-destructive">
    *
  </span>
)

function SupportedModelTags({
  models,
  selectedModel,
  onSelect,
  disabled
}: {
  models: readonly CatalogModel[]
  selectedModel?: string
  onSelect?: (id: string) => void
  disabled?: boolean
}): React.JSX.Element {
  const tagClassName = 'rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs'
  return (
    <div className="flex max-h-64 flex-wrap gap-1.5 overflow-y-auto">
      {models.map((model) =>
        onSelect ? (
          <button
            key={model.id}
            type="button"
            aria-pressed={model.id === selectedModel}
            disabled={disabled}
            onClick={() => onSelect(model.id)}
            className={cn(
              tagClassName,
              'text-muted-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50',
              model.id === selectedModel && 'border-primary/50 bg-primary/10 text-foreground'
            )}
          >
            {model.id}
          </button>
        ) : (
          <span
            key={model.id}
            title={[
              ...Object.keys(model.routes ?? {}),
              model.contextWindow,
              model.reasoningEffort?.supported ? model.reasoningEffort.values.join(' / ') : ''
            ]
              .filter(Boolean)
              .join(' · ')}
            className={cn(tagClassName, 'text-muted-foreground')}
          >
            {model.id}
          </span>
        )
      )}
    </div>
  )
}

function RefreshModelListButton({
  onClick,
  disabled,
  refreshing
}: {
  onClick?: () => void
  disabled?: boolean
  refreshing?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || refreshing || !onClick}
      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-primary/35 px-2.5 text-xs font-medium text-foreground transition-colors hover:border-primary/60 hover:bg-primary/10 disabled:pointer-events-none disabled:opacity-50"
    >
      <RefreshCw aria-hidden="true" className={cn('size-3.5', refreshing && 'animate-spin')} />
      {refreshing ? t('Refreshing…') : t('Refresh model list')}
    </button>
  )
}

type SettingsDisclosureProps = {
  expanded: boolean
  label: string
  onToggle: () => void
  children: React.ReactNode
  contentClassName?: string
  contentId?: string
}

const SettingsDisclosure = ({
  expanded,
  label,
  onToggle,
  children,
  contentClassName = 'mt-3 flex min-w-0 flex-col gap-4 pl-6',
  contentId = 'provider-advanced-settings'
}: SettingsDisclosureProps): React.JSX.Element => (
  <div>
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={contentId}
      onClick={onToggle}
      className="flex min-h-8 w-full items-center gap-2 rounded-lg py-1.5 text-left text-sm font-medium whitespace-nowrap text-foreground transition-colors duration-150 outline-none motion-reduce:transition-none hover:text-primary focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <ChevronDown
        className={`size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${
          expanded ? '' : '-rotate-90'
        }`}
        aria-hidden="true"
      />
      {label}
    </button>

    {expanded ? (
      <div id={contentId} className={contentClassName}>
        {children}
      </div>
    ) : null}
  </div>
)

const tokenPresetLabel = (value: number): string =>
  value >= 1_000_000 && value % 1_000_000 === 0
    ? `${value / 1_000_000}M`
    : value >= 1_000 && value % 1_000 === 0
      ? `${value / 1_000}K`
      : String(value)

type TokenLimitFieldProps = {
  id: string
  label: string
  help: string
  value: string
  presets: readonly number[]
  disabled: boolean
  error?: ProviderFormErrors['maxInputTokens']
  onValueChange: (value: string) => void
  t: TFunction
}

const TokenLimitField = ({
  id,
  label,
  help,
  value,
  presets,
  disabled,
  error,
  onValueChange,
  t
}: TokenLimitFieldProps): React.JSX.Element => (
  <div className="space-y-1.5">
    <div className="flex items-center gap-1">
      <label id={`${id}-label`} className={fieldLabelClassName} htmlFor={id}>
        {label}
      </label>
      <FieldHelp label={label} content={help} />
    </div>
    <Input
      id={id}
      aria-label={label}
      aria-describedby={error ? `${id}-error` : undefined}
      aria-invalid={Boolean(error) || undefined}
      inputMode="numeric"
      value={value}
      disabled={disabled}
      placeholder={t('Use provider default')}
      onChange={(event) => onValueChange(event.target.value)}
      className="tabular-nums"
    />
    {presets.length > 0 && (
      <div role="group" aria-labelledby={`${id}-label`} className="flex flex-wrap gap-1">
        {presets.map((preset) => {
          const selected = value === String(preset)
          return (
            <button
              key={preset}
              type="button"
              aria-pressed={selected}
              disabled={disabled}
              onClick={() => onValueChange(String(preset))}
              className={cn(
                'min-h-7 rounded-md border border-transparent px-2 text-xs tabular-nums text-muted-foreground outline-none transition-[color,background-color,border-color,transform] duration-150 motion-reduce:transition-none active:translate-y-px disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-3 focus-visible:ring-ring/50 [@media(hover:hover)]:hover:bg-muted [@media(hover:hover)]:hover:text-foreground',
                selected && 'border-border bg-muted text-foreground'
              )}
            >
              {tokenPresetLabel(preset)}
            </button>
          )
        })}
      </div>
    )}
    {error ? (
      <p id={`${id}-error`} className={fieldErrorClassName} role="alert">
        {t(error)}
      </p>
    ) : null}
  </div>
)

type CodexAuthMode = 'codex-shared' | 'codex-isolated'

const CodexAuthSelect = ({
  value,
  disabled,
  onChange
}: {
  value: CodexAuthMode
  disabled?: boolean
  onChange: (value: CodexAuthMode) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(type) => onChange(type as CodexAuthMode)}
    >
      <SelectTrigger aria-label={t('Codex authentication')} disabled={disabled}>
        <span>
          {value === 'codex-shared'
            ? t('Import existing Codex sign-in')
            : t('Sign in with Open-Science')}
        </span>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="codex-shared">{t('Import existing Codex sign-in')}</SelectItem>
        <SelectItem value="codex-isolated">{t('Sign in with Open-Science')}</SelectItem>
      </SelectContent>
    </Select>
  )
}

type GatewayModelFields = Pick<
  ProviderFormValue,
  | 'localModels'
  | 'model'
  | 'contextWindow'
  | 'maxOutputTokens'
  | 'supportsImageInput'
  | 'reasoningEffortPreset'
>

// Snapshot only model fields so undo can restore a single-model draft without retaining a key.
const gatewayModelFields = ({
  localModels,
  model,
  contextWindow,
  maxOutputTokens,
  supportsImageInput,
  reasoningEffortPreset
}: ProviderFormValue): GatewayModelFields => ({
  localModels,
  model,
  contextWindow,
  maxOutputTokens,
  supportsImageInput,
  reasoningEffortPreset
})

const gatewayModelIds = ({ localModels, model }: GatewayModelFields): string[] =>
  localModels?.map((row) => row.id.trim()) ?? (model.trim() ? [model.trim()] : [])

function withGatewayModels(
  source: GatewayModelFields,
  ids: string[],
  currentRows?: ProviderFormValue['localModels']
): Partial<ProviderFormValue> {
  if (!ids.length) return source
  const rowIds = new Map(currentRows?.map((row) => [row.id, row.rowId]))
  const additions = ids.map((id) => ({
    ...providerModelFormRow({ id }),
    rowId: rowIds.get(id) ?? crypto.randomUUID()
  }))
  if (source.localModels) return { localModels: [...source.localModels, ...additions] }
  const { model, contextWindow, maxOutputTokens, supportsImageInput, reasoningEffortPreset } =
    source
  if (model.trim()) additions.unshift(providerModelFormRow({ id: model }))
  additions[0] = {
    ...additions[0],
    contextWindow,
    maxOutputTokens,
    supportsImageInput,
    reasoningEffortPreset
  }
  return {
    localModels: additions,
    contextWindow: '',
    maxOutputTokens: '',
    supportsImageInput: false,
    reasoningEffortPreset: 'unsupported'
  }
}

// The form shares credential and model fields across custom, official, and preset connections.
// Local presets keep the custom transport; cloud forms collect the coordinates their vendor needs.
// The reveal control applies only to newly typed credentials held in the current draft.
const ProviderForm = ({
  value,
  onChange,
  hasStoredKey = false,
  catalogHasStoredKey = hasStoredKey,
  maskedKey,
  needsKey = false,
  errors = {},
  supportedModels,
  modelCatalog,
  modelCatalogStatus,
  catalogNeedsSave = false,
  catalogError,
  onRefreshModels,
  isRefreshingModels = false,
  disabled = false,
  encryptionAvailable = true,
  codeBuddyProviders,
  showCodexSubscriptions = false,
  showClaudeIsolated = false,
  defaultCustomApiEndpoint = 'messages',
  framework,
  onChangeProviderKind
}: ProviderFormProps): React.JSX.Element => {
  const { t } = useTranslation()
  // Keep catalog feedback copy visible to the locale resource guard even though the helper maps codes.
  void [
    t('Online refresh is not supported for this provider or region.'),
    t('Enter an API key to refresh the model list.'),
    t('Complete the catalog parameters before refreshing.'),
    t('The API key was rejected. Check the key and region.'),
    t('This credential does not have permission to read the model catalog.'),
    t('Too many catalog requests. Try again later.'),
    t('The model catalog service is temporarily unavailable.'),
    t('The configured model catalog address was not found.'),
    t('The model catalog request timed out. Try again.'),
    t('Could not connect to the model catalog. Check your network.'),
    t('The model catalog exceeds the supported size limit.'),
    t('The provider changed while loading models. Try again.'),
    t('The vendor returned an invalid or empty model catalog.'),
    t('Workspace ID'),
    t('Refresh model list'),
    t('Last updated: {{time}}'),
    t('Save to apply the refreshed model list.'),
    t('Model refresh failed. The previous list is kept.')
  ]

  const fileCredentialNotice = useFileCredentialNotice()
  const isCustom = value.type === 'custom'
  const isOfficial = value.type === 'official'
  const providerType = value.type
  const isCodexSubscription = providerType === 'codex-shared' || providerType === 'codex-isolated'
  const isClaudeSubscription = value.type === 'claude-shared' || value.type === 'claude-isolated'
  const isCodeBuddySubscription = value.type === 'codebuddy-subscription'
  const isXaiSubscription = value.type === 'xai-subscription'
  const vendor = isOfficial && value.vendorId ? getOfficialVendor(value.vendorId) : undefined
  // A loopback custom gateway starts with the local-server presets visible, but the user can still
  // collapse them after that automatic reveal.
  const loopbackCustomGateway = isCustom && !customProviderRequiresKey(value.baseUrl)
  const remoteHttpCustomGateway = Boolean(
    isCustom &&
    providerNetworkAuthority(value.baseUrl)?.protocol === 'http' &&
    !loopbackCustomGateway
  )
  const cloudflare =
    vendor?.id === 'cloudflare-ai-gateway'
      ? (value.cloudflare ?? DEFAULT_CLOUDFLARE_GATEWAY)
      : undefined
  const isFoundry = vendor?.id === 'microsoft-foundry'
  const modelLabel = t('Model')
  const manualProvider = manualProviderDefinition(vendor?.id)
  const usesPresetModelPicker =
    Boolean(manualProvider) && !supportsConfiguredProviderModelList(vendor?.id)
  const manualLocationLabel = isFoundry
    ? t('Azure resource name or endpoint')
    : manualProvider?.locations
      ? t('Endpoint')
      : t('Region')
  const manualConnection = value.manualConnection ?? manualProvider?.defaultConnection
  const presetModels =
    usesPresetModelPicker && manualConnection
      ? configuredProviderPresetModels(vendor?.id, { manualConnection })
      : []
  const configuredModel = value.model.trim()
  const visibleModelIds =
    configuredModel && !presetModels.includes(configuredModel)
      ? [configuredModel, ...presetModels]
      : presetModels
  const keyLabel = cloudflare
    ? cloudflare.mode === 'rest'
      ? t('Cloudflare API token')
      : t('AI Gateway token')
    : t('API key')
  const [advancedOpen, setAdvancedOpen] = useState(
    () =>
      value.codexTransport !== 'auto' ||
      value.supportsImageInput ||
      value.reasoningEffortPreset !== 'unsupported' ||
      Boolean(value.contextWindow.trim()) ||
      Boolean(value.maxInputTokens.trim()) ||
      Boolean(value.maxOutputTokens.trim())
  )
  const [localModelOpen, setLocalModelOpen] = useState(loopbackCustomGateway)
  const selectedLocalPreset = value.localPresetId
    ? LOCAL_MODEL_PRESETS.find(({ id }) => id === value.localPresetId)
    : undefined
  const selectedKey = selectedKindKey(value)
  // Scope reveal state to the exact provider kind and draft value. Input events advance that scope
  // only while already revealed, so an externally replaced provider record starts masked.
  const [revealedKeyDraft, setRevealedKeyDraft] = useState<{
    kind: string
    key: string
  }>()
  const keyVisible = revealedKeyDraft?.kind === selectedKey && revealedKeyDraft.key === value.key
  const keyOptional = loopbackCustomGateway || vendor?.supportsAnonymousAccess === true
  const keyRequired = needsKey || (!keyOptional && !hasStoredKey)
  // Whether the active framework can drive this draft as configured. Undefined while the caller
  // supplies no framework context, or before the framework list has loaded (compatibility
  // feedback stays hidden then).
  const frameworkCanDriveDraft =
    framework?.supportedApiTypes === undefined
      ? undefined
      : isProviderUsableByFramework(
          { apiEndpoints: providerFormApiEndpoints(value), type: value.type },
          { id: framework.id, supportedApiTypes: framework.supportedApiTypes }
        )

  const advancedVisible =
    advancedOpen ||
    Boolean(errors.contextWindow) ||
    Boolean(errors.maxInputTokens) ||
    Boolean(errors.maxOutputTokens)
  const advancedSettingsProps = {
    expanded: advancedVisible,
    label: t('Advanced settings'),
    onToggle: () => setAdvancedOpen((open) => !open)
  }

  const selectedKind = PROVIDER_KINDS.find((kind) => kind.key === selectedKey)
  // Keep the selected local preset's name and icon when its endpoint changes.
  const localPreset = isCustom
    ? LOCAL_MODEL_PRESETS.find((preset) =>
        value.localPresetId
          ? preset.id === value.localPresetId
          : preset.baseUrl === value.baseUrl.trim()
      )
    : undefined
  const selectedKindIconKey = localPreset
    ? `${LOCAL_MODEL_KIND_PREFIX}${localPreset.id}`
    : selectedKey
  const selectedKindLabel = localPreset
    ? localPreset.label
    : selectedKind
      ? kindLabel(selectedKind, t)
      : undefined
  // Where to get a key for an official vendor (region-specific console); custom providers have none.
  const apiKeyUrl =
    cloudflare?.mode === 'anthropic'
      ? 'https://dash.cloudflare.com/?to=/:account/ai/ai-gateway'
      : isOfficial && value.vendorId
        ? resolveVendorApiKeyUrl(value.vendorId, value.region)
        : undefined
  const securityCopyKeys = getApiKeySecurityCopyKeys(encryptionAvailable)

  const changeCustomBaseUrl = (baseUrl: string): void => {
    if (!loopbackCustomGateway && !customProviderRequiresKey(baseUrl)) setLocalModelOpen(true)
    onChange({
      baseUrl,
      ...(!sameProviderCredentialScope(value, { ...value, baseUrl }) && { key: '' })
    })
  }

  const changeModel = (model: string): void =>
    onChange({
      model,
      ...((cloudflare || manualProvider) &&
        model.trim() !== configuredModel && {
          contextWindow: ''
        })
    })

  const gatewayRows = value.localModels
  const getModelsButton = useRef<HTMLButtonElement>(null)
  const [picker, setPicker] = useState<'fetching' | 'failed' | GatewayModelFields>()
  // The owner scopes results to the connection. Snapshot the latest rows only once the request settles.
  if (picker === 'fetching' && !isRefreshingModels) {
    if (catalogError) setPicker('failed')
    else setPicker(modelCatalog ? gatewayModelFields(value) : undefined)
  }
  const pickerBase = typeof picker === 'object' ? picker : undefined
  const fetching = picker === 'fetching' && isRefreshingModels
  const discoveryWarning =
    picker === 'failed' && catalogError && !selectedLocalPreset ? (
      <Alert
        level="warning"
        variant="inline"
        role="alert"
        title={t('Could not fetch the model list.')}
        description={
          <>
            {catalogError} {t('You can still add models manually.')}
          </>
        }
      />
    ) : null
  const configuredIds = pickerBase ? gatewayModelIds(pickerBase) : []
  const refreshDisabled =
    disabled ||
    isRefreshingModels ||
    !onRefreshModels ||
    !value.baseUrl.trim() ||
    Boolean(getCustomProviderBaseUrlError(value.baseUrl.trim(), { allowInsecureHttp: true })) ||
    (keyRequired && !value.key.trim())
  const fetchModels = (
    <Button
      ref={getModelsButton}
      type="button"
      variant="outline"
      size="sm"
      aria-haspopup="dialog"
      aria-expanded={Boolean(pickerBase)}
      aria-busy={fetching}
      disabled={refreshDisabled}
      onClick={() => {
        setPicker('fetching')
        onRefreshModels?.()
      }}
    >
      <span className="button-feedback" key={String(fetching)}>
        {fetching ? (
          <LoaderCircle aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
        ) : (
          <ListFilter aria-hidden="true" />
        )}
        {fetching ? t('Fetching models…') : t('Get models')}
      </span>
    </Button>
  )
  const modelField = (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className={fieldLabelClassName} htmlFor="provider-model">
          {modelLabel}
          <RequiredMark />
        </label>
        <div className="flex items-center gap-2">
          {fetchModels}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => onChange(withGatewayModels(value, ['']))}
          >
            <Plus aria-hidden="true" />
            {t('Add model')}
          </Button>
        </div>
      </div>
      {discoveryWarning}
      <Input
        id="provider-model"
        aria-label={modelLabel}
        aria-required="true"
        aria-invalid={Boolean(errors.model) || undefined}
        aria-describedby={errors.model ? 'provider-model-error' : undefined}
        value={value.model}
        disabled={disabled}
        placeholder={t('e.g. deepseek-v4-flash')}
        onChange={(event) => changeModel(event.target.value)}
      />
      {errors.model ? (
        <p id="provider-model-error" className={fieldErrorClassName} role="alert">
          {t(errors.model)}
        </p>
      ) : null}
    </div>
  )

  const apiFormatHelp = (
    <FieldHelp
      label={t('API format')}
      content={t(
        'Choose the protocol documented by the gateway. The model name does not determine the protocol. A provider is only selectable under an agent framework that supports its format.'
      )}
    />
  )

  const keyField = (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <label className={fieldLabelClassName} htmlFor="provider-key">
            {keyLabel}
            {keyOptional ? (
              <span className="ml-0.5 font-normal text-muted-foreground">{t('(optional)')}</span>
            ) : (
              <RequiredMark />
            )}
          </label>
          <FieldHelp
            label={keyLabel}
            content={
              <>
                <span className="block font-medium">{t(securityCopyKeys.title)}</span>
                <span className="block text-bg-000/80">
                  {fileCredentialNotice ?? t(securityCopyKeys.description)}
                </span>
                {cloudflare ? (
                  <span className="block text-bg-000/80">
                    {cloudflare.mode === 'rest'
                      ? t('Use a token with Workers AI Read permission.')
                      : t(
                          'Use an AI Gateway Run token. Configure stored credentials or Unified Billing in Cloudflare.'
                        )}
                  </span>
                ) : null}
                {loopbackCustomGateway ? (
                  <span className="block text-bg-000/80">
                    {t('Local model servers do not require an API key.')}
                  </span>
                ) : null}
              </>
            }
          />
        </div>
        {apiKeyUrl ? (
          <ExternalTextLink href={apiKeyUrl} className="text-xs">
            {cloudflare ? t('Get an API token') : t('Get an API key')}
          </ExternalTextLink>
        ) : null}
      </div>
      <div className="relative">
        <Input
          id="provider-key"
          aria-label={keyLabel}
          aria-required={keyRequired || undefined}
          aria-invalid={Boolean(needsKey || errors.key) || undefined}
          aria-describedby={needsKey || errors.key ? 'provider-key-error' : undefined}
          type={keyVisible ? 'text' : 'password'}
          value={value.key}
          disabled={disabled}
          placeholder={
            hasStoredKey
              ? t('{{masked}} — leave blank to keep', {
                  masked: maskedKey ?? t('stored key')
                })
              : loopbackCustomGateway
                ? t('Leave blank for a local server')
                : vendor?.supportsAnonymousAccess
                  ? t('Free models work without an API key.')
                  : cloudflare
                    ? undefined
                    : t('Paste API key')
          }
          className="pe-9"
          onChange={(event) => {
            const key = event.target.value
            setRevealedKeyDraft(keyVisible ? { kind: selectedKey, key } : undefined)
            onChange({ key })
          }}
        />
        <button
          type="button"
          aria-label={keyVisible ? t('Hide API key') : t('Show API key')}
          aria-pressed={keyVisible}
          disabled={disabled}
          onClick={() =>
            setRevealedKeyDraft(keyVisible ? undefined : { kind: selectedKey, key: value.key })
          }
          className="absolute inset-y-0 end-0 flex w-9 items-center justify-center rounded-e-lg text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none"
        >
          {keyVisible ? (
            <EyeOff className="size-4" aria-hidden="true" />
          ) : (
            <Eye className="size-4" aria-hidden="true" />
          )}
        </button>
      </div>
      {needsKey ? (
        <p id="provider-key-error" className={fieldErrorClassName} role="alert">
          {t('The stored key could not be decrypted. Enter it again to continue.')}
        </p>
      ) : errors.key ? (
        <p id="provider-key-error" className={fieldErrorClassName} role="alert">
          {t(errors.key)}
        </p>
      ) : null}
    </div>
  )

  const presetModelList = visibleModelIds.length ? (
    <div className="space-y-1.5">
      <span className={fieldLabelClassName}>{t('Supported models')}</span>
      <SupportedModelTags
        models={visibleModelIds.map((id) => ({ id }))}
        selectedModel={configuredModel}
        onSelect={changeModel}
        disabled={disabled}
      />
      {errors.model ? (
        <p className={fieldErrorClassName} role="alert">
          {t(errors.model)}
        </p>
      ) : null}
    </div>
  ) : null

  const manualLocationField =
    manualProvider && manualConnection ? (
      <div className="space-y-1.5">
        <label className={fieldLabelClassName} htmlFor="provider-manual-location">
          {manualLocationLabel}
          <RequiredMark />
        </label>
        {manualProvider.locations ? (
          <Select
            value={manualConnection.location}
            disabled={disabled}
            onValueChange={(location) =>
              onChange({
                manualConnection: { ...manualConnection, location },
                ...(!usesPresetModelPicker && { contextWindow: '' })
              })
            }
          >
            <SelectTrigger id="provider-manual-location" aria-label={manualLocationLabel}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {manualProvider.locations.map((location) => (
                <SelectItem key={location} value={location}>
                  {location}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input
            id="provider-manual-location"
            aria-label={manualLocationLabel}
            aria-required="true"
            aria-invalid={Boolean(errors.location) || undefined}
            aria-describedby={errors.location ? 'provider-manual-location-error' : undefined}
            value={manualConnection.location}
            disabled={disabled}
            onChange={(event) => {
              const next = { ...manualConnection, location: event.target.value }
              if (vendor) next.protocol = inferManualProviderProtocol(vendor.id, next)
              onChange({
                manualConnection: next,
                ...cloudModelRoutePatch(value, { manualConnection: next }),
                ...(!sameProviderCredentialScope(value, { ...value, manualConnection: next }) && {
                  key: ''
                })
              })
            }}
          />
        )}
        {errors.location ? (
          <p id="provider-manual-location-error" className={fieldErrorClassName} role="alert">
            {t(errors.location)}
          </p>
        ) : null}
      </div>
    ) : null

  const manualFormatField =
    manualProvider && manualConnection ? (
      <div className="space-y-1.5">
        <div className="flex items-center gap-1">
          <label className={fieldLabelClassName} htmlFor="provider-manual-format">
            {t('API format')}
          </label>
          {apiFormatHelp}
        </div>
        <Select
          value={manualConnection.protocol}
          disabled={disabled}
          onValueChange={(nextProtocol) => {
            const protocol = manualProvider.protocols.find((option) => option === nextProtocol)
            if (!protocol) return
            const next = { ...manualConnection, protocol }
            if (!usesPresetModelPicker) {
              onChange({
                manualConnection: next,
                ...cloudModelRoutePatch(value, { manualConnection: next })
              })
              return
            }
            if (!vendor) return
            const model = modelAfterManualProtocolChange(
              vendor.id,
              manualConnection,
              next,
              configuredModel
            )
            onChange({
              manualConnection: next,
              ...(model !== configuredModel && { contextWindow: '' }),
              model: model === configuredModel ? value.model : model
            })
          }}
        >
          <SelectTrigger id="provider-manual-format" aria-label={t('API format')}>
            <span>{API_FORMAT_LABELS[manualConnection.protocol]}</span>
          </SelectTrigger>
          <SelectContent>
            {manualProvider.protocols.map((protocol) => (
              <SelectItem key={protocol} value={protocol}>
                {API_FORMAT_LABELS[protocol]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    ) : null

  const cloudModelsEditor = (
    <ProviderModelsEditor
      rows={value.manualModels ?? []}
      onChange={(manualModels) => onChange({ manualModels })}
      disabled={disabled}
      modelError={errors.model ? t(errors.model) : undefined}
      contextError={errors.contextWindow ? t(errors.contextWindow) : undefined}
      modelIdLabel={isFoundry ? t('Deployment name') : undefined}
      modelIdPlaceholder={
        isFoundry
          ? manualConnection?.protocol === 'messages'
            ? 'claude-sonnet-5-5'
            : 'gpt-4.1-mini'
          : undefined
      }
      contextPlaceholder={(model) =>
        publishedManualProviderContextWindow(
          vendor?.id,
          providerFormApiEndpoints(value)[0],
          model.trim()
        )?.toString()
      }
    />
  )

  return (
    <div className="space-y-4">
      {fileCredentialNotice &&
      !isCodeBuddySubscription &&
      !isCodexSubscription &&
      value.type !== 'claude-shared' ? (
        <p role="status" className="text-sm text-muted-foreground">
          {fileCredentialNotice}
        </p>
      ) : null}
      {onChangeProviderKind ? (
        <SelectedProviderCard
          iconKey={selectedKindIconKey}
          label={selectedKindLabel}
          description={selectedKind?.descriptionKey ? t(selectedKind.descriptionKey) : undefined}
          disabled={disabled}
          onChange={onChangeProviderKind}
        />
      ) : (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1">
            <span className={fieldLabelClassName}>{t('Provider type')}</span>
            {selectedKind?.descriptionKey ? (
              <FieldHelp label={t('Provider type')} content={t(selectedKind.descriptionKey)} />
            ) : null}
          </div>
          <Select
            value={selectedKey}
            disabled={disabled || (isCodeBuddySubscription && !codeBuddyProviders)}
            onValueChange={(key) => {
              setAdvancedOpen(false)
              onChange(
                providerKindPatch(key, defaultCustomApiEndpoint, framework?.supportedApiTypes)
              )
            }}
          >
            <SelectTrigger aria-label={t('Provider type')}>
              <span className="flex items-center gap-2">
                <ProviderKindIcon kindKey={selectedKey} />
                <span>{selectedKind ? kindLabel(selectedKind, t) : null}</span>
              </span>
            </SelectTrigger>
            <SelectContent scrollToTopOnOpen>
              {PROVIDER_KIND_GROUPS.map((group) => {
                const kinds = PROVIDER_KINDS.filter(
                  (kind) =>
                    kind.group === group.id &&
                    isProviderKindAvailable(kind, {
                      codeBuddyProviders,
                      showCodexSubscriptions,
                      showClaudeIsolated
                    })
                )

                if (kinds.length === 0) return null

                return (
                  <SelectGroup key={group.id}>
                    <SelectLabel>{t(group.labelKey)}</SelectLabel>
                    {kinds.map((kind) => (
                      <SelectItem
                        key={kind.key}
                        value={kind.key}
                        disabled={codeBuddyProviders?.includes(kind.key)}
                        icon={<ProviderKindIcon kindKey={kind.key} />}
                      >
                        {kindLabel(kind, t)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                )
              })}
            </SelectContent>
          </Select>
        </div>
      )}

      {!isCodeBuddySubscription &&
      !isCodexSubscription &&
      !isClaudeSubscription &&
      !isXaiSubscription ? (
        <div className="space-y-1.5">
          <label className={fieldLabelClassName} htmlFor="provider-name">
            {t('Name')}
          </label>
          <Input
            id="provider-name"
            aria-label={t('Provider name')}
            value={value.name}
            disabled={disabled}
            placeholder={vendor ? vendor.label : t('Optional display name')}
            onChange={(event) => onChange({ name: event.target.value })}
          />
        </div>
      ) : null}

      {isCodeBuddySubscription ? (
        <div className="space-y-1.5">
          <span className={fieldLabelClassName}>{t('Authentication')}</span>
          <Select
            value={value.codeBuddyAuthMode ?? 'isolated'}
            disabled={disabled || !codeBuddyProviders}
            onValueChange={(mode) =>
              onChange({ codeBuddyAuthMode: mode === 'shared' ? 'shared' : 'isolated' })
            }
          >
            <SelectTrigger aria-label={t('Authentication')}>
              <span>
                {value.codeBuddyAuthMode === 'shared'
                  ? t('Use existing CodeBuddy CLI sign-in')
                  : t('Sign in with Open-Science')}
              </span>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="shared">{t('Use existing CodeBuddy CLI sign-in')}</SelectItem>
              <SelectItem value="isolated">{t('Sign in with Open-Science')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      ) : isXaiSubscription ? (
        <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
          <p className="text-sm font-medium text-foreground">{t('One xAI login, every agent')}</p>
          <p className="text-xs text-muted-foreground">
            {t(
              'Save this provider, then sign in from its card with a device code. Open-Science securely refreshes the login and exposes Messages, Chat Completions, and Responses locally.'
            )}
          </p>
          <code className="font-mono text-xs text-muted-foreground">
            {t('Default model: grok-4.7: 500K')}
          </code>
        </div>
      ) : isCodexSubscription ? (
        <>
          <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3">
            <div className="space-y-1.5">
              <span className={fieldLabelClassName}>{t('Codex authentication')}</span>
              <CodexAuthSelect
                value={providerType}
                disabled={disabled}
                onChange={(type) => onChange({ type })}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {value.type === 'codex-shared'
                ? t(
                    "Copies Codex authentication and, when compatible, the active provider's non-secret loopback route into Open-Science app data. Other global config, Skills and sessions are not imported."
                  )
                : t(
                    'Stores a separate Codex login in Open-Science app data without changing your Codex CLI profile.'
                  )}
            </p>
          </div>
          <SettingsDisclosure
            expanded={advancedVisible}
            label={t('Advanced settings')}
            onToggle={() => setAdvancedOpen((open) => !open)}
          >
            <div className="space-y-1.5">
              <div className="flex items-center gap-1">
                <span className={fieldLabelClassName}>{t('Transport')}</span>
                <FieldHelp
                  label={t('Transport')}
                  content={t(
                    'Auto uses WebSocket when available and falls back to HTTPS. Use HTTPS for compatibility or WebSocket for lower latency.'
                  )}
                />
              </div>
              <Select
                value={value.codexTransport}
                disabled={disabled}
                onValueChange={(codexTransport) =>
                  onChange({
                    codexTransport: codexTransport as ProviderFormValue['codexTransport']
                  })
                }
              >
                <SelectTrigger aria-label={t('Transport')} disabled={disabled}>
                  <span>
                    {value.codexTransport === 'auto'
                      ? t('Auto (recommended)')
                      : value.codexTransport === 'https'
                        ? t('HTTPS')
                        : t('WebSocket')}
                  </span>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">{t('Auto (recommended)')}</SelectItem>
                  <SelectItem value="https">{t('HTTPS')}</SelectItem>
                  <SelectItem value="websocket">{t('WebSocket')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </SettingsDisclosure>
        </>
      ) : isClaudeSubscription ? (
        <>
          <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3">
            <div className="space-y-1.5">
              <span className={fieldLabelClassName}>{t('Claude authentication')}</span>
              <Select
                value={value.type}
                disabled={disabled}
                onValueChange={(type) =>
                  onChange({ type: type as 'claude-shared' | 'claude-isolated' })
                }
              >
                <SelectTrigger aria-label={t('Claude authentication')} disabled={disabled}>
                  <span>
                    {value.type === 'claude-shared'
                      ? t('Use existing Claude profile (Recommended)')
                      : t('Sign in separately (isolated)')}
                  </span>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="claude-shared">
                    {t('Use existing Claude profile (Recommended)')}
                  </SelectItem>
                  <SelectItem value="claude-isolated">
                    {t('Sign in separately (isolated)')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            <p className="text-xs text-muted-foreground">
              {value.type === 'claude-shared'
                ? t(
                    'Recommended. Uses your existing Claude login from ~/.claude. Sign in once via browser OAuth and use across all Claude tools.'
                  )
                : t(
                    'Advanced. Signs in through the browser and stores a separate Claude login in Open-Science, completely isolated from your personal Claude profile.'
                  )}
            </p>
            <div className="space-y-1.5 border-t border-border-200 pt-3">
              <p className="text-xs text-muted-foreground">
                {/* Paths and the CLI command sit mid-sentence, so the catalog carries a <code> tag and
                    the translator places it — Chinese word order puts them elsewhere in the clause. */}
                {fileCredentialNotice && value.type !== 'claude-shared' ? (
                  fileCredentialNotice
                ) : (
                  <Trans
                    t={t}
                    i18nKey={
                      value.type === 'claude-shared'
                        ? 'Sign in via browser OAuth. The Settings card will open your browser to sign in with your Claude account. Your credentials are stored in <code>~/.claude</code>.'
                        : 'Run <code>claude setup-token</code> in a terminal and paste the token below. It is stored encrypted under your app-owned Claude config dir; nothing is read from or written to <code>~/.claude</code>.'
                    }
                    components={{ code: <code className="font-mono" /> }}
                  />
                )}
              </p>
            </div>
            {value.type === 'claude-isolated' && (
              <p className="text-xs text-muted-foreground">
                {t(
                  "Paste the token in the Settings card after saving — the wizard's Test & continue flow signs you in."
                )}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <label className={fieldLabelClassName} htmlFor="provider-model">
              {t('Model')} <span className="text-muted-foreground">{t('(optional override)')}</span>
            </label>
            <Input
              id="provider-model"
              aria-label={t('Model')}
              value={value.model}
              disabled={disabled}
              placeholder={t("Leave blank to use Claude's default")}
              onChange={(event) => onChange({ model: event.target.value })}
            />
          </div>
        </>
      ) : isCustom ? (
        <>
          {selectedLocalPreset ? null : (
            <SettingsDisclosure
              expanded={localModelOpen}
              label={t('Local model server')}
              onToggle={() => setLocalModelOpen((open) => !open)}
              contentClassName="mt-2 flex min-w-0 flex-col gap-2 pl-6"
              contentId="provider-local-model-server"
            >
              <div
                className="flex flex-wrap gap-2"
                role="group"
                aria-label={t('Local model server')}
              >
                {LOCAL_MODEL_PRESETS.map((preset) => {
                  const active = value.baseUrl.trim() === preset.baseUrl
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-pressed={active}
                      disabled={disabled}
                      onClick={() => {
                        setLocalModelOpen(true)
                        onChange(localModelPresetPatch(preset, value, defaultCustomApiEndpoint))
                      }}
                      className={cn(
                        'inline-flex min-h-8 items-center rounded-full border px-3 text-xs font-medium transition-colors duration-150 outline-none motion-reduce:transition-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50',
                        active
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-border bg-transparent text-foreground hover:bg-muted/60'
                      )}
                    >
                      {preset.label}
                    </button>
                  )
                })}
              </div>
              <p className="text-xs text-muted-foreground">
                {t(
                  'Quick-fills the base URL and the Chat Completions format. Tap again to clear. Everything stays editable.'
                )}
              </p>
            </SettingsDisclosure>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center gap-1">
              <label className={fieldLabelClassName} htmlFor="provider-base-url">
                {t('Base URL')}
                <RequiredMark />
              </label>
              <FieldHelp
                label={t('Base URL')}
                content={
                  <Trans
                    t={t}
                    i18nKey="The gateway root; a trailing <code>/v1</code> is added automatically. Choose the API format below to match the endpoint."
                    components={{ code: <code /> }}
                  />
                }
              />
            </div>
            <Input
              id="provider-base-url"
              aria-label={t('Base URL')}
              aria-required="true"
              aria-invalid={Boolean(errors.baseUrl) || undefined}
              aria-describedby={errors.baseUrl ? 'provider-base-url-error' : undefined}
              value={value.baseUrl}
              disabled={disabled}
              placeholder={t('https://gateway.example')}
              onChange={(event) => changeCustomBaseUrl(event.target.value)}
            />
            {selectedLocalPreset?.endpointCandidates && (
              <div className="flex flex-wrap gap-2">
                {selectedLocalPreset.endpointCandidates.map((baseUrl) => (
                  <button
                    key={baseUrl}
                    type="button"
                    aria-pressed={value.baseUrl === baseUrl}
                    className="rounded-md border border-border px-2 py-1 font-mono text-xs hover:bg-muted"
                    disabled={disabled}
                    onClick={() => changeCustomBaseUrl(baseUrl)}
                  >
                    {baseUrl}
                  </button>
                ))}
              </div>
            )}
            {errors.baseUrl ? (
              <p id="provider-base-url-error" className={fieldErrorClassName} role="alert">
                {t(errors.baseUrl)}
              </p>
            ) : null}
            {remoteHttpCustomGateway ? (
              <p className="text-xs leading-relaxed text-amber-700 dark:text-amber-300">
                {t(
                  'Remote HTTP model endpoints are shared with Agent & Notebook network after you save this model. API keys and model traffic are not encrypted in transit.'
                )}
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center gap-1">
              <span className={fieldLabelClassName}>{t('API format')}</span>
              {apiFormatHelp}
            </div>
            <Select
              value={value.apiEndpoint}
              disabled={disabled}
              onValueChange={(apiEndpoint) =>
                onChange({
                  apiEndpoint: apiEndpoint as ProviderFormValue['apiEndpoint'],
                  originalEndpoints: undefined
                })
              }
            >
              <SelectTrigger aria-label={t('API format')} disabled={disabled}>
                <span>{API_FORMAT_LABELS[value.apiEndpoint]}</span>
              </SelectTrigger>
              <SelectContent>
                {selectableApiFormats().map((apiEndpoint) => (
                  <SelectItem key={apiEndpoint} value={apiEndpoint}>
                    {API_FORMAT_LABELS[apiEndpoint]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {!selectedLocalPreset && frameworkCanDriveDraft === false && framework ? (
            <p
              role="status"
              className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs leading-5 text-foreground"
            >
              {t(
                'Not usable with {{framework}}: it needs {{routes}}, but this gateway speaks {{providerRoutes}}. You can still save it — switch the agent framework to use this model.',
                {
                  framework: framework.displayName,
                  routes: (framework.supportedApiTypes ?? [])
                    .map((endpoint) => ENDPOINT_PATHS[endpoint])
                    .join(' / '),
                  providerRoutes: providerFormApiEndpoints(value)
                    .map((endpoint) => ENDPOINT_PATHS[endpoint])
                    .join(' / ')
                }
              )}
            </p>
          ) : null}

          {keyField}

          {selectedLocalPreset || gatewayRows ? (
            <ProviderModelsEditor
              rows={gatewayRows ?? []}
              listNotice={discoveryWarning}
              onChange={(localModels) => onChange({ localModels })}
              syncedCatalog={selectedLocalPreset ? modelCatalog?.models : undefined}
              allowSyncedDefaults={Boolean(selectedLocalPreset)}
              showCapabilities
              disabled={disabled}
              modelError={errors.model ? t(errors.model) : undefined}
              contextError={errors.contextWindow ? t(errors.contextWindow) : undefined}
              maxOutputError={errors.maxOutputTokens ? t(errors.maxOutputTokens) : undefined}
              refreshButton={
                selectedLocalPreset ? (
                  <RefreshModelListButton
                    onClick={onRefreshModels}
                    refreshing={isRefreshingModels}
                    disabled={refreshDisabled}
                  />
                ) : (
                  fetchModels
                )
              }
            />
          ) : (
            modelField
          )}
          {selectedLocalPreset && catalogNeedsSave && !errors.model ? (
            <p className="text-xs text-muted-foreground">
              {t('Save to apply the refreshed model list.')}
            </p>
          ) : null}
          {pickerBase && !selectedLocalPreset && (
            <GatewayModelCandidates
              gatewayName={value.name}
              baseUrl={value.baseUrl}
              ids={modelCatalog?.models.map(({ id }) => id) ?? []}
              configured={configuredIds}
              additions={gatewayModelIds(value).slice(configuredIds.length)}
              onChange={(ids) => onChange(withGatewayModels(pickerBase, ids, gatewayRows))}
              onRefresh={onRefreshModels}
              refreshing={isRefreshingModels}
              disabled={refreshDisabled}
              error={catalogError}
              triggerRef={getModelsButton}
              onClose={() => setPicker(undefined)}
            />
          )}
          {selectedLocalPreset && catalogError && (
            <Alert
              level="warning"
              variant="inline"
              role="alert"
              title={t('Model refresh failed. The previous list is kept.')}
              description={catalogError}
            />
          )}

          {!selectedLocalPreset && (
            <SettingsDisclosure {...advancedSettingsProps}>
              {!gatewayRows && (
                <>
                  <TokenLimitField
                    id="provider-context-window"
                    label={t('Context window')}
                    help={t('Total tokens shared by the request and response.')}
                    value={value.contextWindow}
                    presets={CUSTOM_PROVIDER_CONTEXT_WINDOW_PRESETS}
                    disabled={disabled}
                    error={errors.contextWindow}
                    onValueChange={(contextWindow) => onChange({ contextWindow })}
                    t={t}
                  />

                  <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
                    <div className="flex items-start justify-between gap-3">
                      <label className="space-y-0.5" htmlFor="provider-image-input">
                        <span className="block text-xs font-medium">{t('Image input')}</span>
                        <span className="block text-xs text-muted-foreground">
                          {t('The gateway and model accept image content.')}
                        </span>
                      </label>
                      <Switch
                        id="provider-image-input"
                        aria-label={t('Supports image input')}
                        checked={value.supportsImageInput}
                        disabled={disabled}
                        onCheckedChange={(supportsImageInput) => onChange({ supportsImageInput })}
                      />
                    </div>

                    <div className="flex items-start justify-between gap-3">
                      <label className="space-y-0.5" htmlFor="provider-thinking-mode">
                        <span className="block text-xs font-medium">{t('Thinking mode')}</span>
                        <span className="block text-xs text-muted-foreground">
                          {t('The gateway and model accept thinking or effort controls.')}
                        </span>
                      </label>
                      <Switch
                        id="provider-thinking-mode"
                        aria-label={t('Supports thinking mode')}
                        checked={value.reasoningEffortPreset !== 'unsupported'}
                        disabled={disabled}
                        onCheckedChange={(supported) =>
                          onChange({
                            reasoningEffortPreset: supported ? 'standard-5' : 'unsupported'
                          })
                        }
                      />
                    </div>
                  </div>
                </>
              )}
              {(
                gatewayRows
                  ? value.apiEndpoint === 'chat-completions'
                  : value.reasoningEffortPreset !== 'unsupported'
              ) ? (
                <div className="space-y-3 border-t border-border-200 pt-3">
                  <div
                    className={cn(
                      'grid gap-3',
                      value.apiEndpoint === 'chat-completions' && 'sm:grid-cols-2'
                    )}
                  >
                    {!gatewayRows && (
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1">
                          <span className={fieldLabelClassName}>
                            {t('Supported effort levels')}
                          </span>
                          <FieldHelp
                            label={t('Supported effort levels')}
                            content={
                              <>
                                <span className="block">
                                  {t(
                                    'Open-Science maps five relative strengths onto the exact levels accepted by this model.'
                                  )}
                                </span>
                                <span className="mt-1 block">
                                  {t(
                                    'Examples reflect common native model APIs. A gateway may use different mappings.'
                                  )}
                                </span>
                                {value.apiEndpoint === 'messages' ? (
                                  <span className="mt-1 block">
                                    {t(
                                      "Messages API uses the framework's Anthropic-compatible thinking request automatically."
                                    )}
                                  </span>
                                ) : value.apiEndpoint === 'responses' ? (
                                  <span className="mt-1 block">
                                    {t(
                                      'Responses API uses its native reasoning request automatically.'
                                    )}
                                  </span>
                                ) : null}
                              </>
                            }
                          />
                        </div>
                        <Select
                          value={value.reasoningEffortPreset}
                          disabled={disabled}
                          onValueChange={(reasoningEffortPreset) =>
                            onChange({
                              reasoningEffortPreset:
                                reasoningEffortPreset as ReasoningEffortPresetId
                            })
                          }
                        >
                          <SelectTrigger
                            aria-label={t('Reasoning effort levels')}
                            disabled={disabled}
                          >
                            <span>
                              {
                                CUSTOM_REASONING_EFFORT_PRESETS.find(
                                  (preset) => preset.id === value.reasoningEffortPreset
                                )?.label
                              }
                            </span>
                          </SelectTrigger>
                          <SelectContent>
                            {CUSTOM_REASONING_EFFORT_PRESETS.map((preset) => (
                              <SelectItem key={preset.id} value={preset.id}>
                                {preset.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                    {value.apiEndpoint === 'chat-completions' ? (
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1">
                          <span className={fieldLabelClassName}>
                            {t('Reasoning request format')}
                          </span>
                          <FieldHelp
                            label={t('Reasoning request format')}
                            content={t(
                              'The JSON fields sent to a Chat Completions gateway. Follow the gateway documentation; OpenAI-compatible services commonly use {{parameter}}.',
                              { parameter: 'reasoning_effort' }
                            )}
                          />
                        </div>
                        <Select
                          value={value.reasoningEffortTransport}
                          disabled={disabled}
                          onValueChange={(reasoningEffortTransport) =>
                            onChange({
                              reasoningEffortTransport:
                                reasoningEffortTransport as CustomReasoningEffortTransport
                            })
                          }
                        >
                          <SelectTrigger
                            aria-label={t('Reasoning effort request format')}
                            disabled={disabled}
                          >
                            <span>
                              {
                                CUSTOM_REASONING_EFFORT_TRANSPORTS.find(
                                  (transport) => transport.id === value.reasoningEffortTransport
                                )?.label
                              }
                            </span>
                          </SelectTrigger>
                          <SelectContent>
                            {CUSTOM_REASONING_EFFORT_TRANSPORTS.map((transport) => (
                              <SelectItem key={transport.id} value={transport.id}>
                                {transport.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <div className="grid gap-4 border-t border-border-200 pt-3 sm:grid-cols-2">
                <TokenLimitField
                  id="provider-max-input-tokens"
                  label={t('Maximum input tokens')}
                  help={t('Optional provider-reported input cap.')}
                  value={value.maxInputTokens}
                  presets={CUSTOM_PROVIDER_MAX_INPUT_TOKEN_PRESETS}
                  disabled={disabled}
                  error={errors.maxInputTokens}
                  onValueChange={(maxInputTokens) => onChange({ maxInputTokens })}
                  t={t}
                />
                {!gatewayRows && (
                  <TokenLimitField
                    id="provider-max-output-tokens"
                    label={t('Maximum output tokens')}
                    help={t('Optional provider-reported output cap.')}
                    value={value.maxOutputTokens}
                    presets={CUSTOM_PROVIDER_MAX_OUTPUT_TOKEN_PRESETS}
                    disabled={disabled}
                    error={errors.maxOutputTokens}
                    onValueChange={(maxOutputTokens) => onChange({ maxOutputTokens })}
                    t={t}
                  />
                )}
              </div>
            </SettingsDisclosure>
          )}
        </>
      ) : cloudflare ? (
        <>
          <div className="space-y-1.5">
            <label className={fieldLabelClassName} htmlFor="provider-cloudflare-mode">
              {t('Connection mode')}
            </label>
            <Select
              value={cloudflare.mode}
              onValueChange={(mode) => {
                if (mode === 'rest' || mode === 'anthropic')
                  onChange(cloudflareModePatch(value, mode))
              }}
              disabled={disabled}
            >
              <SelectTrigger id="provider-cloudflare-mode" aria-label={t('Connection mode')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="rest">{t('Cloudflare REST API')}</SelectItem>
                <SelectItem value="anthropic">{t('Anthropic Messages')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {(['accountId', 'gatewayId'] as const).map((field) => {
              const inputId = `provider-cloudflare-${field}`
              const error = errors[field]
              return (
                <div key={field} className="space-y-1.5">
                  <label className={fieldLabelClassName} htmlFor={inputId}>
                    {field === 'accountId' ? t('Account ID') : t('Gateway ID')}
                    <RequiredMark />
                  </label>
                  <Input
                    id={inputId}
                    value={cloudflare[field]}
                    disabled={disabled}
                    aria-required="true"
                    aria-invalid={Boolean(error) || undefined}
                    aria-describedby={error ? `${inputId}-error` : undefined}
                    onChange={(event) => {
                      const next = { ...cloudflare, [field]: event.target.value }
                      onChange({
                        cloudflare: next,
                        ...(!sameProviderCredentialScope(value, { ...value, cloudflare: next }) && {
                          key: '',
                          contextWindow: ''
                        })
                      })
                    }}
                  />
                  {error ? (
                    <p id={`${inputId}-error`} className={fieldErrorClassName} role="alert">
                      {t(error)}
                    </p>
                  ) : null}
                </div>
              )
            })}
          </div>
          {keyField}
          {cloudModelsEditor}
        </>
      ) : usesPresetModelPicker ? (
        <>
          {manualFormatField}
          {manualLocationField}
          {keyField}
          {presetModelList}
        </>
      ) : manualProvider && manualConnection ? (
        <>
          {manualLocationField}
          {manualFormatField}
          {keyField}
          {cloudModelsEditor}
        </>
      ) : isOfficial ? (
        <>
          {vendor?.regions ? (
            <div className="space-y-1.5">
              <span className={fieldLabelClassName}>{t('Endpoint')}</span>
              <Select
                value={value.region ?? vendor.regions[0]?.id}
                disabled={disabled}
                onValueChange={(region) => onChange({ region })}
              >
                <SelectTrigger aria-label={t('Endpoint')}>
                  <span>
                    {vendor.regions.find((region) => region.id === value.region)?.label ??
                      vendor.regions[0]?.label}
                  </span>
                </SelectTrigger>
                <SelectContent>
                  {vendor.regions.map((region) => (
                    <SelectItem key={region.id} value={region.id}>
                      {region.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}

          {keyField}

          {value.vendorId === 'deepseek' ? (
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
              <p>
                {t(
                  'DeepSeek routes deepseek-v4-flash and deepseek-v4-flash-vision-exp to DeepSeek V4.1 Flash (deepseek-flash), with Flash pricing.'
                )}
              </p>
              <p>
                {t(
                  'Open-Science keeps legacy model names after refresh so existing sessions can continue using their original model IDs.'
                )}
              </p>
              <ExternalTextLink href="https://api-docs.deepseek.com/quick_start/pricing/">
                {t('DeepSeek API model and routing details')}
              </ExternalTextLink>
            </div>
          ) : null}

          {(() => {
            const catalog = value.vendorId
              ? resolveVendorModelCatalog(value.vendorId, value.region)
              : undefined
            const models = resolveOfficialModelCatalog({
              vendorId: value.vendorId,
              region: value.region,
              modelCatalog,
              hasKey: Boolean(value.key.trim() || (catalogHasStoredKey && !needsKey)),
              fetchedModels: supportedModels
            }).filter(isCatalogModelAvailable)
            const catalogAuth = catalog?.options.auth
            const missingKey =
              catalogAuth &&
              catalogAuth !== 'none' &&
              catalogAuth.required !== false &&
              !value.key.trim() &&
              (!catalogHasStoredKey || needsKey)
            const missingParameter = catalog?.options.inputs?.some(
              (input) => input.required && !value.catalogParameters?.[input.id]?.trim()
            )
            const disabledReason = !catalog
              ? modelCatalogErrorMessage('unsupported', t)
              : missingKey
                ? modelCatalogErrorMessage('missing-key', t)
                : missingParameter
                  ? modelCatalogErrorMessage('missing-parameter', t)
                  : undefined

            return (
              <div className="space-y-1.5">
                {catalog?.options.inputs?.map((input) => (
                  <div key={input.id} className="space-y-1.5">
                    <label className={fieldLabelClassName} htmlFor={`catalog-${input.id}`}>
                      {t('Workspace ID')}
                    </label>
                    <Input
                      id={`catalog-${input.id}`}
                      value={value.catalogParameters?.[input.id] ?? ''}
                      disabled={disabled || isRefreshingModels}
                      onChange={(event) =>
                        onChange({
                          catalogParameters: {
                            ...value.catalogParameters,
                            [input.id]: event.target.value
                          }
                        })
                      }
                    />
                  </div>
                ))}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <span className={fieldLabelClassName}>{t('Supported models')}</span>
                    <FieldHelp
                      label={t('Supported models')}
                      content={
                        catalog
                          ? t(
                              'Bundled with the app. Refresh from the vendor to pull the latest. Choose one from the Active model selector after adding.'
                            )
                          : modelCatalogErrorMessage('unsupported', t)
                      }
                    />
                  </div>
                  {catalog ? (
                    <RefreshModelListButton
                      onClick={onRefreshModels}
                      refreshing={isRefreshingModels}
                      disabled={disabled || Boolean(disabledReason)}
                    />
                  ) : null}
                </div>
                {disabledReason ? (
                  <p className="text-xs text-muted-foreground">{disabledReason}</p>
                ) : null}
                {modelCatalog ? (
                  <p className="text-xs text-muted-foreground">
                    {t('Last updated: {{time}}', {
                      time: new Date(modelCatalog.fetchedAt).toLocaleString()
                    })}
                  </p>
                ) : null}
                {catalogError || modelCatalogStatus?.ok === false ? (
                  <Alert
                    level="warning"
                    variant="inline"
                    role="alert"
                    title={t('Model refresh failed. The previous list is kept.')}
                    description={
                      catalogError ?? modelCatalogErrorMessage(modelCatalogStatus?.code, t)
                    }
                  />
                ) : null}
                {modelCatalog && catalogNeedsSave && !catalogError ? (
                  <p className="text-xs text-muted-foreground">
                    {t('Save to apply the refreshed model list.')}
                  </p>
                ) : null}
                <SupportedModelTags models={models} />
              </div>
            )
          })()}
        </>
      ) : (
        <div className="space-y-1.5">
          <label className={fieldLabelClassName} htmlFor="provider-model">
            {t('Model')} <span className="text-muted-foreground">{t('(optional override)')}</span>
          </label>
          <Input
            id="provider-model"
            aria-label={t('Model')}
            value={value.model}
            disabled={disabled}
            placeholder={t("Leave blank to use Claude's default")}
            onChange={(event) => onChange({ model: event.target.value })}
          />
        </div>
      )}
    </div>
  )
}

export { CodexAuthSelect, ProviderForm }
export type { CodexAuthMode }
