import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  createRemoteSpeechSynthesizer,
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
  MAX_SPEECH_SEGMENT_BYTES,
  type SpeechSegmentRequest,
  type SpeechSegmentResult
} from '../../shared/speech-answer'
import { extractSpeakableAnswer, splitSpeakableAnswer } from './answer-text'
import type { SpeechModelOwner } from '../settings/speech-model-owner'

type ActiveRead = {
  id: string
  messageId: string
  controller: AbortController
  stream: AsyncGenerator<string, string>
  sequence: number
  busy: boolean
  timer?: NodeJS.Timeout
  detach: () => void
}
type SpeechAudioReply = Extract<SpeechReply, { kind: 'speech-result' }>

const MAX_SPEAKABLE_ANSWER_CHARS = 50_000
const MAX_ANSWER_SECONDS = 3 * 60 * 60
// Even an 8 MiB, 8 kHz PCM16 segment plays in less than nine minutes.
const PULL_IDLE_MS = 10 * 60_000

const createLocalSynthesizer = async (
  models: Pick<LocalModelOwner, 'acquireUse'>,
  signal: AbortSignal
): Promise<{ synthesizer: SpeechSynthesizer; close: () => Promise<void> }> => {
  signal.throwIfAborted()
  const lease = await models.acquireUse()
  let temporaryDirectory: string | undefined
  let child: ReturnType<typeof forkSpeechProcess> | undefined
  try {
    signal.throwIfAborted()
    const model = lease.assets.find((asset) => asset.file === 'model_quantized.onnx')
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
            modelDirectory,
            runtimeDirectory: runtimePath,
            threads: 1
          }
        })
      })
    const synthesizer: SpeechSynthesizer = {
      identity: 'kokoro-js-1.2.1/af_heart/q8/speed-1',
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
  private readonly draining = new Set<Promise<unknown>>()
  // A Web cancellation can arrive before its first HTTP pull.
  private readonly cancelled = new WeakMap<object, Set<string>>()
  private closed = false

  constructor(
    private readonly speechModels: Pick<SpeechModelOwner, 'resolve'>,
    private readonly localModels: Pick<LocalModelOwner, 'acquireUse'>,
    private readonly transport: typeof fetch
  ) {}

  private async *generate(content: string, signal: AbortSignal): AsyncGenerator<string, string> {
    const text = extractSpeakableAnswer(content)
    if (!text || text.length > MAX_SPEAKABLE_ANSWER_CHARS)
      throw new Error('Invalid answer length for speech.')
    const segments = splitSpeakableAnswer(text)
    if (segments.length > MAX_SPEECH_ANSWER_SEGMENTS)
      throw new Error('The answer has too many speech segments.')
    const target = await this.speechModels.resolve('assistant')
    signal.throwIfAborted()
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
        local = await createLocalSynthesizer(this.localModels, signal)
        synthesizer = local.synthesizer
      } else {
        throw new Error('The selected speech service is unavailable.')
      }
      let seconds = 0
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
        // Returning the last segment runs cleanup without requiring a final empty pull.
        if (index === segments.length - 1) return audio
        yield audio
      }
      throw new Error('No speakable text.')
    } finally {
      await local?.close()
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
      if (current?.id === request.requestId || this.cancelled.get(client)?.has(request.requestId))
        throw new Error('Speech request already used.')
      if (current) this.cancel(client, current.id)
      const controller = new AbortController()
      const abort = (): void => this.cancel(client, request.requestId)
      current = {
        id: request.requestId,
        messageId: request.messageId,
        controller,
        stream: this.generate(request.content, controller.signal),
        sequence: 0,
        busy: false,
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

  private detach(client: object, read: ActiveRead): void {
    clearTimeout(read.timer)
    read.detach()
    if (this.active.get(client) === read) this.active.delete(client)
  }

  cancel(client: object, requestId: string): void {
    const ids = this.cancelled.get(client) ?? new Set<string>()
    ids.add(requestId)
    if (ids.size > 32) ids.delete(ids.values().next().value!)
    this.cancelled.set(client, ids)
    const read = this.active.get(client)
    if (read?.id !== requestId) return
    this.detach(client, read)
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
    await Promise.allSettled(this.draining)
  }
}
