import type { ModelProtocol } from '../protocols/types'
import { bedrockPresets } from './manual-connections'
import type { OfficialVendorId, PromptCachePlacement } from './types'

export function resolvePromptCachePlacement(
  vendorId: OfficialVendorId | undefined,
  protocol: ModelProtocol,
  model: string
): PromptCachePlacement | undefined {
  if (protocol !== 'messages') return undefined
  if (
    vendorId === 'anthropic' ||
    vendorId === 'microsoft-foundry' ||
    (vendorId === 'openrouter' && model.startsWith('anthropic/claude-'))
  )
    return 'top-level'
  if (vendorId !== 'aws-bedrock') return undefined
  const placement = bedrockPresets.messages.find((preset) => preset.id === model)?.promptCache
  return placement === 'none' ? undefined : placement
}
