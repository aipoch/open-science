import {
  getVendorModelReasoningCapability,
  type OfficialVendorId,
  type ReasoningCapability,
  type ModelReasoningEffort,
  type ResolvedReasoningEffort,
  type CustomReasoningEffortTransport
} from '@aipoch/providers'
import {
  exactReasoningEffortValue,
  MODEL_REASONING_EFFORTS as EFFORT_STRENGTH,
  REASONING_EFFORT_INTENTS as INTENTS,
  type ReasoningEffort
} from './model-preference-contract'

export type ReasoningEffortPresetId =
  | 'standard-5'
  | 'low-medium-xhigh'
  | 'low-medium-high-xhigh'
  | 'low-medium-high-xhigh-ultra'
  | 'low-medium-high-max'
  | 'none-low-medium-high-xhigh'
  | 'none-low-medium-high-max'
  | 'low-medium-high'
  | 'medium-high-xhigh'
  | 'minimal-low-medium-high'
  | 'none-low-high-max'
  | 'none-high-max'
  | 'none-high-xhigh'
  | 'low-high-max'
  | 'none-high'
  | 'low-high'
  | 'high-max'

export type ReasoningEffortPresetSetting = ReasoningEffortPresetId | 'unsupported'

// Custom gateways can expose the same model-effort vocabulary through different wire shapes. Keep
// this explicit instead of guessing from a user-entered URL or model id: a compatible proxy may use
// any hostname while still requiring its upstream provider's native request body.
export const CUSTOM_REASONING_EFFORT_TRANSPORTS: ReadonlyArray<{
  id: CustomReasoningEffortTransport
  label: string
}> = [
  { id: 'reasoning-effort', label: 'GPT / OpenAI-compatible — reasoning_effort' },
  { id: 'deepseek', label: 'DeepSeek — thinking + reasoning_effort' },
  { id: 'minimax', label: 'MiniMax — adaptive thinking' },
  { id: 'xiaomimimo', label: 'MiMo — thinking on / off' },
  { id: 'openrouter', label: 'OpenRouter — reasoning object' }
]

const CUSTOM_REASONING_EFFORT_TRANSPORT_IDS = new Set<string>(
  CUSTOM_REASONING_EFFORT_TRANSPORTS.map(({ id }) => id)
)

export const isCustomReasoningEffortTransport = (
  value: unknown
): value is CustomReasoningEffortTransport =>
  typeof value === 'string' && CUSTOM_REASONING_EFFORT_TRANSPORT_IDS.has(value)

export const CUSTOM_REASONING_EFFORT_PRESETS: ReadonlyArray<{
  id: ReasoningEffortPresetId
  label: string
}> = [
  { id: 'standard-5', label: 'Low / Medium / High / XHigh / Max — GPT / Claude' },
  { id: 'low-high-max', label: 'Low / High / Max — GLM-5.3 / Kimi K3' },
  { id: 'none-high-max', label: 'None / High / Max — GLM-5.2' },
  { id: 'high-max', label: 'High / Max — DeepSeek' },
  { id: 'none-high', label: 'None / High — MiniMax / MiMo / Kimi K2.5–K2.6' },
  { id: 'low-medium-xhigh', label: 'Low / Medium / XHigh' },
  { id: 'low-medium-high-xhigh-ultra', label: 'Low / Medium / High / XHigh / Ultra' },
  { id: 'low-medium-high-max', label: 'Low / Medium / High / Max' },
  { id: 'low-medium-high-xhigh', label: 'Low / Medium / High / XHigh' },
  { id: 'none-low-medium-high-xhigh', label: 'None / Low / Medium / High / XHigh' },
  { id: 'none-low-medium-high-max', label: 'None / Low / Medium / High / Max' },
  { id: 'minimal-low-medium-high', label: 'Minimal / Low / Medium / High' },
  { id: 'low-medium-high', label: 'Low / Medium / High' },
  { id: 'medium-high-xhigh', label: 'Medium / High / XHigh' },
  { id: 'none-high-xhigh', label: 'None / High / XHigh' },
  { id: 'none-low-high-max', label: 'None / Low / High / Max' },
  { id: 'low-high', label: 'Low / High' }
]

export type ReasoningEffortProfile =
  | { readonly supported: false }
  | {
      readonly supported: true
      readonly slots: readonly [
        ModelReasoningEffort,
        ModelReasoningEffort,
        ModelReasoningEffort,
        ModelReasoningEffort,
        ModelReasoningEffort
      ]
      readonly exactValues?: readonly ModelReasoningEffort[]
    }

export type ReasoningEffortOption = {
  value: ModelReasoningEffort
  label: string
  intent: Exclude<ReasoningEffort, 'default'>
}

export type ReasoningEffortControl = {
  options: ReasoningEffortOption[]
  selectedValue?: ModelReasoningEffort
}

const PROFILES: Record<ReasoningEffortPresetId, ReasoningEffortProfile> = {
  'standard-5': {
    supported: true,
    slots: ['low', 'medium', 'high', 'xhigh', 'max']
  },
  'low-medium-xhigh': {
    supported: true,
    slots: ['low', 'medium', 'xhigh', 'xhigh', 'xhigh']
  },
  'low-medium-high-xhigh': {
    supported: true,
    slots: ['low', 'medium', 'high', 'xhigh', 'xhigh']
  },
  'low-medium-high-xhigh-ultra': {
    supported: true,
    slots: ['low', 'medium', 'high', 'xhigh', 'ultra']
  },
  'low-medium-high-max': {
    supported: true,
    slots: ['low', 'medium', 'high', 'max', 'max']
  },
  'none-low-medium-high-xhigh': {
    supported: true,
    slots: ['none', 'low', 'medium', 'high', 'xhigh']
  },
  'none-low-medium-high-max': {
    supported: true,
    slots: ['none', 'low', 'medium', 'high', 'max']
  },
  'low-medium-high': {
    supported: true,
    slots: ['low', 'medium', 'high', 'high', 'high']
  },
  'medium-high-xhigh': {
    supported: true,
    slots: ['medium', 'high', 'xhigh', 'xhigh', 'xhigh']
  },
  'minimal-low-medium-high': {
    supported: true,
    slots: ['minimal', 'low', 'medium', 'high', 'high']
  },
  'none-low-high-max': {
    supported: true,
    slots: ['none', 'low', 'high', 'max', 'max']
  },
  'none-high-max': {
    supported: true,
    slots: ['none', 'high', 'max', 'max', 'max']
  },
  'none-high-xhigh': {
    supported: true,
    slots: ['none', 'high', 'xhigh', 'xhigh', 'xhigh']
  },
  'low-high-max': {
    supported: true,
    slots: ['low', 'high', 'max', 'max', 'max']
  },
  'none-high': {
    supported: true,
    slots: ['none', 'high', 'high', 'high', 'high']
  },
  'low-high': {
    supported: true,
    slots: ['low', 'high', 'high', 'high', 'high']
  },
  'high-max': {
    supported: true,
    slots: ['high', 'max', 'max', 'max', 'max']
  }
}

const REASONING_EFFORT_PRESET_SETTINGS = new Set<string>([...Object.keys(PROFILES), 'unsupported'])

export const isReasoningEffortPresetSetting = (
  value: unknown
): value is ReasoningEffortPresetSetting =>
  typeof value === 'string' && REASONING_EFFORT_PRESET_SETTINGS.has(value)

export const reasoningEffortProfile = (preset: ReasoningEffortPresetId): ReasoningEffortProfile =>
  PROFILES[preset]

export const resolveReasoningEffortProfile = (
  preset: ReasoningEffortPresetSetting | undefined
): ReasoningEffortProfile =>
  preset === 'unsupported' ? { supported: false } : reasoningEffortProfile(preset ?? 'standard-5')

export const resolveReasoningEffortValue = (
  intent: ReasoningEffort,
  profile: ReasoningEffortProfile
): ResolvedReasoningEffort => {
  if (intent === 'default' || !profile.supported) return 'default'

  const exactValue = exactReasoningEffortValue(intent)
  if (exactValue) {
    return (profile.exactValues ?? profile.slots).includes(exactValue) ? exactValue : 'default'
  }
  const slot = INTENTS.findIndex((candidate) => candidate === intent)
  return profile.slots[slot] ?? 'default'
}

const effortLabel = (value: ModelReasoningEffort): string =>
  value === 'xhigh' ? 'XHigh' : value.charAt(0).toUpperCase() + value.slice(1)

export const resolveReasoningEffortControl = (
  intent: ReasoningEffort,
  profile: ReasoningEffortProfile
): ReasoningEffortControl => {
  if (!profile.supported) return { options: [] }
  const selectedValue = resolveReasoningEffortValue(intent, profile)
  const control = { selectedValue: selectedValue === 'default' ? undefined : selectedValue }
  if (profile.exactValues) {
    return {
      ...control,
      options: profile.exactValues.map((value) => ({
        value,
        label: effortLabel(value),
        intent: `model:${value}`
      }))
    }
  }

  const lastIntentByValue = new Map<ModelReasoningEffort, Exclude<ReasoningEffort, 'default'>>()

  profile.slots.forEach((value, index) => {
    lastIntentByValue.set(value, INTENTS[Math.min(index, INTENTS.length - 1)])
  })

  const options = [...lastIntentByValue.entries()].map(([value, optionIntent]) => ({
    value,
    label: effortLabel(value),
    intent: optionIntent
  }))

  return { ...control, options }
}

export const projectReasoningEffortIntent = (
  intent: ReasoningEffort,
  sourceProfile: ReasoningEffortProfile,
  targetProfile: ReasoningEffortProfile
): ReasoningEffort => {
  if (intent === 'default' || !sourceProfile.supported || !targetProfile.supported) return 'default'
  const sourceValue = resolveReasoningEffortValue(intent, sourceProfile)
  if (sourceValue === 'default') return 'default'
  const sourceStrength = EFFORT_STRENGTH.indexOf(sourceValue)
  const options = resolveReasoningEffortControl(intent, targetProfile).options
  const nearest = options.reduce<ReasoningEffortOption | undefined>((selected, option) => {
    if (!selected) return option
    const selectedDistance = Math.abs(EFFORT_STRENGTH.indexOf(selected.value) - sourceStrength)
    const optionDistance = Math.abs(EFFORT_STRENGTH.indexOf(option.value) - sourceStrength)
    return optionDistance < selectedDistance ? option : selected
  }, undefined)
  return nearest?.intent ?? 'default'
}

/** Project concrete provider values into the persisted five-intent product preference. */
export function resolveVendorModelReasoningEffort(
  id: OfficialVendorId,
  modelId: string | undefined,
  capability = getVendorModelReasoningCapability(id, modelId)
): ReasoningEffortProfile {
  // MiniMax DeepSeek-Flash has a separate off switch in addition to all five effort levels.
  return reasoningProfileFromCapability(capability, {
    exact: id === 'minimax' && capability.supported && capability.values.length > INTENTS.length
  })
}

export function reasoningProfileFromCapability(
  capability: ReasoningCapability,
  options?: { exact?: boolean }
): ReasoningEffortProfile {
  if (!capability.supported || capability.values.length === 0) return { supported: false }
  const values = EFFORT_STRENGTH.filter((value) => capability.values.includes(value))
  // Keep the model's advertised option order while resolving existing preferences against the five intent slots.
  const exactValues = options?.exact ? [...new Set(capability.values)] : undefined
  if (values.length > INTENTS.length) {
    const closest = (intent: ModelReasoningEffort): ModelReasoningEffort =>
      values.reduce((best, value) =>
        Math.abs(EFFORT_STRENGTH.indexOf(value) - EFFORT_STRENGTH.indexOf(intent)) <
        Math.abs(EFFORT_STRENGTH.indexOf(best) - EFFORT_STRENGTH.indexOf(intent))
          ? value
          : best
      )
    return {
      supported: true,
      ...(exactValues && { exactValues }),
      slots: [closest('low'), closest('medium'), closest('high'), closest('xhigh'), closest('max')]
    }
  }
  return {
    supported: true,
    ...(exactValues && { exactValues }),
    slots: [
      values[0],
      values[1] ?? values[0],
      values[2] ?? values.at(-1)!,
      values[3] ?? values.at(-1)!,
      values[4] ?? values.at(-1)!
    ]
  }
}
