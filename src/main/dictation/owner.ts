import type { ApplicationCallerLease } from '../application-command-router'
import type { CallerContext } from '../caller-context'
import type { createLocalModelOwner, LocalModelOwner, LocalModelUse } from '../local-models/owner'
import {
  DICTATION_BUSY,
  isDictationLanguage,
  type DictationLanguage
} from '../../shared/local-models'
import { isEngineFile, openDictationDecoder, type DictationDecoder } from './decoder'

export type DictationOwner = {
  prepare(
    id: string,
    context: CallerContext,
    lease: ApplicationCallerLease,
    language: DictationLanguage
  ): Promise<void>
  transcribe(
    id: string,
    audio: string,
    context: CallerContext,
    lease: ApplicationCallerLease,
    language?: DictationLanguage,
    mode?: 'preview'
  ): Promise<string>
  cancel(id: string, context: CallerContext, lease: ApplicationCallerLease): void
  close(): Promise<void>
}

export function createDictationOwner(
  models: Pick<ReturnType<typeof createLocalModelOwner>, 'acquireFiles' | 'close'>,
  whisper?: Pick<LocalModelOwner, 'acquireUse' | 'close'>,
  openDecoder = openDictationDecoder
): DictationOwner {
  type Job = {
    id: string
    lease: ApplicationCallerLease
    page?: string
    language: DictationLanguage
    controller: AbortController
    submit?: (pcm: Buffer) => void
    preview: (pcm: Buffer) => Promise<string>
    ready: Promise<void>
    finished: Promise<string>
  }
  let job: Job | undefined
  let closed = false
  function checkCaller(context: CallerContext, lease: ApplicationCallerLease): void {
    if (
      (context.surface !== 'electron' &&
        !(
          context.surface === 'web' &&
          context.dictationPage &&
          context.principalKind === 'human' &&
          context.actionOrigin === 'human'
        )) ||
      context.location !== 'local' ||
      !context.isAuthorizationCurrent() ||
      !lease.isCurrent() ||
      lease.signal.aborted
    )
      throw new Error('Voice input requires the active desktop window.')
  }
  function start(
    id: string,
    lease: ApplicationCallerLease,
    language: DictationLanguage,
    page?: string
  ): Job {
    if (closed) throw new Error('Speech recognition is unavailable.')
    if (job) throw new Error(DICTATION_BUSY)
    if (
      typeof id !== 'string' ||
      !/^[a-f0-9-]{36}$/i.test(id) ||
      !isDictationLanguage(language) ||
      (language !== 'auto' && !whisper)
    )
      throw new Error('Invalid voice input.')
    const controller = new AbortController()
    // A browser permission dialog can outlive its HTTP request or its tab.
    const timer = page ? setTimeout(() => controller.abort(), 150_000) : undefined
    const signal = AbortSignal.any([lease.signal, controller.signal])
    const input = Promise.withResolvers<Buffer | undefined>()
    const ready = Promise.withResolvers<void>()
    const abort = (): void => input.resolve(undefined)
    signal.addEventListener('abort', abort, { once: true })
    let decodePreview: ((pcm: Buffer) => Promise<string>) | undefined
    let inFlight: Promise<string> | undefined
    const finished = (async () => {
      const base = await models.acquireFiles(language === 'auto' ? undefined : isEngineFile)
      let extension: LocalModelUse | undefined
      let decoder: DictationDecoder | undefined
      async function decode(pcm: Buffer): Promise<string> {
        decoder ??= await openDecoder(base, signal, language, extension)
        signal.throwIfAborted()
        return decoder.decode(pcm)
      }
      try {
        signal.throwIfAborted()
        if (language !== 'auto') extension = await whisper!.acquireUse()
        signal.throwIfAborted()
        decodePreview = async (pcm) => {
          try {
            const text = await decode(pcm)
            signal.throwIfAborted()
            return text
          } catch (error) {
            // A failed preview must not prevent a fresh decoder from producing the final text.
            await decoder?.close()
            decoder = undefined
            throw error
          }
        }
        ready.resolve()
        const pcm = await input.promise
        signal.throwIfAborted()
        if (!pcm) throw new Error('Invalid voice input.')
        await inFlight?.catch(() => undefined)
        signal.throwIfAborted()
        const text = await decode(pcm)
        signal.throwIfAborted()
        return text
      } finally {
        try {
          await inFlight?.catch(() => undefined)
          await decoder?.close()
        } finally {
          extension?.release()
          base.release()
        }
      }
    })().finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      job = undefined
    })
    // An aborted recording can finish before the renderer ever submits audio.
    void finished.catch(ready.reject)
    return {
      id,
      lease,
      page,
      controller,
      language,
      preview(pcm) {
        if (inFlight || !decodePreview) throw new Error(DICTATION_BUSY)
        inFlight = decodePreview(pcm).finally(() => {
          inFlight = undefined
        })
        return inFlight
      },
      submit: (pcm) => {
        clearTimeout(timer)
        input.resolve(pcm)
      },
      ready: ready.promise,
      finished
    }
  }
  return {
    prepare(id, context, lease, language) {
      checkCaller(context, lease)
      if (context.surface === 'web' && language !== 'auto') throw new Error('Invalid voice input.')
      job = start(id, lease, language, context.dictationPage)
      return job.ready
    },
    transcribe(id, audio, context, lease, language = 'auto', mode) {
      checkCaller(context, lease)
      if (context.surface === 'web' && (!job || mode !== undefined))
        throw new Error('Invalid voice input.')
      if (
        job &&
        (job.id !== id ||
          (job.lease.owner ?? job.lease) !== (lease.owner ?? lease) ||
          job.page !== context.dictationPage ||
          job.language !== language ||
          !job.submit)
      )
        throw new Error(DICTATION_BUSY)
      if (mode !== undefined && (mode !== 'preview' || !job || language !== 'auto'))
        throw new Error('Invalid voice input.')
      if (
        typeof audio !== 'string' ||
        !audio.length ||
        audio.length > (mode === 'preview' ? 341336 : 2560000) ||
        audio.length % 4 !== 0
      )
        throw new Error('Invalid voice input.')
      const pcm = Buffer.from(audio, 'base64')
      if (!pcm.length || pcm.length % 2 || pcm.toString('base64') !== audio)
        throw new Error('Invalid voice input.')
      if (mode === 'preview') return job!.preview(pcm)
      job ??= start(id, lease, language)
      job.submit!(pcm)
      job.submit = undefined
      // Direct callers use the same lifecycle, with audio already available.
      return Promise.all([job.ready, job.finished]).then(([, text]) => text)
    },
    cancel(id: string, context: CallerContext, lease: ApplicationCallerLease): void {
      checkCaller(context, lease)
      if (
        job &&
        job.id === id &&
        job.page === context.dictationPage &&
        (job.lease.owner ?? job.lease) === (lease.owner ?? lease)
      )
        job.controller.abort()
    },
    async close(): Promise<void> {
      closed = true
      job?.controller.abort()
      await job?.finished.catch(() => undefined)
      await Promise.all([models.close(), whisper?.close()])
    }
  }
}
