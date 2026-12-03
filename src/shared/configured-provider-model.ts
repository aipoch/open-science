import {
  isReasoningEffortPresetSetting,
  type ReasoningEffortPresetSetting
} from './reasoning-effort'

export type ProviderModel = Readonly<{
  id: string
  displayName?: string
  contextWindow?: number
  maxOutputTokens?: number
  reasoningEffortPreset?: ReasoningEffortPresetSetting
  reasoningEffortExplicitOff?: true
  supportsImageInput?: boolean
}>

export const PROVIDER_MODEL_LIMIT = 2_000

const isPositiveSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

export function decodeProviderModels(
  value: unknown,
  allowEmpty = false
): ProviderModel[] | undefined {
  if (
    !Array.isArray(value) ||
    (!allowEmpty && !value.length) ||
    value.length > PROVIDER_MODEL_LIMIT
  )
    return
  const models: ProviderModel[] = []
  const ids = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object') return
    const {
      id,
      displayName,
      contextWindow,
      maxOutputTokens,
      reasoningEffortPreset,
      reasoningEffortExplicitOff,
      supportsImageInput
    } = item as Record<string, unknown>
    const modelId = typeof id === 'string' ? id.trim() : ''
    if (!modelId || modelId.length > 512 || ids.has(modelId)) return
    if (displayName !== undefined && (typeof displayName !== 'string' || displayName.length > 128))
      return
    if (contextWindow !== undefined && !isPositiveSafeInteger(contextWindow)) return
    if (maxOutputTokens !== undefined && !isPositiveSafeInteger(maxOutputTokens)) return
    if (
      reasoningEffortPreset !== undefined &&
      !isReasoningEffortPresetSetting(reasoningEffortPreset)
    )
      return
    if (supportsImageInput !== undefined && typeof supportsImageInput !== 'boolean') return
    ids.add(modelId)
    models.push({
      id: modelId,
      ...(displayName?.trim() && { displayName: displayName.trim() }),
      ...(contextWindow !== undefined && { contextWindow }),
      ...(maxOutputTokens !== undefined && { maxOutputTokens }),
      ...(reasoningEffortPreset !== undefined && { reasoningEffortPreset }),
      ...(reasoningEffortPreset === 'unsupported' &&
        reasoningEffortExplicitOff === true && { reasoningEffortExplicitOff }),
      ...(supportsImageInput !== undefined && { supportsImageInput })
    })
  }
  return models
}
