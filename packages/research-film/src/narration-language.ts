import type { VideoSpec } from './timeline.js'
import type { ResearchVideoSessionSource } from './source.js'
import { z } from 'zod'

export const filmLanguages = ['en', 'zh', 'ja', 'fr', 'es', 'de', 'ko', 'ru'] as const
export const filmLanguageSchema = z.enum(filmLanguages)
export type FilmLanguage = z.infer<typeof filmLanguageSchema>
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
const russian = /[а-яё]{2,}/iu
const otherCyrillic = /(?![а-яё])\p{Script=Cyrillic}/iu
// Chinese prose can be entirely Han too. Keep requests, sentence particles and
// measurements as evidence; a bare heading like 研究結果 is still ambiguous.
const chineseProse =
  /[请这们为从发实结变测显说过吗帮样么嗎呢吧]|請問|這個|結果顯示|幫我|你好|一下|怎麼|是否|厘米|公分|毫米|毫升|[升降加少增高低长長](?:了|至|到|[零一二三四五六七八九十百千两兩\d])/u
function ambiguousKanji(text: string): boolean {
  return HAN.test(text) && /^[\p{Script=Han}\p{N}\p{P}\s]+$/u.test(text) && !chineseProse.test(text)
}
// Shared articles and accents (la, de, un, que, é) cannot distinguish French from Spanish.
const french =
  /\b(?:les|le|des|une|dans|pour|avec|est|sont|du|nous|cette|niveau|eau|augmente|résultats|bonjour|voici|sur|aux|par|mesure|hausse|diminue|il|elle|et|ce|ces|ont|pas|plus|sans|reste|montre|données|valeur|testons|recherche|courbe|température|étude|différence|groupe|sous|aussi|qui|mais|très)\b|[àâçèêëîïôùûœ]/giu
const english =
  /\b(?:the|an|and|of|with|this|is|are|for|in|to|we|study|show|water|level|compare|results|rose|rises|from|how|what|does|was|were|please|during|these|that|then|it|only|by|on|at|our|has|have|not|data|test|can|you|remains|hello|world|findings|increased|shows|difference|differences|significant|observed|some|between|uncertain|sample|evidence|cells)\b/gi

// Avoid scientific notation (sin, et al.) and English “resume”.
const spanish =
  /(?<!\p{L})(?:el|los|las|del|una|unos|unas|es|está|están|fue|hay|este|esta|estos|estas|esto|por|para|con|pero|porque|como|cómo|qué|dónde|cuando|desde|hasta|también|más|muy|hola|mundo|gracias|datos|resultados|estudio|investigación|muestra|nivel|agua|aumenta|sube|disminuye|observamos|vemos|puede|explica|resumen|comparar|cambios?|análisis|español|experimento|conclusión|temperatura|aumento|hipótesis|evidencia|riesgo|prueba|grupos?|valor(?:es)?|observa|imagen|primero|luego|ahora|siguiente|aquí|curva|estable|mantiene|diferencias?|medida|altura|mejora|detectan|encontraron|parece|según|mientras|tiene|hubo|fueron|cada|sus|todavía)(?!\p{L})|[¿¡ñáíóú]/giu

// Avoid ambiguous tokens like “die”, “war” and “MIT” in English scientific prose.
const german =
  /(?<!\p{L})(?:der|das|dem|den|ein|eine|einer|einen|einem|eines|ist|sind|waren|wird|wurde|wurden|und|oder|aber|nicht|kein|keine|auf|von|zum|zur|aus|wie|wir|sich|bei|dass|im|durch|nach|auch|um|bitte|dieser|diese|dieses|hallo|welt|ergebnis(?:se)?|forschung|studie|wasserstand|wasser|stieg|steigt|gestiegen|sinkt|zeigt|zeigen|bleibt|untersuchung|daten|wert(?:e)?|anstieg|versuch|zusammenfassung|zentimeter|temperatur|fasse|zusammen|guten|deutsch|messung|unterschiede?|geht|hier|zusammenhang|für|über|gründe|prüfen|zurück)(?!\p{L})|[äöß]/giu

const latinPatterns = [
  ['en', english],
  ['fr', french],
  ['es', spanish],
  ['de', german]
] as const

function latinLanguage(text: string): FilmLanguage | undefined {
  // “Es” is also a pronoun in German, not a Spanish verb before a German verb.
  const normalized = text
    .normalize('NFC')
    .replace(/\bes\s+(?=ist|sind|wird|wurde|geht|bleibt)\b/giu, ' ')
  let best: FilmLanguage | undefined
  let highest = 0
  for (const [language, pattern] of latinPatterns) {
    const count = normalized.match(pattern)?.length ?? 0
    if (count > highest) {
      highest = count
      best = language
    } else if (count === highest) best = undefined
  }
  return best
}

function proseLanguage(text: string): FilmLanguage | undefined {
  if (kana.test(text)) return 'ja'
  if (hangul.test(text)) return 'ko'
  if (HAN.test(text)) return 'zh'
  if (russian.test(text)) return otherCyrillic.test(text) ? undefined : 'ru'
  return latinLanguage(text)
}

export function resolveFilmLanguagePlan(
  source: ResearchVideoSessionSource,
  spoken: FilmLanguage = 'en'
): FilmLanguagePlan {
  const dominant = (human: boolean): FilmLanguage | undefined => {
    const totals = new Map<FilmLanguage, number>()
    const messages = source.messages
      .filter(
        (m) =>
          m.workspaceVisible !== false &&
          (human ? m.role === 'user' : ['agent', 'assistant'].includes(m.role))
      )
      .map((m) => m.md)
    // Replay prompts may retain only evidence events. Do not count both representations.
    const inputs = source.messages.length
      ? messages
      : (source.replay?.events
          .filter((e) => e.kind === (human ? 'human-input' : 'agent-message'))
          .map((e) => e.text) ?? [])
    for (const input of inputs) {
      const prose = visibleProse(input).replace(/^\s*\|.*$|\$\$[^]*?\$\$|\$[^$\n]+\$/gm, ' ')
      for (const sentence of prose.split(/[.!?。！？\n]/u)) {
        if (ambiguousKanji(sentence)) continue
        const lang = proseLanguage(sentence)
        if (lang) totals.set(lang, (totals.get(lang) ?? 0) + Math.min(160, sentence.trim().length))
      }
    }
    const [first, second] = [...totals].sort((a, b) => b[1] - a[1])
    if (!first) return undefined
    return first[1] === second?.[1] ? spoken : first[0]
  }
  const primary = dominant(true) ?? dominant(false) ?? spoken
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

export function validateFilmLine(
  text: string,
  aux: string | undefined,
  plan: FilmLanguagePlan,
  location: string,
  options: FilmLanguageValidationOptions = {}
): void {
  if (!text.trim()) throw new FilmLanguageError(location, plan.spoken)
  if (options.localKokoro && incompatibleWithKokoro(text))
    throw new FilmLanguageError(location, 'en')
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
  if (!text.trim() || incompatibleWithKokoro(text))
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
