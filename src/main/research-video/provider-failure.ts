import type { ResearchFilmProviderFailure } from '../../shared/research-video-presentation'

export class ResearchFilmProviderError extends Error {
  constructor(
    readonly failure: ResearchFilmProviderFailure,
    cause: Error
  ) {
    super(cause.message, { cause })
  }
}
