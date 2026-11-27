import { ChevronDown, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CatalogModel, ModelReasoningEffort } from '@aipoch/providers'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { fieldErrorClassName } from '@/components/ui/notice-chrome'
import { cn } from '@/lib/utils'
import { PROVIDER_MODEL_LIMIT } from '../../../../shared/configured-provider-model'
import { DEFAULT_CUSTOM_MODEL_CONTEXT_WINDOW } from '../../../../shared/provider-model-policy'
import {
  CUSTOM_REASONING_EFFORT_PRESETS,
  isReasoningEffortPresetSetting
} from '../../../../shared/reasoning-effort'
import {
  hasProviderModelFormRowOverrides,
  providerModelFormRow,
  type ProviderModelFormRow
} from './provider-model-form'

type ProviderModelsEditorProps = {
  rows: readonly ProviderModelFormRow[]
  onChange: (rows: ProviderModelFormRow[]) => void
  syncedCatalog?: readonly CatalogModel[]
  showCapabilities?: boolean
  refreshButton?: React.ReactNode
  modelIdLabel?: string
  modelIdPlaceholder?: string
  contextPlaceholder?: (modelId: string) => string | undefined
  disabled?: boolean
  modelError?: string
  contextError?: string
  maxOutputError?: string
}

const SYNCED_REASONING_VALUE = '__synced__'

const formatEffortLabel = (value: ModelReasoningEffort): string =>
  value === 'xhigh' ? 'XHigh' : value.charAt(0).toUpperCase() + value.slice(1)

const rowGrid =
  'items-start gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(6rem,.65fr)_minmax(0,1fr)_auto]'

export function ProviderModelsEditor({
  rows,
  onChange,
  syncedCatalog,
  showCapabilities = false,
  refreshButton,
  modelIdLabel,
  modelIdPlaceholder,
  contextPlaceholder,
  disabled,
  modelError,
  contextError,
  maxOutputError
}: ProviderModelsEditorProps): React.JSX.Element {
  const { t } = useTranslation()
  const [expandedRowIds, setExpandedRowIds] = useState<Readonly<Record<string, boolean>>>({})
  const displayName = t('Display name')
  const modelId = modelIdLabel ?? t('Model ID')
  const contextWindow = t('Context window')
  const reasoningLevels = t('Reasoning effort levels')
  const syncedById = new Map(syncedCatalog?.map((entry) => [entry.id, entry]) ?? [])
  const update = (rowId: string, patch: Partial<ProviderModelFormRow>): void => {
    onChange(rows.map((row) => (row.rowId === rowId ? { ...row, ...patch } : row)))
  }
  const toggleExpanded = (rowId: string): void => {
    setExpandedRowIds((current) => ({ ...current, [rowId]: !current[rowId] }))
  }

  return (
    <section className="space-y-2" aria-labelledby="provider-models-label">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="provider-models-label" className="text-xs font-medium text-muted-foreground">
          {t('Models')}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          {refreshButton}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || rows.length >= PROVIDER_MODEL_LIMIT}
            onClick={() => onChange([...rows, providerModelFormRow()])}
          >
            <Plus aria-hidden="true" />
            {t('Add model')}
          </Button>
        </div>
      </div>
      {rows.length > 0 && (
        <div
          className={`${rowGrid} hidden text-xs text-muted-foreground md:grid`}
          aria-hidden="true"
        >
          <span>{displayName}</span>
          <span>{modelId}</span>
          <span>{contextWindow}</span>
          <span>{reasoningLevels}</span>
          <span className={showCapabilities ? 'w-16' : 'w-8'} />
        </div>
      )}
      {rows.map((row) => {
        const synced = syncedById.get(row.id.trim())
        const hasOverrides = hasProviderModelFormRowOverrides(row)
        const hasSyncedReasoning = showCapabilities && synced?.reasoningEffort !== undefined
        const reasoningSelectValue =
          row.reasoningEffortPreset ?? (hasSyncedReasoning ? SYNCED_REASONING_VALUE : 'unsupported')
        const syncedReasoningLabel = synced?.reasoningEffort?.supported
          ? t('Synced ({{levels}})', {
              levels: synced.reasoningEffort.values.map(formatEffortLabel).join(' / ')
            })
          : t('Synced (Off)')
        const isExpanded = showCapabilities && Boolean(expandedRowIds[row.rowId])
        const imageEnabled = row.supportsImageInput ?? synced?.supportsImageInput ?? false
        const videoEnabled = row.supportsVideoInput ?? synced?.supportsVideoInput ?? false
        const audioEnabled = row.supportsAudioInput ?? synced?.supportsAudioInput ?? false

        return (
          <div
            key={row.rowId}
            className="space-y-2 rounded-md border border-border p-2 md:border-0 md:p-0"
          >
            <div className={`${rowGrid} grid`}>
              <Input
                aria-label={displayName}
                placeholder={synced?.name ?? displayName}
                value={row.displayName ?? synced?.name ?? row.id}
                maxLength={128}
                disabled={disabled}
                onChange={(event) => update(row.rowId, { displayName: event.target.value })}
                onBlur={(event) => {
                  if (!event.target.value.trim() && row.displayName !== undefined)
                    update(row.rowId, { displayName: undefined })
                }}
              />
              <Input
                aria-label={modelId}
                aria-required="true"
                placeholder={modelIdPlaceholder ?? modelId}
                value={row.id}
                maxLength={512}
                disabled={disabled}
                onChange={(event) => update(row.rowId, { id: event.target.value })}
              />
              <Input
                aria-label={contextWindow}
                placeholder={
                  contextPlaceholder
                    ? (contextPlaceholder(row.id) ?? t('Use provider default'))
                    : synced?.contextWindow
                      ? String(synced.contextWindow)
                      : String(DEFAULT_CUSTOM_MODEL_CONTEXT_WINDOW)
                }
                inputMode="numeric"
                value={row.contextWindow}
                disabled={disabled}
                onChange={(event) => update(row.rowId, { contextWindow: event.target.value })}
              />
              <Select
                value={reasoningSelectValue}
                disabled={disabled}
                onValueChange={(nextValue) => {
                  if (nextValue === SYNCED_REASONING_VALUE) {
                    update(row.rowId, { reasoningEffortPreset: undefined })
                  } else if (isReasoningEffortPresetSetting(nextValue)) {
                    update(row.rowId, { reasoningEffortPreset: nextValue })
                  }
                }}
              >
                <SelectTrigger aria-label={reasoningLevels}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {hasSyncedReasoning ? (
                    <SelectItem value={SYNCED_REASONING_VALUE}>{syncedReasoningLabel}</SelectItem>
                  ) : null}
                  <SelectItem value="unsupported">{t('Off')}</SelectItem>
                  {CUSTOM_REASONING_EFFORT_PRESETS.map(({ id, label }) => (
                    <SelectItem key={id} value={id}>
                      {label.split(' — ')[0]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="flex items-center justify-end gap-0.5">
                {showCapabilities ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t('Model capabilities')}
                    aria-expanded={isExpanded}
                    disabled={disabled}
                    onClick={() => toggleExpanded(row.rowId)}
                  >
                    <ChevronDown
                      aria-hidden="true"
                      className={cn(
                        'size-4 transition-transform duration-150 motion-reduce:transition-none',
                        !isExpanded && '-rotate-90'
                      )}
                    />
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={t('Remove model')}
                  disabled={disabled}
                  onClick={() => onChange(rows.filter(({ rowId }) => rowId !== row.rowId))}
                >
                  <Trash2 aria-hidden="true" />
                </Button>
              </div>
            </div>
            {isExpanded ? (
              <div className="space-y-3 rounded-md border border-border/70 bg-muted/25 p-3">
                {synced ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      {hasOverrides ? t('Manually overridden') : t('Synced from provider')}
                    </span>
                    {hasOverrides ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-xs"
                        disabled={disabled}
                        onClick={() =>
                          update(row.rowId, {
                            displayName: undefined,
                            contextWindow: '',
                            maxOutputTokens: '',
                            reasoningEffortPreset: undefined,
                            supportsImageInput: undefined,
                            supportsVideoInput: undefined,
                            supportsAudioInput: undefined
                          })
                        }
                      >
                        <RotateCcw aria-hidden="true" className="size-3" />
                        {t('Reset to synced')}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                <div className="grid gap-3 sm:grid-cols-[minmax(0,12rem)_1fr] sm:items-end">
                  <div className="space-y-1">
                    <label
                      htmlFor={`model-max-output-${row.rowId}`}
                      className="text-xs font-medium text-muted-foreground"
                    >
                      {t('Maximum output tokens')}
                    </label>
                    <Input
                      id={`model-max-output-${row.rowId}`}
                      aria-label={t('Maximum output tokens')}
                      placeholder={
                        synced?.maxOutputTokens
                          ? String(synced.maxOutputTokens)
                          : t('Use provider default')
                      }
                      inputMode="numeric"
                      value={row.maxOutputTokens}
                      disabled={disabled}
                      onChange={(event) =>
                        update(row.rowId, { maxOutputTokens: event.target.value })
                      }
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-4 pb-1">
                    <label
                      htmlFor={`model-image-${row.rowId}`}
                      className="flex items-center gap-2 text-xs text-foreground"
                    >
                      <Switch
                        id={`model-image-${row.rowId}`}
                        aria-label={t('Image input')}
                        checked={imageEnabled}
                        disabled={disabled}
                        onCheckedChange={(checked) =>
                          update(row.rowId, { supportsImageInput: checked })
                        }
                      />
                      <span>{t('Image input')}</span>
                    </label>
                    <label
                      htmlFor={`model-video-${row.rowId}`}
                      className="flex items-center gap-2 text-xs text-foreground"
                    >
                      <Switch
                        id={`model-video-${row.rowId}`}
                        aria-label={t('Video input')}
                        checked={videoEnabled}
                        disabled={disabled}
                        onCheckedChange={(checked) =>
                          update(row.rowId, { supportsVideoInput: checked })
                        }
                      />
                      <span>{t('Video input')}</span>
                    </label>
                    <label
                      htmlFor={`model-audio-${row.rowId}`}
                      className="flex items-center gap-2 text-xs text-foreground"
                    >
                      <Switch
                        id={`model-audio-${row.rowId}`}
                        aria-label={t('Audio input')}
                        checked={audioEnabled}
                        disabled={disabled}
                        onCheckedChange={(checked) =>
                          update(row.rowId, { supportsAudioInput: checked })
                        }
                      />
                      <span>{t('Audio input')}</span>
                    </label>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        )
      })}
      {[modelError, contextError, maxOutputError].filter(Boolean).map((error) => (
        <p key={error} className={fieldErrorClassName} role="alert">
          {error}
        </p>
      ))}
    </section>
  )
}
