import { TEAM_PROVIDER_TYPE } from '../../../../shared/team'
import { isLocalProviderPresetId, type LocalProviderPresetId } from '@aipoch/providers'
import { codeBuddySiteForId } from '../../../../shared/codebuddy-subscription'
import { CirclePlus, Handshake, Server, Sparkles } from 'lucide-react'

import {
  AipochMono,
  AnthropicMono,
  ClaudeColor,
  CodexMono,
  NvidiaColor,
  OpenCodeMono,
  PiColor,
  TencentCloudColor
} from './provider-brand-icons'

import { cn } from '@/lib/utils'
import apodexLogo from '@/assets/provider-icons/apodex.svg'
import awsLogo from '@/assets/provider-icons/aws.svg'
import azureLogo from '@/assets/provider-icons/azure.svg'
import cloudflareLogo from '@/assets/provider-icons/cloudflare.svg'
import llamaCppLogo from '@/assets/provider-icons/llamacpp.svg'
import lmStudioLogo from '@/assets/provider-icons/lmstudio.svg'
import magpieLogo from '@/assets/provider-icons/magpie.png'
import ollamaLogo from '@/assets/provider-icons/ollama.svg'
import vectrustLogo from '@/assets/provider-icons/vectrust.png'
import vllmLogo from '@/assets/provider-icons/vllm.svg'
import claudeLogo from '@/assets/provider-icons/claude.svg'
// CodeBuddy is a third-party product mark used only to identify its compatible ACP runtime.
// Keep it separate from Open-Science branding and avoid implying affiliation or endorsement.
import codebuddyLogo from '@/assets/provider-icons/codebuddy.svg'
import grokLogo from '@/assets/provider-icons/grok.svg'
import bailianLogo from '@/assets/provider-icons/bailian.svg'
import deepseekLogo from '@/assets/provider-icons/deepseek.svg'
import minimaxLogo from '@/assets/provider-icons/minimax.svg'
import stepfunLogo from '@/assets/provider-icons/stepfun.svg'
import openaiLogo from '@/assets/provider-icons/openai.svg'
import zhipuLogo from '@/assets/provider-icons/zhipu.svg'
// Official Kilo icon from https://kilo.ai/favicon/favicon.svg
import kiloLogo from '@/assets/provider-icons/kilo.svg'
import kimiLogo from '@/assets/provider-icons/kimi.svg'
import openrouterLogo from '@/assets/provider-icons/openrouter.svg'
import requestyLogo from '@/assets/provider-icons/requesty.svg'
import trustedrouterLogo from '@/assets/provider-icons/trustedrouter.svg'
import xiaomimimoLogo from '@/assets/provider-icons/xiaomimimo.svg'
import sensenovaLogo from '@/assets/provider-icons/sensenova.svg'
import typesafeLogo from '@/assets/provider-icons/typesafe.svg'
import volcengineLogo from '@/assets/provider-icons/volcengine.svg'
import type { OfficialVendorId } from '@aipoch/providers'
import type { AgentFrameworkId } from '../../../../shared/settings'

// The same framework marks are used by Settings cards and completed-message metadata.
export const AgentFrameworkIcon = ({
  frameworkId,
  size = 20,
  className
}: {
  frameworkId: AgentFrameworkId
  size?: number
  className?: string
}): React.JSX.Element => {
  if (frameworkId === 'claude-code') return <ClaudeColor size={size} className={className} />
  if (frameworkId === 'opencode') {
    return <OpenCodeMono size={size} className={cn('text-foreground', className)} />
  }
  if (frameworkId === 'codebuddy') {
    return <img src={codebuddyLogo} alt="" width={size} height={size} className={className} />
  }
  if (frameworkId === 'open-science-agent') return <AipochMono size={size} className={className} />
  if (frameworkId === 'pi') return <PiColor size={size} className={className} />
  return <CodexMono size={size} className={cn('text-foreground', className)} />
}

// Keep the original artwork on the same light surface throughout the dark provider UI.
// Inline monochrome glyphs use the matching dark ink through currentColor.
const darkLogoBacking =
  'dark:rounded-xs dark:bg-foreground dark:text-background dark:ring-2 dark:ring-foreground'

export const TypeSafeIcon = ({ className }: { className?: string }): React.JSX.Element => (
  <img
    src={typesafeLogo}
    alt=""
    className={cn('size-3 shrink-0 object-contain', darkLogoBacking, className)}
  />
)

// Official vendor brand marks, bundled as assets. Providers from the same vendor share one mark:
// Bailian and Bailian for Plan, Kimi and Kimi For Coding, Zhipu and GLM Coding Plan, and StepFun and
// Step Plan. Tencent providers use the bundled icon component below. Any vendor without an entry
// falls back to a neutral glyph rather than a made-up logo.
// Custom uses a plus-in-circle.
const VENDOR_LOGO: Partial<Record<OfficialVendorId, string>> = {
  openai: openaiLogo,
  xai: grokLogo,
  apodex: apodexLogo,
  deepseek: deepseekLogo,
  bailian: bailianLogo,
  bailianplan: bailianLogo,
  minimax: minimaxLogo,
  stepfun: stepfunLogo,
  stepplan: stepfunLogo,
  zhipu: zhipuLogo,
  glmcodingplan: zhipuLogo,
  kilo: kiloLogo,
  kimi: kimiLogo,
  kimiforcode: kimiLogo,
  openrouter: openrouterLogo,
  requesty: requestyLogo,
  trustedrouter: trustedrouterLogo,
  xiaomimimo: xiaomimimoLogo,
  sensenova: sensenovaLogo,
  volcengine: volcengineLogo,
  'cloudflare-ai-gateway': cloudflareLogo,
  'aws-bedrock': awsLogo,
  'microsoft-foundry': azureLogo,
  vectrust: vectrustLogo
}

const LOCAL_LOGO: Record<LocalProviderPresetId, string> = {
  llamacpp: llamaCppLogo,
  lmstudio: lmStudioLogo,
  magpie: magpieLogo,
  ollama: ollamaLogo,
  vllm: vllmLogo
}

export const ProviderKindIcon = ({
  kindKey,
  monochromeOnDark = false,
  className
}: {
  kindKey: string
  monochromeOnDark?: boolean
  className?: string
}): React.JSX.Element => {
  const iconClass = cn(
    'size-5 shrink-0',
    monochromeOnDark ? 'brightness-0 invert-92' : darkLogoBacking,
    className
  )

  if (kindKey === 'custom') {
    return <CirclePlus className={cn('text-muted-foreground', iconClass)} aria-hidden="true" />
  }

  if (
    kindKey === 'codex-subscription' ||
    kindKey === 'codex-shared' ||
    kindKey === 'codex-isolated'
  ) {
    return <img src={openaiLogo} alt="" className={iconClass} />
  }

  if (kindKey === 'codebuddy-subscription' || codeBuddySiteForId(kindKey)) {
    return <AgentFrameworkIcon frameworkId="codebuddy" className={iconClass} />
  }

  if (kindKey === 'xai-subscription') {
    return <img src={grokLogo} alt="" className={iconClass} />
  }

  if (kindKey === 'official:anthropic') {
    return (
      <AnthropicMono size={20} className={cn('text-foreground', iconClass)} aria-hidden="true" />
    )
  }

  if (kindKey === TEAM_PROVIDER_TYPE) {
    return <Handshake className={cn('text-muted-foreground', iconClass)} aria-hidden="true" />
  }

  if (
    kindKey === 'claude-subscription' ||
    kindKey === 'claude-shared' ||
    kindKey === 'claude-isolated'
  ) {
    return <img src={claudeLogo} alt="" className={iconClass} />
  }

  if (kindKey === 'official:opencode-go' || kindKey === 'official:opencode') {
    return (
      <OpenCodeMono size={20} className={cn('text-foreground', iconClass)} aria-hidden="true" />
    )
  }

  if (kindKey === 'official:nvidia') {
    return <NvidiaColor size={20} className={iconClass} aria-hidden="true" />
  }

  if (
    kindKey === 'official:tencent' ||
    kindKey === 'official:tencentcodingplan' ||
    kindKey === 'official:tencenttokenplan'
  ) {
    return <TencentCloudColor size={20} className={iconClass} aria-hidden="true" />
  }

  const localId = kindKey.startsWith('local:') ? kindKey.slice('local:'.length) : undefined
  const logo = isLocalProviderPresetId(localId)
    ? LOCAL_LOGO[localId]
    : kindKey.startsWith('official:')
      ? VENDOR_LOGO[kindKey.slice('official:'.length) as OfficialVendorId]
      : undefined

  if (logo) {
    return <img src={logo} alt="" className={cn('object-contain', iconClass)} />
  }

  if (localId !== undefined) {
    return <Server className={cn('text-muted-foreground', iconClass)} aria-hidden="true" />
  }

  // No official asset bundled for this vendor yet (e.g. GLM/Z.AI): neutral placeholder, not a guess.
  return <Sparkles className={cn('text-muted-foreground', iconClass)} aria-hidden="true" />
}
