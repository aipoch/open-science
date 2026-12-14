import type { VideoSpec } from './timeline.js'
import type { ResearchVideoSessionSource } from './source.js'

export const RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED =
  'Research films require English captions and narration for the audio track. Add an English translation for the Chinese caption and try again.'

export class ResearchFilmEnglishNarrationError extends Error {
  constructor(readonly location: string) {
    super(RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED)
    this.name = 'ResearchFilmEnglishNarrationError'
  }
}

const HAN = /\p{Script=Han}/u

export const RESEARCH_FILM_CHINESE_CAPTION_REQUIRED =
  'The draft is missing Chinese subtitles. Try generating the film again.'

// Decide from conversation prose, not filenames, application events or the UI locale.
function hasChineseProse(markdown: string): boolean {
  const prose = markdown
    .replace(/```[^]*?(?:```|$)|`[^`\n]+`|https?:\/\/\S+/gu, ' ')
    // Ignore bare file references as well as code-formatted ones. Keep adjacent prose.
    .replace(
      /(?<![\p{L}\p{N}_])(?:[\p{L}\p{N}_.:/\\-]+\.)[a-z][a-z\d]{0,9}(?![\p{L}\p{N}_])/giu,
      ' '
    )
  return prose.split(/[.!?。！？\n]/u).some((sentence) => {
    if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(sentence)) return false
    const han = sentence.match(/\p{Script=Han}/gu)?.length ?? 0
    return han >= 2 && han >= (sentence.match(/\p{Script=Latin}+/gu)?.length ?? 0)
  })
}

export function needsChineseFilmCaptions(source: ResearchVideoSessionSource): boolean {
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

export function assertEnglishNarrationText(text: string, location: string): void {
  if (!text.trim() || HAN.test(text)) throw new ResearchFilmEnglishNarrationError(location)
}

export function assertEnglishVideoSpec(spec: VideoSpec): void {
  for (const [sceneIndex, scene] of spec.scenes.entries()) {
    for (const [lineIndex, line] of scene.lines.entries()) {
      assertEnglishNarrationText(
        line.caption,
        `scene ${sceneIndex + 1} line ${lineIndex + 1} caption`
      )
      assertEnglishNarrationText(
        line.say ?? line.caption,
        `scene ${sceneIndex + 1} line ${lineIndex + 1} narration`
      )
    }
  }
}
