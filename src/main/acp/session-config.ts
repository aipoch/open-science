import { collectSelectValues } from '../../shared/acp-select-options'
import type { NewSessionResponse, SessionConfigOption } from '@agentclientprotocol/sdk'
import type { ResolvedReasoningEffort } from '@aipoch/providers'

// The config option id + value to apply via session/set_config_option. `alreadyCurrent` flags the
// case where the option's currentValue already equals the desired model — the caller should treat
// that as a successful no-op instead of re-sending set_config_option, which on codex-acp triggers a
// model reload and stalls the first prompt of a new session (issue #277). It must NOT collapse into
// "no match": the runtime's required-model guard treats that as a hard failure.
export type SessionModelSelection = {
  configId: string
  value: string
  alreadyCurrent?: boolean
}

// True when `a` and `b` denote the same model under either spelling — exact or `<provider>/<bare>`
// suffix. opencode advertises model ids as `<provider>/<model>` while the app stores the bare model,
// so a strict `===` check would miss the no-op case across the two namespaces.
const sameModel = (a: string, b: string): boolean =>
  a === b || a.split('/').pop() === b || a === b.split('/').pop()

const findSessionModelOption = (
  configOptions: readonly SessionConfigOption[] | null | undefined
): SessionConfigOption | undefined =>
  configOptions?.find(
    (candidate) =>
      candidate.type === 'select' && (candidate.category === 'model' || candidate.id === 'model')
  )

type LegacyOpenCodeSessionResponse = NewSessionResponse & {
  models?: { currentModelId?: unknown }
}

export const matchLegacyOpenCodeModel = (
  response: LegacyOpenCodeSessionResponse | undefined,
  desiredModel: string
): string | undefined => {
  if (findSessionModelOption(response?.configOptions)) return undefined
  const currentModelId = response?.models?.currentModelId
  if (typeof currentModelId !== 'string' || !currentModelId) return undefined

  // Older OpenCode appends the effort variant to the model ID and reports its base ID in _meta.
  const metadata = response?._meta?.opencode as { modelId?: unknown; variant?: unknown } | undefined
  const modelId =
    typeof metadata?.modelId === 'string' &&
    typeof metadata.variant === 'string' &&
    currentModelId === `${metadata.modelId}/${metadata.variant}`
      ? metadata.modelId
      : currentModelId
  return sameModel(modelId, desiredModel) ? modelId : undefined
}

// Finds the session's model select option and the value id matching the desired model, so the app can
// drive an agent's per-session model (opencode surfaces model as a `model` configOption). Matches the
// desired model against option values exactly, else by the segment after the last '/', since opencode
// ids are `<provider>/<model>` while the app stores the bare model.
//
// Returns:
// - `{ alreadyCurrent: true, ... }` when the option's `currentValue` already equals the desired
//   model. The caller should treat this as a successful no-op (skip session/set_config_option) —
//   codex-acp reloads on every set_config_option call, and even sending the same value back stalled
//   the first prompt of a new session for ~2 min (issue #277). Suffix normalization matches the
//   opencode `<provider>/<bare>` form, so a currentValue like `openai/gpt-5` against the bare
//   `gpt-5` still short-circuits instead of re-applying.
// - `{ alreadyCurrent: undefined, ... }` when the desired model matches an option value but is not
//   currently selected. Caller sends session/set_config_option.
// - `undefined` when there is no model option or no matching value. The runtime treats this as a
//   hard failure when the model is required (subscription-backed Codex).
export const matchSessionModelOption = (
  configOptions: readonly SessionConfigOption[] | null | undefined,
  desiredModel: string | undefined
): SessionModelSelection | undefined => {
  if (!desiredModel) return undefined

  const option = findSessionModelOption(configOptions)

  if (!option || option.type !== 'select') return undefined

  if (option.currentValue && sameModel(option.currentValue, desiredModel)) {
    return { configId: option.id, value: option.currentValue, alreadyCurrent: true }
  }

  const values = collectSelectValues(option.options)
  const match =
    values.find((value) => value === desiredModel) ??
    values.find((value) => value.split('/').pop() === desiredModel)

  if (!match) return undefined

  return { configId: option.id, value: match }
}

// Finds the session's reasoning-effort select option (the ACP `thought_level` category; Claude Code
// advertises it as `effort`) and transports the model-resolved value only when it is advertised
// exactly, then uses an optional framework vocabulary adapter. The model profile owns all
// relative-level mapping; this ACP boundary must never silently reinterpret `max` as `high` (or any
// other different API value). The `default` sentinel is retained solely to clear an existing live
// override when the agent explicitly advertises that operation.
export const resolveSessionEffortOption = (
  configOptions: readonly SessionConfigOption[] | null | undefined,
  desiredEffort: ResolvedReasoningEffort | undefined,
  adaptEffort?: (effort: ResolvedReasoningEffort) => string
): SessionModelSelection | undefined => {
  const option = (configOptions ?? []).find(
    (candidate) =>
      candidate.type === 'select' &&
      (candidate.category === 'thought_level' || candidate.id === 'effort')
  )

  if (!option || option.type !== 'select') return undefined

  const values = collectSelectValues(option.options)
  if (!desiredEffort) return undefined
  const value = values.includes(desiredEffort) ? desiredEffort : adaptEffort?.(desiredEffort)

  if (!value || !values.includes(value)) return undefined

  return { configId: option.id, value }
}
