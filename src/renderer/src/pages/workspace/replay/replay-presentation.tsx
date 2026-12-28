import type { TFunction } from 'i18next'
import {
  isAgentResultDeliveryAttribution,
  isComputeJobCompletionAttribution,
  isComputeJobCompletionPresentation,
  type PersistedChatMessage
} from '../../../../../shared/session-persistence'
import { createContext, useContext, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'

const REPLAY_SYSTEM_FONT = 'Arial, sans-serif'
const REPLAY_SYSTEM_MONO_FONT = 'Consolas, "Liberation Mono", monospace'

// Versioned, serializable input to interactive and future offline frame rendering.
export type ReplayPresentationConfig = {
  version: 1
  width: 1280
  height: 720
  locale: string
  timeZone: 'UTC'
  theme: 'light'
  fontFamily: typeof REPLAY_SYSTEM_FONT
  monoFontFamily: typeof REPLAY_SYSTEM_MONO_FONT
  reducedMotion: boolean
}
export const createReplayPresentation = (
  locale = 'en',
  reducedMotion = false
): ReplayPresentationConfig => ({
  version: 1,
  width: 1280,
  height: 720,
  locale,
  timeZone: 'UTC',
  theme: 'light',
  fontFamily: REPLAY_SYSTEM_FONT,
  monoFontFamily: REPLAY_SYSTEM_MONO_FONT,
  reducedMotion
})
export const ReplayPresentationContext = createContext(createReplayPresentation())
export const useReplayTranslation = (): ReturnType<typeof useTranslation> => {
  const config = useContext(ReplayPresentationContext)
  return useTranslation(undefined, { lng: config.locale })
}
export const replayPresentationStyle = (config: ReplayPresentationConfig): CSSProperties =>
  ({
    width: config.width,
    height: config.height,
    // First-generation frames permit system fonts only. Ignore unsupported runtime input too:
    // a late web font must never alter a frame that already passed its readiness deadline.
    fontFamily: REPLAY_SYSTEM_FONT,
    fontSize: 15,
    colorScheme: config.theme,
    '--font-mono': REPLAY_SYSTEM_MONO_FONT,
    '--bg-000': 'hsl(0 0% 100%)',
    '--bg-10': 'hsl(60 14% 99%)',
    '--bg-200': 'hsl(60 11% 95%)',
    '--bg-300': 'hsl(45 12% 93%)',
    '--bg-400': 'hsl(45 10% 88%)',
    '--border-ink-channel': '60 2% 12%',
    '--text-000': 'hsl(0 0% 7%)',
    '--message-user-text': 'hsl(0 0% 12%)',
    '--text-100': 'hsl(60 2% 20%)',
    '--text-200': 'hsl(43 3% 36%)',
    '--text-300': 'hsl(43 3% 38%)',
    '--background': '#fafaf8',
    '--foreground': '#202321',
    '--syntax-keyword': 'hsl(222 60% 40%)',
    '--syntax-string': 'hsl(140 52% 27%)',
    '--syntax-number': 'hsl(280 48% 41%)',
    '--card': '#ffffff',
    '--card-foreground': '#202321',
    '--popover': '#ffffff',
    '--popover-foreground': '#202321',
    '--muted': '#ececea',
    '--muted-foreground': 'hsl(90 3% 34%)',
    '--primary': 'oklch(0.47 0.105 184)',
    '--primary-foreground': 'oklch(0.985 0.008 180)',
    '--secondary': '#ececea',
    '--secondary-foreground': '#202321',
    '--danger-000': 'hsl(0 45% 38%)',
    '--danger-foreground': 'hsl(0 0% 100%)',
    '--destructive': 'oklch(0.52 0.19 25)',
    '--success-000': 'hsl(145 45% 30%)',
    '--accent': 'oklch(0.87 0.115 82)',
    '--accent-foreground': 'oklch(0.2 0.03 62)',
    '--border': '#dededa',
    '--input': '#dededa',
    '--ring': 'oklch(0.58 0.11 184)'
  }) as CSSProperties

export const replayAutomaticEvent = (
  message: PersistedChatMessage | undefined,
  t: TFunction
): { title: string; description: string } | undefined => {
  if (isAgentResultDeliveryAttribution(message?.attribution)) {
    return { title: t('Background activity'), description: t('New task results are available') }
  }
  if (
    isComputeJobCompletionAttribution(message?.attribution) ||
    (message && isComputeJobCompletionPresentation(message))
  ) {
    return { title: t('Remote job completed'), description: t('Analysis started automatically') }
  }
  return undefined
}
