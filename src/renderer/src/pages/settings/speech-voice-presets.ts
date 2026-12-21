import {
  miniMaxSpeechRegion,
  bailianSpeechRegion,
  bailianSpeech,
  speechVendors,
  type SpeechVendorId,
  type SpeechLanguage
} from '@aipoch/speech/contracts'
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
const volcengineVoices = [
  ['multi_female_tuanzi_v3_uranus_bigtts', 'zh'],
  ['multi_female_zhixingnv_v3_uranus_bigtts', 'zh'],
  ['multi_male_taocheng_v3_uranus_bigtts', 'zh'],
  ['multi_male_m191_v3_uranus_bigtts', 'zh']
] as const
const bailianVoices = [
  ['longanhuan_v3.1', 'zh'],
  ['longanlingxin_v3.1', 'zh'],
  ['xunanchuan_v3.1', 'zh'],
  ['longanfengyue_v3.1', 'zh']
] as const

export function voicesFor(
  base: string,
  vendor: SpeechVendorId
): readonly (readonly [string, SpeechLanguage])[] {
  if (vendor === 'bailian') {
    return bailianVoices
  }
  if (vendor === 'volcengine') return volcengineVoices
  return miniMaxSpeechRegion(base)?.id === 'china'
    ? [...domesticVoices, ...sharedVoices]
    : sharedVoices
}

// The workspace may still be empty while editing a Bailian service.
export function editorModels(
  vendor: SpeechVendorId,
  base: string,
  bailianRegion = 'beijing'
): readonly string[] {
  if (vendor === 'minimax') return miniMaxSpeechRegion(base)?.models ?? []
  if (vendor === 'bailian')
    return (
      bailianSpeechRegion(base)?.models ??
      bailianSpeech.regions.find((region) => region.id === bailianRegion)?.models ??
      bailianSpeech.models
    )
  return speechVendors[vendor].models
}

export function nextChoiceDefaults(
  base?: string,
  choices: SpeechService['choices'] = [],
  vendor: SpeechVendorId | undefined = base && miniMaxSpeechRegion(base) ? 'minimax' : undefined,
  bailianRegion = 'beijing'
): Omit<SpeechService['choices'][number], 'id'> {
  const models = vendor ? editorModels(vendor, base ?? '', bailianRegion) : []
  if (vendor) {
    for (const [voiceId, language] of voicesFor(base ?? '', vendor)) {
      const modelId = models.find(
        (model) =>
          !choices.some(
            (c) => c.modelId === model && c.voiceId.trim() === voiceId && c.language === language
          )
      )
      if (modelId) return { modelId, language, voiceId }
    }
  }
  return { modelId: models[0] ?? '', language: 'en', voiceId: '' }
}
