import { createHash } from 'node:crypto'
import { miniMaxBody, miniMaxWav } from './minimax.js'
import { miniMaxSpeech, type SpeechLanguage, type SpeechSynthesizer } from './contracts.js'
import { decodeWav, MAX_WAV_BYTES } from './wav.js'

/**
 * Wire shape of the remote speech endpoint.
 *
 * - `audio-speech`: OpenAI-compatible synthesis endpoint receiving
 *   `{ model, input, voice, response_format }` and returning raw WAV bytes.
 * - `minimax`: synchronous T2A v2 with hex-encoded WAV audio.
 * - `chat-completions`: OpenAI-compatible chat endpoint carrying the spoken text in an
 *   `assistant` message with `audio: { format, voice }`, returning JSON whose
 *   `choices[0].message.audio.data` holds base64 WAV (the Xiaomi MiMo TTS shape).
 */
export type RemoteSpeechStyle = 'audio-speech' | 'chat-completions' | 'minimax'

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
  if (
    config.style === 'minimax' &&
    (!miniMaxSpeech.regions.some(
      ({ baseUrl, models }) =>
        config.endpoint === baseUrl + miniMaxSpeech.path &&
        models.some((model) => model === config.model)
    ) ||
      !config.voice?.trim())
  )
    throw new Error('Invalid MiniMax speech configuration')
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
  cancel?: AbortSignal
): { url: string; init: RequestInit & { signal: AbortSignal } } => {
  const body =
    config.style === 'minimax'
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
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {})
      },
      body: JSON.stringify(body),
      // The caller's cancellation (generation abort/cleanup) and the per-request timeout
      // both abort the in-flight fetch, so a cancelled generation never keeps talking.
      signal: cancel
        ? AbortSignal.any([AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS), cancel])
        : AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    }
  }
}

/** Read a response body with a hard byte cap so a faulty endpoint cannot exhaust memory. */
const readBounded = async (
  response: Response,
  limit: number,
  signal: AbortSignal
): Promise<Uint8Array> => {
  const declared = response.headers.get('content-length')
  if (declared !== null && Number(declared) > limit) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error('Remote speech response is too large')
  }
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array()
  // Some transports detach the response stream from fetch's signal. Cancel the pending
  // read without waiting on an uncooperative underlying source's cleanup promise.
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (signal.aborted) cancel()
    signal.throwIfAborted()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      total += value.byteLength
      if (total > limit) throw new Error('Remote speech response is too large')
      chunks.push(value)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  } catch (error) {
    if (!signal.aborted) cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

/**
 * Remote narration aligns captions against the duration of the returned PCM.
 *
 * `deps.fetch` lets the host inject a proxy-aware transport (the default is the platform
 * fetch), so remote requests follow the host's network policy instead of bypassing it.
 * `deps.signal` cancels in-flight requests when the owning generation aborts or settles.
 */
export const createRemoteSpeechSynthesizer = (
  input: RemoteSpeechConfig,
  deps?: { fetch?: typeof fetch; signal?: AbortSignal; maxResponseBytes?: number }
): SpeechSynthesizer => {
  // Keep the validated destination and voice used for identity stable across segments.
  const config = { ...input }
  const identity = remoteSpeechIdentity(config)
  if (config.style === 'minimax' && !config.apiKey?.trim())
    throw new Error('MiniMax API key required')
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
    let bytes: Uint8Array
    try {
      bytes = await readBounded(response, Math.min(MAX_WAV_BYTES, maxResponseBytes), init.signal)
    } catch (error) {
      // Aborting mid-stream surfaces as an AbortError; keep the cancellation semantics.
      checkCancellation(init.signal)
      if (error instanceof Error && error.message === 'Remote speech response is too large')
        throw error
      throw new Error('Remote speech request failed')
    }
    // A custom transport may resolve even after its caller has left.
    checkCancellation(init.signal)
    if (config.style === 'minimax') {
      bytes = miniMaxWav(bytes)
    } else if (config.style === 'chat-completions') {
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
    const audio = decodeWav(bytes)
    if (
      audio.sampleRate < 8000 ||
      audio.sampleRate > 192000 ||
      !audio.samples.every(Number.isFinite) ||
      !audio.samples.some((sample) => Math.abs(sample) > 0.00001)
    )
      throw new Error('Remote speech returned invalid or silent audio')
    return audio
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
