import { mergeLocalCatalogModels, type CatalogModel } from '@aipoch/providers'
import {
  PROVIDER_MODEL_LIMIT,
  type ProviderModel
} from '../../../../shared/configured-provider-model'
import type { ReasoningEffortPresetSetting } from '../../../../shared/reasoning-effort'

export type ProviderModelFormRow = {
  rowId: string
  id: string
  displayName?: string
  contextWindow: string
  maxOutputTokens: string
  reasoningEffortPreset?: ReasoningEffortPresetSetting
  supportsImageInput?: boolean
  supportsVideoInput?: boolean
  supportsAudioInput?: boolean
}

export const providerModelFormRow = (model?: ProviderModel): ProviderModelFormRow => ({
  rowId: model?.id || crypto.randomUUID(),
  id: model?.id ?? '',
  displayName: model?.displayName,
  contextWindow: model?.contextWindow?.toString() ?? '',
  maxOutputTokens: model?.maxOutputTokens?.toString() ?? '',
  reasoningEffortPreset: model?.reasoningEffortPreset,
  supportsImageInput: model?.supportsImageInput,
  supportsVideoInput: model?.supportsVideoInput,
  supportsAudioInput: model?.supportsAudioInput
})

export const hasProviderModelFormRowOverrides = (row: ProviderModelFormRow): boolean =>
  Boolean(
    row.displayName?.trim() ||
      row.contextWindow.trim() ||
      row.maxOutputTokens.trim() ||
      row.reasoningEffortPreset !== undefined ||
      row.supportsImageInput !== undefined ||
      row.supportsVideoInput !== undefined ||
      row.supportsAudioInput !== undefined
  )

export const providerModelsFromForm = (rows: readonly ProviderModelFormRow[]): ProviderModel[] =>
  rows.map(
    ({
      id,
      displayName,
      contextWindow,
      maxOutputTokens,
      reasoningEffortPreset,
      supportsImageInput,
      supportsVideoInput,
      supportsAudioInput
    }) => ({
      id: id.trim(),
      ...(displayName?.trim() && { displayName: displayName.trim() }),
      ...(contextWindow.trim() && { contextWindow: Number(contextWindow) }),
      ...(maxOutputTokens.trim() && { maxOutputTokens: Number(maxOutputTokens) }),
      ...(reasoningEffortPreset !== undefined && { reasoningEffortPreset }),
      ...(supportsImageInput !== undefined && { supportsImageInput }),
      ...(supportsVideoInput !== undefined && { supportsVideoInput }),
      ...(supportsAudioInput !== undefined && { supportsAudioInput })
    })
  )

export function mergeLocalModels(
  rows: ProviderModelFormRow[],
  modelsOrCatalog: readonly (string | CatalogModel)[],
  previousCatalog?: readonly CatalogModel[]
): ProviderModelFormRow[] {
  const nextCatalog: CatalogModel[] = modelsOrCatalog.map((entry) =>
    typeof entry === 'string' ? { id: entry } : entry
  )
  const merged = mergeLocalCatalogModels(rows, nextCatalog, {
    previousCatalog,
    createModel: ({ id }) => ({ ...providerModelFormRow(), id }),
    hasOverrides: hasProviderModelFormRowOverrides,
    limit: PROVIDER_MODEL_LIMIT
  })
  if (merged.length === rows.length && merged.every((row, index) => row === rows[index])) {
    return rows
  }
  return merged
}
