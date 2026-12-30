import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { encodeWav } from '@aipoch/speech'
import { forkSpeechProcess } from '@aipoch/research-film'
import {
  MAX_SPEECH_SEGMENT_BYTES,
  speechSegmentRequestSchema,
  type SpeechPcmChunkRequest,
  type SpeechPcmChunkResult,
  type SpeechSegmentRequest
} from '../../shared/speech-answer'
import { AnswerSpeechOwner } from './answer-speech-owner'

vi.mock('@aipoch/research-film', async (original) => ({
  ...(await original<typeof import('@aipoch/research-film')>()),
  forkSpeechProcess: vi.fn()
}))
const request = (
  content = 'a'.repeat(600)
): Extract<SpeechSegmentRequest, { content: string }> => ({
  requestId: randomUUID(),
  messageId: 'message',
  content,
  sequence: 0 as const
})
const response = (length = 24): Response =>
  new Response(new Uint8Array(encodeWav(new Float32Array(length).fill(0.25), 24000)))
const remote = (
  length = 24
): { owner: AnswerSpeechOwner; transport: Mock<typeof fetch>; resolve: Mock } => {
  const transport = vi.fn<typeof fetch>(async () => response(length))
  const resolve = vi.fn(async () => ({
    kind: 'external' as const,
    revision: 'revision',
    label: 'voice',
    speech: {
      kind: 'remote-http' as const,
      style: 'audio-speech' as const,
      endpoint: 'https://speech.example.test/v1/audio/speech',
      model: 'model',
      voice: 'voice'
    }
  }))
  const owner = new AnswerSpeechOwner(
    { resolve },
    {
      acquireUse: vi.fn(),
      getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never)
    },
    transport
  )
  return { owner, transport, resolve }
}
const client = {}
const signal = new AbortController().signal

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('answer speech pulls', () => {
  it('pulls six 30-second segments over the old aggregate limit using one voice and one host POST per pull', async () => {
    const { owner, transport, resolve } = remote(24000 * 30)
    const paragraphs = Array.from({ length: 6 }, (_, index) => 'a'.repeat(300) + index + '.')
    const first = request(paragraphs.join('\n\n'))
    let bytes = 0
    for (const [sequence, paragraph] of paragraphs.entries()) {
      const pull: SpeechSegmentRequest =
        sequence === 0 ? first : { requestId: first.requestId, sequence }
      const result = await owner.readSegment(client, pull, signal)
      expect(result).toMatchObject({
        requestId: first.requestId,
        messageId: first.messageId,
        sequence,
        isLast: sequence === 5
      })
      expect(transport).toHaveBeenCalledTimes(sequence + 1)
      const [url, init] = transport.mock.calls[sequence]
      expect(url).toBe('https://speech.example.test/v1/audio/speech')
      expect(JSON.parse(String(init?.body)).input).toBe(paragraph)
      bytes += Buffer.byteLength(result.audioBase64, 'base64')
    }
    expect(bytes).toBeGreaterThan(MAX_SPEECH_SEGMENT_BYTES)
    expect(resolve).toHaveBeenCalledExactlyOnceWith('assistant')
    await expect(
      owner.readSegment(client, { requestId: first.requestId, sequence: 6 }, signal)
    ).rejects.toThrow()
    await owner.close()
  })
  it('checks text and pull budgets before synthesis and bounds each WAV independently', async () => {
    const { owner, transport } = remote(MAX_SPEECH_SEGMENT_BYTES / 2)
    for (const content of [
      '```js\nsecret()\n```',
      'a'.repeat(50001),
      ('a'.repeat(300) + '\n\n').repeat(129)
    ]) {
      await expect(owner.readSegment(client, request(content), signal)).rejects.toThrow()
    }
    expect(transport).not.toHaveBeenCalled()
    await expect(owner.readSegment(client, request(), signal)).rejects.toThrow('playback limits')
    await owner.close()
  })
  it('isolates clients even with identical request IDs and rejects duplicate or out-of-order pulls', async () => {
    const { owner, transport } = remote()
    const first = request()
    const next = { requestId: first.requestId, sequence: 1 }
    const other = {}
    const pending = owner.readSegment(client, first, signal)
    await expect(owner.readSegment(client, first, signal)).rejects.toThrow()
    await pending
    await expect(owner.readSegment(other, next, signal)).rejects.toThrow()
    await expect(owner.readSegment(client, { ...next, sequence: 2 }, signal)).rejects.toThrow()
    await owner.readSegment(other, first, signal)
    owner.cancel(other, first.requestId)
    await expect(owner.readSegment(other, next, signal)).rejects.toThrow()
    const last = owner.readSegment(client, next, signal)
    await expect(owner.readSegment(client, next, signal)).rejects.toThrow()
    await expect(last).resolves.toMatchObject({ isLast: true })
    expect(transport).toHaveBeenCalledTimes(3)
    await owner.close()
  })
  it('cancels a pending prefetch without affecting a replacement and rejects early cancellation', async () => {
    const { owner, transport } = remote()
    const first = request()
    const early = request()
    owner.cancel(client, early.requestId)
    await expect(owner.readSegment(client, early, signal)).rejects.toThrow()
    expect(transport).not.toHaveBeenCalled()
    await owner.readSegment(client, first, signal)
    const started = Promise.withResolvers<AbortSignal>()
    transport.mockImplementationOnce(
      async (_, init) =>
        new Promise((_, reject) => {
          const abort = init!.signal!
          abort.addEventListener('abort', () => reject(abort.reason), { once: true })
          started.resolve(abort)
        })
    )
    const pending = owner.readSegment(client, { requestId: first.requestId, sequence: 1 }, signal)
    const cancelled = expect(pending).rejects.toThrow()
    const abort = await started.promise
    const replacement = owner.readSegment(client, request('new'), signal)
    expect(abort.aborted).toBe(true)
    await cancelled
    await expect(replacement).resolves.toMatchObject({ isLast: true })
    await owner.close()
  })
})

const pullAll = async (
  owner: AnswerSpeechOwner,
  caller: object,
  first: Extract<SpeechSegmentRequest, { content: string }>,
  signal: AbortSignal = new AbortController().signal
): Promise<Awaited<ReturnType<AnswerSpeechOwner['readSegment']>>[]> => {
  const results: Awaited<ReturnType<AnswerSpeechOwner['readSegment']>>[] = []
  let request: SpeechSegmentRequest = first
  while (true) {
    const result = await owner.readSegment(caller, request, signal)
    results.push(result)
    if (result.isLast) return results
    request = { requestId: first.requestId, sequence: result.sequence + 1 }
  }
}

describe('answer speech cache and metrics', () => {
  it('reuses a complete answer without another provider request', async () => {
    const { transport, resolve } = remote()
    const metrics = vi.fn()
    const owner = new AnswerSpeechOwner(
      { resolve },
      {
        acquireUse: vi.fn(),
        getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never)
      },
      transport,
      metrics
    )
    const first = request('Repeat this completed answer.')
    const firstResults = await pullAll(owner, {}, first)
    const requestCount = transport.mock.calls.length
    const secondResults = await pullAll(owner, {}, request('Repeat this completed answer.'))

    expect(
      secondResults.map(({ audioBase64, sequence, isLast }) => ({ audioBase64, sequence, isLast }))
    ).toEqual(
      firstResults.map(({ audioBase64, sequence, isLast }) => ({ audioBase64, sequence, isLast }))
    )
    expect(transport).toHaveBeenCalledTimes(requestCount)
    expect(metrics).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'first-segment', cacheHit: true })
    )
    expect(metrics).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'completed', cacheHit: true })
    )
    await owner.close()
  })

  it('invalidates the cache when the voice identity changes', async () => {
    const { transport, resolve } = remote()
    const owner = new AnswerSpeechOwner(
      { resolve },
      {
        acquireUse: vi.fn(),
        getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never)
      },
      transport
    )
    const content = 'The same answer with two voices.'
    await pullAll(owner, {}, request(content))
    resolve.mockResolvedValueOnce({
      kind: 'external',
      revision: 'revision',
      label: 'other voice',
      speech: {
        kind: 'remote-http',
        style: 'audio-speech',
        endpoint: 'https://speech.example.test/v1/audio/speech',
        model: 'model',
        voice: 'other-voice'
      }
    })
    await pullAll(owner, {}, request(content))
    expect(transport).toHaveBeenCalledTimes(2)
    await owner.close()
  })

  it('does not cache a failed multi-segment synthesis', async () => {
    const { transport, resolve } = remote()
    transport.mockImplementationOnce(async () => response())
    transport.mockRejectedValueOnce(new Error('provider failed'))
    const owner = new AnswerSpeechOwner(
      { resolve },
      {
        acquireUse: vi.fn(),
        getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never)
      },
      transport
    )
    const content = 'a'.repeat(600)
    await expect(pullAll(owner, {}, request(content))).rejects.toThrow()
    transport.mockImplementation(async () => response())
    await pullAll(owner, {}, request(content))
    expect(transport).toHaveBeenCalledTimes(4)
    await owner.close()
  })

  it('does not cache a request cancelled during synthesis', async () => {
    const { transport, resolve } = remote()
    transport.mockImplementationOnce(
      async (_input, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), {
            once: true
          })
        })
    )
    const owner = new AnswerSpeechOwner(
      { resolve },
      {
        acquireUse: vi.fn(),
        getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never)
      },
      transport
    )
    const caller = {}
    const first = request('cancel this answer')
    const pending = owner.readSegment(caller, first, new AbortController().signal)
    await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce())
    owner.cancel(caller, first.requestId)
    await expect(pending).rejects.toThrow()
    transport.mockImplementation(async () => response())
    await pullAll(owner, caller, request('cancel this answer'))
    expect(transport).toHaveBeenCalledTimes(2)
    await owner.close()
  })

  it('does not retain a cache candidate after the 16 MiB budget is exceeded', async () => {
    const { resolve } = remote()
    const transport = vi.fn<typeof fetch>(async () => response(3_000_000))
    const owner = new AnswerSpeechOwner(
      { resolve },
      {
        acquireUse: vi.fn(),
        getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never)
      },
      transport
    )
    const content = ['a'.repeat(300), 'b'.repeat(300), 'c'.repeat(300)].join('\n\n')
    await pullAll(owner, {}, request(content))
    const firstRequestCount = transport.mock.calls.length
    await pullAll(owner, {}, request(content))
    expect(firstRequestCount).toBe(3)
    expect(transport).toHaveBeenCalledTimes(6)
    await owner.close()
  })

  it('invalidates local cache entries when the installed model revision changes', async () => {
    let revision = 'kokoro-revision-1'
    const acquireUse = vi.fn(async () => ({
      assets: [
        {
          file: 'model_quantized.onnx',
          path: '/models/model_quantized.onnx',
          size: 1,
          sha256: 'model'
        }
      ],
      revision,
      release: vi.fn()
    }))
    const getSnapshot = vi.fn(async () => ({ installedRevision: revision }) as never)
    const makeChild = (): EventEmitter & {
      kill: ReturnType<typeof vi.fn>
      send: ReturnType<typeof vi.fn>
    } => {
      const child = new EventEmitter() as EventEmitter & {
        kill: ReturnType<typeof vi.fn>
        send: ReturnType<typeof vi.fn>
      }
      child.kill = vi.fn(() => child.emit('exit', 0))
      child.send = vi.fn(() => {
        child.emit('message', {
          kind: 'speech-result',
          lane: 0,
          audio: { sampleRate: 24_000, samples: new Float32Array([0.1]) }
        })
      })
      return child
    }
    vi.mocked(forkSpeechProcess).mockImplementation(makeChild as never)
    const owner = new AnswerSpeechOwner(
      { resolve: async () => ({ kind: 'local' }) },
      { acquireUse, getSnapshot },
      vi.fn()
    )
    const content = 'The same local answer.'
    await pullAll(owner, {}, request(content))
    revision = 'kokoro-revision-2'
    await pullAll(owner, {}, request(content))
    expect(getSnapshot).toHaveBeenCalledTimes(2)
    expect(acquireUse).toHaveBeenCalledTimes(2)
    expect(forkSpeechProcess).toHaveBeenCalledTimes(2)
    await owner.close()
  })

  it('binds the actual worker voice to the local cache identity and rejects renderer voice overrides', async () => {
    const messages: { text: string; input: { voice: string } }[] = []
    vi.mocked(forkSpeechProcess).mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        kill: (): boolean => child.emit('exit', 0),
        send: (message: (typeof messages)[number]): void => {
          messages.push(message)
          child.emit('message', {
            kind: 'speech-result',
            lane: 0,
            audio: { sampleRate: 24000, samples: Float32Array.of(0.1) }
          })
        }
      })
      return child as never
    })
    const net = vi.fn()
    let language: 'es' | 'ja' = 'es'
    let revision = 'current'
    const release = vi.fn()
    const resolve = vi.fn(async () => ({ kind: 'local' as const, language }))
    const owner = new AnswerSpeechOwner(
      { resolve },
      {
        acquireUse: async () => ({
          revision,
          assets: [
            {
              file: 'model_quantized.onnx',
              path: '/fixture/model_quantized.onnx',
              size: 1,
              sha256: 'test'
            }
          ],
          release
        }),
        getSnapshot: async () => ({ installedRevision: 'current' }) as never
      },
      net
    )
    const repeat = (): ReturnType<typeof pullAll> => pullAll(owner, client, request('AI'))
    await repeat()
    await repeat()
    language = 'ja'
    await repeat()
    language = 'es'
    await repeat()
    expect(messages.map((m) => m.input.voice)).toEqual(['ef_dora', 'jf_alpha'])
    expect(
      speechSegmentRequestSchema.safeParse({ ...request('content'), localPreviewLanguage: 'zh' })
        .success
    ).toBe(false)
    revision = 'changed'
    await expect(pullAll(owner, client, request('new content'))).rejects.toThrow('changed')
    expect(release).toHaveBeenCalledTimes(3)
    expect(net).not.toHaveBeenCalled()
    await owner.close()
  })

  it('evicts the least recently used answer after three cached answers', async () => {
    const { transport, resolve } = remote()
    const owner = new AnswerSpeechOwner(
      { resolve },
      {
        acquireUse: vi.fn(),
        getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never)
      },
      transport
    )
    for (const content of ['answer-a', 'answer-b', 'answer-c'])
      await pullAll(owner, {}, request(content))
    await pullAll(owner, {}, request('answer-a'))
    await pullAll(owner, {}, request('answer-d'))
    await pullAll(owner, {}, request('answer-b'))
    expect(transport).toHaveBeenCalledTimes(5)
    await owner.close()
  })

  it('expires cached answers after ten minutes', async () => {
    vi.useFakeTimers()
    const { transport, resolve } = remote()
    const owner = new AnswerSpeechOwner(
      { resolve },
      {
        acquireUse: vi.fn(),
        getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never)
      },
      transport
    )
    await pullAll(owner, {}, request('short-lived answer'))
    vi.advanceTimersByTime(10 * 60_000 + 1)
    await pullAll(owner, {}, request('short-lived answer'))
    expect(transport).toHaveBeenCalledTimes(2)
    await owner.close()
  })

  it('reports only redacted speech metrics', async () => {
    const { transport, resolve } = remote()
    const metrics = vi.fn()
    const owner = new AnswerSpeechOwner(
      { resolve },
      {
        acquireUse: vi.fn(),
        getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never)
      },
      transport,
      metrics
    )
    const content = 'private answer text that must not be logged'
    await pullAll(owner, {}, request(content))
    expect(JSON.stringify(metrics.mock.calls)).not.toContain(content)
    expect(metrics).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'first-segment', providerKind: 'external' })
    )
    await owner.close()
  })
})

describe('answer speech provider PCM streaming', () => {
  const localModels = {
    acquireUse: vi.fn(),
    getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never)
  }
  const request = (
    content = 'Stream this answer.'
  ): Extract<SpeechSegmentRequest, { content: string }> => ({
    requestId: randomUUID(),
    messageId: 'message',
    content,
    sequence: 0 as const
  })
  const sse = (output: unknown): string =>
    `event:result\ndata:${JSON.stringify({ output })}\r\n\r\n`

  it('writes completed PCM playback into the shared answer cache', async () => {
    const first = Buffer.from([0, 64]).toString('base64')
    const transport = vi.fn<typeof fetch>(
      async () =>
        new Response(
          `${sse({ type: 'sentence-synthesis', audio: { data: first } })}${sse({ finish_reason: 'stop' })}`
        )
    )
    const resolve = vi.fn(async () => ({
      kind: 'external' as const,
      revision: 'revision',
      label: 'bailian',
      speech: {
        kind: 'remote-http' as const,
        style: 'bailian' as const,
        endpoint:
          'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
        model: 'qwen-audio-3.1-tts-flash',
        voice: 'longanhuan_v3.1',
        apiKey: 'key'
      }
    }))
    const owner = new AnswerSpeechOwner({ resolve }, localModels, transport)
    const content = 'Cache this streamed answer.'
    const firstRequest = request(content)
    const firstChunk = await owner.readPcmChunk(client, firstRequest, new AbortController().signal)
    expect(firstChunk).toMatchObject({ supported: true, isLast: false })
    const last = await owner.readPcmChunk(
      client,
      { requestId: firstRequest.requestId, sequence: 1 },
      new AbortController().signal
    )
    expect(last).toMatchObject({ supported: true, isLast: true })
    expect(transport).toHaveBeenCalledOnce()

    const secondRequest = request(content)
    await expect(
      owner.readPcmChunk(client, secondRequest, new AbortController().signal)
    ).resolves.toEqual({
      supported: false,
      requestId: secondRequest.requestId,
      messageId: secondRequest.messageId,
      sequence: 0
    })
    await expect(
      owner.readSegment(client, { ...secondRequest, sequence: 0 }, new AbortController().signal)
    ).resolves.toMatchObject({ isLast: true })
    expect(transport).toHaveBeenCalledOnce()
    await owner.close()
  })

  it.each(['bailian', 'volcengine'] as const)(
    'rejects concurrent PCM pulls for %s before consuming another provider chunk',
    async (style) => {
      const chunk = Buffer.from([0, 64]).toString('base64')
      const end =
        style === 'bailian'
          ? sse({ finish_reason: 'stop' })
          : '{"event":"final","reason":"TTS_STREAM_FINAL_REASON_CLOSED","is_final":true}\n'
      const frame =
        style === 'bailian'
          ? sse({ type: 'sentence-synthesis', audio: { data: chunk } })
          : `{"event":"audio","audio":"${chunk}"}\n`
      let writer!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          writer = controller
        }
      })
      const transport = vi.fn<typeof fetch>(async () => new Response(body))
      const resolve = vi.fn(async () => ({
        kind: 'external' as const,
        revision: 'revision',
        label: style,
        speech: {
          kind: 'remote-http' as const,
          style,
          endpoint:
            style === 'bailian'
              ? 'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer'
              : 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/voice_1/streaming',
          model: style === 'bailian' ? 'qwen-audio-3.1-tts-flash' : 'doubao-seed-tts-3.0',
          voice: style === 'bailian' ? 'longanhuan_v3.1' : 'voice_1',
          apiKey: 'key'
        }
      }))
      const owner = new AnswerSpeechOwner({ resolve }, localModels, transport)
      const first = request('Concurrent streamed answer.')
      writer.enqueue(Buffer.from(frame))
      await expect(
        owner.readPcmChunk(client, first, new AbortController().signal)
      ).resolves.toMatchObject({
        supported: true,
        sequence: 0,
        isLast: false
      })
      const next = { requestId: first.requestId, sequence: 1 }
      const pending = owner.readPcmChunk(client, next, new AbortController().signal)
      await expect(owner.readPcmChunk(client, next, new AbortController().signal)).rejects.toThrow(
        'Unexpected speech PCM chunk request'
      )
      writer.enqueue(Buffer.from(end))
      await expect(pending).resolves.toMatchObject({ supported: true, sequence: 1, isLast: true })
      expect(transport).toHaveBeenCalledOnce()
      await owner.close()
    }
  )

  it('does not cache a cancelled PCM stream', async () => {
    const chunk = Buffer.from([0, 64]).toString('base64')
    const writers: ReadableStreamDefaultController<Uint8Array>[] = []
    const transport = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              writers.push(controller)
            }
          })
        )
    )
    const resolve = vi.fn(async () => ({
      kind: 'external' as const,
      revision: 'revision',
      label: 'bailian',
      speech: {
        kind: 'remote-http' as const,
        style: 'bailian' as const,
        endpoint:
          'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
        model: 'qwen-audio-3.1-tts-flash',
        voice: 'longanhuan_v3.1',
        apiKey: 'key'
      }
    }))
    const owner = new AnswerSpeechOwner({ resolve }, localModels, transport)
    const content = 'Cancel this streamed answer.'
    const first = request(content)
    const firstPull = owner.readPcmChunk(client, first, new AbortController().signal)
    await vi.waitFor(() => expect(writers).toHaveLength(1))
    writers[0].enqueue(Buffer.from(sse({ type: 'sentence-synthesis', audio: { data: chunk } })))
    await firstPull
    owner.cancel(client, first.requestId)
    const second = request(content)
    const secondPull = owner.readPcmChunk(client, second, new AbortController().signal)
    await vi.waitFor(() => expect(writers).toHaveLength(2))
    writers[1].enqueue(Buffer.from(sse({ type: 'sentence-synthesis', audio: { data: chunk } })))
    writers[1].enqueue(Buffer.from(sse({ finish_reason: 'stop' })))
    await expect(secondPull).resolves.toMatchObject({ supported: true, isLast: false })
    await expect(
      owner.readPcmChunk(client, { requestId: second.requestId, sequence: 1 }, signal)
    ).resolves.toMatchObject({ supported: true, isLast: true })
    expect(transport).toHaveBeenCalledTimes(2)
    await owner.close()
  })

  it('pulls Bailian PCM chunks without waiting for the final marker', async () => {
    const first = Buffer.alloc(14_400, 1).toString('base64')
    const cancel = vi.fn()
    let writer!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        writer = controller
      },
      cancel
    })
    writer.enqueue(Buffer.from(sse({ type: 'sentence-synthesis', audio: { data: first } })))
    const transport = vi.fn<typeof fetch>(async () => new Response(body))
    const resolve = vi.fn(async () => ({
      kind: 'external' as const,
      revision: 'revision',
      label: 'bailian',
      speech: {
        kind: 'remote-http' as const,
        style: 'bailian' as const,
        endpoint:
          'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
        model: 'qwen-audio-3.1-tts-flash',
        voice: 'longanhuan_v3.1',
        apiKey: 'key'
      }
    }))
    const owner = new AnswerSpeechOwner({ resolve }, localModels, transport)
    const client = {}
    const firstRequest = request()
    const firstChunk = await owner.readPcmChunk(client, firstRequest, new AbortController().signal)
    expect(firstChunk).toMatchObject({
      supported: true,
      sequence: 0,
      sampleRate: 24_000,
      channels: 1,
      isLast: false
    })
    expect(firstChunk.supported && Buffer.byteLength(firstChunk.pcmBase64, 'base64')).toBe(9600)
    const next = { requestId: firstRequest.requestId, sequence: 1 }
    await expect(owner.readPcmChunk({}, next, signal)).rejects.toThrow()
    const second = await owner.readPcmChunk(client, next, signal)
    expect(second.supported && Buffer.byteLength(second.pcmBase64, 'base64')).toBe(4800)
    writer.enqueue(Buffer.from(sse({ finish_reason: 'stop' })))
    const last = { ...next, sequence: 2 }
    await expect(owner.readPcmChunk(client, last, signal)).resolves.toMatchObject({
      supported: true,
      sequence: 2,
      pcmBase64: '',
      isLast: true
    })
    expect(body.locked).toBe(false)
    expect(cancel).toHaveBeenCalledOnce()
    await expect(owner.readPcmChunk(client, { ...last, sequence: 3 }, signal)).rejects.toThrow()
    expect(transport).toHaveBeenCalledOnce()
    await owner.close()
  })

  it('does not start a Provider request when cancelled while resolving settings', async () => {
    const resolver = Promise.withResolvers<{
      kind: 'external'
      revision: string
      label: string
      speech: {
        kind: 'remote-http'
        style: 'bailian'
        endpoint: string
        model: string
        voice: string
        apiKey: string
      }
    }>()
    const transport = vi.fn<typeof fetch>()
    const owner = new AnswerSpeechOwner({ resolve: () => resolver.promise }, localModels, transport)
    const client = {}
    const first = request()
    const pending = owner.readPcmChunk(client, first, new AbortController().signal)
    await expect(owner.readPcmChunk(client, first, signal)).rejects.toThrow('already used')
    owner.cancel(client, first.requestId)
    await expect(pending).rejects.toThrow('cancelled')
    resolver.resolve({
      kind: 'external',
      revision: 'revision',
      label: 'bailian',
      speech: {
        kind: 'remote-http',
        style: 'bailian',
        endpoint:
          'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
        model: 'qwen-audio-3.1-tts-flash',
        voice: 'longanhuan_v3.1',
        apiKey: 'key'
      }
    })
    await owner.close()
    expect(transport).not.toHaveBeenCalled()
  })

  it('keeps long answers segmented while streaming PCM chunks', async () => {
    const requests: string[] = []
    const resolve = vi.fn(async () => ({
      kind: 'external' as const,
      revision: 'revision',
      label: 'bailian',
      speech: {
        kind: 'remote-http' as const,
        style: 'bailian' as const,
        endpoint:
          'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
        model: 'qwen-audio-3.1-tts-flash',
        voice: 'longanhuan_v3.1',
        apiKey: 'key'
      }
    }))
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)).input.text)
      return new Response(
        `${sse({ type: 'sentence-synthesis', finish_reason: 'null', audio: { data: Buffer.from([0, 16]).toString('base64') } })}${sse({ finish_reason: 'stop', audio: { data: '' } })}`
      )
    })
    const owner = new AnswerSpeechOwner({ resolve }, localModels, transport)
    const results: SpeechPcmChunkResult[] = []
    const client = {}
    const first = request('a'.repeat(1_000))
    let next: SpeechPcmChunkRequest = first
    while (true) {
      const result = await owner.readPcmChunk(client, next, new AbortController().signal)
      if (result.supported) results.push(result)
      if (result.supported && result.isLast) break
      next = { requestId: first.requestId, sequence: next.sequence + 1 }
    }
    expect(requests.length).toBeGreaterThan(1)
    expect(requests.every((text) => text.length <= 480)).toBe(true)
    const last = results.at(-1)
    expect(last?.supported ? last.isLast : false).toBe(true)
    await owner.close()
  })

  it('keeps unsupported providers on the existing segment path', async () => {
    const transport = vi.fn<typeof fetch>()
    const owner = new AnswerSpeechOwner(
      { resolve: async () => ({ kind: 'local' }) },
      localModels,
      transport
    )
    const firstRequest = request()
    await expect(
      owner.readPcmChunk({}, firstRequest, new AbortController().signal)
    ).resolves.toEqual({
      supported: false,
      requestId: firstRequest.requestId,
      messageId: firstRequest.messageId,
      sequence: 0
    })
    expect(transport).not.toHaveBeenCalled()
    await owner.close()
  })
})

describe('Kokoro ownership', () => {
  it.each(['finished', 'disconnected', 'idle', 'shutdown', 'worker error'])(
    'reuses a single worker and releases scratch storage and lease on %s',
    async (reason) => {
      const release = vi.fn()
      const acquireUse = vi.fn(async () => ({
        revision: 'test',
        assets: [
          {
            file: 'model_quantized.onnx',
            path: '/models/model_quantized.onnx',
            size: 1,
            sha256: 'test'
          }
        ],
        release
      }))
      const child = Object.assign(new EventEmitter(), {
        kill: vi.fn((): boolean => child.emit('exit', 0)),
        send: vi.fn<(request: { input: { runtimeDirectory: string } }) => void>(() => {
          child.emit('message', {
            kind: 'speech-result',
            lane: 0,
            audio: { sampleRate: 24000, samples: new Float32Array([0.1]) }
          })
        })
      })
      vi.mocked(forkSpeechProcess).mockReturnValueOnce(child as never)
      const transport = vi.fn()
      const owner = new AnswerSpeechOwner(
        { resolve: async () => ({ kind: 'local' }) },
        { acquireUse, getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never) },
        transport
      )
      const caller = new AbortController()
      const first = request()
      const next = { requestId: first.requestId, sequence: 1 }
      if (reason === 'idle') vi.useFakeTimers()
      await expect(owner.readSegment(client, first, caller.signal)).resolves.toMatchObject({
        isLast: false
      })
      const directory = dirname(child.send.mock.calls[0][0].input.runtimeDirectory)
      expect(existsSync(directory)).toBe(true)
      expect(release).not.toHaveBeenCalled()
      if (reason === 'finished') {
        await expect(owner.readSegment(client, next, caller.signal)).resolves.toMatchObject({
          isLast: true
        })
        expect(child.send).toHaveBeenCalledTimes(2)
      } else {
        if (reason === 'disconnected') caller.abort()
        if (reason === 'idle') await vi.advanceTimersByTimeAsync(10 * 60000)
        if (reason === 'shutdown') await owner.close()
        if (reason === 'worker error') child.emit('error', new Error('failed'))
        await expect(owner.readSegment(client, next, signal)).rejects.toThrow()
        expect(child.send).toHaveBeenCalledOnce()
      }
      await owner.close()
      expect(transport).not.toHaveBeenCalled()
      expect(acquireUse).toHaveBeenCalledOnce()
      expect(forkSpeechProcess).toHaveBeenCalledOnce()
      expect(child.kill).toHaveBeenCalledOnce()
      expect(release).toHaveBeenCalledOnce()
      expect(existsSync(directory)).toBe(false)
    }
  )
})

it('uses the dedicated Mandarin lease, reuses only complete audio and rejects replay after removal', async () => {
  const messages: { input: { voice: string; threads: number; speed?: number }; text: string }[] = []
  vi.mocked(forkSpeechProcess).mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      kill: () => child.emit('exit', 0),
      send(message: (typeof messages)[number]) {
        messages.push(message)
        child.emit('message', {
          kind: 'speech-result',
          lane: 0,
          audio: { sampleRate: 24000, samples: Float32Array.of(0.15) }
        })
      }
    })
    return child as never
  })
  const base = { getSnapshot: vi.fn(), acquireUse: vi.fn() }
  const transport = vi.fn(),
    release = vi.fn()
  const chinese = {
    getSnapshot: vi.fn(async () => ({ availability: 'ready', installedRevision: 'v11' }) as never),
    acquireUse: vi.fn(async () => ({
      revision: 'v11',
      release,
      assets: [
        { file: 'model_zh_uint8.onnx', path: '/zh/model_zh_uint8.onnx', size: 123, sha256: 'test' }
      ]
    }))
  }
  const owner = new AnswerSpeechOwner(
    { resolve: async () => ({ kind: 'local', language: 'zh', voice: 'zm_009' }) },
    base,
    transport,
    undefined,
    chinese
  )
  try {
    const text = '以下是本次实验的主要结论，研究结果表明差异显著。'
    const first = request(text)
    await expect(owner.readPcmChunk(client, first, signal)).resolves.toMatchObject({
      supported: false
    })
    await pullAll(owner, client, first)
    await pullAll(owner, client, request(text))
    expect(messages.map((m) => m.text)).toEqual([
      '以下是本次实验的主要结论，',
      '研究结果表明差异显著。'
    ])
    expect(
      messages.every(
        (m) =>
          m.input.voice === 'zm_009' &&
          m.input.threads >= 1 &&
          m.input.threads <= 4 &&
          m.input.speed === 1.1
      )
    ).toBe(true)
    expect(chinese.acquireUse).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
    chinese.getSnapshot.mockResolvedValueOnce({ availability: 'notInstalled' } as never)
    await expect(pullAll(owner, client, request(text))).rejects.toThrow('Install')
    expect(base.getSnapshot).not.toHaveBeenCalled()
    expect(transport).not.toHaveBeenCalled()
  } finally {
    await owner.close()
  }
})

describe('PCM to segment handoff', () => {
  it('expires a probe without allowing a delayed WAV request to switch targets', async () => {
    vi.useFakeTimers()
    const { owner, resolve, transport } = remote()
    const first = request('guarded')
    resolve.mockResolvedValueOnce({ kind: 'local', language: 'zh', voice: 'zm_009' })
    await owner.readPcmChunk(client, first, signal)
    await vi.advanceTimersByTimeAsync(30001)
    await expect(owner.readSegment(client, first, signal)).rejects.toThrow('already used')
    expect(transport).not.toHaveBeenCalled()
    await owner.close()
  })
  it.each([
    'local',
    'different endpoint',
    'changed revision',
    'different text',
    'different message'
  ])('rejects %s changes before sending any text', async (change) => {
    const { owner, resolve, transport } = remote()
    const target = await resolve()
    const first = request('Private test text')
    resolve.mockResolvedValueOnce(
      change === 'local' ? { kind: 'local', language: 'zh', voice: 'zm_009' } : target
    )
    expect((await owner.readPcmChunk(client, first, signal)).supported).toBe(false)
    if (change === 'different endpoint')
      resolve.mockResolvedValueOnce({
        ...target,
        speech: { ...target.speech, endpoint: 'https://other.test/v1/audio/speech' }
      })
    if (change === 'changed revision')
      resolve.mockResolvedValueOnce({ ...target, revision: 'updated' })
    const pull = { ...first }
    if (change === 'different text') pull.content = 'other'
    if (change === 'different message') pull.messageId = 'other'
    await expect(owner.readSegment(client, pull, signal)).rejects.toThrow(/changed/)
    expect(transport).not.toHaveBeenCalled()
    await expect(owner.readSegment(client, first, signal)).rejects.toThrow()
    expect(transport).not.toHaveBeenCalled()
    await owner.close()
  })
  it('permits one matching fallback and rejects stale probes after cancellation or replacement', async () => {
    const { owner, transport } = remote()
    const old = request('old'),
      first = request('first'),
      last = request('last')
    await owner.readPcmChunk(client, old, signal)
    await owner.readPcmChunk(client, first, signal)
    await expect(owner.readSegment(client, old, signal)).rejects.toThrow()
    await expect(owner.readSegment(client, first, signal)).resolves.toMatchObject({ isLast: true })
    await expect(owner.readSegment(client, first, signal)).rejects.toThrow('already used')
    await owner.readPcmChunk(client, last, signal)
    owner.cancel(client, last.requestId)
    await expect(owner.readSegment(client, last, signal)).rejects.toThrow()
    expect(transport).toHaveBeenCalledOnce()
    await owner.close()
  })
})
