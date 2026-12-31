import { localNarrationIdentity, isMultilingualCdnEnabled } from '@aipoch/speech/kokoro'
import { runtimeMetadataIfConfigured } from '../runtime-metadata'
import { randomUUID } from 'node:crypto'
import { fetchProviderRequest } from '@aipoch/providers/transport'
import {
  remoteSpeechIdentity,
  createRemoteSpeechSynthesizer,
  encodeWav,
  type RemoteSpeechConfig
} from '@aipoch/speech'
import { customProviderRequiresKey } from '../../shared/provider-url-policy'
import { speechPath, speechLanguageSchema, type SpeechLanguage } from '@aipoch/speech/contracts'
import {
  speechMutationSchema,
  supportsSpeechModel,
  speechTestSchema,
  speechLabel,
  localSpeechLanguages,
  localKokoroVoice,
  type LocalSpeechLanguage,
  type SpeechBinding,
  type SpeechSnapshot,
  type SpeechTest,
  type SpeechTestResult,
  type SpeechMutation
} from '../../shared/speech-model-settings'
import { netFetchStandard } from '../network-fetch'
import { encryptKey, hardenKeyMask, maskKey, tryDecryptKey } from './crypto'
import type { SettingsRepository } from './repository'
import type { StoredSettings, StoredSpeechService } from './types'

// Speech POSTs need no redirect response. Reject redirects at the host transport
// instead of using Electron's GET-only manual download adapter.
const postSpeech: typeof fetch = (url, init) =>
  netFetchStandard(url, { ...init, redirect: 'error', credentials: 'omit' })

export const fetchSpeech: typeof fetch = (url, init) => fetchProviderRequest(postSpeech, url, init)

const previewText: Record<SpeechLanguage, string> = {
  en: 'Hello, this is a sample of the selected voice in English.',
  zh: '你好，这是语音合成的中文试听示例。',
  ja: 'こんにちは。選択した音声で日本語を読み上げています。',
  fr: 'Bonjour, voici un exemple de la voix sélectionnée en français.',
  es: 'Hola, así suena la voz seleccionada en español.',
  de: 'Hallo, so klingt die ausgewählte Stimme auf Deutsch.',
  ko: '안녕하세요. 선택한 목소리로 한국어 문장을 읽어 드립니다.',
  ru: 'Здравствуйте! Так звучит выбранный голос на русском языке.'
}

const configured = (service: StoredSpeechService): boolean =>
  Boolean(service.keyRef) || !customProviderRequiresKey(service.baseUrl)
const filmOverride = (settings: StoredSettings): SpeechBinding | undefined =>
  settings.speechFilmBinding ?? settings.filmSpeech

const defaultFor = (settings: StoredSettings): SpeechBinding | undefined =>
  settings.speechDefaultBinding
export const chineseModelDirectory = (): string | undefined =>
  !isMultilingualCdnEnabled() && runtimeMetadataIfConfigured()?.packaged === false
    ? process.env.OPEN_SCIENCE_KOKORO_ZH_DIR?.trim() || undefined
    : undefined
// A saved preference never starts an installation or authorizes a remote fallback.
const availableLocalLanguages = (): readonly LocalSpeechLanguage[] => {
  if (isMultilingualCdnEnabled()) return localSpeechLanguages
  if (runtimeMetadataIfConfigured()?.packaged) return ['en']
  return chineseModelDirectory()
    ? localSpeechLanguages
    : localSpeechLanguages.filter((code) => code !== 'zh')
}
const localFor = (settings: StoredSettings): LocalSpeechLanguage | 'unavailable' | undefined => {
  const code = settings.speechDefaultLocalLanguage
  return !code || (code !== 'unavailable' && availableLocalLanguages().includes(code))
    ? code
    : 'unavailable'
}
const bindingFor = (
  settings: StoredSettings,
  target: 'assistant' | 'film'
): SpeechBinding | undefined =>
  (target === 'assistant' ? settings.speechAssistantBinding : filmOverride(settings)) ??
  defaultFor(settings)

const snapshot = (settings: StoredSettings): SpeechSnapshot => ({
  revision: settings.speechRevision ?? 'initial',
  availableLocalLanguages: availableLocalLanguages(),
  defaultLocalLanguage: localFor(settings),
  services: (settings.speechServices ?? []).map((service) => ({
    id: service.id,
    ...(service.vendorId && { vendorId: service.vendorId }),
    name: service.name,
    baseUrl: service.baseUrl,
    choices: service.choices,
    configured: configured(service),
    maskedKey: service.keyRef ? hardenKeyMask(service.keyMask) : undefined
  })),
  defaultBinding: defaultFor(settings) ?? null,
  assistantBinding: settings.speechAssistantBinding,
  filmBinding: filmOverride(settings),
  binding: bindingFor(settings, 'film')
})

function draftService(
  settings: StoredSettings,
  request: Pick<SpeechTest, 'key' | 'service'>
): StoredSpeechService {
  const { key, service } = request
  const old = settings.speechServices?.find((s) => s.id === service.id)
  const saved =
    old?.baseUrl === service.baseUrl && old.vendorId === service.vendorId && key === 'keep'
      ? old
      : undefined
  const result = {
    ...service,
    ...(typeof key === 'object'
      ? { keyRef: encryptKey(key.replace), keyMask: maskKey(key.replace) }
      : { keyRef: saved?.keyRef, keyMask: saved?.keyMask })
  }
  if (!configured(result)) throw new Error('Speech service requires a new API key.')
  return result
}

// Preflight and synthesis must identify the same voice. Only synthesis needs credentials.
function speechChoice(
  service: StoredSpeechService,
  choiceId: string
): { label: string; speech: RemoteSpeechConfig & { language: SpeechLanguage } } | undefined {
  const choice = service.choices.find((c) => c.id === choiceId)
  const language = speechLanguageSchema.safeParse(choice?.language).data
  if (!choice || !language || !configured(service) || !supportsSpeechModel(service, choice.modelId))
    return
  return {
    label: speechLabel(service, choice),
    speech: {
      kind: 'remote-http',
      style: service.vendorId ?? 'audio-speech',
      endpoint:
        service.baseUrl +
        (service.vendorId ? speechPath(service.vendorId, choice.voiceId) : '/audio/speech'),
      model: choice.modelId,
      voice: choice.voiceId,
      language
    }
  }
}

function resolve(service: StoredSpeechService, choiceId: string): ReturnType<typeof speechChoice> {
  const target = speechChoice(service, choiceId)
  if (!target) return
  const apiKey = service.keyRef ? tryDecryptKey(service.keyRef) : undefined
  if (service.keyRef && !apiKey) return
  return { ...target, speech: { ...target.speech, apiKey } }
}

export type FilmSpeechTarget =
  | { kind: 'local'; language?: LocalSpeechLanguage; voice?: ReturnType<typeof localKokoroVoice> }
  | { kind: 'unavailable' }
  | { kind: 'external'; revision: string; label: string; speech: RemoteSpeechConfig }

export class SpeechModelOwner {
  private readonly previews = new Map<string, { id: string; controller: AbortController }>()
  constructor(
    private readonly repository: SettingsRepository,
    private readonly transport: typeof fetch = fetchSpeech
  ) {}

  async snapshot(): Promise<SpeechSnapshot> {
    return snapshot(await this.repository.getSettings())
  }

  async selection(
    scope: 'film' | 'assistant' = 'film'
  ): Promise<import('../../shared/research-video-presentation').NarrationSelection> {
    const current = await this.repository.getSettings()
    const binding = bindingFor(current, scope)
    if (!binding) {
      const language = localFor(current) ?? 'en'
      if (language === 'unavailable') return { kind: 'unavailable' }
      const identity = localNarrationIdentity(localKokoroVoice(language))
      return {
        kind: 'local',
        language,
        ...(identity && { identity })
      }
    }
    const service = current.speechServices?.find((s) => s.id === binding.serviceId)
    const resolved = service && speechChoice(service, binding.choiceId)
    if (!resolved || !current.speechRevision) return { kind: 'unavailable' }
    return {
      kind: 'external',
      revision: current.speechRevision,
      label: resolved.label,
      language: resolved.speech.language,
      identity: remoteSpeechIdentity(resolved.speech)
    }
  }

  async resolve(scope: 'film' | 'assistant' = 'film'): Promise<FilmSpeechTarget> {
    const current = await this.repository.getSettings()
    const binding = bindingFor(current, scope)
    if (!binding) {
      const language = localFor(current) ?? 'en'
      if (language === 'unavailable') return { kind: 'unavailable' }
      return { kind: 'local', language, voice: localKokoroVoice(language) }
    }
    const service = current.speechServices?.find((s) => s.id === binding.serviceId)
    const resolved = service && resolve(service, binding.choiceId)
    if (!resolved || !current.speechRevision) return { kind: 'unavailable' }
    return { kind: 'external', revision: current.speechRevision, ...resolved }
  }

  async mutate(raw: SpeechMutation): Promise<SpeechSnapshot> {
    const result = speechMutationSchema.safeParse(raw)
    if (!result.success) throw new Error('Invalid speech settings.')
    const request = result.data
    return snapshot(
      await this.repository.mutateSpeechModels((current) => {
        if (request.revision !== (current.speechRevision ?? 'initial'))
          throw new Error('Speech settings changed.')
        let services = current.speechServices ?? []
        let localLanguage = current.speechDefaultLocalLanguage
        let defaultBinding = defaultFor(current)
        let assistantBinding = current.speechAssistantBinding
        let filmBinding = filmOverride(current)
        if (request.kind === 'set-default-local-language') {
          if (!availableLocalLanguages().includes(request.language))
            throw new Error('Unsupported local language.')
          defaultBinding = undefined
          localLanguage = request.language
        } else if (request.kind === 'bind') {
          const target = request.target ?? 'film'
          const binding = request.binding
          if (binding) {
            const service = services.find((s) => s.id === binding.serviceId)
            if (!service || !resolve(service, binding.choiceId))
              throw new Error('Speech service unavailable.')
          }
          if (target === 'default') {
            defaultBinding = binding
            if (binding) localLanguage = undefined
          } else if (target === 'assistant') {
            assistantBinding = binding
          } else filmBinding = binding
        } else if (request.kind === 'remove') {
          services = services.filter((s) => s.id !== request.id)
          if (defaultBinding?.serviceId === request.id) defaultBinding = undefined
          if (assistantBinding?.serviceId === request.id) {
            assistantBinding = undefined
          }
          if (filmBinding?.serviceId === request.id) filmBinding = undefined
        } else {
          const next = draftService(current, request)
          const old = services.find((s) => s.id === next.id)
          if (
            services.some((s) => s.id !== next.id && s.name === next.name) ||
            (!old && services.length >= 16)
          )
            throw new Error('Invalid speech settings.')
          const invalidates = (value: typeof defaultBinding): boolean =>
            value?.serviceId === next.id &&
            (old?.baseUrl !== next.baseUrl ||
              old.vendorId !== next.vendorId ||
              !next.choices.some((c) => c.id === value.choiceId))
          if (invalidates(defaultBinding)) defaultBinding = undefined
          if (invalidates(assistantBinding)) {
            assistantBinding = undefined
          }
          if (invalidates(filmBinding)) filmBinding = undefined
          services = old ? services.map((s) => (s === old ? next : s)) : [...services, next]
        }
        // Losing an override must not silently send its text to a different cloud default.
        // Keep that default only for the unaffected scenario, preserving its existing access.
        if (defaultBinding && (request.kind === 'remove' || request.kind === 'save')) {
          const lostAnswer = current.speechAssistantBinding && !assistantBinding
          const lostFilm = filmOverride(current) && !filmBinding
          if (lostAnswer || lostFilm) {
            if (!lostAnswer) assistantBinding ??= defaultBinding
            if (!lostFilm) filmBinding ??= defaultBinding
            localLanguage = 'unavailable'
            defaultBinding = undefined
          }
        }
        return {
          speechServices: services,
          speechRevision: randomUUID(),
          ...(localLanguage
            ? { speechDefaultLocalLanguage: localLanguage }
            : defaultBinding
              ? { speechDefaultBinding: defaultBinding }
              : {}),
          ...(assistantBinding ? { speechAssistantBinding: assistantBinding } : {}),
          ...(filmBinding ? { speechFilmBinding: filmBinding } : {})
        }
      })
    )
  }

  cancel(client: string, id: string): void {
    const preview = this.previews.get(client)
    if (preview && preview.id === id) preview.controller.abort()
  }

  async test(client: string, raw: SpeechTest, signal?: AbortSignal): Promise<SpeechTestResult> {
    const parsed = speechTestSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, code: 'configuration' }
    const request = parsed.data
    const previous = this.previews.get(client)
    if (previous && !previous.controller.signal.aborted) return { ok: false, code: 'busy' }
    const controller = new AbortController()
    this.previews.set(client, { id: request.requestId, controller })
    const cancel = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    try {
      const current = await this.repository.getSettings()
      if (request.revision !== (current.speechRevision ?? 'initial'))
        return { ok: false, code: 'stale' }
      const target = resolve(draftService(current, request), request.choiceId)
      if (!target) return { ok: false, code: 'credentials' }
      cancel.throwIfAborted()
      const synth = createRemoteSpeechSynthesizer(
        { ...target.speech, timeoutMs: 20000 },
        { fetch: this.transport, signal: cancel, maxResponseBytes: 4 * 1024 * 1024 }
      )
      const { samples, sampleRate } = await synth.synthesize(previewText[target.speech.language])
      cancel.throwIfAborted()
      if (samples.length > sampleRate * 15 || samples.length > 360000)
        return { ok: false, code: 'audio' }
      return { ok: true, wav: encodeWav(samples, sampleRate).toString('base64') }
    } catch (error) {
      if (cancel.aborted) return { ok: false, code: 'cancelled' }
      const message = error instanceof Error ? error.message : ''
      if (/HTTP (401|403)|API key|credential|keychain/i.test(message))
        return { ok: false, code: 'credentials' }
      if (/HTTP (400|404|422)|speech configuration rejected/.test(message))
        return { ok: false, code: 'configuration' }
      if (/HTTP 429|rate limited/.test(message)) return { ok: false, code: 'rate-limit' }
      if (/HTTP 402|quota exceeded/.test(message)) return { ok: false, code: 'quota' }
      if (/timed out/.test(message)) return { ok: false, code: 'timeout' }
      return { ok: false, code: /WAV|audio|too large/i.test(message) ? 'audio' : 'service' }
    } finally {
      if (this.previews.get(client)?.controller === controller) this.previews.delete(client)
    }
  }
}
