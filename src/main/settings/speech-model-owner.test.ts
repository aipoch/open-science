import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, it, expect, vi } from 'vitest'
import { encodeVideoWav, remoteSpeechIdentity } from '@aipoch/research-film'
import { SettingsRepository } from './repository'
import { fetchSpeech, SpeechModelOwner } from './speech-model-owner'
import { netFetchStandard } from '../network-fetch'
import { speechBaseUrl } from '../../shared/speech-model-settings'
vi.mock('../network-fetch', () => ({ netFetchStandard: vi.fn() }))
vi.mock('./crypto', async (original) => ({
  ...(await original<typeof import('./crypto')>()),
  encryptKey: (v: string) => 'enc:' + Buffer.from(v).toString('base64'),
  tryDecryptKey: (ref: string) => Buffer.from(ref.slice(4), 'base64').toString()
}))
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
const save = {
  kind: 'save',
  revision: 'initial',
  service,
  key: { replace: 'private-credential' }
} as const
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'speech-test-'))
  repo = new SettingsRepository(dir)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})
it('requires explicit binding and isolates revisions, destinations and credentials', async () => {
  const owner = new SpeechModelOwner(repo)
  expect(await owner.resolve()).toEqual({ kind: 'local' })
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
it('probes one fixed sentence, without saving or disclosing the key to another endpoint', async () => {
  const fetch = vi.fn(
    async () =>
      new Response(new Uint8Array(encodeVideoWav(new Float32Array(2400).fill(0.1), 24000)))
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
      async () =>
        new Response(new Uint8Array(encodeVideoWav(new Float32Array(2400).fill(0.1), 24000)))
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
