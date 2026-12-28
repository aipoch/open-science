import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createRemoteSpeechPcmStream,
  createRemoteSpeechSynthesizer,
  remoteSpeechIdentity,
  type RemoteSpeechConfig
} from './remote-speech.js'
import { decodeWav } from './wav.js'

describe('streaming speech presets', () => {
  const bailian: RemoteSpeechConfig = {
    kind: 'remote-http',
    style: 'bailian',
    model: 'qwen-audio-3.1-tts-flash',
    voice: 'longanhuan_v3.1',
    apiKey: 'demo',
    endpoint:
      'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer'
  }
  const seed: RemoteSpeechConfig = {
    ...bailian,
    style: 'volcengine',
    model: 'doubao-seed-tts-3.0',
    voice: 'voice_1',
    endpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/voice_1/streaming'
  }
  const sse = (output: unknown): string =>
    `event:result\r\ndata:${JSON.stringify({ output })}\r\n\r\n`
  const stop = sse({ finish_reason: 'stop', audio: { data: '', url: 'https://example.invalid' } })
  const final = '{"event":"final","reason":"TTS_STREAM_FINAL_REASON_CLOSED","is_final":true}'
  const chunk = sse({ type: 'sentence-synthesis', finish_reason: 'null', audio: { data: 'AEA=' } })
  const audio = '{"event":"audio","audio":"AEA="}\n'
  it.each([bailian, seed])(
    'returns $style PCM before the provider finishes and releases its reader',
    async (config) => {
      const ali = config.style === 'bailian'
      let writer!: ReadableStreamDefaultController<Uint8Array>
      const cancel = vi.fn()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          writer = controller
        },
        cancel
      })
      const { stream } = createRemoteSpeechPcmStream(config, {
        fetch: async () => new Response(body)
      })
      writer.enqueue(Buffer.from(ali ? chunk : audio))
      const iterator = stream('你好')
      const first = await iterator.next()
      expect(first).toMatchObject({
        done: false,
        value: { data: Buffer.from([0, 64]), sampleRate: 24_000, channels: 1, isLast: false }
      })
      writer.enqueue(Buffer.from(ali ? stop : final + '\n'))
      expect(await iterator.next()).toMatchObject({ done: false, value: { isLast: true } })
      expect(await iterator.next()).toMatchObject({ done: true })
      expect(body.locked).toBe(false)
      expect(cancel).toHaveBeenCalledOnce()
    }
  )

  it('does not count time paused between PCM pulls as a network timeout', async () => {
    vi.useFakeTimers()
    try {
      const config = { ...bailian, timeoutMs: 60_000 }
      const { stream } = createRemoteSpeechPcmStream(config, {
        fetch: async () => new Response(chunk + stop)
      })
      const iterator = stream('test')
      expect(await iterator.next()).toMatchObject({ done: false, value: { isLast: false } })
      await vi.advanceTimersByTimeAsync(70_000)
      expect(await iterator.next()).toMatchObject({ done: false, value: { isLast: true } })
      expect(await iterator.next()).toMatchObject({ done: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('times out a pending network read and releases the response reader', async () => {
    vi.useFakeTimers()
    try {
      const cancel = vi.fn()
      const body = new ReadableStream<Uint8Array>({ cancel })
      const { stream } = createRemoteSpeechPcmStream(
        { ...seed, timeoutMs: 50 },
        { fetch: async () => new Response(body) }
      )
      const pending = expect(stream('test').next()).rejects.toMatchObject({ category: 'timeout' })
      await vi.advanceTimersByTimeAsync(51)
      await pending
      expect(cancel).toHaveBeenCalledOnce()
      expect(body.locked).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps only allowlisted failure categories and HTTP statuses', async () => {
    for (const [status, category] of [
      [401, 'configuration'],
      [429, 'provider'],
      [503, 'provider']
    ] as const) {
      const { stream } = createRemoteSpeechPcmStream(seed, {
        fetch: async () => new Response('test secret', { status })
      })
      await expect(stream('test').next()).rejects.toMatchObject({
        category,
        httpStatus: status,
        message: `Remote speech stream: ${category}`
      })
    }
    const { stream } = createRemoteSpeechPcmStream(seed, {
      fetch: async () => {
        throw new Error('sensitive proxy details')
      }
    })
    await expect(stream('test').next()).rejects.toMatchObject({
      category: 'network',
      message: 'Remote speech stream: network'
    })
  })

  it('preserves a sample split across provider frames in both synthesis paths', async () => {
    const body = '{"event":"audio","audio":"AA=="}\n{"event":"audio","audio":"QA=="}\n' + final
    const fetch = async (): Promise<Response> => new Response(body)
    expect(
      (await createRemoteSpeechSynthesizer(seed, { fetch }).synthesize('test')).samples
    ).toEqual(new Float32Array([0.5]))
    const iterator = createRemoteSpeechPcmStream(seed, { fetch }).stream('test')
    expect(await iterator.next()).toMatchObject({ value: { data: Buffer.from([0, 64]) } })
    await iterator.return(undefined)
  })

  it('rejects a stream with only silence at the terminal marker', async () => {
    const fetch = async (): Promise<Response> => new Response(audio.replace('AEA=', 'AAA=') + final)
    const iterator = createRemoteSpeechPcmStream(seed, { fetch }).stream('test')
    expect(await iterator.next()).toMatchObject({ done: false, value: { isLast: false } })
    await expect(iterator.next()).rejects.toMatchObject({ category: 'invalid_audio' })
  })

  it.each([bailian, { ...bailian, model: 'qwen-audio-3.1-tts-plus' }, seed])(
    'decodes fragmented $model data with the correct request',
    async (config) => {
      const ali = config.style === 'bailian'
      const body = ali
        ? ': heartbeat\r\n\r\n' +
          sse({ type: 'sentence-begin', original_text: '你好' }) +
          chunk +
          sse({ type: 'sentence-end' }) +
          sse({ type: 'sentence-synthesis', audio: { data: 'AMA=' } }) +
          stop
        : '{"event":"ready"}\n' + audio + '{"event":"audio","audio":"AMA="}\n' + final
      const send = vi.fn<typeof fetch>(
        async () =>
          new Response(
            new ReadableStream({
              start(c) {
                for (const byte of Buffer.from(body)) c.enqueue(Uint8Array.of(byte))
                c.close()
              }
            })
          )
      )
      const synth = createRemoteSpeechSynthesizer(config, { fetch: send })
      const result = await synth.synthesize('你好')
      expect(result.sampleRate).toBe(24000)
      expect([...result.samples]).toEqual([0.5, -0.5])
      expect(send).toHaveBeenCalledTimes(1)
      const [url, init] = send.mock.calls[0]
      expect(url).toBe(config.endpoint)
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).toBe(ali ? 'Bearer demo' : null)
      expect(headers.get('X-Api-Key')).toBe(ali ? null : 'demo')
      expect(headers.get('X-DashScope-SSE')).toBe(ali ? 'enable' : null)
      expect(JSON.parse(String(init?.body))).toEqual(
        ali
          ? {
              model: config.model,
              input: { text: '你好', voice: config.voice, format: 'pcm', sample_rate: 24000 }
            }
          : {
              model_id: config.model,
              text: '你好',
              enable_subtitle: false,
              output_format: { format: 'pcm', sample_rate: 24000 }
            }
      )
    }
  )
  it.each([
    [bailian, chunk + sse({ type: 'sentence-end' })],
    [bailian, stop],
    [bailian, chunk + sse({ finish_reason: 'length' })],
    [bailian, chunk + 'event:error\ndata:{"message":"sensitive"}\n\n' + stop],
    [bailian, sse({ type: 'sentence-synthesis', audio: { data: '???=' } }) + stop],
    [seed, audio],
    [seed, audio + final.replace('CLOSED', 'FAILED')],
    [seed, audio + final.replace('true', 'false')],
    [seed, audio.replace('AEA=', 'AAA=') + final],
    [seed, audio.replace('AEA=', 'AA==') + final],
    [seed, audio + '{"event":"error","message":"sensitive"}\n' + final]
  ] as const)('rejects incomplete or invalid $0.style audio', async (config, body) => {
    const synth = createRemoteSpeechSynthesizer(config, { fetch: async () => new Response(body) })
    await expect(synth.synthesize('hello')).rejects.toThrow(/audio|request failed/)
  })
  it.each([bailian, seed])('isolates $style origins, models and voice IDs', (config) => {
    for (const patch of [
      { apiKey: '' },
      { voice: '../other' },
      { model: 'wrong' },
      { endpoint: config.endpoint.replace('https://', 'https://bad/path/') },
      { endpoint: config.endpoint + '?key=test' }
    ]) {
      expect(() => createRemoteSpeechSynthesizer({ ...config, ...patch })).toThrow()
    }
  })
  it('rejects Bailian workspace URLs with an extra path', () => {
    expect(() =>
      createRemoteSpeechSynthesizer({
        ...bailian,
        endpoint: bailian.endpoint.replace('/api/v1/', '/other/api/v1/')
      })
    ).toThrow('Bailian')
  })
  it.each([
    'http://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
    'https://ws-demo.cn-beijing.maas.aliyuncs.com:8443/api/v1/services/audio/tts/SpeechSynthesizer'
  ])('rejects insecure or non-default Bailian endpoints: %s', (endpoint) => {
    expect(() => createRemoteSpeechSynthesizer({ ...bailian, endpoint })).toThrow('Bailian')
  })
  it('enforces response limits and cancels a pending stream', async () => {
    const send = async (): Promise<Response> => new Response(chunk + stop)
    await expect(
      createRemoteSpeechSynthesizer(bailian, { fetch: send, maxResponseBytes: 10 }).synthesize('x')
    ).rejects.toThrow('too large')
    const controller = new AbortController()
    const cancel = vi.fn()
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(Buffer.from(chunk))
      },
      cancel
    })
    const request = createRemoteSpeechSynthesizer(bailian, {
      fetch: async () => new Response(stream),
      signal: controller.signal
    }).synthesize('test')
    await vi.waitFor(() => expect(stream.locked).toBe(true))
    controller.abort()
    await expect(request).rejects.toThrow('cancelled')
    expect(cancel).toHaveBeenCalledOnce()
  })
})

const wav = (samples: number[], sampleRate = 24000, channels = 1, bits = 16): Buffer => {
  const bytesPerSample = bits / 8
  const data = Buffer.alloc(samples.length * bytesPerSample)
  samples.forEach((value, index) => {
    if (bits === 16) data.writeInt16LE(Math.round(value * 32767), index * 2)
    else if (bits === 32) data.writeFloatLE(value, index * 4)
    else data.writeIntLE(Math.round(value * 8388607), index * 3, 3)
  })
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(bits === 32 ? 3 : 1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * bytesPerSample, 28)
  header.writeUInt16LE(channels * bytesPerSample, 32)
  header.writeUInt16LE(bits, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

describe('decodeWav', () => {
  it('decodes 16-bit mono PCM', () => {
    const { samples, sampleRate } = decodeWav(new Uint8Array(wav([0, 0.5, -0.5, 1])))
    expect(sampleRate).toBe(24000)
    expect(samples).toHaveLength(4)
    expect(samples[1]).toBeCloseTo(0.5, 2)
    expect(samples[2]).toBeCloseTo(-0.5, 2)
  })

  it('downmixes interleaved stereo to mono', () => {
    const { samples } = decodeWav(new Uint8Array(wav([1, -1, 0.5, -0.5], 16000, 2)))
    expect(samples).toHaveLength(2)
    expect(samples[0]).toBeCloseTo(0, 2)
    expect(samples[1]).toBeCloseTo(0, 2)
  })

  it('decodes 32-bit IEEE float PCM', () => {
    const bytes = wav([0.25, -0.75], 24000, 1, 32)
    const { samples } = decodeWav(new Uint8Array(bytes))
    expect(samples[0]).toBeCloseTo(0.25, 6)
    expect(samples[1]).toBeCloseTo(-0.75, 6)
  })

  it('decodes 24-bit PCM', () => {
    const { samples } = decodeWav(new Uint8Array(wav([0.5, -0.25], 24000, 1, 24)))
    expect(samples[0]).toBeCloseTo(0.5, 5)
    expect(samples[1]).toBeCloseTo(-0.25, 5)
  })

  it('rejects payloads that are not RIFF/WAVE', () => {
    expect(() => decodeWav(new Uint8Array(Buffer.from('<html>error</html>')))).toThrow(
      /not a WAV file/
    )
  })

  it('rejects a WAV without a data chunk', () => {
    const bytes = wav([1]).subarray(0, 44)
    bytes.write('junk', 36)
    bytes.writeUInt32LE(0, 40)
    expect(() => decodeWav(new Uint8Array(bytes))).toThrow(/missing its data chunk/)
  })

  it('decodes pipe WAV data through EOF and rejects incomplete stereo frames', () => {
    const bytes = wav([1, -1, 0.5, -0.5], 24000, 2)
    bytes.writeUInt32LE(0xffffffff, 4)
    bytes.writeUInt32LE(0xffffffff, 40)
    expect(decodeWav(bytes).samples).toHaveLength(2)
    expect(() => decodeWav(bytes.subarray(0, -2))).toThrow(/partial audio frame/)
    bytes.writeUInt32LE(0xffffffff, 16)
    expect(() => decodeWav(bytes)).toThrow(/truncated/)
  })

  it('rejects truncated chunk payloads', () => {
    const bytes = wav([1, 1, 1, 1])
    bytes.writeUInt32LE(bytes.length, 40)
    expect(() => decodeWav(new Uint8Array(bytes))).toThrow(/truncated/)
  })

  it('rejects unsupported encodings with an actionable message', () => {
    const bytes = wav([1, 1], 24000, 1, 16)
    bytes.writeUInt16LE(6, 20) // A-law
    expect(() => decodeWav(new Uint8Array(bytes))).toThrow(/not supported; request wav output/)
  })
})

describe('remoteSpeechIdentity', () => {
  const base: RemoteSpeechConfig = {
    kind: 'remote-http',
    style: 'chat-completions',
    endpoint: 'https://api.example.com/v1/chat/completions',
    model: 'tts-1',
    apiKey: 'secret-key'
  }

  it('exposes only protocol and digest in the exported identity', () => {
    expect(remoteSpeechIdentity({ ...base, endpoint: base.endpoint + '?tenant=internal' })).toMatch(
      /^remote-http\/chat-completions\/[0-9a-f]{64}$/
    )
  })

  it('hashes a voice sample instead of embedding it', () => {
    const withVoice = remoteSpeechIdentity({ ...base, voice: 'data:audio/wav;base64,AAAA' })
    expect(withVoice).not.toContain('AAAA')
    expect(withVoice).toContain('chat-completions')
  })

  it('distinguishes scheme, query, model, endpoint and voice changes', () => {
    const identity = remoteSpeechIdentity(base)
    expect(remoteSpeechIdentity({ ...base, model: 'tts-2' })).not.toBe(identity)
    expect(remoteSpeechIdentity({ ...base, endpoint: 'https://other.example.com/v1' })).not.toBe(
      identity
    )
    expect(
      remoteSpeechIdentity({ ...base, endpoint: 'http://api.example.com/v1/chat/completions' })
    ).not.toBe(identity)
    expect(remoteSpeechIdentity({ ...base, endpoint: `${base.endpoint}?region=us` })).not.toBe(
      identity
    )
    expect(remoteSpeechIdentity({ ...base, voice: 'alloy' })).not.toBe(identity)
    expect(remoteSpeechIdentity({ ...base, apiKey: 'other' })).toBe(identity)
  })

  it('never collides slash-bearing endpoint and model combinations', () => {
    // Concatenation-ambiguous pairs: the structured-tuple hash must separate them.
    const a = remoteSpeechIdentity({
      ...base,
      style: 'audio-speech',
      endpoint: 'https://api.example.com/v1/audio/speech',
      model: 'tts-1'
    })
    const b = remoteSpeechIdentity({
      ...base,
      style: 'audio-speech',
      endpoint: 'https://api.example.com/v1/audio',
      model: 'speech/tts-1'
    })
    expect(a).not.toBe(b)
    const c = remoteSpeechIdentity({ ...base, endpoint: `${base.endpoint}/extra`, model: '' })
    const d = remoteSpeechIdentity({ ...base, endpoint: base.endpoint, model: '/extra' })
    expect(c).not.toBe(d)
  })
})

let server: Server | undefined
afterEach(async () => {
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
  server = undefined
})

const listen = async (
  handler: Parameters<typeof createServer>[0]
): Promise<{
  url: string
  requests: { url?: string; body?: string; authorization?: string }[]
}> => {
  const requests: { url?: string; body?: string; authorization?: string }[] = []
  server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      requests.push({
        url: request.url,
        body: Buffer.concat(chunks).toString('utf8'),
        authorization: request.headers.authorization
      })
      handler(request, response)
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (typeof address === 'string' || !address) throw new Error('Failed to bind mock server')
  return { url: `http://127.0.0.1:${address.port}/v1/audio/speech`, requests }
}

describe('createRemoteSpeechSynthesizer', () => {
  it.each([
    ['https://api.minimax.cn/v1/t2a_v2', 'speech-2.8-hd'],
    ['https://api.minimax.cn/v1/t2a_v2', 'speech-2.8-turbo'],
    ['https://api.minimax.io/v1/t2a_v2', 'speech-2.8-hd'],
    ['https://api.minimax.io/v1/t2a_v2', 'speech-2.8-turbo']
  ])('posts bearer-only T2A to %s with %s and decodes hex WAV', async (endpoint, model) => {
    const payload = wav([0.1, -0.2, 0.3])
    const requests: { url: string; body: string; authorization: string | null }[] = []
    const synth = createRemoteSpeechSynthesizer(
      {
        kind: 'remote-http',
        style: 'minimax',
        endpoint,
        model,
        voice: 'Chinese (Mandarin)_News_Anchor',
        apiKey: 'test-key'
      },
      {
        fetch: async (url, init) => {
          requests.push({
            url: String(url),
            body: String(init?.body),
            authorization: new Headers(init?.headers).get('authorization')
          })
          return Response.json({
            base_resp: { status_code: 0 },
            data: { status: 2, audio: payload.toString('hex') }
          })
        }
      }
    )
    const audio = await synth.synthesize('你好，语音测试。')
    expect(audio.samples).toHaveLength(3)
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe(endpoint)
    expect(requests[0].authorization).toBe('Bearer test-key')
    expect(JSON.parse(requests[0].body)).toEqual({
      model,
      text: '你好，语音测试。',
      stream: false,
      voice_setting: { voice_id: 'Chinese (Mandarin)_News_Anchor' },
      audio_setting: { sample_rate: 24000, format: 'wav', channel: 1 },
      output_format: 'hex',
      language_boost: 'auto'
    })
  })

  const mini: RemoteSpeechConfig = {
    kind: 'remote-http',
    style: 'minimax',
    endpoint: 'https://api.minimax.cn/v1/t2a_v2',
    model: 'speech-2.8-turbo',
    voice: 'male-qn-qingse',
    apiKey: 'test-key'
  }
  it.each([
    [1001, 'timed out'],
    [1002, 'rate limited'],
    [1004, 'API key rejected'],
    [1008, 'quota exceeded'],
    [2013, 'configuration'],
    [20132, 'configuration'],
    [9999, 'request failed']
  ] as const)('maps MiniMax status %i to a safe error', async (status, message) => {
    const synth = createRemoteSpeechSynthesizer(mini, {
      fetch: async () =>
        Response.json({ base_resp: { status_code: status, status_msg: 'private-text' } })
    })
    const task = synth.synthesize('test')
    await expect(task).rejects.toThrow(message)
    await expect(task).rejects.not.toThrow(/private-text|test-key/)
  })

  it.each([
    {},
    { audio: '' },
    { audio: 'abc' },
    { audio: 'zz' },
    { audio: 123 },
    { status: 1, audio: '00' }
  ])('rejects incomplete MiniMax audio %j', async (data) => {
    const synth = createRemoteSpeechSynthesizer(mini, {
      fetch: async () => Response.json({ base_resp: { status_code: 0 }, data })
    })
    await expect(synth.synthesize('text')).rejects.toThrow('Invalid MiniMax audio')
  })

  it('rejects invalid MiniMax configuration and respects cancellation before sending', async () => {
    for (const patch of [
      { model: 'unknown' },
      { endpoint: 'https://api.minimax.io/v1/t2a_v2', model: 'unknown' },
      { endpoint: 'https://api.minimax.cn/v1/t2a_v2?GroupId=123' },
      { voice: ' ' },
      { apiKey: ' ' },
      { endpoint: 'https://example.org/v1/t2a_v2' }
    ]) {
      expect(() => createRemoteSpeechSynthesizer({ ...mini, ...patch })).toThrow('MiniMax')
    }
    const send = vi.fn()
    const synth = createRemoteSpeechSynthesizer(mini, { fetch: send, signal: AbortSignal.abort() })
    await expect(synth.synthesize('cancel')).rejects.toThrow('cancelled')
    expect(send).not.toHaveBeenCalled()
  })

  it('rejects MiniMax services with an unsupported base URL or model', () => {
    expect(() =>
      remoteSpeechIdentity({
        kind: 'remote-http',
        style: 'minimax',
        endpoint: 'https://api.minimax.io/v1/t2a_v2',
        model: 'speech-2.8-hd',
        voice: 'voice'
      })
    ).not.toThrow()
    expect(() =>
      remoteSpeechIdentity({
        kind: 'remote-http',
        style: 'minimax',
        endpoint: 'https://api.minimax.cn/v1/audio/speech',
        model: 'speech-2.8-hd',
        voice: 'voice'
      })
    ).toThrow('MiniMax')
  })

  const target: RemoteSpeechConfig = {
    kind: 'remote-http',
    style: 'audio-speech',
    endpoint: 'https://example.test/v1/audio/speech',
    model: 'tts-1',
    voice: 'demo'
  }

  it.each([307, 308])('does not replay speech POSTs on HTTP %i', async (status) => {
    const { url, requests } = await listen((request, response) => {
      if (request.url === '/other') return response.end(wav([0.25]))
      response.writeHead(status, { location: '/other' })
      response.end()
    })
    const synth = createRemoteSpeechSynthesizer({ ...target, endpoint: url, apiKey: 'test-key' })
    await expect(synth.synthesize('Private text')).rejects.toThrow('Remote speech request failed')
    expect(requests.map((request) => request.url)).toEqual(['/v1/audio/speech'])
  })

  it('binds the original destination, voice and credentials to the identity', async () => {
    const config = { ...target, apiKey: 'initial-key' }
    const transport = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(wav([0.5]))))
    const synth = createRemoteSpeechSynthesizer(config, { fetch: transport })
    Object.assign(config, {
      endpoint: 'https://other.test',
      model: 'new',
      voice: 'new',
      apiKey: 'changed'
    })
    await synth.synthesize('Demo')
    expect(synth.identity).toBe(remoteSpeechIdentity(target))
    const [[url, init]] = transport.mock.calls
    expect(url).toBe(target.endpoint)
    expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' })
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer initial-key')
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'tts-1', voice: 'demo' })
  })

  it.each(['cancelled', 'timed out'] as const)(
    'releases a stalled response reader when %s even if the transport ignores abort',
    async (reason) => {
      const controller = new AbortController()
      const reading = Promise.withResolvers<void>()
      const cancel = vi.fn(() => new Promise<void>(() => {}))
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(wav([0.5])))
        },
        pull() {
          reading.resolve()
        },
        cancel
      })
      const synth = createRemoteSpeechSynthesizer(
        { ...target, timeoutMs: reason === 'timed out' ? 50 : 5000 },
        { signal: controller.signal, fetch: async () => new Response(stream) }
      )
      const result = synth.synthesize('Demo')
      await reading.promise
      if (reason === 'cancelled') controller.abort()
      await expect(result).rejects.toThrow(reason)
      expect(cancel).toHaveBeenCalledOnce()
      expect(stream.locked).toBe(false)
    },
    2000
  )

  it('does not send another segment or publish late audio after cancellation', async () => {
    const controller = new AbortController()
    const transport = vi.fn<typeof fetch>(async () => {
      controller.abort()
      return new Response(new Uint8Array(wav([0.5])))
    })
    const synth = createRemoteSpeechSynthesizer(
      {
        kind: 'remote-http',
        style: 'audio-speech',
        endpoint: 'https://example.test/v1/audio/speech',
        model: 'test'
      },
      { fetch: transport, signal: controller.signal }
    )
    await expect(synth.synthesize('First')).rejects.toThrow(/cancelled/)
    await expect(synth.synthesize('Second')).rejects.toThrow(/cancelled/)
    expect(transport).toHaveBeenCalledOnce()
  })

  it('posts an audio-speech request and returns decoded WAV audio', async () => {
    const payload = wav([0, 0.4, -0.4])
    const { url, requests } = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'audio/wav' })
      response.end(payload)
    })
    const synthesizer = createRemoteSpeechSynthesizer({
      kind: 'remote-http',
      style: 'audio-speech',
      endpoint: url,
      model: 'tts-1',
      voice: 'alloy',
      apiKey: 'test-key'
    })
    const audio = await synthesizer.synthesize('Hello world')
    expect(audio.sampleRate).toBe(24000)
    expect(audio.samples).toHaveLength(3)
    expect(requests).toHaveLength(1)
    expect(requests[0].authorization).toBe('Bearer test-key')
    const body = JSON.parse(requests[0].body!)
    expect(body).toMatchObject({ model: 'tts-1', input: 'Hello world', voice: 'alloy' })
    expect(body.response_format).toBe('wav')
  })

  it('posts a chat-completions request and decodes base64 audio', async () => {
    const payload = wav([0.1, -0.1, 0.2])
    const { url, requests } = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ choices: [{ message: { audio: { data: payload.toString('base64') } } }] })
      )
    })
    const synthesizer = createRemoteSpeechSynthesizer({
      kind: 'remote-http',
      style: 'chat-completions',
      endpoint: url,
      model: 'mimo-v2.5-tts',
      voice: '冰糖'
    })
    const audio = await synthesizer.synthesize('研究影片旁白')
    expect(audio.samples).toHaveLength(3)
    expect(requests[0].authorization).toBeUndefined()
    const body = JSON.parse(requests[0].body!)
    expect(body.model).toBe('mimo-v2.5-tts')
    expect(body.messages).toEqual([{ role: 'assistant', content: '研究影片旁白' }])
    expect(body.audio).toEqual({ format: 'wav', voice: '冰糖' })
  })

  it('estimates probe durations as a pure function of the probe text', async () => {
    const payload = wav(new Array(48000).fill(0.1)) // two seconds at 24 kHz
    const { url, requests } = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'audio/wav' })
      response.end(payload)
    })
    const synthesizer = createRemoteSpeechSynthesizer({
      kind: 'remote-http',
      style: 'audio-speech',
      endpoint: url,
      model: 'tts-1'
    })
    const audio = await synthesizer.synthesize('abcdefghij')
    expect(audio.samples).toHaveLength(48000)
    // Deterministic regardless of prior synthesis, so the shared probe cache stays coherent.
    const first = await synthesizer.measureDuration?.('abcde')
    const second = await synthesizer.measureDuration?.('completely different probe text')
    expect(first).toBeCloseTo(5 / 15, 6)
    expect(second).toBeCloseTo('completely different probe text'.length / 15, 6)
    expect(requests).toHaveLength(1)
    expect(await synthesizer.measureDuration?.('abcde')).toBe(first)
  })

  describe.each(['audio-speech', 'chat-completions'] as const)('%s WAV validation', (style) => {
    const request = (bytes: Buffer): Promise<ReturnType<typeof decodeWav>> => {
      const payload =
        style === 'chat-completions'
          ? JSON.stringify({
              choices: [{ message: { audio: { data: bytes.toString('base64') } } }]
            })
          : new Uint8Array(bytes)
      return createRemoteSpeechSynthesizer(
        { kind: 'remote-http', style, endpoint: 'https://example.test/v1/speech', model: 'test' },
        { fetch: async () => new Response(payload) }
      ).synthesize('test')
    }

    it.each([
      ['silence', wav([0, 0])],
      ['a silent stereo downmix', wav([1, -1], 24000, 2)],
      ['a low sample rate', wav([0.5], 7999)],
      ['a high sample rate', wav([0.5], 192001)],
      ['NaN', wav([0.5, NaN], 24000, 1, 32)],
      ['Infinity', wav([0.5, Infinity], 24000, 1, 32)]
    ] as const)('rejects %s', async (_, bytes) => {
      await expect(request(bytes)).rejects.toThrow('invalid or silent audio')
    })

    it.each([8000, 192000])('accepts a valid signal at %i Hz', async (sampleRate) => {
      await expect(request(wav([0, 0.25], sampleRate))).resolves.toMatchObject({ sampleRate })
    })
  })

  it('enforces a smaller preview cap', async () => {
    const config = {
      kind: 'remote-http',
      style: 'audio-speech',
      endpoint: 'https://example.test/v1/audio/speech',
      model: 'test'
    } as const
    const fetch = async (): Promise<Response> => new Response(new Uint8Array(wav([0, 0.25])))
    await expect(
      createRemoteSpeechSynthesizer(config, { fetch, maxResponseBytes: 32 }).synthesize('test')
    ).rejects.toThrow('too large')
  })

  it('answers duration probes without any HTTP request', async () => {
    const { url, requests } = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'audio/wav' })
      response.end(wav([0]))
    })
    const synthesizer = createRemoteSpeechSynthesizer({
      kind: 'remote-http',
      style: 'audio-speech',
      endpoint: url,
      model: 'tts-1'
    })
    expect(await synthesizer.measureDuration?.('cold probe')).toBeCloseTo(
      'cold probe'.length / 15,
      6
    )
    expect(requests).toHaveLength(0)
  })

  it('cancels an in-flight request when the generation signal aborts', async () => {
    const { url } = await listen(() => {
      /* never respond: only the abort can end this request */
    })
    const controller = new AbortController()
    const synthesizer = createRemoteSpeechSynthesizer(
      { kind: 'remote-http', style: 'audio-speech', endpoint: url, model: 'tts-1' },
      { signal: controller.signal }
    )
    const pending = synthesizer.synthesize('Hello')
    // Give fetch time to reach the server before cancelling.
    await new Promise((resolve) => setTimeout(resolve, 50))
    controller.abort(new Error('generation cancelled'))
    await expect(pending).rejects.toThrow(/cancelled by generation shutdown/)
  })

  it('maps an expired timeout to a timeout error, not a cancellation', async () => {
    const { url } = await listen(() => {
      /* never respond */
    })
    const synthesizer = createRemoteSpeechSynthesizer({
      kind: 'remote-http',
      style: 'audio-speech',
      endpoint: url,
      model: 'tts-1',
      timeoutMs: 50
    })
    await expect(synthesizer.synthesize('Hello')).rejects.toThrow(/timed out/)
  })

  it('rejects an oversized response before buffering it', async () => {
    const { url } = await listen((_request, response) => {
      response.writeHead(200, {
        'content-type': 'audio/wav',
        'content-length': String(64 * 1024 * 1024 + 1)
      })
      response.end()
    })
    const synthesizer = createRemoteSpeechSynthesizer({
      kind: 'remote-http',
      style: 'audio-speech',
      endpoint: url,
      model: 'tts-1'
    })
    await expect(synthesizer.synthesize('Hello')).rejects.toThrow(/too large/)
  })

  it('cancels the response body on every early rejection', async () => {
    // Wrap a Response so its stream's cancel() becomes observable from the test.
    const observe = (response: Response): { response: Response; cancelled: () => boolean } => {
      let cancelled = false
      const original = response.body
      const reader = original?.getReader()
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!reader) {
            controller.close()
            return
          }
          const { done, value } = await reader.read()
          if (done) controller.close()
          else controller.enqueue(value)
        },
        cancel() {
          cancelled = true
        }
      })
      return {
        response: new Response(stream, { status: response.status, headers: response.headers }),
        cancelled: () => cancelled
      }
    }
    const endpoint = 'https://api.example.com/v1/audio/speech'

    // Oversized declared Content-Length: rejected before reading, body released.
    const oversized = observe(
      new Response(new Uint8Array(wav([0])), {
        headers: { 'content-length': String(64 * 1024 * 1024 + 1) }
      })
    )
    const oversizeSynth = createRemoteSpeechSynthesizer(
      { kind: 'remote-http', style: 'audio-speech', endpoint, model: 'tts-1' },
      { fetch: async () => oversized.response }
    )
    await expect(oversizeSynth.synthesize('Hello')).rejects.toThrow(/too large/)
    expect(oversized.cancelled()).toBe(true)

    // Non-OK response: rejected before reading, body released.
    const denied = observe(new Response('forbidden', { status: 403 }))
    const deniedSynth = createRemoteSpeechSynthesizer(
      { kind: 'remote-http', style: 'audio-speech', endpoint, model: 'tts-1' },
      { fetch: async () => denied.response }
    )
    await expect(deniedSynth.synthesize('Hello')).rejects.toThrow(/HTTP 403/)
    expect(denied.cancelled()).toBe(true)
  })

  it('rejects a streamed response that grows past the byte cap', async () => {
    const { url } = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'audio/wav' })
      // No content-length: force chunked streaming past the cap.
      const chunk = Buffer.alloc(1024 * 1024)
      const timer = setInterval(() => response.write(chunk), 1)
      response.on('close', () => clearInterval(timer))
    })
    const synthesizer = createRemoteSpeechSynthesizer({
      kind: 'remote-http',
      style: 'audio-speech',
      endpoint: url,
      model: 'tts-1',
      timeoutMs: 15_000
    })
    await expect(synthesizer.synthesize('Hello')).rejects.toThrow(/too large/)
  })

  it('reports HTTP failures without echoing credentials', async () => {
    const { url } = await listen((_request, response) => {
      response.writeHead(401, { 'content-type': 'text/plain' })
      response.end('unauthorized')
    })
    const synthesizer = createRemoteSpeechSynthesizer({
      kind: 'remote-http',
      style: 'audio-speech',
      endpoint: url,
      model: 'tts-1',
      apiKey: 'do-not-leak'
    })
    await expect(synthesizer.synthesize('Hello')).rejects.toThrow(/HTTP 401/)
    await expect(synthesizer.synthesize('Hello')).rejects.not.toThrow(/do-not-leak/)
  })

  it('reports a chat response that carries no audio', async () => {
    const { url } = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ message: { content: 'no audio' } }] }))
    })
    const synthesizer = createRemoteSpeechSynthesizer({
      kind: 'remote-http',
      style: 'chat-completions',
      endpoint: url,
      model: 'mimo-v2.5-tts'
    })
    await expect(synthesizer.synthesize('Hello')).rejects.toThrow(/missing synthesized audio/)
  })

  it('rejects camelCase and compound credential query parameters', () => {
    const base = { kind: 'remote-http', style: 'audio-speech', model: 'tts-1' } as const
    // camelCase humps and pure-lowercase compounds must both be caught (round-8 cases).
    for (const name of [
      'authToken',
      'bearerToken',
      'secretKey',
      'jwt',
      'authtoken',
      'secretkey',
      'refreshToken',
      'passphrase'
    ]) {
      expect(() =>
        remoteSpeechIdentity({
          ...base,
          endpoint: `https://api.example.com/v1/audio/speech?${name}=value`
        })
      ).toThrow(/credential|apiKey/)
    }
    // Non-credential parameters keep working, including camelCase routing names.
    expect(() =>
      remoteSpeechIdentity({
        ...base,
        endpoint: 'https://api.example.com/v1/audio/speech?region=cn&apiVersion=2&tenant=acme'
      })
    ).not.toThrow()
  })

  it('rejects malformed configuration eagerly', () => {
    expect(() =>
      createRemoteSpeechSynthesizer({
        kind: 'remote-http',
        style: 'audio-speech',
        endpoint: 'not a url',
        model: 'tts-1'
      })
    ).toThrow()
    expect(() =>
      createRemoteSpeechSynthesizer({
        kind: 'remote-http',
        style: 'audio-speech',
        endpoint: 'https://example.com/speech',
        model: 'tts-1',
        timeoutMs: 0
      })
    ).toThrow(/positive number/)
  })

  it('rejects credential-bearing endpoints before identity derivation and requests', () => {
    const base = { kind: 'remote-http', style: 'audio-speech', model: 'tts-1' } as const
    // Userinfo and credential-bearing query parameters never reach identity or the wire.
    for (const endpoint of [
      'https://user:pass@example.com/v1/audio/speech',
      'https://api.example.com/v1/audio/speech?api_key=secret',
      'https://api.example.com/v1/audio/speech?access_token=secret',
      'https://api.example.com/v1/audio/speech?X-Amz-Signature=deadbeef',
      'https://api.example.com/v1/chat/completions?client-secret=s3cr3t'
    ]) {
      expect(() => remoteSpeechIdentity({ ...base, endpoint })).toThrow(/credential|apiKey/)
      expect(() => createRemoteSpeechSynthesizer({ ...base, endpoint })).toThrow(
        /credential|apiKey/
      )
    }
    // Non-http(s) schemes are rejected as well.
    expect(() =>
      createRemoteSpeechSynthesizer({ ...base, endpoint: 'ftp://example.com/speech' })
    ).toThrow(/http\(s\)/)
    // Non-sensitive routing parameters stay allowed and remain part of the identity.
    expect(() =>
      remoteSpeechIdentity({
        ...base,
        endpoint: 'https://api.example.com/v1/audio/speech?region=cn&tenant=acme'
      })
    ).not.toThrow()
  })
})
