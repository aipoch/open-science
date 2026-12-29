import type { VideoSpec } from './timeline.js'
import type { ResearchVideoSessionSource } from './source.js'
import { z } from 'zod'

import {
  englishKokoroReferences,
  speechLanguages as filmLanguages,
  speechLanguageSchema as filmLanguageSchema,
  type SpeechLanguage as FilmLanguage
} from '@aipoch/speech/contracts'

export { filmLanguages, filmLanguageSchema, type FilmLanguage }
export const filmLanguagePlanSchema = z
  .strictObject({
    spoken: filmLanguageSchema,
    auxiliary: filmLanguageSchema.optional()
  })
  .refine((plan) => plan.spoken !== plan.auxiliary)
export type FilmLanguagePlan = z.infer<typeof filmLanguagePlanSchema>

// Keep the strict .science record format unchanged. Like the film card, this travels with HTML.
export function filmLanguageMarker(plan?: FilmLanguagePlan): string {
  if (!plan) return ''
  const { spoken, auxiliary } = filmLanguagePlanSchema.parse(plan)
  return `<!--open-science-film-language:${spoken}:${auxiliary ?? ''}-->`
}

export const FILM_LANGUAGE_ERROR =
  'The narration or subtitles do not match the selected language. Try again.'

export const RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED =
  'Research films require English captions and narration for the audio track. Add an English translation for the Chinese caption and try again.'

export class ResearchFilmEnglishNarrationError extends Error {
  constructor(readonly location: string) {
    super(RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED)
    this.name = 'ResearchFilmEnglishNarrationError'
  }
}

const HAN = /\p{Script=Han}/u
const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u
const hangul = /\p{Script=Hangul}/u
// The author reports the conversation language, never the voice or endpoint.
export function resolveFilmLanguagePlan(
  spoken: FilmLanguage,
  conversationLanguage: unknown,
  fallback: FilmLanguage
): FilmLanguagePlan {
  const primary = filmLanguageSchema.safeParse(conversationLanguage).data ?? fallback
  return primary === spoken ? { spoken } : { spoken, auxiliary: primary }
}

export function effectiveFilmLanguagePlan(
  plan: FilmLanguagePlan | undefined,
  subtitleFallback?: boolean
): FilmLanguagePlan | undefined {
  return subtitleFallback && plan ? { spoken: plan.spoken } : plan
}

export function narrationUnits(text: string): number {
  const cjk =
    text.match(/[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Hangul}]/gu)
      ?.length ?? 0
  return cjk
    ? Math.ceil(cjk / 2) + (text.match(/[a-z0-9]+/gi)?.length ?? 0)
    : text.trim().split(/\s+/u).length
}

export class FilmLanguageError extends Error {
  constructor(
    readonly location: string,
    readonly expected: FilmLanguage
  ) {
    super(FILM_LANGUAGE_ERROR)
  }
}

export type FilmLanguageValidationOptions = {
  /** Local Kokoro needs a script-level guard; remote providers own language support. */
  localKokoro?: boolean
  onMissingTranslation?: () => void
}

// Check the complete spoken track, not individual captions: a formula or an English
// abbreviation may occupy one cue in an otherwise Mandarin film.
export function assertMandarinTrack(
  plan: FilmLanguagePlan | undefined,
  options: FilmLanguageValidationOptions,
  lines: string[]
): void {
  if (options.localKokoro && plan?.spoken === 'zh' && !lines.some((text) => HAN.test(text)))
    throw new FilmLanguageError('narration', 'zh')
}

export function validateFilmLine(
  text: string,
  aux: string | undefined,
  plan: FilmLanguagePlan,
  location: string,
  options: FilmLanguageValidationOptions = {}
): void {
  if (!text.trim()) throw new FilmLanguageError(location, plan.spoken)
  if (options.localKokoro) {
    const incompatible =
      plan.spoken === 'zh'
        ? kana.test(text) ||
          hangul.test(text) ||
          /[\p{Script=Cyrillic}\p{Script=Arabic}]/u.test(text)
        : plan.spoken === 'ja'
          ? hangul.test(text) || /[\p{Script=Cyrillic}\p{Script=Arabic}]/u.test(text)
          : incompatibleWithKokoro(plan.spoken === 'en' ? englishKokoroReferences(text) : text)
    if (incompatible) throw new FilmLanguageError(location, plan.spoken)
  }
  if (plan.auxiliary && !aux?.trim()) {
    if (!options.onMissingTranslation)
      throw new FilmLanguageError(`${location} translation`, plan.auxiliary)
    options.onMissingTranslation()
  }
  if (!plan.auxiliary && aux !== undefined)
    throw new FilmLanguageError(`${location} (omit the translation)`, plan.spoken)
}

export const RESEARCH_FILM_CHINESE_CAPTION_REQUIRED =
  'The draft is missing Chinese subtitles. Try generating the film again.'

// Decide from conversation prose, not filenames, application events or the UI locale.
function visibleProse(markdown: string): string {
  return (
    markdown
      .replace(/```[^]*?(?:```|$)|`[^`\n]+`|https?:\/\/\S+/gu, ' ')
      .replace(/(?<!\S)(?:[a-z]:[\\/]|~?\/|\.\.?\/)[^\s]+/giu, ' ')
      // Ignore bare file references as well as code-formatted ones. Keep adjacent prose.
      .replace(
        /(?<![\p{L}\p{N}_])(?:[\p{L}\p{N}_.:/\\-]+\.)[a-z][a-z\d]{0,9}(?![\p{L}\p{N}_])/giu,
        ' '
      )
  )
}
function hasChineseProse(markdown: string): boolean {
  return visibleProse(markdown)
    .split(/[.!?。！？\n]/u)
    .some((sentence) => {
      if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(sentence)) return false
      return HAN.test(sentence)
    })
}

export function needsChineseFilmCaptions(source: ResearchVideoSessionSource): boolean {
  if (source.languagePlan) return source.languagePlan.auxiliary === 'zh'
  return (
    source.messages.some(
      (m) =>
        m.workspaceVisible !== false &&
        ['user', 'assistant', 'agent'].includes(m.role) &&
        hasChineseProse(m.md)
    ) ||
    !!source.replay?.events.some(
      (e) => (e.kind === 'human-input' || e.kind === 'agent-message') && hasChineseProse(e.text)
    )
  )
}

export class MissingChineseFilmCaption extends Error {
  constructor(readonly field: string) {
    super(RESEARCH_FILM_CHINESE_CAPTION_REQUIRED)
  }
}

export function requireChineseFilmCaption(value: string | undefined, field: string): void {
  if (!value || !HAN.test(value)) throw new MissingChineseFilmCaption(field)
}

// Report a missing translation before structural validation turns it into a generic schema error.
export function requireCaptionTranslation(
  english: unknown,
  chinese: unknown,
  location: string
): void {
  if (chinese !== undefined && (typeof english !== 'string' || !english.trim()))
    throw new ResearchFilmEnglishNarrationError(location)
}

function incompatibleWithKokoro(text: string): boolean {
  return (
    HAN.test(text) ||
    kana.test(text) ||
    hangul.test(text) ||
    /[\p{Script=Cyrillic}\p{Script=Arabic}]/u.test(text)
  )
}

export function assertEnglishNarrationText(text: string, location: string): void {
  if (!text.trim() || incompatibleWithKokoro(englishKokoroReferences(text)))
    throw new ResearchFilmEnglishNarrationError(location)
}

export function isBrandLine(spec: VideoSpec, sceneIndex: number, lineIndex: number): boolean {
  const scene = spec.scenes[sceneIndex]
  return (
    sceneIndex === spec.scenes.length - 1 &&
    scene.role === 'outro' &&
    lineIndex === scene.lines.length - 1 &&
    [
      'Made with Open-Science.',
      'AIPOCH Open-Science — the AI research workbench for reproducible science.'
    ].includes(scene.lines[lineIndex].caption)
  )
}

export function usesPackagedSignoff(
  spec: VideoSpec,
  sceneIndex: number,
  lineIndex: number
): boolean {
  return (spec.languagePlan?.spoken ?? 'en') !== 'en' && isBrandLine(spec, sceneIndex, lineIndex)
}

export function assertEnglishVideoSpec(
  spec: VideoSpec,
  plan?: FilmLanguagePlan,
  options: FilmLanguageValidationOptions = {}
): void {
  assertMandarinTrack(
    plan,
    options,
    spec.scenes.flatMap((scene) => scene.lines.map((line) => line.say || line.caption))
  )
  for (const [sceneIndex, scene] of spec.scenes.entries()) {
    for (const [lineIndex, line] of scene.lines.entries()) {
      if (plan) {
        const where = `scene ${sceneIndex + 1} line ${lineIndex + 1}`
        if (!isBrandLine(spec, sceneIndex, lineIndex)) {
          const aux = line.auxCaption ?? (plan.auxiliary === 'zh' ? line.captionZh : undefined)
          validateFilmLine(line.caption, aux, plan, where, options)
        }
        if (line.say)
          validateFilmLine(line.say, undefined, { spoken: plan.spoken }, where + ' say', options)
        continue
      }
      assertEnglishNarrationText(
        line.caption,
        `scene ${sceneIndex + 1} line ${lineIndex + 1} caption`
      )
      assertEnglishNarrationText(
        line.say || line.caption,
        `scene ${sceneIndex + 1} line ${lineIndex + 1} narration`
      )
    }
  }
}
