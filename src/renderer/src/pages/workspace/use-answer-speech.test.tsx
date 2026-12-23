// @vitest-environment jsdom
import { act, renderHook, cleanup, type RenderHookResult } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  SpeechPcmChunkRequest,
  SpeechPcmChunkResult,
  SpeechSegmentRequest,
  SpeechSegmentResult
} from '../../../../shared/speech-answer'
import { useAnswerSpeech } from './use-answer-speech'

const readAnswerSegment = vi.fn<(request: SpeechSegmentRequest) => Promise<SpeechSegmentResult>>()
const cancelReadAnswer = vi.fn().mockResolvedValue(undefined)
const play = vi.fn()
const pause = vi.fn()
const audios: TestAudio[] = []
class TestAudio {
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  pause = pause
  play = play
  removeAttribute = vi.fn()
  constructor(public src: string) {
    audios.push(this)
  }
}

const sources: TestSource[] = []
const contexts: TestAudioContext[] = []
class TestSource {
  onended: (() => void) | null = null
  buffer = { duration: 0 }
  connect = vi.fn()
  disconnect = vi.fn()
  start = vi.fn()
  stop = vi.fn()
  constructor() {
    sources.push(this)
  }
}
class TestAudioContext {
  constructor() {
    contexts.push(this)
  }
  currentTime = 0
  state: AudioContextState = 'running'
  destination = {}
  resume = vi.fn(async () => undefined)
  close = vi.fn(async () => {
    this.state = 'closed'
  })
  createBuffer = vi.fn(() => ({
    duration: 0,
    copyToChannel: vi.fn()
  }))
  createBufferSource = vi.fn(() => new TestSource())
}
const page = (request: SpeechSegmentRequest, isLast: boolean): SpeechSegmentResult => ({
  requestId: request.requestId,
  messageId: 'message-1',
  sequence: request.sequence,
  audioBase64: 'AQ==',
  isLast
})
type Props = { scope: string; enabled: boolean }
const mount = (): RenderHookResult<ReturnType<typeof useAnswerSpeech>, Props> =>
  renderHook<ReturnType<typeof useAnswerSpeech>, Props>(
    ({ scope, enabled }) => useAnswerSpeech(scope, enabled),
    { initialProps: { scope: 'session:branch-a', enabled: true } }
  )
const start = async (result: {
  current: ReturnType<typeof useAnswerSpeech>
}): Promise<{ reading: Promise<void> }> => {
  let reading!: Promise<void>
  await act(async () => {
    reading = result.current.read('message-1', 'Answer text')
  })
  return { reading }
}

beforeEach(() => {
  audios.length = 0
  sources.length = 0
  contexts.length = 0
  vi.clearAllMocks()
  play.mockReset().mockResolvedValue(undefined)
  readAnswerSegment.mockReset().mockImplementation(async (request) => page(request, true))
  vi.stubGlobal('api', { speech: { readAnswerSegment, cancelReadAnswer } })
  vi.stubGlobal('AudioContext', TestAudioContext)
  vi.stubGlobal('Audio', TestAudio)
  let n = 0
  vi.stubGlobal('URL', { createObjectURL: vi.fn(() => `blob:${++n}`), revokeObjectURL: vi.fn() })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('useAnswerSpeech', () => {
  it('uses Web Audio for a supported PCM stream and does not request WAV segments', async () => {
    const readAnswerPcmChunk =
      vi.fn<(request: SpeechPcmChunkRequest) => Promise<SpeechPcmChunkResult>>()
    readAnswerPcmChunk
      .mockResolvedValueOnce({
        supported: true,
        requestId: '00000000-0000-4000-8000-000000000001',
        messageId: 'message-1',
        sequence: 0,
        pcmBase64: 'AQIDBA==',
        sampleRate: 24_000,
        channels: 1,
        isLast: false
      })
      .mockResolvedValueOnce({
        supported: true,
        requestId: '00000000-0000-4000-8000-000000000001',
        messageId: 'message-1',
        sequence: 1,
        pcmBase64: '',
        sampleRate: 24_000,
        channels: 1,
        isLast: true
      })
    vi.stubGlobal('crypto', { randomUUID: () => '00000000-0000-4000-8000-000000000001' })
    vi.stubGlobal('api', { speech: { readAnswerPcmChunk, readAnswerSegment, cancelReadAnswer } })
    const { result } = mount()
    const { reading } = await start(result)
    expect(contexts[0].close).not.toHaveBeenCalled()
    await act(async () => {
      sources[0].onended?.()
      await reading
    })
    expect(contexts[0].close).toHaveBeenCalledOnce()
    expect(sources[0].disconnect).toHaveBeenCalledOnce()
    expect(readAnswerPcmChunk).toHaveBeenCalledTimes(2)
    expect(readAnswerSegment).not.toHaveBeenCalled()
    expect(play).toHaveBeenCalledBefore(readAnswerPcmChunk)
    expect(sources).toHaveLength(1)
    expect(sources[0]?.start).toHaveBeenCalledOnce()
    expect(result.current.readingStatus).toBe('idle')
  })

  it('does not dispatch audio or fall back after stopping while waiting for the first PCM response', async () => {
    const pending = Promise.withResolvers<SpeechPcmChunkResult>()
    const readAnswerPcmChunk = vi
      .fn<(request: SpeechPcmChunkRequest) => Promise<SpeechPcmChunkResult>>()
      .mockReturnValue(pending.promise)
    vi.stubGlobal('api', { speech: { readAnswerPcmChunk, readAnswerSegment, cancelReadAnswer } })
    const { result } = mount()
    const { reading } = await start(result)
    const request = readAnswerPcmChunk.mock.calls[0][0]
    act(() => result.current.stop())
    await reading
    await act(async () =>
      pending.resolve({
        supported: false,
        requestId: request.requestId,
        messageId: 'message-1',
        sequence: 0
      })
    )
    expect(contexts[0].close).toHaveBeenCalledOnce()
    expect(readAnswerSegment).not.toHaveBeenCalled()
    expect(sources).toHaveLength(0)
  })

  it('falls back before requesting PCM if the Web Audio context cannot resume', async () => {
    const readAnswerPcmChunk = vi.fn()
    class BlockedContext extends TestAudioContext {
      override resume = vi.fn(async () => {
        throw new Error('playback unavailable')
      })
    }
    vi.stubGlobal('AudioContext', BlockedContext)
    vi.stubGlobal('api', { speech: { readAnswerPcmChunk, readAnswerSegment, cancelReadAnswer } })
    const { result } = mount()
    const { reading } = await start(result)
    expect(readAnswerPcmChunk).not.toHaveBeenCalled()
    expect(readAnswerSegment).toHaveBeenCalledOnce()
    await act(async () => {
      audios[0].onended?.()
      await reading
    })
    expect(contexts[0].close).toHaveBeenCalledOnce()
  })

  it('never starts a disabled read', async () => {
    const { result, rerender } = mount()
    rerender({ scope: 'session:branch-a', enabled: false })
    await start(result)
    expect(readAnswerSegment).not.toHaveBeenCalled()
    expect(audios).toHaveLength(0)
  })
  it('primes synchronously, plays before the next response and only pulls one segment ahead', async () => {
    const { result } = mount()
    const first = Promise.withResolvers<SpeechSegmentResult>()
    const second = Promise.withResolvers<SpeechSegmentResult>()
    readAnswerSegment.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { reading } = await start(result)
    const initial = readAnswerSegment.mock.calls[0][0]
    expect(initial).toEqual({
      requestId: expect.any(String),
      messageId: 'message-1',
      content: 'Answer text',
      sequence: 0
    })
    expect(play).toHaveBeenCalledBefore(readAnswerSegment)
    expect(play).toHaveBeenCalledTimes(1)
    expect(audios[0].src).toBe('blob:1')
    expect(result.current.readingStatus).toBe('loading')
    await act(async () => first.resolve(page(initial, false)))
    expect(result.current.readingStatus).toBe('playing')
    expect(audios[0].src).toBe('blob:2')
    expect(readAnswerSegment.mock.calls[1][0]).toEqual({
      requestId: initial.requestId,
      sequence: 1
    })
    await act(async () => second.resolve(page(readAnswerSegment.mock.calls[1][0], false)))
    expect(readAnswerSegment).toHaveBeenCalledTimes(2)
    await act(async () => audios[0].onended?.())
    expect(audios[0].src).toBe('blob:3')
    expect(readAnswerSegment.mock.calls[2][0]).toEqual({
      requestId: initial.requestId,
      sequence: 2
    })
    await act(async () => audios[0].onended?.())
    expect(audios[0].src).toBe('blob:4')
    await act(async () => {
      audios[0].onended?.()
      await reading
    })
    expect(result.current.readingStatus).toBe('idle')
    expect(audios).toHaveLength(1)
    expect(play).toHaveBeenCalledTimes(4)
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(4)
    expect(cancelReadAnswer).not.toHaveBeenCalled()
  })
  it.each(['loading', 'playing', 'waiting', 'error'])(
    'cleans up %s on a same-session branch switch',
    async (phase) => {
      const { result, rerender } = mount()
      const pending = Promise.withResolvers<SpeechSegmentResult>()
      if (phase === 'error') readAnswerSegment.mockRejectedValueOnce(new Error('failed'))
      else if (phase !== 'loading')
        readAnswerSegment.mockImplementationOnce(async (request) => page(request, false))
      readAnswerSegment.mockReturnValueOnce(pending.promise)
      const { reading } = await start(result)
      if (phase === 'waiting') await act(async () => audios[0].onended?.())
      rerender({ scope: 'session:branch-a', enabled: true })
      expect(result.current.readingStatus).toBe(phase === 'waiting' ? 'loading' : phase)
      rerender({ scope: 'session:branch-b', enabled: true })
      await reading
      expect(result.current.readingStatus).toBe('idle')
      expect(result.current.failedMessageId).toBeUndefined()
      expect(result.current.readingMessageId).toBeUndefined()
      expect(cancelReadAnswer).toHaveBeenCalledExactlyOnceWith(
        readAnswerSegment.mock.calls[0][0].requestId
      )
      const calls = play.mock.calls.length
      await act(async () => pending.resolve(page(readAnswerSegment.mock.calls.at(-1)![0], true)))
      expect(play).toHaveBeenCalledTimes(calls)
      expect(audios[0].onended).toBeNull()
      expect(pause).toHaveBeenCalled()
    }
  )
  it('settles stop during playback without playing a prefetched segment', async () => {
    const { result } = mount()
    readAnswerSegment.mockImplementation(async (request) => page(request, false))
    const { reading } = await start(result)
    await act(async () => {
      result.current.stop()
      await reading
    })
    expect(readAnswerSegment).toHaveBeenCalledTimes(2)
    expect(play).toHaveBeenCalledTimes(2)
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2)
    expect(URL.revokeObjectURL).toHaveBeenLastCalledWith('blob:2')
    expect(result.current.readingStatus).toBe('idle')
  })
  it('finishes current playback before showing a prefetch failure, then retries in one click', async () => {
    const { result } = mount()
    readAnswerSegment
      .mockImplementationOnce(async (request) => page(request, false))
      .mockRejectedValueOnce(new Error('offline'))
    const { reading } = await start(result)
    expect(result.current.readingStatus).toBe('playing')
    await act(async () => {
      audios[0].onended?.()
      await reading
    })
    expect(result.current.failedMessageId).toBe('message-1')
    const retry = await start(result)
    expect(result.current.failedMessageId).toBeUndefined()
    expect(result.current.readingStatus).toBe('playing')
    await act(async () => {
      audios[1].onended?.()
      await retry.reading
    })
  })
  it('releases the URL on playback rejection and clears the failed state on stop', async () => {
    play.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('autoplay blocked'))
    const { result } = mount()
    const { reading } = await start(result)
    await reading
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2)
    expect(URL.revokeObjectURL).toHaveBeenLastCalledWith('blob:2')
    expect(result.current.readingStatus).toBe('error')
    expect(result.current.failedMessageId).toBe('message-1')
    act(() => result.current.stop())
    expect(result.current.readingStatus).toBe('idle')
    expect(result.current.failedMessageId).toBeUndefined()
  })
  it('releases the player on media errors even if play() is still pending', async () => {
    play.mockResolvedValueOnce(undefined).mockReturnValueOnce(new Promise(() => {}))
    const { result } = mount()
    const { reading } = await start(result)
    await act(async () => {
      audios[0].onerror?.()
      await reading
    })
    expect(result.current.readingStatus).toBe('error')
    expect(cancelReadAnswer).toHaveBeenCalledOnce()
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2)
    expect(URL.revokeObjectURL).toHaveBeenLastCalledWith('blob:2')
  })
  it('stops on capability loss and ignores late audio', async () => {
    const { result, rerender } = mount()
    const { reading } = await start(result)
    rerender({ scope: 'session:branch-a', enabled: false })
    await reading
    expect(result.current.readingStatus).toBe('idle')
    expect(cancelReadAnswer).toHaveBeenCalledOnce()
    expect(audios[0].onended).toBeNull()
  })
  it('ignores a replaced request and cancels on unmount', async () => {
    const { result, unmount } = mount()
    const pending = Promise.withResolvers<SpeechSegmentResult>()
    readAnswerSegment.mockReturnValueOnce(pending.promise)
    const old = await start(result)
    const active = await start(result)
    await old.reading
    await act(async () => pending.resolve(page(readAnswerSegment.mock.calls[0][0], false)))
    expect(result.current.readingStatus).toBe('playing')
    expect(URL.createObjectURL).toHaveBeenCalledTimes(3)
    unmount()
    await active.reading
    expect(cancelReadAnswer).toHaveBeenCalledTimes(2)
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3)
  })
})
