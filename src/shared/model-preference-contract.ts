import type { ModelReasoningEffort } from '@aipoch/providers'

export const REASONING_EFFORT_INTENTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export const MODEL_REASONING_EFFORTS: readonly ModelReasoningEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
]

export type ReasoningEffort =
  'default' | (typeof REASONING_EFFORT_INTENTS)[number] | `model:${ModelReasoningEffort}`

export const exactReasoningEffortValue = (intent: unknown): ModelReasoningEffort | undefined =>
  MODEL_REASONING_EFFORTS.find((value) => intent === `model:${value}`)

export const isReasoningEffort = (value: unknown): value is ReasoningEffort =>
  value === 'default' ||
  (REASONING_EFFORT_INTENTS as readonly unknown[]).includes(value) ||
  exactReasoningEffortValue(value) !== undefined
