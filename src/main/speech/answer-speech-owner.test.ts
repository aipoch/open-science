import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { encodeWav } from '@aipoch/speech'
import { forkSpeechProcess } from '@aipoch/research-film'
import { MAX_SPEECH_SEGMENT_BYTES, type SpeechSegmentRequest } from '../../shared/speech-answer'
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
  const owner = new AnswerSpeechOwner({ resolve }, { acquireUse: vi.fn() }, transport)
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
        { acquireUse },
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
