import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, it, expect, vi } from 'vitest'
import { encodeWav, remoteSpeechIdentity } from '@aipoch/speech'
import { miniMaxSpeech } from '@aipoch/speech/contracts'
import { AnswerSpeechOwner } from '../speech/answer-speech-owner'
import { SettingsRepository } from './repository'
import { fetchSpeech, SpeechModelOwner } from './speech-model-owner'
import { netFetchStandard } from '../network-fetch'
import { resolveSpeechFilmOverride, speechBaseUrl } from '../../shared/speech-model-settings'
vi.mock('../network-fetch', () => ({ netFetchStandard: vi.fn() }))
vi.mock('./crypto', async (original) => ({
  ...(await original<typeof import('./crypto')>()),
  encryptKey: (v: string) => 'enc:' + Buffer.from(v).toString('base64'),
  tryDecryptKey: (ref: string) => Buffer.from(ref.slice(4), 'base64').toString()
}))
configureTestRuntimeMetadata()
let dir: string
let repo: SettingsRepository
const service = {
  id: randomUUID(),
  name: 'Lab',
  baseUrl: 'https://example.test/path/v1/',
  choices: [
    { id: randomUUID(), modelId: 'example', voiceId: 'voice-a', language: 'en' as const },
    { id: randomUUID(), modelId: 'example', voiceId: 'voice-b', language: 'en' as const }
  ]
}
const binding = { serviceId: service.id, choiceId: service.choices[1].id }
it('uses the host POST transport and never follows speech redirects or sends ambient credentials', async () => {
  const send = vi.mocked(netFetchStandard).mockResolvedValueOnce(new Response('ok'))
  const signal = new AbortController().signal
  const init = {
    method: 'POST',
    body: '{"input":"test"}',
    headers: { authorization: 'Bearer example' },
    signal
  }
  await expect(fetchSpeech('http://unsafe.invalid/audio/speech', init)).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
  const url = 'https://example.test/v1/audio/speech'
  await fetchSpeech(url, { ...init, redirect: 'follow', credentials: 'include' })
  expect(send).toHaveBeenCalledExactlyOnceWith(url, {
    ...init,
    redirect: 'error',
    credentials: 'omit'
  })
})
it.each(['', 'pt-BR'])(
  'preserves an unsupported stored language %j without sending requests',
  async (language) => {
    const owner = new SpeechModelOwner(repo)
    const saved = await owner.mutate(save)
    await owner.mutate({ kind: 'bind', binding, revision: saved.revision })
    const path = join(dir, 'settings.json')
    const document = JSON.parse(await readFile(path, 'utf8'))
    document.speechServices[0].choices[1].language = language
    await writeFile(path, JSON.stringify(document))
    expect(await owner.selection()).toEqual({ kind: 'unavailable' })
    expect(await owner.resolve()).toEqual({ kind: 'unavailable' })
    await repo.setLocalePreference('en')
    expect(JSON.parse(await readFile(path, 'utf8')).speechServices).toEqual(document.speechServices)
    const snapshot = await owner.snapshot()
    expect(snapshot.services[0].choices[1].language).toBe(language)
    expect(JSON.stringify(snapshot)).not.toContain('keyRef')
    await owner.mutate({ ...save, revision: snapshot.revision, key: 'keep' })
    expect(await owner.resolve()).toMatchObject({
      speech: { language: 'en', apiKey: 'private-credential' }
    })
  }
)
it('stores the local Kokoro language as the shared default', async () => {
  vi.stubEnv('OPEN_SCIENCE_KOKORO_ZH_DIR', dir)
  const owner = new SpeechModelOwner(repo)
  const before = await owner.snapshot()
  expect(before.defaultLocalLanguage).toBeUndefined()
  expect(await owner.resolve('assistant')).toEqual({
    kind: 'local',
    language: 'en',
    voice: 'af_heart'
  })
  const after = await owner.mutate({
    kind: 'set-default-local-language',
    language: 'zh',
    revision: before.revision
  })
  expect(after.defaultLocalLanguage).toBe('zh')
  expect(await owner.resolve('assistant')).toMatchObject({
    kind: 'local',
    language: 'zh',
    voice: 'zm_009'
  })
  expect(await owner.resolve('film')).toMatchObject({ kind: 'local', language: 'zh' })
})

it('reads old choices as English and distinguishes languages on the same voice', async () => {
  const legacy = {
    ...service,
    choices: service.choices.map((c) => ({ id: c.id, voiceId: c.voiceId, modelId: c.modelId })),
    baseUrl: 'http://127.0.0.1:12345/v1'
  }
  const revision = randomUUID()
  await writeFile(
    join(dir, 'settings.json'),
    JSON.stringify({
      version: 2,
      providers: [],
      speechRevision: revision,
      speechServices: [legacy],
      filmSpeech: binding
    })
  )
  const owner = new SpeechModelOwner(repo)
  const original = await owner.selection()
  expect(original).toMatchObject({ kind: 'external', language: 'en' })
  const changed = {
    ...legacy,
    choices: [
      { ...service.choices[1], language: 'zh' as const },
      { ...service.choices[1], id: randomUUID() }
    ]
  }
  await owner.mutate({ kind: 'save', service: changed, revision, key: 'clear' })
  expect(await owner.selection()).toMatchObject({
    kind: 'external',
    language: 'zh',
    identity: expect.not.stringMatching(
      original.kind === 'external' ? original.identity : 'missing'
    )
  })
  expect(await owner.resolve()).toMatchObject({ speech: { language: 'zh' } })
})
it('preserves legacy film-only consent across unrelated settings writes, migration and unbinding', async () => {
  const path = join(dir, 'settings.json')
  const saved = await new SpeechModelOwner(repo).mutate(save)
  const legacy = { ...JSON.parse(await readFile(path, 'utf8')), filmSpeech: binding }
  await writeFile(path, JSON.stringify(legacy))
  await repo.setLocalePreference('en')
  const owner = new SpeechModelOwner(new SettingsRepository(dir))
  expect(await owner.snapshot()).toMatchObject({ defaultBinding: null, filmBinding: binding })
  expect(await owner.selection('assistant')).toEqual({ kind: 'local', language: 'en' })
  expect(await owner.resolve('assistant')).toMatchObject({ kind: 'local' })
  expect(await owner.resolve('film')).toMatchObject({ kind: 'external' })
  const updated = await owner.mutate({ ...save, revision: saved.revision, key: 'keep' })
  const stored = JSON.parse(await readFile(path, 'utf8'))
  expect(stored.speechFilmBinding).toEqual(binding)
  expect(stored).not.toHaveProperty('filmSpeech')
  expect(stored).not.toHaveProperty('speechDefaultBinding')
  await owner.mutate({ kind: 'bind', target: 'film', revision: updated.revision })
  expect(await new SpeechModelOwner(new SettingsRepository(dir)).resolve('film')).toMatchObject({
    kind: 'local',
    language: 'en'
  })
})

it('never posts answers with film-only consent, even without Kokoro, until the user opts in', async () => {
  const path = join(dir, 'settings.json')
  const saved = await new SpeechModelOwner(repo).mutate(save)
  await writeFile(
    path,
    JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), filmSpeech: binding })
  )
  const models = new SpeechModelOwner(new SettingsRepository(dir))
  const transport = vi.fn<typeof fetch>(
    async () => new Response(new Uint8Array(encodeWav(new Float32Array([0.25, -0.25]), 24000)))
  )
  const acquireUse = vi.fn(async (): Promise<never> => {
    throw new Error('Kokoro not installed')
  })
  const owner = new AnswerSpeechOwner(
    models,
    { acquireUse, getSnapshot: vi.fn(async () => ({ installedRevision: 'test' }) as never) },
    transport
  )
  const content = 'A 组 p < 0.05，B 组 p > 0.10。'
  const client = {}
  const read = (): ReturnType<AnswerSpeechOwner['readSegment']> =>
    owner.readSegment(
      client,
      { requestId: randomUUID(), messageId: 'answer', content, sequence: 0 },
      new AbortController().signal
    )
  await expect(read()).rejects.toThrow('Kokoro not installed')
  expect(transport).not.toHaveBeenCalled()
  const enabled = await models.mutate({
    kind: 'bind',
    target: 'assistant',
    binding,
    revision: saved.revision
  })
  await expect(read()).resolves.toMatchObject({ isLast: true })
  expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toMatchObject({
    input: content,
    voice: 'voice-b'
  })
  const disabled = await models.mutate({
    kind: 'bind',
    target: 'assistant',
    revision: enabled.revision
  })
  await expect(read()).rejects.toThrow('Kokoro not installed')
  expect(transport).toHaveBeenCalledOnce()
  expect(await models.resolve('film')).toMatchObject({ kind: 'external' })
  await models.mutate({ kind: 'remove', id: service.id, revision: disabled.revision })
  const reopened = new SpeechModelOwner(new SettingsRepository(dir))
  expect(await reopened.resolve('film')).toMatchObject({ kind: 'local', language: 'en' })
  expect(await reopened.resolve('assistant')).toMatchObject({ kind: 'local' })
  await owner.close()
})

it('does not restore a mirrored legacy alias when clearing an explicit shared voice', async () => {
  const owner = new SpeechModelOwner(repo)
  const saved = await owner.mutate(save)
  const path = join(dir, 'settings.json')
  await writeFile(
    path,
    JSON.stringify({
      ...JSON.parse(await readFile(path, 'utf8')),
      speechDefaultBinding: binding,
      filmSpeech: binding
    })
  )
  expect((await owner.snapshot()).filmBinding).toBeUndefined()
  expect(await owner.resolve('assistant')).toMatchObject({ kind: 'external' })
  await owner.mutate({ kind: 'bind', target: 'default', revision: saved.revision })
  expect(await owner.resolve('assistant')).toMatchObject({ kind: 'local' })
  expect(await owner.resolve('film')).toMatchObject({ kind: 'local', language: 'en' })
})

it('keeps AI answer and research film bindings independent with a shared default', async () => {
  const owner = new SpeechModelOwner(repo)
  const saved = await owner.mutate(save)
  const defaultBinding = { serviceId: service.id, choiceId: service.choices[0].id }
  const filmBinding = { serviceId: service.id, choiceId: service.choices[1].id }
  const afterDefault = await owner.mutate({
    kind: 'bind',
    target: 'default',
    binding: defaultBinding,
    revision: saved.revision
  })
  const afterAssistant = await owner.mutate({
    kind: 'bind',
    target: 'assistant',
    binding: defaultBinding,
    revision: afterDefault.revision
  })
  await owner.mutate({
    kind: 'bind',
    target: 'film',
    binding: filmBinding,
    revision: afterAssistant.revision
  })
  expect(await owner.resolve('assistant')).toMatchObject({
    kind: 'external',
    speech: { voice: service.choices[0].voiceId }
  })
  expect(await owner.resolve('film')).toMatchObject({
    kind: 'external',
    speech: { voice: service.choices[1].voiceId }
  })
})
it('does not promote a film-only override into the default or AI answer binding', async () => {
  const owner = new SpeechModelOwner(repo)
  const saved = await owner.mutate(save)
  await owner.mutate({
    kind: 'bind',
    target: 'film',
    binding,
    revision: saved.revision
  })

  expect(await owner.resolve('film')).toMatchObject({ kind: 'external' })
  expect(await owner.resolve('assistant')).toMatchObject({ kind: 'local' })
  expect((await owner.snapshot()).defaultBinding).toBeNull()
})
it('only interprets the legacy alias as a film override on old snapshots', () => {
  expect(resolveSpeechFilmOverride({ defaultBinding: undefined, binding })).toBeUndefined()
  expect(resolveSpeechFilmOverride({ binding })).toEqual(binding)
})
it('does not expose a film-only override as the default selection', async () => {
  const owner = new SpeechModelOwner(repo)
  const saved = await owner.mutate(save)
  await owner.mutate({ kind: 'bind', target: 'film', binding, revision: saved.revision })
  const snapshot = await owner.snapshot()
  expect(snapshot.defaultBinding).toBeNull()
  expect(snapshot.filmBinding).toEqual(binding)
})
it('keeps a local default after JSON transport when only film is overridden', async () => {
  const owner = new SpeechModelOwner(repo)
  const saved = await owner.mutate(save)
  await owner.mutate({ kind: 'bind', target: 'film', binding, revision: saved.revision })
  const transported = JSON.parse(JSON.stringify(await owner.snapshot())) as Awaited<
    ReturnType<typeof owner.snapshot>
  >
  expect(transported.defaultBinding).toBeNull()
  expect(transported.binding).toEqual(binding)
  expect(resolveSpeechFilmOverride(transported)).toEqual(binding)
})
const save = {
  kind: 'save',
  revision: 'initial',
  service,
  key: { replace: 'private-credential' }
} as const
beforeEach(async () => {
  vi.stubEnv('OPEN_SCIENCE_KOKORO_CDN_PREVIEW', undefined)
  vi.stubEnv('OPEN_SCIENCE_KOKORO_ZH_DIR', undefined)
  vi.stubEnv('OPEN_SCIENCE_KOKORO_ES_FR_DIR', undefined)
  dir = await mkdtemp(join(tmpdir(), 'speech-test-'))
  repo = new SettingsRepository(dir)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})
it('requires explicit binding and isolates revisions, destinations and credentials', async () => {
  const owner = new SpeechModelOwner(repo)
  expect(await owner.resolve()).toMatchObject({ kind: 'local', language: 'en' })
  const saved = await owner.mutate(save)
  expect(saved.binding).toBeUndefined()
  expect(JSON.stringify(saved)).not.toMatch(/keyRef|private-credential/)
  expect(await readFile(join(dir, 'settings.json'), 'utf8')).not.toContain('private-credential')
  const active = await owner.mutate({ kind: 'bind', binding, revision: saved.revision })
  await expect(
    owner.mutate({ kind: 'remove', id: service.id, revision: saved.revision })
  ).rejects.toThrow('changed')
  const fresh = new SpeechModelOwner(new SettingsRepository(dir))
  const target = await fresh.resolve()
  expect(target).toMatchObject({
    kind: 'external',
    speech: {
      voice: 'voice-b',
      endpoint: 'https://example.test/path/v1/audio/speech',
      apiKey: 'private-credential'
    }
  })
  if (target.kind !== 'external') throw new Error('Expected the saved speech target')
  expect(await fresh.selection()).toEqual({
    kind: 'external',
    revision: active.revision,
    label: target.label,
    language: 'en',
    identity: remoteSpeechIdentity(target.speech)
  })
  const changed = {
    ...save,
    revision: active.revision,
    service: { ...service, baseUrl: 'https://different.test/v1' }
  }
  await expect(fresh.mutate({ ...changed, key: 'keep' })).rejects.toThrow('key')
  expect((await fresh.mutate(changed)).binding).toBeUndefined()
})

it.each([
  [
    'bailian',
    'https://ws-demo.cn-beijing.maas.aliyuncs.com',
    'qwen-audio-3.1-tts-plus',
    '/api/v1/services/audio/tts/SpeechSynthesizer'
  ],
  [
    'bailian',
    'https://llm-n9tdz8eokgkk7gga.ap-southeast-1.maas.aliyuncs.com',
    'qwen-audio-3.1-tts-flash',
    '/api/v1/services/audio/tts/SpeechSynthesizer'
  ],
  [
    'bailian',
    'https://llm-n9tdz8eokgkk7gga.eu-central-1.maas.aliyuncs.com',
    'qwen-audio-3.1-tts-flash',
    '/api/v1/services/audio/tts/SpeechSynthesizer'
  ],
  [
    'volcengine',
    'https://voice.cn-beijing.volces.com',
    'doubao-seed-tts-3.0',
    '/api/v3/text-to-speech/private_voice/streaming'
  ]
] as const)(
  'uses the same %s voice for a preview and a persisted film selection',
  async (vendorId, baseUrl, modelId, path) => {
    const response =
      vendorId === 'bailian'
        ? 'data:{"output":{"audio":{"data":"AEA="}}}\n\ndata:{"output":{"finish_reason":"stop"}}\n\n'
        : '{"event":"audio","audio":"AEA="}\n{"event":"final","reason":"TTS_STREAM_FINAL_REASON_CLOSED","is_final":true}\n'
    const send = vi.fn<typeof fetch>(async () => new Response(response))
    const owner = new SpeechModelOwner(repo, send)
    const choice = { ...service.choices[1], voiceId: 'private_voice', modelId }
    const config = { ...service, vendorId, baseUrl, choices: [choice] }
    const saved = await owner.mutate({ ...save, service: config })
    expect(saved.binding).toBeUndefined()
    const test = {
      service: config,
      revision: saved.revision,
      key: 'keep' as const,
      choiceId: choice.id,
      requestId: randomUUID()
    }
    expect(await owner.test('client', test)).toMatchObject({ ok: true })
    expect(send.mock.calls[0][0]).toBe(baseUrl + path)
    for (const destination of [
      baseUrl + '.example.org',
      baseUrl + '/other',
      'https://ws-other.cn-beijing.maas.aliyuncs.com'
    ]) {
      expect(
        (await owner.test('client', { ...test, service: { ...config, baseUrl: destination } })).ok
      ).toBe(false)
    }
    expect(send).toHaveBeenCalledOnce()
    await owner.mutate({ kind: 'bind', binding, revision: saved.revision })
    const reopened = new SpeechModelOwner(new SettingsRepository(dir))
    expect(await reopened.resolve()).toMatchObject({
      kind: 'external',
      speech: { style: vendorId, endpoint: baseUrl + path, voice: choice.voiceId, model: modelId }
    })
    expect(JSON.stringify(await reopened.selection())).not.toContain('private-credential')
  }
)
it('persists and resolves a MiniMax service without treating it as custom Audio Speech', async () => {
  const owner = new SpeechModelOwner(repo, async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    expect(body.model).toBe('speech-2.8-hd')
    expect(body.voice_setting.voice_id).toBe('Chinese (Mandarin)_News_Anchor')
    return new Response(
      JSON.stringify({
        base_resp: { status_code: 0 },
        data: { status: 2, audio: encodeWav(new Float32Array([0.2, -0.2]), 24000).toString('hex') }
      })
    )
  })
  const mini = {
    ...service,
    name: 'MiniMax voices',
    vendorId: miniMaxSpeech.id,
    baseUrl: miniMaxSpeech.regions[0].baseUrl,
    choices: [
      {
        id: randomUUID(),
        modelId: 'speech-2.8-hd',
        voiceId: 'Chinese (Mandarin)_News_Anchor',
        language: 'zh' as const
      }
    ]
  }
  const saved = await owner.mutate({
    kind: 'save',
    revision: 'initial',
    service: mini,
    key: save.key
  })
  expect(saved.services[0]).toMatchObject({
    vendorId: 'minimax',
    baseUrl: 'https://api.minimax.cn/v1'
  })
  await owner.mutate({
    kind: 'bind',
    revision: saved.revision,
    binding: { serviceId: mini.id, choiceId: mini.choices[0].id }
  })
  const fresh = new SpeechModelOwner(new SettingsRepository(dir))
  const resolved = await fresh.resolve()
  expect(resolved).toMatchObject({
    kind: 'external',
    speech: {
      style: 'minimax',
      endpoint: 'https://api.minimax.cn/v1/t2a_v2',
      model: 'speech-2.8-hd',
      voice: 'Chinese (Mandarin)_News_Anchor',
      language: 'zh'
    }
  })
  const preview = await owner.test('mini-client', {
    revision: (await owner.snapshot()).revision,
    service: mini,
    key: save.key,
    choiceId: mini.choices[0].id,
    requestId: randomUUID()
  })
  expect(preview.ok).toBe(true)
  const revision = (await fresh.snapshot()).revision
  const changed = {
    ...save,
    revision,
    service: { ...mini, baseUrl: miniMaxSpeech.regions[1].baseUrl }
  }
  await expect(fresh.mutate({ ...changed, key: 'keep' })).rejects.toThrow('key')
  expect((await fresh.mutate(changed)).binding).toBeUndefined()
})
it.each([
  [1001, 'timeout'],
  [1002, 'rate-limit'],
  [1004, 'credentials'],
  [1008, 'quota'],
  [2013, 'configuration'],
  [20132, 'configuration']
] as const)(
  'classifies MiniMax preview error %i without forwarding provider messages',
  async (status_code, code) => {
    const owner = new SpeechModelOwner(repo, async () =>
      Response.json({ base_resp: { status_code, status_msg: 'private' } })
    )
    const mini = {
      ...service,
      vendorId: miniMaxSpeech.id,
      baseUrl: miniMaxSpeech.regions[0].baseUrl,
      choices: service.choices.map((c) => ({ ...c, modelId: 'speech-2.8-turbo' }))
    }
    const result = await owner.test('client', {
      revision: 'initial',
      service: mini,
      key: save.key,
      choiceId: binding.choiceId,
      requestId: randomUUID()
    })
    expect(result).toEqual({ ok: false, code })
  }
)
it('keeps unknown stored MiniMax models on disk but never binds, previews or resolves them', async () => {
  const send = vi.fn()
  const owner = new SpeechModelOwner(repo, send)
  const mini = {
    ...service,
    vendorId: miniMaxSpeech.id,
    baseUrl: miniMaxSpeech.regions[0].baseUrl,
    choices: service.choices.map((c) => ({ ...c, modelId: 'speech-2.8-hd' }))
  }
  await expect(
    owner.mutate({ ...save, service: { ...mini, baseUrl: service.baseUrl } })
  ).rejects.toThrow('Invalid')
  const saved = await owner.mutate({ ...save, service: mini })
  const { revision } = await owner.mutate({ kind: 'bind', binding, revision: saved.revision })
  const path = join(dir, 'settings.json')
  const doc = JSON.parse(await readFile(path, 'utf8'))
  mini.choices[1].modelId = 'future-model'
  doc.speechServices[0].choices = mini.choices
  await writeFile(path, JSON.stringify(doc))
  await repo.setLocalePreference('en')
  expect(JSON.parse(await readFile(path, 'utf8')).speechServices).toEqual(doc.speechServices)
  expect(await owner.resolve()).toEqual({ kind: 'unavailable' })
  expect(await owner.selection()).toEqual({ kind: 'unavailable' })
  await expect(owner.mutate({ kind: 'bind', binding, revision })).rejects.toThrow('unavailable')
  expect(
    await owner.test('test', {
      revision,
      service: mini,
      key: 'keep',
      choiceId: binding.choiceId,
      requestId: randomUUID()
    })
  ).toEqual({ ok: false, code: 'configuration' })
  expect(send).not.toHaveBeenCalled()
})
it('probes one fixed sentence, without saving or disclosing the key to another endpoint', async () => {
  const fetch = vi.fn(
    async () => new Response(new Uint8Array(encodeWav(new Float32Array(2400).fill(0.1), 24000)))
  )
  const owner = new SpeechModelOwner(repo, fetch)
  const request = {
    revision: 'initial',
    requestId: randomUUID(),
    choiceId: binding.choiceId,
    service,
    key: save.key
  }
  expect(await owner.test('a', request)).toMatchObject({
    ok: true,
    wav: expect.stringMatching(/^UklGR/)
  })
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    'https://example.test/path/v1/audio/speech',
    expect.objectContaining({
      body: JSON.stringify({
        model: 'example',
        input: 'Hello, this is a sample of the selected voice in English.',
        voice: 'voice-b',
        response_format: 'wav'
      })
    })
  )
  expect((await owner.snapshot()).services).toHaveLength(0)
  expect(
    await owner.test('a', {
      ...request,
      service: { ...service, baseUrl: 'https://bad.test/v1' },
      key: 'keep'
    })
  ).toMatchObject({ ok: false })
  expect(fetch).toHaveBeenCalledTimes(1)
})
it.each([
  ['zh', '你好，这是语音合成的中文试听示例。'],
  ['ja', 'こんにちは。選択した音声で日本語を読み上げています。'],
  ['fr', 'Bonjour, voici un exemple de la voix sélectionnée en français.'],
  ['es', 'Hola, así suena la voz seleccionada en español.'],
  ['de', 'Hallo, so klingt die ausgewählte Stimme auf Deutsch.'],
  ['ko', '안녕하세요. 선택한 목소리로 한국어 문장을 읽어 드립니다.'],
  ['ru', 'Здравствуйте! Так звучит выбранный голос на русском языке.']
] as const)(
  'previews and persists %s without automatically enabling the voice',
  async (language, input) => {
    const transport = vi.fn<typeof fetch>(
      async () => new Response(new Uint8Array(encodeWav(new Float32Array(2400).fill(0.1), 24000)))
    )
    const owner = new SpeechModelOwner(repo, transport)
    const choice = { ...service.choices[1], language }
    const draft = { ...save, service: { ...service, choices: [service.choices[0], choice] } }
    const preview = await owner.test('local', {
      service: draft.service,
      key: draft.key,
      revision: draft.revision,
      choiceId: choice.id,
      requestId: randomUUID()
    })
    expect(preview.ok).toBe(true)
    expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toEqual({
      model: choice.modelId,
      voice: choice.voiceId,
      response_format: 'wav',
      input
    })
    const saved = await owner.mutate(draft)
    expect(saved.binding).toBeUndefined()
    await owner.mutate({ kind: 'bind', revision: saved.revision, binding })
    const reopened = new SpeechModelOwner(new SettingsRepository(dir), transport)
    expect(await reopened.resolve()).toMatchObject({ speech: { language, voice: choice.voiceId } })
    expect(transport).toHaveBeenCalledOnce()
  }
)

it('only the initiating client can cancel a preview', async () => {
  const transport = vi.fn<typeof fetch>(
    (_, init) =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')))
      )
  )
  const owner = new SpeechModelOwner(repo, transport)
  const requestId = randomUUID()
  const pending = owner.test('one', {
    revision: 'initial',
    requestId,
    choiceId: binding.choiceId,
    service,
    key: save.key
  })
  await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce())
  owner.cancel('two', requestId)
  expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(false)
  owner.cancel('one', requestId)
  expect(await pending).toEqual({ ok: false, code: 'cancelled' })
})
it.each([
  'http://example.org',
  'https://example.org/v1/audio/speech/',
  'https://user:pass@example.org',
  'https://example.org/?key=secret',
  'https://example.org/#test'
])('rejects unsafe or ambiguous base %s', (url) => {
  expect(speechBaseUrl.safeParse(url).success).toBe(false)
})

it('keeps the shared local default across restart and downgrade', async () => {
  vi.stubEnv('OPEN_SCIENCE_KOKORO_ZH_DIR', dir)
  const owner = new SpeechModelOwner(repo)
  const saved = await owner.mutate(save)
  const cloud = await owner.mutate({
    kind: 'bind',
    target: 'default',
    binding,
    revision: saved.revision
  })
  const local = await owner.mutate({
    kind: 'set-default-local-language',
    language: 'zh',
    revision: cloud.revision
  })
  expect(local.defaultBinding).toBeNull()
  expect(local.defaultLocalLanguage).toBe('zh')
  await repo.setLocalePreference('en')
  const fresh = new SpeechModelOwner(new SettingsRepository(dir))
  expect(await fresh.resolve('assistant')).toEqual({
    kind: 'local',
    language: 'zh',
    voice: 'zm_009'
  })
  expect(await fresh.resolve('film')).toMatchObject({ kind: 'local', language: 'zh' })
  const path = join(dir, 'settings.json')
  const stored = JSON.parse(await readFile(path, 'utf8'))
  expect(stored).not.toHaveProperty('speechDefaultBinding')
  expect(stored.speechDefaultLocalLanguage).toBe('zh')
  expect(stored).not.toHaveProperty('speechAssistantBinding')
  stored.speechDefaultLocalLanguage = 'unsupported'
  await writeFile(path, JSON.stringify(stored))
  expect(await fresh.resolve('assistant')).toEqual({ kind: 'unavailable' })
  await fresh.mutate({ kind: 'bind', target: 'assistant', binding, revision: local.revision })
  expect(await fresh.resolve('assistant')).toMatchObject({ kind: 'external' })
})
it('migrates a previous non-English preference only for local answers', async () => {
  vi.stubEnv('OPEN_SCIENCE_KOKORO_ZH_DIR', dir)
  const path = join(dir, 'settings.json')
  const owner = new SpeechModelOwner(repo)
  const saved = await owner.mutate(save)
  const stored = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...stored, speechLocalLanguage: 'zh' }))
  expect(await owner.resolve('assistant')).toMatchObject({ kind: 'local', voice: 'zm_009' })
  await writeFile(
    path,
    JSON.stringify({
      ...stored,
      speechRevision: saved.revision,
      speechDefaultBinding: binding,
      speechLocalLanguage: 'zh'
    })
  )
  expect(await owner.resolve('assistant')).toMatchObject({ kind: 'external' })
})

it.each([{}, { speechChineseModel: 'v1.1' }])(
  'migrates stored Mandarin preferences without activating a service: %j',
  async (extra) => {
    const path = join(dir, 'settings.json')
    await writeFile(
      path,
      JSON.stringify({ version: 2, providers: [], speechDefaultLocalLanguage: 'zh', ...extra })
    )
    const owner = new SpeechModelOwner(repo)
    expect((await owner.snapshot()).availableLocalLanguages).not.toContain('zh')
    expect(await owner.resolve('assistant')).toEqual({ kind: 'unavailable' })
    expect(await owner.selection('film')).toEqual({ kind: 'unavailable' })
    await repo.setLocalePreference('en')
    const stored = JSON.parse(await readFile(path, 'utf8'))
    expect(stored.speechDefaultLocalLanguage).toBe('zh')
    expect(stored).not.toHaveProperty('speechChineseModel')
    vi.stubEnv('OPEN_SCIENCE_KOKORO_ZH_DIR', dir)
    const fresh = new SpeechModelOwner(new SettingsRepository(dir))
    for (const scope of ['assistant', 'film'] as const) {
      expect(await fresh.resolve(scope)).toEqual({ kind: 'local', language: 'zh', voice: 'zm_009' })
      expect(await fresh.selection(scope)).toMatchObject({
        kind: 'local',
        language: 'zh',
        identity: expect.stringContaining('zm_009')
      })
    }
  }
)

it('does not promote a legacy film default over a local answer override', async () => {
  vi.stubEnv('OPEN_SCIENCE_KOKORO_ZH_DIR', dir)
  const owner = new SpeechModelOwner(repo)
  await owner.mutate(save)
  const path = join(dir, 'settings.json')
  const prev = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(
    path,
    JSON.stringify({ ...prev, speechLocalAnswer: { language: 'zh', defaultBinding: binding } })
  )
  await repo.setLocalePreference('en')
  expect(await owner.resolve('assistant')).toMatchObject({ kind: 'local', voice: 'zm_009' })
  expect(await owner.resolve('film')).toMatchObject({ kind: 'external' })
})

it.each(['remove', 'change'] as const)(
  'never redirects answers to another service on override %s',
  async (action) => {
    const owner = new SpeechModelOwner(repo)
    const first = await owner.mutate(save)
    const other = { ...service, id: randomUUID(), name: 'Other', baseUrl: 'https://example.org/v1' }
    const second = await owner.mutate({ ...save, service: other, revision: first.revision })
    const def = await owner.mutate({
      kind: 'bind',
      target: 'default',
      binding: { ...binding, serviceId: other.id },
      revision: second.revision
    })
    const override = await owner.mutate({
      kind: 'bind',
      target: 'assistant',
      binding,
      revision: def.revision
    })
    await owner.mutate(
      action === 'remove'
        ? { kind: 'remove', id: service.id, revision: override.revision }
        : {
            ...save,
            service: { ...service, baseUrl: 'https://moved.test' },
            revision: override.revision
          }
    )
    expect(await owner.resolve('assistant')).toEqual({ kind: 'unavailable' })
    expect(await owner.resolve('film')).toMatchObject({
      kind: 'external',
      speech: { endpoint: 'https://example.org/v1/audio/speech' }
    })
  }
)

it('does not inherit a cloud voice from a malformed override after a settings rewrite', async () => {
  const owner = new SpeechModelOwner(repo)
  await owner.mutate(save)
  const path = join(dir, 'settings.json')
  const prev = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(
    path,
    JSON.stringify({
      ...prev,
      speechDefaultBinding: binding,
      speechAssistantBinding: { serviceId: 'invalid' }
    })
  )
  await repo.setLocalePreference('en')
  expect(await owner.resolve('assistant')).toEqual({ kind: 'unavailable' })
  expect(await owner.resolve('film')).toMatchObject({ kind: 'external' })
})

it.each([
  ['es', 'ef_dora'],
  ['fr', 'ff_siwis']
] as const)(
  'keeps the %s voice, cache and film selection consistent when a local pronunciation pack is enabled',
  async (language, voice) => {
    const owner = new SpeechModelOwner(repo)
    await owner.mutate({ kind: 'set-default-local-language', language, revision: 'initial' })
    const previous = await owner.selection('film')
    vi.stubEnv('OPEN_SCIENCE_KOKORO_ES_FR_DIR', dir)
    const selected = await owner.selection('film')
    expect(selected).toMatchObject({
      kind: 'local',
      language,
      identity: expect.stringContaining('espeak')
    })
    expect(selected).not.toEqual(previous)
    expect(await owner.selection('assistant')).toEqual(selected)
    for (const scope of ['film', 'assistant'] as const)
      expect(await owner.resolve(scope)).toEqual({ kind: 'local', language, voice })
    vi.stubEnv('OPEN_SCIENCE_HOST_PACKAGED', '1')
    expect(await owner.selection('film')).toEqual(previous)
  }
)

it('selects managed Mandarin without a staging path when previewing the CDN catalog', async () => {
  vi.stubEnv('OPEN_SCIENCE_KOKORO_CDN_PREVIEW', '1')
  const owner = new SpeechModelOwner(repo)
  const saved = await owner.mutate({
    kind: 'set-default-local-language',
    language: 'zh',
    revision: 'initial'
  })
  expect(saved.availableLocalLanguages).toContain('zh')
  for (const scope of ['assistant', 'film'] as const)
    expect(await owner.resolve(scope)).toEqual({ kind: 'local', language: 'zh', voice: 'zm_009' })
})

it('keeps legacy film consent separate when migrating an old Mandarin language preference', async () => {
  vi.stubEnv('OPEN_SCIENCE_KOKORO_ZH_DIR', dir)
  await new SpeechModelOwner(repo).mutate(save)
  const path = join(dir, 'settings.json')
  const stored = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(
    path,
    JSON.stringify({ ...stored, speechLocalLanguage: 'zh', filmSpeech: binding })
  )
  await repo.setLocalePreference('en')
  const owner = new SpeechModelOwner(new SettingsRepository(dir))
  expect(await owner.resolve('assistant')).toEqual({
    kind: 'local',
    language: 'zh',
    voice: 'zm_009'
  })
  expect(await owner.resolve('film')).toMatchObject({
    kind: 'external',
    speech: { voice: 'voice-b' }
  })
})
