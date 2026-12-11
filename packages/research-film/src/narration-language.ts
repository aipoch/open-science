import type { VideoSpec } from './timeline.js'

export const RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED =
  'Research films currently support English captions and narration only. The generated draft still contains Chinese text. Try again.'

export class ResearchFilmEnglishNarrationError extends Error {
  constructor(readonly location: string) {
    super(RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED)
    this.name = 'ResearchFilmEnglishNarrationError'
  }
}

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}]/u

export function assertEnglishNarrationText(text: string, location: string): void {
  if (CJK.test(text)) throw new ResearchFilmEnglishNarrationError(location)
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
