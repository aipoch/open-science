import { kokoroIdentity } from '@aipoch/speech/kokoro'
import { localKokoroVoice, kokoroWeightsFile, type KokoroVoice } from '@aipoch/speech/contracts'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir, availableParallelism } from 'node:os'
import { createLogger } from '@aipoch/diagnostics/node'
import { dirname, join } from 'node:path'
import {
  createRemoteSpeechPcmStream,
  createRemoteSpeechSynthesizer,
  remoteSpeechIdentity,
  RemoteSpeechStreamError,
  type SpeechPcmChunk,
  encodeWav,
  pcm16WavBytes,
  type SpeechSynthesizer
} from '@aipoch/speech'
import {
  forkSpeechProcess,
  ownSpeechProcess,
  ResearchVideoSpeechCleanupError,
  type SpeechReply
} from '@aipoch/research-film'
import type { LocalModelOwner } from '../local-models/owner'
import {
  MAX_SPEECH_ANSWER_SEGMENTS,
  MAX_SPEECH_PCM_CHUNK_BYTES,
  MAX_SPEECH_PCM_CHUNKS,
  MAX_SPEECH_SEGMENT_BYTES,
  type SpeechPcmChunkRequest,
  type SpeechPcmChunkResult,
  type SpeechSegmentRequest,
  type SpeechSegmentResult
} from '../../shared/speech-answer'
import { extractSpeakableAnswer, splitSpeakableAnswer, splitChineseAnswer } from './answer-text'
import type { FilmSpeechTarget, SpeechModelOwner } from '../settings/speech-model-owner'

type SpeechProviderKind = 'local' | 'external'

type AnswerSpeechMetric = Readonly<{
  event: 'first-segment' | 'completed' | 'cancelled' | 'failed'
  requestId: string
  providerKind?: SpeechProviderKind
  cacheHit?: boolean
  segmentCount?: number
  latencyMs?: number
  totalAudioBytes?: number
  mode?: 'pcm'
  provider?: 'bailian' | 'volcengine'
  category?: RemoteSpeechStreamError['category']
  httpStatus?: number
}>

type AnswerSpeechMetricReporter = (metric: AnswerSpeechMetric) => void

type SpeechGenerationContext = {
  providerKind?: SpeechProviderKind
  cacheHit?: boolean
  segmentCount?: number
  firstSegmentReported: boolean
  failureReported: boolean
}

type ActiveRead = {
  id: string
  messageId: string
  controller: AbortController
  stream: AsyncGenerator<string, string>
  sequence: number
  busy: boolean
  startedAt: number
  metrics: SpeechGenerationContext
  timer?: NodeJS.Timeout
  detach: () => void
}
type ActivePcmRead = {
  id: string
  messageId: string
  controller: AbortController
  stream?: AsyncGenerator<SpeechPcmChunk>
  startedAt: number
  provider?: 'bailian' | 'volcengine'
  segmentCount: number
  totalAudioBytes: number
  failed?: boolean
  initializing: Promise<void>
  rejectInitialization: (error: unknown) => void
  supported?: boolean
  fallbackKey?: string
  sequence: number
  busy: boolean
  timer?: NodeJS.Timeout
  detach: () => void
}
type SpeechAudioReply = Extract<SpeechReply, { kind: 'speech-result' }>
type CachedSpeechSegment = Readonly<{ audioBase64: string; isLast: boolean }>
type AnswerSpeechCacheEntry = Readonly<{
  key: string
  segments: readonly CachedSpeechSegment[]
  byteSize: number
  createdAt: number
  lastAccessedAt: number
}>

const MAX_SPEAKABLE_ANSWER_CHARS = 50_000
const MAX_ANSWER_SECONDS = 3 * 60 * 60
const MAX_ANSWER_SPEECH_CACHE_ENTRIES = 3
const MAX_ANSWER_SPEECH_CACHE_BYTES = 16 * 1024 * 1024
const ANSWER_SPEECH_CACHE_TTL_MS = 10 * 60_000
const ANSWER_SPEECH_PIPELINE_VERSION = 'answer-speech-v1'
const FALLBACK_IDLE_MS = 30_000
// Even an 8 MiB, 8 kHz PCM16 segment plays in less than nine minutes.
const PULL_IDLE_MS = 10 * 60_000

const localAnswerSpeechSpeed = (voice: KokoroVoice): number => (voice === 'zm_009' ? 1.1 : 1)

// The PCM probe and WAV continuation are separate calls. Keep only an opaque
// binding on the caller lease, never the service credentials or the answer.
const fallbackKey = (
  target: Exclude<FilmSpeechTarget, { kind: 'unavailable' }>,
  messageId: string,
  text: string
): string => {
  const voice =
    target.kind === 'external'
      ? [target.revision, remoteSpeechIdentity(target.speech)]
      : [
          kokoroIdentity(
            localAnswerSpeechSpeed(target.voice ?? localKokoroVoice(target.language ?? 'en')),
            target.voice ?? localKokoroVoice(target.language ?? 'en')
          )
        ]
  return createHash('sha256')
    .update(JSON.stringify([target.kind, voice, messageId, text]))
    .digest('hex')
}

const pcm16ToWavBase64 = (chunks: readonly Uint8Array[], sampleRate: number): string => {
  const pcm = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
  if (!pcm.length || pcm.length % 2) throw new Error('Invalid speech audio length')
  const samples = new Float32Array(pcm.length / 2)
  for (let index = 0; index < samples.length; index++)
    samples[index] = pcm.readInt16LE(index * 2) / 32768
  return encodeWav(samples, sampleRate).toString('base64')
}

const answerSpeechLog = createLogger('speech:answer')
const reportAnswerSpeechMetric: AnswerSpeechMetricReporter = (metric) => {
  answerSpeechLog.info('answer speech metric', metric)
}

const createLocalSynthesizer = async (
  models: Pick<LocalModelOwner, 'acquireUse'>,
  signal: AbortSignal,
  voice: KokoroVoice,
  revision: string | undefined
): Promise<{ synthesizer: SpeechSynthesizer; close: () => Promise<void> }> => {
  signal.throwIfAborted()
  const speed = localAnswerSpeechSpeed(voice)
  const lease = await models.acquireUse()
  let temporaryDirectory: string | undefined
  let child: ReturnType<typeof forkSpeechProcess> | undefined
  try {
    signal.throwIfAborted()
    if (revision !== lease.revision)
      throw new Error('Local speech model changed. Retry reading aloud.')
    const model = lease.assets.find((asset) => asset.file === kokoroWeightsFile(voice))
    if (!model)
      throw new Error('Install or update Research narration in Settings before reading aloud.')
    const scratchPath = await mkdtemp(join(tmpdir(), `open-science-answer-${process.pid}-`))
    temporaryDirectory = scratchPath
    const runtimePath = join(scratchPath, 'runtime')
    signal.throwIfAborted()
    const speechProcess = forkSpeechProcess()
    child = speechProcess
    const modelDirectory = dirname(model.path)
    let pendingReject: ((error: unknown) => void) | undefined
    let pendingResolve: ((reply: SpeechAudioReply) => void) | undefined
    let workerError: Error | undefined
    let closePromise: Promise<void> | undefined
    const client = ownSpeechProcess(
      speechProcess,
      (reply) => {
        if (reply.kind === 'speech-result') pendingResolve?.(reply)
        else pendingReject?.(new Error('Unexpected speech reply.'))
      },
      (error) => {
        workerError = error instanceof Error ? error : new Error('Speech worker failed.')
        pendingReject?.(error)
      }
    )
    const synthesize = (
      text: string
    ): Promise<Awaited<ReturnType<SpeechSynthesizer['synthesize']>>> =>
      new Promise((resolve, reject) => {
        if (workerError) return reject(workerError)
        pendingReject = reject
        pendingResolve = (reply) => {
          pendingResolve = undefined
          pendingReject = undefined
          resolve(reply.audio)
        }
        client.send({
          kind: 'synthesize',
          lane: 0,
          text,
          input: {
            kind: 'speech',
            voice,
            modelDirectory,
            runtimeDirectory: runtimePath,
            threads: voice === 'zm_009' ? Math.min(4, availableParallelism()) : 1,
            speed
          }
        })
      })
    const synthesizer: SpeechSynthesizer = {
      identity: kokoroIdentity(speed, voice),
      synthesize
    }
    const close = (): Promise<void> =>
      (closePromise ??= (async () => {
        pendingReject?.(new Error('Speech read cancelled.'))
        pendingReject = undefined
        const release = async (): Promise<void> => {
          lease.release()
          await rm(scratchPath, { recursive: true, force: true }).catch(() => undefined)
        }
        try {
          await client.stop()
        } catch (error) {
          if (error instanceof ResearchVideoSpeechCleanupError) void error.exited.then(release)
          else await release()
          throw error
        }
        await release()
      })())
    const onAbort = (): void => {
      void close().catch(() => undefined)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const wrappedClose = async (): Promise<void> => {
      signal.removeEventListener('abort', onAbort)
      await close()
    }
    return { synthesizer, close: wrappedClose }
  } catch (error) {
    child?.kill()
    lease.release()
    if (temporaryDirectory)
      await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

export class AnswerSpeechOwner {
  private readonly active = new Map<object, ActiveRead>()
  private readonly activePcm = new Map<object, ActivePcmRead>()
  private readonly draining = new Set<Promise<unknown>>()
  // Cancelled or consumed fallback requests cannot start again on this lease.
  private readonly blockedStarts = new WeakMap<object, Set<string>>()
  private readonly cache = new Map<string, AnswerSpeechCacheEntry>()
  private cacheBytes = 0
  private closed = false

  constructor(
    private readonly speechModels: Pick<SpeechModelOwner, 'resolve'>,
    private readonly localModels: Pick<LocalModelOwner, 'acquireUse' | 'getSnapshot'>,
    private readonly transport: typeof fetch,
    private readonly reportMetric: AnswerSpeechMetricReporter = reportAnswerSpeechMetric,
    private readonly chineseModels?: Pick<LocalModelOwner, 'acquireUse' | 'getSnapshot'>
  ) {}

  private report(metric: AnswerSpeechMetric): void {
    try {
      this.reportMetric(metric)
    } catch {
      // Diagnostics must never affect speech playback.
    }
  }

  private cacheKey(text: string, speechIdentity: string): string {
    return createHash('sha256')
      .update(
        JSON.stringify([text, speechIdentity, ANSWER_SPEECH_PIPELINE_VERSION, 'wav-pcm16-v1'])
      )
      .digest('hex')
  }

  private removeCacheEntry(key: string): void {
    const entry = this.cache.get(key)
    if (!entry) return
    this.cache.delete(key)
    this.cacheBytes -= entry.byteSize
  }

  private getCached(key: string, now = Date.now()): AnswerSpeechCacheEntry | undefined {
    for (const [entryKey, entry] of this.cache) {
      if (now - entry.createdAt >= ANSWER_SPEECH_CACHE_TTL_MS) this.removeCacheEntry(entryKey)
    }
    const entry = this.cache.get(key)
    if (!entry) return undefined
    this.cache.delete(key)
    const refreshed = { ...entry, lastAccessedAt: now }
    this.cache.set(key, refreshed)
    return refreshed
  }

  private setCached(key: string, segments: readonly CachedSpeechSegment[], now = Date.now()): void {
    const byteSize = segments.reduce(
      (total, segment) => total + Buffer.byteLength(segment.audioBase64, 'base64'),
      0
    )
    if (byteSize > MAX_ANSWER_SPEECH_CACHE_BYTES) return
    this.removeCacheEntry(key)
    const entry: AnswerSpeechCacheEntry = {
      key,
      segments,
      byteSize,
      createdAt: now,
      lastAccessedAt: now
    }
    this.cache.set(key, entry)
    this.cacheBytes += byteSize
    while (
      this.cache.size > MAX_ANSWER_SPEECH_CACHE_ENTRIES ||
      this.cacheBytes > MAX_ANSWER_SPEECH_CACHE_BYTES
    ) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.removeCacheEntry(oldest)
    }
  }

  private async *generate(
    requestId: string,
    content: string,
    signal: AbortSignal,
    metrics: SpeechGenerationContext,
    startedAt: number,
    handoff?: { key: string; messageId: string }
  ): AsyncGenerator<string, string> {
    let providerKind: SpeechProviderKind | undefined
    let cacheHit = false
    let segmentCount = 0
    let totalAudioBytes = 0
    try {
      const text = extractSpeakableAnswer(content)
      if (!text || text.length > MAX_SPEAKABLE_ANSWER_CHARS)
        throw new Error('Invalid answer length for speech.')
      const target = await this.speechModels.resolve('assistant')
      signal.throwIfAborted()
      if (target.kind !== 'external' && target.kind !== 'local')
        throw new Error('The selected speech service is unavailable.')
      if (handoff && handoff.key !== fallbackKey(target, handoff.messageId, text))
        throw new Error('Speech target or answer changed. Retry reading aloud.')
      providerKind = target.kind === 'external' ? 'external' : 'local'
      const language = target.kind === 'local' ? (target.language ?? 'en') : 'en'
      const voice =
        target.kind === 'local' && target.voice ? target.voice : localKokoroVoice(language)
      const models = voice === 'zm_009' ? this.chineseModels : this.localModels
      const segments =
        voice === 'zm_009'
          ? splitChineseAnswer(text, MAX_SPEECH_ANSWER_SEGMENTS)
          : splitSpeakableAnswer(text)
      if (segments.length > MAX_SPEECH_ANSWER_SEGMENTS)
        throw new Error('The answer has too many speech segments.')
      segmentCount = segments.length
      metrics.providerKind = providerKind
      metrics.segmentCount = segmentCount
      metrics.cacheHit = false
      const installed = target.kind === 'local' ? await models?.getSnapshot() : undefined
      signal.throwIfAborted()
      if (
        target.kind === 'local' &&
        (!installed?.installedRevision ||
          (voice === 'zm_009' && (installed.availability !== 'ready' || installed.error)) ||
          (voice !== 'af_heart' && installed.updateAvailable))
      )
        throw new Error('Install or update local speech before reading aloud.')
      const speechIdentity =
        target.kind === 'external'
          ? remoteSpeechIdentity(target.speech)
          : `${kokoroIdentity(1, voice)}/${language}/${installed?.installedRevision}`
      const key = this.cacheKey(text, speechIdentity)
      const cached = this.getCached(key)
      if (cached) {
        cacheHit = true
        metrics.cacheHit = true
        totalAudioBytes = cached.byteSize
        for (const [index, segment] of cached.segments.entries()) {
          if (!metrics.firstSegmentReported) {
            metrics.firstSegmentReported = true
            this.report({
              event: 'first-segment',
              requestId,
              providerKind,
              cacheHit: true,
              segmentCount,
              latencyMs: Date.now() - startedAt
            })
          }
          if (index === cached.segments.length - 1) {
            this.report({
              event: 'completed',
              requestId,
              providerKind,
              cacheHit: true,
              segmentCount,
              totalAudioBytes
            })
            return segment.audioBase64
          }
          yield segment.audioBase64
        }
        throw new Error('No speakable text.')
      }

      let local: Awaited<ReturnType<typeof createLocalSynthesizer>> | undefined
      try {
        let synthesizer: SpeechSynthesizer
        if (target.kind === 'external') {
          synthesizer = createRemoteSpeechSynthesizer(target.speech, {
            fetch: this.transport,
            signal,
            maxResponseBytes: 16 * 1024 * 1024
          })
        } else if (target.kind === 'local') {
          local = await createLocalSynthesizer(models!, signal, voice, installed?.installedRevision)
          synthesizer = local.synthesizer
        } else {
          throw new Error('The selected speech service is unavailable.')
        }
        let seconds = 0
        let cacheable = true
        let cacheCandidateBytes = 0
        const cacheCandidate: CachedSpeechSegment[] = []
        for (const [index, segment] of segments.entries()) {
          signal.throwIfAborted()
          const { samples, sampleRate } = await synthesizer.synthesize(segment)
          signal.throwIfAborted()
          seconds += samples.length / sampleRate
          if (
            !samples.length ||
            sampleRate < 8000 ||
            pcm16WavBytes(samples.length) > MAX_SPEECH_SEGMENT_BYTES ||
            seconds > MAX_ANSWER_SECONDS
          )
            throw new Error('Speech audio exceeds playback limits.')
          const audio = encodeWav(samples, sampleRate).toString('base64')
          totalAudioBytes += Buffer.byteLength(audio, 'base64')
          const isLast = index === segments.length - 1
          const segmentBytes = Buffer.byteLength(audio, 'base64')
          if (cacheable) {
            if (cacheCandidateBytes + segmentBytes <= MAX_ANSWER_SPEECH_CACHE_BYTES) {
              cacheCandidate.push({ audioBase64: audio, isLast })
              cacheCandidateBytes += segmentBytes
            } else {
              cacheable = false
              cacheCandidate.length = 0
              cacheCandidateBytes = 0
            }
          }
          if (!metrics.firstSegmentReported) {
            metrics.firstSegmentReported = true
            this.report({
              event: 'first-segment',
              requestId,
              providerKind,
              cacheHit: false,
              segmentCount,
              latencyMs: Date.now() - startedAt
            })
          }
          if (isLast) {
            if (cacheable) this.setCached(key, cacheCandidate)
            this.report({
              event: 'completed',
              requestId,
              providerKind,
              cacheHit: false,
              segmentCount,
              totalAudioBytes
            })
            return audio
          }
          yield audio
        }
        throw new Error('No speakable text.')
      } finally {
        await local?.close()
      }
    } catch (error) {
      if (!metrics.failureReported && !signal.aborted) {
        metrics.failureReported = true
        this.report({
          event: 'failed',
          requestId,
          providerKind,
          cacheHit,
          segmentCount: segmentCount || undefined
        })
      }
      throw error
    }
  }

  async readSegment(
    client: object,
    request: SpeechSegmentRequest,
    signal: AbortSignal
  ): Promise<SpeechSegmentResult> {
    if (this.closed) throw new Error('Speech commands are closed.')
    signal.throwIfAborted()
    let current = this.active.get(client)
    if ('content' in request) {
      const previousPcm = this.activePcm.get(client)
      const continuing = previousPcm?.id === request.requestId
      if (
        current?.id === request.requestId ||
        (continuing && (previousPcm.busy || !previousPcm.fallbackKey)) ||
        this.blockedStarts.get(client)?.has(request.requestId)
      )
        throw new Error('Speech request already used.')
      if (current) this.cancel(client, current.id)
      const handoff =
        continuing && previousPcm.fallbackKey
          ? { key: previousPcm.fallbackKey, messageId: request.messageId }
          : undefined
      if (continuing) {
        this.detachPcm(client, previousPcm)
        this.blockStart(client, request.requestId)
      } else if (previousPcm) this.cancel(client, previousPcm.id)
      const controller = new AbortController()
      const startedAt = Date.now()
      const metrics: SpeechGenerationContext = {
        firstSegmentReported: false,
        failureReported: false
      }
      const abort = (): void => this.cancel(client, request.requestId)
      current = {
        id: request.requestId,
        messageId: request.messageId,
        controller,
        stream: this.generate(
          request.requestId,
          request.content,
          controller.signal,
          metrics,
          startedAt,
          handoff
        ),
        sequence: 0,
        busy: false,
        startedAt,
        metrics,
        detach: () => signal.removeEventListener('abort', abort)
      }
      this.active.set(client, current)
      signal.addEventListener('abort', abort, { once: true })
    }
    if (
      !current ||
      current.id !== request.requestId ||
      current.sequence !== request.sequence ||
      current.busy
    )
      throw new Error('Unexpected speech segment request.')
    const read = current
    const cancelPull = (): void => read.controller.abort()
    signal.addEventListener('abort', cancelPull, { once: true })
    clearTimeout(read.timer)
    read.busy = true
    try {
      const { value, done } = await read.stream.next()
      read.controller.signal.throwIfAborted()
      if (done) {
        this.detach(client, read)
      } else {
        read.sequence++
        read.timer = setTimeout(() => this.cancel(client, read.id), PULL_IDLE_MS)
        read.timer.unref()
      }
      return {
        requestId: read.id,
        messageId: read.messageId,
        sequence: request.sequence,
        audioBase64: value,
        isLast: !!done
      }
    } catch (error) {
      if (this.active.get(client) === read) this.cancel(client, read.id)
      throw error
    } finally {
      read.busy = false
      signal.removeEventListener('abort', cancelPull)
    }
  }

  private async *boundedPcmStream(
    stream: AsyncGenerator<SpeechPcmChunk>
  ): AsyncGenerator<SpeechPcmChunk> {
    for await (const chunk of stream) {
      if (chunk.isLast) {
        yield chunk
        continue
      }
      for (let offset = 0; offset < chunk.data.length; offset += MAX_SPEECH_PCM_CHUNK_BYTES) {
        yield {
          ...chunk,
          data: chunk.data.subarray(offset, offset + MAX_SPEECH_PCM_CHUNK_BYTES)
        }
      }
    }
  }

  private drainPcm(client: object, read: ActivePcmRead): void {
    const stream = read.stream
    if (!stream) return
    this.detachPcm(client, read)
    const cleanup = stream.return(undefined)
    this.draining.add(cleanup)
    const settled = (): void => {
      this.draining.delete(cleanup)
    }
    void cleanup.then(settled, settled)
  }

  async readPcmChunk(
    client: object,
    request: SpeechPcmChunkRequest,
    signal: AbortSignal
  ): Promise<SpeechPcmChunkResult> {
    if (this.closed) throw new Error('Speech commands are closed.')
    signal.throwIfAborted()
    let current = this.activePcm.get(client)
    let firstPull = false
    if ('content' in request) {
      const previous = this.active.get(client)
      if (
        current?.id === request.requestId ||
        previous?.id === request.requestId ||
        this.blockedStarts.get(client)?.has(request.requestId)
      )
        throw new Error('Speech request already used.')
      if (previous) this.cancel(client, previous.id)
      if (current) this.cancel(client, current.id)
      const text = extractSpeakableAnswer(request.content)
      if (!text || text.length > MAX_SPEAKABLE_ANSWER_CHARS)
        throw new Error('Invalid answer length for speech.')
      const controller = new AbortController()
      let resolveInit!: () => void
      let rejectInit!: (error: unknown) => void
      const initializing = new Promise<void>((resolve, reject) => {
        resolveInit = resolve
        rejectInit = reject
      })
      const abort = (): void => this.cancel(client, request.requestId)
      current = {
        id: request.requestId,
        messageId: request.messageId,
        controller,
        initializing,
        rejectInitialization: rejectInit,
        startedAt: performance.now(),
        segmentCount: 0,
        totalAudioBytes: 0,
        sequence: 0,
        busy: true,
        detach: () => signal.removeEventListener('abort', abort)
      }
      firstPull = true
      const read = current
      this.activePcm.set(client, read)
      signal.addEventListener('abort', abort, { once: true })
      void (async () => {
        try {
          const target = await this.speechModels.resolve('assistant')
          controller.signal.throwIfAborted()
          if (target.kind === 'unavailable') throw new RemoteSpeechStreamError('configuration')
          if (
            target.kind !== 'external' ||
            (target.speech.style !== 'bailian' && target.speech.style !== 'volcengine')
          ) {
            read.fallbackKey = fallbackKey(target, read.messageId, text)
            read.supported = false
            resolveInit()
            return
          }
          const segments = splitSpeakableAnswer(text)
          if (segments.length > MAX_SPEECH_ANSWER_SEGMENTS)
            throw new Error('The answer has too many speech segments.')
          read.segmentCount = segments.length
          read.provider = target.speech.style
          const key = this.cacheKey(text, remoteSpeechIdentity(target.speech))
          if (this.getCached(key)) {
            read.fallbackKey = fallbackKey(target, read.messageId, text)
            read.supported = false
            resolveInit()
            return
          }
          const providerStream = createRemoteSpeechPcmStream(target.speech, {
            fetch: this.transport,
            signal: controller.signal,
            maxResponseBytes: 16 * 1024 * 1024
          })
          const stream = async function* (this: AnswerSpeechOwner): AsyncGenerator<SpeechPcmChunk> {
            let bytes = 0
            let cacheable = true
            let cacheBytes = 0
            const cacheCandidate: CachedSpeechSegment[] = []
            for (const [index, segment] of segments.entries()) {
              let sampleRate = 24_000
              let segmentBytes = 0
              const segmentPcm: Uint8Array[] = []
              for await (const chunk of providerStream.stream(segment)) {
                bytes += chunk.data.byteLength
                if (bytes > MAX_ANSWER_SECONDS * 48_000)
                  throw new RemoteSpeechStreamError('invalid_audio')
                if (!chunk.isLast) {
                  if (cacheable) {
                    sampleRate = chunk.sampleRate
                    segmentBytes += chunk.data.byteLength
                    if (segmentBytes > MAX_SPEECH_SEGMENT_BYTES) {
                      cacheable = false
                      cacheCandidate.length = 0
                      cacheBytes = 0
                    } else segmentPcm.push(chunk.data)
                  }
                  yield chunk
                  continue
                }
                if (cacheable) {
                  try {
                    const audioBase64 = pcm16ToWavBase64(segmentPcm, sampleRate)
                    const audioBytes = Buffer.byteLength(audioBase64, 'base64')
                    if (
                      audioBytes > MAX_SPEECH_SEGMENT_BYTES ||
                      cacheBytes + audioBytes > MAX_ANSWER_SPEECH_CACHE_BYTES
                    ) {
                      cacheable = false
                      cacheCandidate.length = 0
                      cacheBytes = 0
                    } else {
                      cacheCandidate.push({
                        audioBase64,
                        isLast: index === segments.length - 1
                      })
                      cacheBytes += audioBytes
                    }
                  } catch {
                    cacheable = false
                    cacheCandidate.length = 0
                    cacheBytes = 0
                  }
                }
              }
            }
            if (cacheable && cacheCandidate.length === segments.length)
              this.setCached(key, cacheCandidate)
          }.call(this)
          read.stream = this.boundedPcmStream(stream)
          read.supported = true
          resolveInit()
        } catch (error) {
          rejectInit(error)
        }
      })()
    }
    if (!current || current.id !== request.requestId || current.sequence !== request.sequence)
      throw new Error('Unexpected speech PCM chunk request.')
    if (!firstPull && current.busy) throw new Error('Unexpected speech PCM chunk request.')
    const read = current
    // Claim the pull before any asynchronous initialization or stream read. This makes a
    // duplicate sequence fail deterministically instead of allowing two callers to consume
    // different provider chunks under the same sequence number.
    read.busy = true
    try {
      try {
        await read.initializing
        read.controller.signal.throwIfAborted()
        signal.throwIfAborted()
      } catch (error) {
        if (this.activePcm.get(client) === read) {
          this.reportPcmFailure(read, error, 'configuration')
          this.cancel(client, read.id)
        }
        throw error
      }
      if (read.supported === false) {
        if (request.sequence !== 0) throw new Error('Speech PCM stream is unavailable.')
        // Keep this id reserved until its first WAV pull or cancellation. The
        // probe's own signal can expire as soon as its IPC response is returned.
        read.detach()
        read.detach = () => undefined
        read.timer = setTimeout(() => this.cancel(client, read.id), FALLBACK_IDLE_MS)
        read.timer.unref()
        return {
          supported: false,
          requestId: read.id,
          messageId: read.messageId,
          sequence: 0
        }
      }
      const stream = read.stream
      if (!stream) throw new Error('Unexpected speech PCM chunk request.')
      const cancelPull = (): void => read.controller.abort()
      signal.addEventListener('abort', cancelPull, { once: true })
      clearTimeout(read.timer)
      try {
        const { value, done } = await stream.next()
        read.controller.signal.throwIfAborted()
        if (done) {
          this.detachPcm(client, read)
          this.reportPcm(read, 'completed')
          return {
            supported: true,
            requestId: read.id,
            messageId: read.messageId,
            sequence: request.sequence,
            pcmBase64: '',
            sampleRate: 24_000,
            channels: 1,
            isLast: true
          }
        }
        if (read.sequence >= MAX_SPEECH_PCM_CHUNKS - 1)
          throw new RemoteSpeechStreamError('invalid_audio')
        read.totalAudioBytes += value.data.length
        if (read.sequence === 0) this.reportPcm(read, 'first-segment')
        read.sequence++
        read.timer = setTimeout(() => this.cancel(client, read.id), PULL_IDLE_MS)
        read.timer.unref()
        return {
          supported: true,
          requestId: read.id,
          messageId: read.messageId,
          sequence: request.sequence,
          pcmBase64: Buffer.from(value.data).toString('base64'),
          sampleRate: value.sampleRate,
          channels: value.channels,
          isLast: false
        }
      } catch (error) {
        if (this.activePcm.get(client) === read) {
          if (!read.controller.signal.aborted) this.reportPcmFailure(read, error, 'provider')
          this.cancel(client, read.id)
        }
        throw error
      } finally {
        read.busy = false
        signal.removeEventListener('abort', cancelPull)
      }
    } finally {
      read.busy = false
    }
  }

  private reportPcm(
    read: ActivePcmRead,
    event: AnswerSpeechMetric['event'],
    failure?: Pick<RemoteSpeechStreamError, 'category' | 'httpStatus'>
  ): void {
    this.report({
      event,
      requestId: read.id,
      mode: 'pcm',
      provider: read.provider,
      providerKind: read.provider ? 'external' : undefined,
      segmentCount: read.segmentCount,
      totalAudioBytes: read.totalAudioBytes,
      latencyMs: Math.round(performance.now() - read.startedAt),
      ...(failure && { category: failure.category, httpStatus: failure.httpStatus })
    })
  }

  private reportPcmFailure(
    read: ActivePcmRead,
    error: unknown,
    fallback: RemoteSpeechStreamError['category']
  ): void {
    read.failed = true
    this.reportPcm(
      read,
      'failed',
      error instanceof RemoteSpeechStreamError ? error : { category: fallback }
    )
  }

  private detachPcm(client: object, read: ActivePcmRead): void {
    clearTimeout(read.timer)
    read.detach()
    if (this.activePcm.get(client) === read) this.activePcm.delete(client)
  }

  private detach(client: object, read: ActiveRead): void {
    clearTimeout(read.timer)
    read.detach()
    if (this.active.get(client) === read) this.active.delete(client)
  }

  private blockStart(client: object, requestId: string): void {
    const ids = this.blockedStarts.get(client) ?? new Set<string>()
    ids.add(requestId)
    if (ids.size > 32) ids.delete(ids.values().next().value!)
    this.blockedStarts.set(client, ids)
  }

  cancel(client: object, requestId: string): void {
    this.blockStart(client, requestId)
    const read = this.active.get(client)
    const pcm = this.activePcm.get(client)
    if (read?.id !== requestId && pcm?.id !== requestId) return
    if (pcm?.id === requestId) {
      if (!pcm.failed && pcm.supported !== false) this.reportPcm(pcm, 'cancelled')
      pcm.controller.abort()
      pcm.rejectInitialization(new Error('Speech PCM request cancelled.'))
      if (pcm.stream) this.drainPcm(client, pcm)
      else {
        this.detachPcm(client, pcm)
        pcm.initializing.catch(() => undefined)
      }
      return
    }
    if (!read || read.id !== requestId) return
    this.detach(client, read)
    if (!read.metrics.failureReported) {
      read.metrics.failureReported = true
      this.report({
        event: 'cancelled',
        requestId,
        providerKind: read.metrics.providerKind,
        cacheHit: read.metrics.cacheHit,
        segmentCount: read.metrics.segmentCount,
        latencyMs: Date.now() - read.startedAt
      })
    }
    read.controller.abort()
    // Between pulls there is no pending command, but the iterator still owns the worker.
    const cleanup = read.stream.return('')
    this.draining.add(cleanup)
    const settled = (): void => {
      this.draining.delete(cleanup)
    }
    void cleanup.then(settled, settled)
  }

  async close(): Promise<void> {
    this.closed = true
    for (const [client, read] of this.active) this.cancel(client, read.id)
    for (const [client, read] of this.activePcm) this.cancel(client, read.id)
    await Promise.allSettled(this.draining)
  }
}
