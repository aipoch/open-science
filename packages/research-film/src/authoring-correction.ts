import { createHash } from 'node:crypto'
import {
  MissingChineseFilmCaption,
  FilmLanguageError,
  ResearchFilmEnglishNarrationError
} from './narration-language.js'

// A replacement draft was unavailable. An already checked playable draft can still be used.
export class ResearchFilmDraftError extends Error {}

/** A host-observed truncation; partial model output must never be accepted as a complete file. */
export class ResearchFilmIncompleteError extends ResearchFilmDraftError {
  readonly noContent: boolean

  constructor(message: string, options?: ErrorOptions & { noContent?: boolean }) {
    super(message, options)
    this.noContent = options?.noContent === true
  }
}
export class ResearchFilmOutputLimitError extends ResearchFilmIncompleteError {}

export type FilmAuthoringCheckpoint = {
  read(key: string): Promise<string | undefined>
  save(key: string, value: string): Promise<void>
}

export type ResearchFilmCorrection = {
  draft: string
  error: string
  purpose?: 'visual-repair'
}
export type FilmValidationAttempt = 'draft' | 'correction' | 'checkpoint'

/** Transport failures are terminal. Truncation and validation share one replacement attempt. */
export async function writeWithResearchFilmCorrection<T>(
  write: (correction?: ResearchFilmCorrection) => Promise<string>,
  validate: (output: string, attempt: FilmValidationAttempt, final: boolean) => T | Promise<T>,
  signal: AbortSignal,
  checkpoint?: FilmAuthoringCheckpoint,
  key = 'screenplay',
  feedback?: string,
  serialize?: (parsed: T, output: string) => string,
  cacheVisualRepair = false,
  recoverRejectedReplacement?: (error: unknown) => T
): Promise<T> {
  const saved = await checkpoint?.read(key)
  const repairKey =
    feedback && checkpoint && cacheVisualRepair
      ? 'visual-repair:' +
        createHash('sha256')
          .update(JSON.stringify([key, saved, feedback]))
          .digest('hex')
      : undefined
  const cached = repairKey ? await checkpoint?.read(repairKey) : feedback ? undefined : saved
  if (cached !== undefined) {
    let validated: { value: T } | undefined
    try {
      validated = { value: await validate(cached, 'checkpoint', true) }
    } catch {
      signal.throwIfAborted()
    }
    if (validated) {
      signal.throwIfAborted()
      const canonical = serialize?.(validated.value, cached)
      if (canonical !== undefined && canonical !== cached)
        await checkpoint?.save(repairKey ?? key, canonical)
      return validated.value
    }
  }
  let correction: ResearchFilmCorrection | undefined = feedback
    ? { draft: saved ?? '', error: feedback, purpose: 'visual-repair' }
    : undefined
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    let parsed: T
    let output: string | undefined
    try {
      output = await write(correction)
      signal.throwIfAborted()
      parsed = await validate(output, correction ? 'correction' : 'draft', attempt > 0)
    } catch (error) {
      signal.throwIfAborted()
      const incomplete = error instanceof ResearchFilmIncompleteError
      const empty = incomplete && error.noContent
      if (
        recoverRejectedReplacement &&
        (empty || (attempt > 0 && (output !== undefined || incomplete)))
      )
        return recoverRejectedReplacement(error)
      if (
        attempt > 0 &&
        feedback &&
        output !== undefined &&
        !(error instanceof ResearchFilmDraftError)
      )
        throw new ResearchFilmDraftError(error instanceof Error ? error.message : String(error), {
          cause: error
        })
      if (attempt > 0 || (output === undefined && (!incomplete || empty))) throw error
      correction = {
        draft: incomplete ? '' : output!,
        ...(feedback && { purpose: 'visual-repair' as const }),
        error: incomplete
          ? 'The previous response was incomplete. Return a complete replacement. Simplify presentation and code where possible, preserve evidence and qualifications, and omit commentary. Do not continue the partial response.'
          : error instanceof FilmLanguageError
            ? `Correct ${error.location} for language ${error.expected}. Respect the supplied narration and subtitle languages, preserve evidence and timing, and return the complete replacement.`
            : error instanceof MissingChineseFilmCaption
              ? `Supply Chinese translations for every body caption, including ${error.field}. Keep English narration, evidence IDs and timing unchanged. Return the complete draft.`
              : error instanceof ResearchFilmEnglishNarrationError
                ? `Translate the English caption and spoken fields at ${error.location} into English. Keep the original Chinese in the corresponding Chinese subtitle field for this format. Do not change evidence, scene IDs or timing cues. Return the complete draft.`
                : error instanceof Error
                  ? error.message
                  : String(error)
      }
      if (feedback) correction.error += `\nHTML review: ${feedback}`
      continue
    }
    await checkpoint?.save(repairKey ?? key, serialize ? serialize(parsed, output!) : output!)
    return parsed
  }
}
