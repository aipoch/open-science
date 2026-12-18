import { miniMaxSpeechRegion } from '@aipoch/speech/contracts'
import type { SpeechServiceRecord as SpeechService } from '../../../../shared/speech-model-settings'

// A curated set, not an allowlist. Preserve exact vendor IDs, including spaces.
const domesticVoices = [
  ['English_Trustworthy_Man', 'en'],
  ['male-qn-qingse', 'zh'],
  ['female-shaonv', 'zh']
] as const
const sharedVoices = [
  ['English_Graceful_Lady', 'en'],
  ['Chinese (Mandarin)_News_Anchor', 'zh'],
  ['Chinese (Mandarin)_Male_Announcer', 'zh'],
  ['Japanese_CalmLady', 'ja'],
  ['French_MaleNarrator', 'fr'],
  ['Spanish_Narrator', 'es'],
  ['German_FriendlyMan', 'de'],
  ['Korean_CalmLady', 'ko'],
  ['Russian_ReliableMan', 'ru']
] as const

type MiniMaxVoicePreset = (typeof domesticVoices)[number] | (typeof sharedVoices)[number]
export const voicesFor = (base: string): readonly MiniMaxVoicePreset[] =>
  miniMaxSpeechRegion(base)?.id === 'china' ? [...domesticVoices, ...sharedVoices] : sharedVoices

export function nextChoiceDefaults(
  base?: string,
  choices: SpeechService['choices'] = []
): Omit<SpeechService['choices'][number], 'id'> {
  const region = base ? miniMaxSpeechRegion(base) : undefined
  if (region) {
    for (const [voiceId, language] of voicesFor(region.baseUrl)) {
      const modelId = region.models.find(
        (model) =>
          !choices.some(
            (c) => c.modelId === model && c.voiceId.trim() === voiceId && c.language === language
          )
      )
      if (modelId) return { modelId, language, voiceId }
    }
  }
  return { modelId: region?.models[0] ?? '', language: 'en', voiceId: '' }
}
