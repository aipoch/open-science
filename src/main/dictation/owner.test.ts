import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openDictationDecoder } from './decoder'
import { createDictationOwner } from './owner'
import { selectDictationEngines } from './models'
import { ApplicationCallerLeaseRegistry } from '../caller-lifecycle'
import { createElectronCallerContext, createWebCallerContext } from '../caller-context'
import { runtimeMetadata } from '../runtime-metadata'

vi.mock('node:child_process', { spy: true })
vi.mock('../runtime-metadata', { spy: true })

it('hides the Windows console, exchanges PCM and text, and cleans up the dictation worker', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'dictation-launch-'))
  const applicationPath = join(temp, 'app.asar')
  const resourcesPath = join(temp, 'app.asar.unpacked', 'resources')
  const workerPath = join(resourcesPath, 'dictation.cjs')
  const addon = Buffer.from('test engine')
  const addonPath = join(temp, 'sherpa-onnx.node')
  const tokensPath = join(temp, 'tokens.txt')
  const modelPath = join(temp, 'model.int8.onnx')
  const signal = new AbortController().signal
  const model = {
    revision: 'test',
    assets: [
      {
        file: 'sherpa-onnx.node',
        path: addonPath,
        size: addon.length,
        sha256: createHash('sha256').update(addon).digest('hex')
      },
      ...['tokens.txt', 'model.int8.onnx'].map((file) => ({
        file,
        path: join(temp, file),
        size: 1,
        sha256: '0'.repeat(64)
      }))
    ],
    release: vi.fn()
  }

  try {
    await mkdir(resourcesPath, { recursive: true })
    await writeFile(addonPath, addon)
    await writeFile(
      workerPath,
      `
      const { readFileSync } = require('node:fs')
      const engine = readFileSync(process.argv[2], 'utf8')
      process.on('message', (pcm) => {
        process.send(pcm.length ? engine + ': ' + pcm.readInt16LE() : {})
      })
      `
    )
    vi.mocked(runtimeMetadata).mockReturnValueOnce({
      version: '1.0.0',
      locale: 'en',
      packaged: true,
      applicationPath,
      homePath: temp,
      downloadsPath: temp,
      resourcesPath
    })
    const decoder = await openDictationDecoder(model, signal, 'auto')
    const [, , options] = vi.mocked(spawn).mock.lastCall!
    const workerDirectory = String(options?.cwd)
    try {
      expect(spawn).toHaveBeenLastCalledWith(
        process.execPath,
        [workerPath, join(workerDirectory, 'sherpa-onnx.node'), 'auto', tokensPath, modelPath],
        expect.objectContaining({
          windowsHide: true,
          serialization: 'advanced',
          stdio: ['ignore', 'ignore', 'ignore', 'ipc']
        })
      )
      const pending = decoder.decode(Buffer.from([42, 0]))
      await expect(decoder.decode(Buffer.from([43, 0]))).rejects.toThrow('unavailable')
      await expect(pending).resolves.toBe('test engine: 42')
      await expect(decoder.decode(Buffer.alloc(0))).rejects.toThrow('Speech recognition failed.')
      await expect(decoder.decode(Buffer.from([43, 0]))).resolves.toBe('test engine: 43')
    } finally {
      await decoder.close()
    }
    await expect(stat(workerDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

it('isolates local browser recordings even when tabs share a client lease and job id', async () => {
  const context = createWebCallerContext('same-client', { dictationPage: 'a' })
  const other = createWebCallerContext('same-client', { dictationPage: 'b' })
  const registry = new ApplicationCallerLeaseRegistry()
  const { lease } = registry.acquire(context)
  const id = '0'.repeat(36)
  const release = vi.fn()
  const owner = createDictationOwner(
    { acquireFiles: async () => ({ assets: [], revision: 'test', release }), close: vi.fn() },
    undefined,
    async () => ({ decode: async () => 'recognized', close: async () => {} })
  )
  try {
    for (const options of [
      { location: 'remote' },
      { principalKind: 'automation' },
      { actionOrigin: 'agent-session' }
    ] as const) {
      expect(() =>
        owner.prepare(
          id,
          createWebCallerContext('same-client', { ...options, dictationPage: 'a' }),
          lease,
          'auto'
        )
      ).toThrow()
    }
    expect(() => owner.transcribe(id, 'AAA=', context, lease)).toThrow()
    await owner.prepare(id, context, lease, 'auto')
    owner.cancel(id, other, lease)
    expect(() => owner.transcribe(id, 'AAA=', other, lease)).toThrow()
    expect(() => owner.prepare(id, other, lease, 'auto')).toThrow()
    expect(await owner.transcribe(id, 'AAA=', context, lease)).toBe('recognized')
    expect(() => owner.transcribe(id, 'AAA=', context, lease)).toThrow()
    expect(release).toHaveBeenCalledOnce()
    await owner.prepare(id, context, lease, 'auto')
    registry.dispose()
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2))
  } finally {
    await owner.close()
    registry.dispose()
  }
})

it('keeps the newest usable engine when the next release raises its macOS minimum', () => {
  const revisions = [
    ['v3', '15.0'],
    ['v2', '14.0'],
    ['v1', '13.0']
  ].map(([revision, minimumMacOS]) => ({ revision, minimumMacOS, assets: [] }))
  const select = (host: string): ReturnType<typeof selectDictationEngines> =>
    selectDictationEngines('darwin-arm64', { 'darwin-arm64': revisions }, () => host)
  expect(select('14.7').recommended?.revision).toBe('v2')
  expect(select('15.0').recommended?.revision).toBe('v3')
  expect(select('12.0').recognized.map((r) => r.revision)).toEqual(['v3', 'v2', 'v1'])
  expect(select('12.0').recommended).toBeUndefined()
})

it('gates the recommended macOS engine before exposing dictation, without probing other platforms', () => {
  const mac = { revision: 'mac-v1', minimumMacOS: '14.1', assets: [] },
    win = { revision: 'win-v1', assets: [] }
  const catalog = { 'darwin-arm64': [mac], 'win32-x64': [win] }
  for (const host of ['12.7', '13.6', '14.0.9', 'unknown', ''])
    expect(selectDictationEngines('darwin-arm64', catalog, () => host).recommended).toBeUndefined()
  for (const host of ['14.1', '14.10', '26.1'])
    expect(selectDictationEngines('darwin-arm64', catalog, () => host).recommended?.revision).toBe(
      mac.revision
    )
  for (const minimumMacOS of [undefined, 'bad'])
    expect(
      selectDictationEngines(
        'darwin-arm64',
        { 'darwin-arm64': [{ ...mac, minimumMacOS }] },
        () => '26.0'
      ).recommended
    ).toBeUndefined()
  const probe = vi.fn(() => {
    throw Error('unexpected probe')
  })
  expect(selectDictationEngines('win32-x64', catalog, probe).recommended?.revision).toBe(
    win.revision
  )
  expect(selectDictationEngines('darwin-x64', catalog, probe).recommended).toBeUndefined()
})

it('keeps the model leased until the cancelled decoder exits and discards its late result', async () => {
  const context = createElectronCallerContext(1)
  const registry = new ApplicationCallerLeaseRegistry()
  const { lease } = registry.acquire(context)
  const id = '0'.repeat(36)
  const release = vi.fn()
  const models = {
    acquireFiles: vi.fn(async () => ({ release, revision: 'test', assets: [] })),
    close: vi.fn()
  }
  const started = Promise.withResolvers<AbortSignal>()
  const result = Promise.withResolvers<string>()
  const owner = createDictationOwner(models, undefined, async (_use, signal) => ({
    decode: () => {
      started.resolve(signal)
      return result.promise
    },
    close: async () => {}
  }))
  expect(() => owner.transcribe(id, 'AAA=', createWebCallerContext('web'), lease)).toThrow(
    /desktop/
  )
  expect(() => owner.transcribe(id, 'ab', context, lease)).toThrow(/Invalid/)
  expect(models.acquireFiles).not.toHaveBeenCalled()
  const pending = owner.transcribe(id, 'AAA=', context, lease)
  const signal = await started.promise
  const other = createElectronCallerContext(2)
  owner.cancel(id, other, registry.acquire(other).lease)
  expect(signal.aborted).toBe(false)
  owner.cancel(id, context, lease)
  expect(signal.aborted).toBe(true)
  expect(release).not.toHaveBeenCalled()
  result.resolve('late')
  await expect(pending).rejects.toThrow()
  expect(release).toHaveBeenCalledOnce()
  await owner.close()
  registry.dispose()
})

it('leases the shared extension for French and Spanish and releases the base when the extension is missing', async () => {
  const context = createElectronCallerContext(2)
  const registry = new ApplicationCallerLeaseRegistry()
  const { lease } = registry.acquire(context)
  const use = { release: vi.fn(), revision: 'test', assets: [] }
  const base = {
    acquireFiles: vi
      .fn<(select?: (file: string) => boolean) => Promise<typeof use>>()
      .mockResolvedValue(use),
    close: vi.fn()
  }
  const pack = { ...use, release: vi.fn() }
  const whisper = { acquireUse: vi.fn(async () => pack), close: vi.fn() }
  const decode = vi.fn(async () => 'text')
  const openDecoder = vi.fn(async () => ({ decode, close: async () => {} }))
  const owner = createDictationOwner(base, whisper, openDecoder)
  const id = '0'.repeat(36)
  for (const language of ['fr', 'es'] as const) {
    await owner.prepare(id, context, lease, language)
    const select = base.acquireFiles.mock.lastCall?.[0]
    expect(['sherpa-onnx.node', 'model.int8.onnx', 'libonnxruntime.so.1'].filter(select!)).toEqual([
      'sherpa-onnx.node',
      'libonnxruntime.so.1'
    ])
    expect(() => owner.prepare(id, context, lease, language)).toThrow(/in progress/)
    await expect(owner.transcribe(id, 'AAA=', context, lease, language)).resolves.toBe('text')
    expect(openDecoder).toHaveBeenLastCalledWith(use, expect.any(AbortSignal), language, pack)
  }
  await owner.prepare(id, context, lease, 'fr')
  owner.cancel(id, context, lease)
  await vi.waitFor(() => expect(pack.release).toHaveBeenCalledTimes(3))
  expect(decode).toHaveBeenCalledTimes(2)
  whisper.acquireUse.mockRejectedValueOnce(new Error('model missing'))
  await expect(owner.transcribe(id, 'AAA=', context, lease, 'fr')).rejects.toThrow('model missing')
  expect(use.release).toHaveBeenCalledTimes(4)
  expect(pack.release).toHaveBeenCalledTimes(3)
  await owner.close()
  registry.dispose()
})

it('passes every sample to Whisper in bounded windows and cuts at a pause when available', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'dictation-windows-'))
  try {
    const addon = join(temp, 'decoder.cjs')
    await writeFile(
      addon,
      `
      exports.createOfflineRecognizer = () => ({})
      exports.createOfflineStream = () => ({})
      exports.acceptWaveformOffline = (stream, wave) => { stream.length = wave.samples.length }
      exports.decodeOfflineStreamAsync = (_, stream) => JSON.stringify({ text: String(stream.length) })
    `
    )
    const rate = 16000
    const audio = Buffer.alloc(40 * rate * 2, 0x20)
    audio.fill(0, 8 * rate * 2, Math.round(8.5 * rate) * 2)
    const result = spawnSync(process.execPath, [resolve('resources/dictation.cjs'), addon, 'fr'], {
      input: audio,
      encoding: 'utf8'
    })
    expect(result.status).toBe(0)
    const windows = result.stdout.trim().split(' ').map(Number)
    expect(windows[0]).toBeGreaterThan(8 * rate)
    expect(windows[0]).toBeLessThan(8.5 * rate)
    expect(Math.max(...windows)).toBeLessThan(29.5 * rate)
    expect(windows.reduce((sum, length) => sum + length, 0)).toBe(audio.length / 2)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

it('finishes a bounded live preview before decoding the final recording in the same worker', async () => {
  const context = createElectronCallerContext(1)
  const registry = new ApplicationCallerLeaseRegistry()
  const { lease } = registry.acquire(context)
  const release = vi.fn()
  const partial = Promise.withResolvers<string>()
  const decode = vi
    .fn<() => Promise<string>>()
    .mockReturnValueOnce(partial.promise)
    .mockResolvedValue('final')
  const close = vi.fn(async () => {})
  const open = vi.fn(async () => ({ decode, close }))
  const owner = createDictationOwner(
    {
      acquireFiles: async () => ({ release, revision: 'test', assets: [] }),
      close: async () => {}
    },
    undefined,
    open
  )
  const id = '1'.repeat(36)
  const preview = (): Promise<string> =>
    owner.transcribe(id, 'AAA=', context, lease, 'auto', 'preview')
  expect(preview).toThrow(/Invalid/)
  await owner.prepare(id, context, lease, 'auto')
  const displayed = preview()
  expect(preview).toThrow(/progress/)
  const finished = owner.transcribe(id, 'AAAAAA==', context, lease)
  expect(preview).toThrow(/progress/)
  partial.resolve('partial')
  await expect(displayed).resolves.toBe('partial')
  await expect(finished).resolves.toBe('final')
  expect(open).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(release).toHaveBeenCalledOnce()
  await owner.close()
  registry.dispose()
})
