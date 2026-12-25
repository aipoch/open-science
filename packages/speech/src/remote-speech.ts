import { createHash } from 'node:crypto'
import { miniMaxBody, miniMaxWav } from './minimax.js'
import {
  speechModels,
  speechPath,
  speechVendors,
  validCloudVoice,
  type SpeechVendorId,
  type SpeechLanguage,
  type SpeechSynthesizer,
  type SpeechAudio
} from './contracts.js'
import { bailianBody, bailianFrame } from './bailian.js'
import { volcengineBody, volcengineFrame } from './volcengine.js'
import { streamPcm, streamPcmChunks, type SpeechPcmChunk } from './streaming-audio.js'
import { decodeWav, MAX_WAV_BYTES } from './wav.js'

/**
 * Wire shape of the remote speech endpoint.
 *
 * - `audio-speech`: OpenAI-compatible synthesis endpoint receiving
 *   `{ model, input, voice, response_format }` and returning raw WAV bytes.
 * - `minimax`: synchronous T2A v2 with hex-encoded WAV audio.
 * - `bailian` and `volcengine`: mono PCM16 over SSE and JSONL respectively.
 * - `chat-completions`: OpenAI-compatible chat endpoint carrying the spoken text in an
 *   `assistant` message with `audio: { format, voice }`, returning JSON whose
 *   `choices[0].message.audio.data` holds base64 WAV (the Xiaomi MiMo TTS shape).
 */
export type RemoteSpeechStyle = 'audio-speech' | 'chat-completions' | SpeechVendorId

export type RemoteSpeechConfig = {
  kind: 'remote-http'
  language?: SpeechLanguage
  style: RemoteSpeechStyle
  /**
   * Full request URL. Credentials must travel in headers, never in the URL: endpoints with
   * userinfo or credential-bearing query parameters are rejected before identity derivation
   * and before any request, so no secret can reach `timings.json` or the wire.
   */
  endpoint: string
  model: string
  /**
   * Passed through verbatim: a provider voice ID, or a base64 reference sample for
   * providers that clone from a recording. Never embedded in the synthesizer identity.
   */
  voice?: string
  apiKey?: string
  /** Per-request timeout; defaults to 60 seconds. */
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 60_000
// A standalone duration estimate for callers without synthesized audio yet.
const ESTIMATED_CHARS_PER_SECOND = 15
// Keep credentials in authorization headers when making requests.
const SENSITIVE_QUERY_PARTS = new Set([
  'key',
  'apikey',
  'token',
  'accesstoken',
  'refreshtoken',
  'authtoken',
  'bearertoken',
  'idtoken',
  'secret',
  'secretkey',
  'clientsecret',
  'privatekey',
  'password',
  'passwd',
  'passphrase',
  'pwd',
  'auth',
  'authorization',
  'bearer',
  'signature',
  'sig',
  'credential',
  'credentials',
  'session',
  'sessionid',
  'otp',
  'jwt',
  'hmac'
])

/**
 * Split a query-parameter name into normalized tokens for credential matching: camelCase
 * humps (`authToken` → `auth`, `token`), acronym boundaries (`HTTPBearer` → `HTTP`,
 * `Bearer`), separators (`api_key`), and lowercasing — so a credential hides behind no
 * casing or compound spelling. Matching stays exact per token, never a substring, which
 * keeps names like `monkey` or `keyboard` valid.
 */
const queryNameTokens = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+|\s+/)
    .filter((token) => token.length > 0)
    .map((token) => token.toLowerCase())

/**
 * Parse and validate a remote endpoint before it can influence identity or the wire: only
 * http(s), never URL userinfo, and never a credential-bearing query parameter — credentials
 * must travel through the `apiKey` header instead.
 */
const parseEndpoint = (endpoint: string): URL => {
  const url = new URL(endpoint)
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('Remote speech endpoint must be an http(s) URL')
  if (url.username || url.password)
    throw new Error(
      'Remote speech endpoint must not embed credentials in the URL; pass them via apiKey'
    )
  for (const name of url.searchParams.keys()) {
    const hit = queryNameTokens(name).find((token) => SENSITIVE_QUERY_PARTS.has(token))
    if (hit)
      throw new Error(
        `Remote speech endpoint query parameter "${name}" looks like a credential; pass credentials via apiKey`
      )
  }
  return url
}

/** Cache identity shared with exported artifacts. Only the protocol and digest are public. */
export const remoteSpeechIdentity = (config: RemoteSpeechConfig): string => {
  const { style, voice, endpoint: target } = config
  if (style !== 'audio-speech' && style !== 'chat-completions') {
    if (!Object.hasOwn(speechVendors, style)) throw new Error('Invalid speech vendor')
    const error = `Invalid ${speechVendors[style].label} speech configuration`
    if (!voice || !validCloudVoice(style, voice)) throw new Error(error)
    const path = speechPath(style, voice)
    if (
      !target.endsWith(path) ||
      !speechModels(style, target.slice(0, -path.length)).includes(config.model)
    )
      throw new Error(error)
  }
  const url = parseEndpoint(config.endpoint)
  const endpoint = `${url.origin}${url.pathname}${url.search}`
  // JSON.stringify over a string array is injective: element boundaries stay explicit, so
  // distinct tuples can never render to the same preimage.
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        config.style,
        endpoint,
        config.model,
        config.voice ?? '',
        // Keep existing English checkpoints valid.
        ...(config.language && config.language !== 'en' ? [config.language] : [])
      ])
    )
    .digest('hex')
  return `remote-http/${config.style}/${fingerprint}`
}

const buildRequest = (
  config: RemoteSpeechConfig,
  text: string,
  cancel?: AbortSignal,
  requestSignal?: AbortSignal
): { url: string; init: RequestInit & { signal: AbortSignal } } => {
  const body =
    config.style === 'bailian'
      ? bailianBody(config.model, config.voice, text)
      : config.style === 'volcengine'
        ? volcengineBody(config.model, text)
        : config.style === 'minimax'
          ? miniMaxBody(config.model, config.voice, text)
          : config.style === 'audio-speech'
            ? {
                model: config.model,
                input: text,
                ...(config.voice ? { voice: config.voice } : {}),
                response_format: 'wav'
              }
            : {
                model: config.model,
                messages: [{ role: 'assistant', content: text }],
                audio: { format: 'wav', ...(config.voice ? { voice: config.voice } : {}) }
              }
  return {
    url: config.endpoint,
    init: {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: {
        'content-type': 'application/json',
        ...(config.style === 'bailian' ? { 'X-DashScope-SSE': 'enable' } : {}),
        ...(config.style === 'volcengine'
          ? { 'X-Api-Key': config.apiKey! }
          : config.apiKey
            ? { authorization: `Bearer ${config.apiKey}` }
            : {})
      },
      body: JSON.stringify(body),
      // The caller's cancellation (generation abort/cleanup) and the per-request timeout
      // both abort the in-flight fetch, so a cancelled generation never keeps talking.
      signal:
        requestSignal ??
        (cancel
          ? AbortSignal.any([AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS), cancel])
          : AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS))
    }
  }
}

/** Read a response body with a hard byte cap so a faulty endpoint cannot exhaust memory. */
async function* readBounded(
  response: Response,
  limit: number,
  signal: AbortSignal,
  readDeadline?: <T>(operation: () => Promise<T>) => Promise<T>
): AsyncGenerator<Uint8Array> {
  const declared = response.headers.get('content-length')
  if (declared !== null && Number(declared) > limit) {
    void response.body?.cancel().catch(() => undefined)
    if (readDeadline) throw new RemoteSpeechStreamError('invalid_audio')
    throw new Error('Remote speech response is too large')
  }
  const reader = response.body?.getReader()
  if (!reader) return
  // Some transports detach the response stream from fetch's signal. Cancel the pending
  // read without waiting on an uncooperative underlying source's cleanup promise.
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (signal.aborted) cancel()
    signal.throwIfAborted()
    let total = 0
    for (;;) {
      const read = (): Promise<ReadableStreamReadResult<Uint8Array>> =>
        reader.read().catch(() => {
          if (readDeadline) throw new RemoteSpeechStreamError('network')
          throw new Error('Remote speech request failed')
        })
      const { done, value } = await (readDeadline ? readDeadline(read) : read())
      signal.throwIfAborted()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        if (readDeadline) throw new RemoteSpeechStreamError('invalid_audio')
        throw new Error('Remote speech response is too large')
      }
      yield value
    }
  } finally {
    // A terminal event may precede HTTP EOF.
    if (!signal.aborted) cancel()
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

export type RemoteSpeechStreamFailure =
  'configuration' | 'network' | 'timeout' | 'provider' | 'invalid_audio' | 'cancelled'

/** Safe fields for clients and diagnostics. Do not retain transport errors or response bodies. */
export class RemoteSpeechStreamError extends Error {
  constructor(
    readonly category: RemoteSpeechStreamFailure,
    readonly httpStatus?: number
  ) {
    super(`Remote speech stream: ${category}`)
  }
}

export type RemoteSpeechPcmStream = Readonly<{
  identity: string
  stream(text: string): AsyncGenerator<SpeechPcmChunk>
}>

/** Provider-specific answer playback; full-audio synthesis remains available to narration. */
export const createRemoteSpeechPcmStream = (
  input: RemoteSpeechConfig,
  deps?: { fetch?: typeof fetch; signal?: AbortSignal; maxResponseBytes?: number }
): RemoteSpeechPcmStream => {
  const { style } = input
  const config: RemoteSpeechConfig = { ...input }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (
    (style !== 'bailian' && style !== 'volcengine') ||
    !config.apiKey?.trim() ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  )
    throw new RemoteSpeechStreamError('configuration')
  let identity: string
  try {
    identity = remoteSpeechIdentity(config)
  } catch {
    throw new RemoteSpeechStreamError('configuration')
  }
  const { fetch: transport = fetch, signal, maxResponseBytes = MAX_WAV_BYTES } = deps ?? {}
  const stream = async function* (text: string): AsyncGenerator<SpeechPcmChunk> {
    const deadline = new AbortController()
    const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
    const check = (): void => {
      if (signal?.aborted) throw new RemoteSpeechStreamError('cancelled')
      if (deadline.signal.aborted) throw new RemoteSpeechStreamError('timeout')
    }
    // Count time awaiting the network, not time the player spends draining its buffer.
    const waitForNetwork = async <T>(operation: () => Promise<T>): Promise<T> => {
      check()
      const timer = setTimeout(() => deadline.abort(), timeoutMs)
      try {
        const value = await operation()
        check()
        return value
      } finally {
        clearTimeout(timer)
      }
    }
    const { url, init } = buildRequest(config, text, undefined, requestSignal)
    let response: Response | undefined
    try {
      response = await waitForNetwork(async () => {
        response = await transport(url, init)
        return response
      })
    } catch {
      void response?.body?.cancel().catch(() => undefined)
      check()
      throw new RemoteSpeechStreamError('network')
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      throw new RemoteSpeechStreamError(
        response.status === 401 || response.status === 403 ? 'configuration' : 'provider',
        response.status
      )
    }
    try {
      const chunks = readBounded(
        response,
        Math.min(MAX_WAV_BYTES, maxResponseBytes),
        requestSignal,
        waitForNetwork
      )
      const parse = style === 'bailian' ? bailianFrame : volcengineFrame
      for await (const chunk of streamPcmChunks(chunks, style === 'bailian', (value) => {
        try {
          return parse(value)
        } catch {
          throw new RemoteSpeechStreamError('provider')
        }
      })) {
        check()
        yield chunk
      }
    } catch (error) {
      check()
      if (error instanceof RemoteSpeechStreamError) throw error
      throw new RemoteSpeechStreamError('invalid_audio')
    }
  }
  return { identity, stream }
}

/** Remote narration aligns captions against the duration of the returned PCM. */
export const createRemoteSpeechSynthesizer = (
  input: RemoteSpeechConfig,
  deps?: { fetch?: typeof fetch; signal?: AbortSignal; maxResponseBytes?: number }
): SpeechSynthesizer => {
  // Keep the validated destination and voice used for identity stable across segments.
  const config = { ...input }
  const identity = remoteSpeechIdentity(config)
  if (
    config.style !== 'audio-speech' &&
    config.style !== 'chat-completions' &&
    !config.apiKey?.trim()
  )
    throw new Error(`${speechVendors[config.style].label} API key required`)
  const { fetch: transport = fetch, signal, maxResponseBytes = MAX_WAV_BYTES } = deps ?? {}
  if (
    config.timeoutMs !== undefined &&
    (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0)
  )
    throw new Error('Remote speech timeout must be a positive number of milliseconds')
  const checkCancellation = (requestSignal?: AbortSignal): void => {
    if (signal?.aborted) throw new Error('Remote speech request cancelled by generation shutdown')
    if (requestSignal?.aborted) throw new Error('Remote speech request timed out')
  }
  const request = async (text: string): Promise<{ samples: Float32Array; sampleRate: number }> => {
    checkCancellation()
    const { url, init } = buildRequest(config, text, signal)
    let response: Response
    try {
      response = await transport(url, init)
    } catch (error) {
      // A caller-side abort (generation cancelled or settled) is a cancellation, not a
      // timeout; report it distinctly so callers never confuse the two.
      checkCancellation(init.signal)
      const name = (error as Error | null)?.name
      if (name === 'TimeoutError' || name === 'AbortError')
        throw new Error('Remote speech request timed out')
      throw new Error('Remote speech request failed')
    }
    if (!response.ok || init.signal.aborted) {
      void response.body?.cancel().catch(() => undefined)
      checkCancellation(init.signal)
      throw new Error(`Remote speech request failed with HTTP ${response.status}`)
    }
    let audio: SpeechAudio
    try {
      const chunks = readBounded(response, Math.min(MAX_WAV_BYTES, maxResponseBytes), init.signal)
      if (config.style === 'bailian' || config.style === 'volcengine') {
        const sse = config.style === 'bailian'
        audio = await streamPcm(chunks, sse, sse ? bailianFrame : volcengineFrame)
      } else {
        const parts: Uint8Array[] = []
        for await (const chunk of chunks) parts.push(chunk)
        audio = decodeResponse(config.style, Buffer.concat(parts))
      }
    } catch (error) {
      // Aborting mid-stream surfaces as an AbortError; keep the cancellation semantics.
      checkCancellation(init.signal)
      throw error
    }
    // A custom transport may resolve even after its caller has left.
    checkCancellation(init.signal)
    if (
      audio.sampleRate < 8000 ||
      audio.sampleRate > 192000 ||
      !audio.samples.every(Number.isFinite) ||
      !audio.samples.some((sample) => Math.abs(sample) > 0.00001)
    )
      throw new Error('Remote speech returned invalid or silent audio')
    return audio
  }

  function decodeResponse(style: RemoteSpeechStyle, bytes: Uint8Array): SpeechAudio {
    if (style === 'minimax') {
      bytes = miniMaxWav(bytes)
    } else if (style === 'chat-completions') {
      let payload: { choices?: { message?: { audio?: { data?: unknown } } }[] } | undefined
      try {
        payload = JSON.parse(new TextDecoder().decode(bytes))
      } catch {
        payload = undefined
      }
      const data = payload?.choices?.[0]?.message?.audio?.data
      if (typeof data !== 'string' || data.length < 1)
        throw new Error('Remote speech response is missing synthesized audio')
      bytes = Buffer.from(data, 'base64')
    }
    return decodeWav(bytes)
  }

  return {
    identity,
    proportionalTiming: true,
    synthesize: request,
    async measureDuration(text) {
      const estimate = text.length / ESTIMATED_CHARS_PER_SECOND
      if (!Number.isFinite(estimate) || estimate <= 0 || estimate > 300)
        throw new Error('Remote speech duration estimate is out of range')
      return estimate
    }
  }
}
