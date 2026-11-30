import type { CatalogModel, CatalogRequestOptions } from '../protocols/catalog'
import { resolveChatCompletionsBaseUrl } from '../protocols/endpoints'
import type { ReasoningCapability } from '../protocols/types'
import { magpieCatalog } from './catalog-configurations'

const presets = [
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://localhost:11434' },
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://localhost:1234' },
  {
    id: 'llamacpp',
    label: 'llama.cpp',
    baseUrl: 'http://localhost:8080',
    endpointCandidates: ['http://127.0.0.1:9931', 'http://127.0.0.1:8080']
  },
  { id: 'vllm', label: 'vLLM', baseUrl: 'http://localhost:8000' },
  {
    id: 'magpie',
    label: 'Magpie',
    baseUrl: 'http://127.0.0.1:3425/v1',
    modelsList: magpieCatalog
  }
] as const

export type LocalProviderPresetId = (typeof presets)[number]['id']
export type LocalModelPreset = Readonly<{
  id: LocalProviderPresetId
  label: string
  baseUrl: string
  endpointCandidates?: readonly string[]
  modelsList?: CatalogRequestOptions
}>

export const LOCAL_MODEL_PRESETS: readonly LocalModelPreset[] = presets

export const isLocalProviderPresetId = (value: unknown): value is LocalProviderPresetId =>
  LOCAL_MODEL_PRESETS.some(({ id }) => id === value)

export const resolveLocalModelCatalogOptions = (
  presetId: string | null | undefined
): CatalogRequestOptions | undefined =>
  LOCAL_MODEL_PRESETS.find(({ id }) => id === presetId)?.modelsList

export type LocalProviderConnection = {
  localPresetId?: LocalProviderPresetId | null
  baseUrl?: string
}

export type LocalModelOverride<TReasoningPreset extends string = string> = Readonly<{
  id: string
  displayName?: string
  contextWindow?: number
  maxOutputTokens?: number
  reasoningEffortPreset?: TReasoningPreset
  reasoningEffortExplicitOff?: true
  supportsImageInput?: boolean
}>

/** Migrate legacy implicit Off overrides and mark explicit user Off choices to preserve them. */
export function normalizeLocalModelReasoningOverrides<TReasoningPreset extends string>(
  presetId: LocalProviderPresetId,
  models: readonly LocalModelOverride<TReasoningPreset>[],
  preserveOff: boolean
): readonly LocalModelOverride<TReasoningPreset>[] {
  if (!resolveLocalModelCatalogOptions(presetId)) return models
  return models.map((model) => {
    if (model.reasoningEffortPreset !== 'unsupported' || model.reasoningEffortExplicitOff)
      return model
    if (preserveOff) return { ...model, reasoningEffortExplicitOff: true }
    const normalized = { ...model }
    delete normalized.reasoningEffortPreset
    return normalized
  })
}

export type ResolvedLocalModelCapabilities<TReasoningPreset extends string = string> = Readonly<{
  displayName?: string
  contextWindow?: number
  maxInputTokens?: number
  maxOutputTokens?: number
  reasoningEffortPreset?: TReasoningPreset
  reasoningEffort?: ReasoningCapability
  supportsImageInput?: boolean
}>

/** Whether a local model row carries any explicit user override above synced defaults. */
export function hasLocalModelOverrides<TReasoningPreset extends string = string>(
  model: LocalModelOverride<TReasoningPreset>
): boolean {
  return Boolean(
    model.displayName?.trim() ||
      model.contextWindow !== undefined ||
      model.maxOutputTokens !== undefined ||
      model.reasoningEffortPreset !== undefined ||
      model.supportsImageInput !== undefined
  )
}

/** Resolve effective local model capabilities with explicit user overrides taking precedence. */
export function resolveLocalModelCapabilities<TReasoningPreset extends string = string>(
  override: LocalModelOverride<TReasoningPreset> | undefined,
  synced: CatalogModel | undefined
): ResolvedLocalModelCapabilities<TReasoningPreset> {
  const displayName = override?.displayName?.trim() || synced?.name
  const contextWindow = override?.contextWindow ?? synced?.contextWindow
  const maxInputTokens = synced?.maxInputTokens
  const maxOutputTokens = override?.maxOutputTokens ?? synced?.maxOutputTokens
  const reasoningEffortPreset = override?.reasoningEffortPreset
  const reasoningEffort =
    reasoningEffortPreset === undefined ? synced?.reasoningEffort : undefined
  const supportsImageInput = override?.supportsImageInput ?? synced?.supportsImageInput
  return {
    ...(displayName !== undefined ? { displayName } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(reasoningEffortPreset !== undefined ? { reasoningEffortPreset } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(supportsImageInput !== undefined ? { supportsImageInput } : {})
  }
}

/** Choose a fallback from still-selectable synced models, preferring the provider default. */
export function selectSyncedLocalModel(
  defaultModel: string | undefined,
  availableIds: readonly string[],
  syncedIds?: readonly string[]
): string | undefined {
  return defaultModel && availableIds.includes(defaultModel) && syncedIds?.includes(defaultModel)
    ? defaultModel
    : syncedIds?.find((id) => availableIds.includes(id))
}

/** Merge refreshed local catalog entries while keeping manual rows and user overrides intact. */
export function mergeLocalCatalogModels<
  TModel extends { id: string },
  TReasoningPreset extends string = string
>(
  existingModels: readonly TModel[],
  nextCatalog: readonly CatalogModel[],
  options: Readonly<{
    previousCatalog?: readonly CatalogModel[]
    createModel: (entry: CatalogModel) => TModel
    hasOverrides?: (model: TModel) => boolean
    limit?: number
  }>
): TModel[] {
  const limit = options.limit ?? 2_000
  const hasOverrides =
    options.hasOverrides ??
    ((model: TModel) =>
      hasLocalModelOverrides(model as unknown as LocalModelOverride<TReasoningPreset>))
  const nextIds = new Set(nextCatalog.map(({ id }) => id.trim()).filter(Boolean))
  const previousSyncedIds = new Set(
    (options.previousCatalog ?? []).map(({ id }) => id.trim()).filter(Boolean)
  )
  const kept: TModel[] = []
  const seen = new Set<string>()
  for (const model of existingModels) {
    const id = model.id.trim()
    if (!id) {
      if (hasOverrides(model)) kept.push(model)
      continue
    }
    if (seen.has(id)) continue
    if (!nextIds.has(id) && previousSyncedIds.has(id) && !hasOverrides(model)) continue
    seen.add(id)
    kept.push(model)
  }
  for (const entry of nextCatalog) {
    const id = entry.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    kept.push(options.createModel(entry))
  }
  return kept.slice(0, limit)
}

/** Reuse a saved local preset credential only for the same server origin. */
export function sameLocalProviderCredentialScope(
  left: LocalProviderConnection,
  right: LocalProviderConnection
): boolean {
  if (!left.localPresetId && !right.localPresetId) return true
  const origin = URL.parse(left.baseUrl ?? '')?.origin
  return origin !== undefined && origin === URL.parse(right.baseUrl ?? '')?.origin
}

/** Resolve model discovery on the same server, even when the input names an inference endpoint. */
export function resolveLocalModelDiscoveryUrl(baseUrl: string): string | undefined {
  const endpoint = URL.parse(baseUrl.trim())
  if (!endpoint) return undefined
  endpoint.pathname = endpoint.pathname.replace(/(\/v1)\/(messages|responses)\/*$/i, '$1')
  const modelsBase = resolveChatCompletionsBaseUrl({ baseUrl: endpoint.href })
  return modelsBase && `${modelsBase}/models`
}
