import { configureTestElectronHost } from '../../../test/runtime-host'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { net } from 'electron'
import { DownloadChecksumError } from '@aipoch/resilient-download'
import { createLocalModelApi, createLocalModelOwner } from './owner'
import type { LocalModelRevision } from './catalog'
import { OCR_LANGUAGE_PACK_REVISIONS, PDF_TABLE_MODEL_REVISIONS } from './catalog'
import type { DownloadProgress } from '@aipoch/resilient-download'
import { LOCAL_MODEL_NOT_INSTALLED } from '../../shared/local-models'
import {
  acquireDataRootWriter,
  beginMigration,
  endMigration,
  waitForDataRootWriters
} from '../storage/migration-state'
import { composeApplicationRuntime } from '../application-runtime'
import * as durableJson from '@aipoch/durable-files'

vi.mock('@aipoch/durable-files', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aipoch/durable-files')>())
}))
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>()
  return { ...original, createReadStream: vi.fn(original.createReadStream) }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, link: vi.fn(fs.link) }
})

vi.mock('electron', () => ({
  net: { fetch: vi.fn() },
  app: { isPackaged: false, getPath: () => tmpdir() },
  dialog: {}
}))
const roots: string[] = []
beforeEach(() => vi.clearAllMocks())
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
const content = Buffer.from('model fixture')
// Distinct bytes for updates that must download instead of reusing an installed identical asset.
const updated = Buffer.from('updated model fixture')
const revision = (name: string, body = content): LocalModelRevision => ({
  revision: name,
  assets: ['detection.onnx', 'structure.onnx'].map((file) => ({
    file,
    url: `https://example.invalid/${name}/${file}`,
    size: body.length,
    sha256: createHash('sha256').update(body).digest('hex')
  }))
})
const prepare = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'local-models-'))
  roots.push(root)
  return root
}
const installFile = vi.fn(async (_url: string, path: string): Promise<string> => {
  await writeFile(path, content)
  return path
})
const waitForIdle = async (owner: ReturnType<typeof createLocalModelOwner>): Promise<void> => {
  await vi.waitFor(
    async () => expect((await owner.getSnapshot()).availability).not.toBe('installing'),
    // Installation hashes and publishes real files; the default 1s poll budget is too short
    // under hosted Windows disk contention, even though the enclosing test still has time.
    { timeout: 10_000 }
  )
}

it.each(['speech-recognition', 'speech-recognition-whisper'])(
  'reuses only unchanged weight hashes in %s and verifies same-size repairs',
  async (namespace) => {
    const root = await prepare(),
      model = revision('v1').assets[0],
      lib = { ...model, file: 'engine.node' },
      rev = { revision: 'v1', assets: [model, lib] }
    const folder = join(root, 'models', namespace, 'revisions', 'v1'),
      file = join(folder, model.file)
    const owner = createLocalModelOwner({
      namespace,
      dataRoot: () => root,
      revisions: [rev],
      download: installFile
    })
    try {
      await owner.install()
      await waitForIdle(owner)
      ;(await owner.acquireUse()).release()
      vi.mocked(createReadStream).mockClear()
      ;(await owner.acquireUse()).release()
      expect(vi.mocked(createReadStream).mock.calls.map((c) => c[0])).toEqual([
        join(folder, lib.file)
      ])
      const damaged = Buffer.from(content)
      damaged[0] ^= 1
      await writeFile(file, damaged)
      await expect(owner.acquireUse()).rejects.toThrow()
      expect(await owner.getSnapshot()).toMatchObject({ error: 'integrity', inUse: false })
      await owner.install()
      await waitForIdle(owner)
      ;(await owner.acquireUse()).release()
      expect(await readFile(file)).toEqual(content)
      await owner.remove()
      expect((await owner.getSnapshot()).hasFiles).toBe(false)
    } finally {
      await owner.close()
    }
  }
)

it.each(['speech-recognition', 'speech-recognition-whisper'])(
  'allows only cleanup of known %s files without a compatible engine',
  async (namespace) => {
    const root = await prepare()
    const rev = revision('old')
    const options = { namespace, dataRoot: () => root, download: installFile }
    const original = createLocalModelOwner({ ...options, revisions: [rev] })
    await original.installForUse(new AbortController().signal)
    await original.close()
    installFile.mockClear()
    const owner = createLocalModelOwner({ ...options, revisions: [], recognizedRevisions: [rev] })
    try {
      expect(await owner.install()).toMatchObject({
        hasFiles: true,
        installedRevision: 'old',
        recommendedRevision: '',
        downloadBytes: 0
      })
      await expect(owner.acquireUse()).rejects.toThrow('No compatible model')
      await expect(owner.installForUse(new AbortController().signal)).rejects.toThrow(
        'No compatible model'
      )
      expect(installFile).not.toHaveBeenCalled()
      expect(await owner.remove()).toMatchObject({ hasFiles: false, availability: 'notInstalled' })
      const path = join(root, 'models', namespace, 'active.json')
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(
        readFile(join(dirname(path), 'revisions', 'old', rev.assets[0].file))
      ).rejects.toMatchObject({ code: 'ENOENT' })
      const unknown = JSON.stringify({ schemaVersion: 1, revision: 'unknown' })
      await writeFile(path, unknown)
      expect(await owner.remove()).toMatchObject({ error: 'incompatible' })
      expect(await readFile(path, 'utf8')).toBe(unknown)
    } finally {
      await owner.close()
    }
  }
)

it.each(['link', 'copy'])(
  'reuses the verified speech weight across revisions (%s) without replacing the active receipt on failure',
  async (method) => {
    const root = await prepare(),
      namespace = 'speech-recognition'
    const weight = revision('v1').assets[0],
      engine = { ...weight, file: 'engine.node' },
      old = { revision: 'v1', assets: [weight, engine] }
    const options = { namespace, dataRoot: () => root }
    const seedOwner = createLocalModelOwner({ ...options, revisions: [old], download: installFile })
    await seedOwner.installForUse(new AbortController().signal)
    await seedOwner.close()
    const nextBytes = Buffer.from('updated engine'),
      updatedEngine = {
        ...engine,
        url: 'https://example.invalid/v2/engine',
        size: nextBytes.length,
        sha256: createHash('sha256').update(nextBytes).digest('hex')
      }
    const next = { revision: 'v2', assets: [updatedEngine, weight] }
    const progress: DownloadProgress[] = []
    const download = vi
      .fn(
        async (
          url: string,
          path: string,
          opts?: { onProgress?: (p: DownloadProgress) => void }
        ) => {
          if (url !== updatedEngine.url) throw Error('unexpected download')
          opts?.onProgress?.({
            phase: 'downloading',
            transferred: 7,
            total: nextBytes.length,
            bytesPerSecond: 1,
            attempt: 1
          })
          progress.push((await owner.getSnapshot()).downloadProgress!)
          await writeFile(path, nextBytes)
          return path
        }
      )
      .mockRejectedValueOnce(Error('offline'))
    const owner = createLocalModelOwner({ ...options, revisions: [next, old], download })
    const base = join(root, 'models', namespace),
      prev = join(base, 'revisions', 'v1', weight.file),
      dest = join(base, 'revisions', 'v2', weight.file)
    const receipt = await readFile(join(base, 'active.json'))
    const originalWeight = await stat(prev, { bigint: true })
    if (method === 'copy')
      vi.mocked(link).mockRejectedValueOnce(
        Object.assign(Error('not supported'), { code: 'ENOTSUP' })
      )
    try {
      const run = (): Promise<unknown> => owner.installForUse(new AbortController().signal)
      await run()
      expect(await readFile(join(base, 'active.json'))).toEqual(receipt)
      expect(await readFile(prev)).toEqual(content)
      expect(download.mock.calls.map(([url]) => url)).toEqual([updatedEngine.url])
      await run()
      expect(await owner.getSnapshot()).toMatchObject({ installedRevision: 'v2', error: undefined })
      expect(download.mock.calls.map(([url]) => url)).toEqual([
        updatedEngine.url,
        updatedEngine.url
      ])
      expect(await readFile(dest)).toEqual(content)
      expect(progress).toEqual([
        expect.objectContaining({ transferred: 7, total: 14, percent: 50, etaSeconds: 7 })
      ])
      expect((await stat(dest, { bigint: true })).ino === originalWeight.ino).toBe(
        method === 'link'
      )
      await expect(stat(prev)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await owner.close()
    }
  }
)

it('downloads a changed speech weight even when the previous name and size match', async () => {
  const root = await prepare(),
    options = { namespace: 'speech-recognition', dataRoot: () => root }
  const old = revision('v1'),
    seed = createLocalModelOwner({ ...options, revisions: [old], download: installFile })
  await seed.installForUse(new AbortController().signal)
  await seed.close()
  const changed = Buffer.from(content)
  changed[0] ^= 1
  const weight = { ...old.assets[0], sha256: createHash('sha256').update(changed).digest('hex') }
  const download = vi.fn(async (_url: string, path: string) => {
    await writeFile(path, changed)
    return path
  })
  const owner = createLocalModelOwner({
    ...options,
    revisions: [{ revision: 'v2', assets: [weight] }, old],
    download
  })
  try {
    expect(await owner.installForUse(new AbortController().signal)).toMatchObject({
      installedRevision: 'v2'
    })
    expect(download).toHaveBeenCalledOnce()
    expect(link).not.toHaveBeenCalled()
  } finally {
    await owner.close()
  }
})

it.each([false, true])(
  'recovers individual speech weights when the old engine is missing (corrupt weight: %s)',
  async (corrupt) => {
    const root = await prepare(),
      namespace = 'speech-recognition',
      options = { namespace, dataRoot: () => root }
    const weight = revision('v1').assets[0],
      engine = { ...weight, file: 'engine.node', url: 'https://example.invalid/engine' }
    const old = { revision: 'v1', assets: [engine, weight] },
      next = { ...old, revision: 'v2' }
    const seed = createLocalModelOwner({ ...options, revisions: [old], download: installFile })
    await seed.installForUse(new AbortController().signal)
    await seed.close()
    const folder = join(root, 'models', namespace, 'revisions', 'v1')
    await rm(join(folder, engine.file))
    if (corrupt) await writeFile(join(folder, weight.file), Buffer.alloc(content.length))
    installFile.mockClear()
    const owner = createLocalModelOwner({
      ...options,
      revisions: [next, old],
      download: installFile
    })
    try {
      await expect(owner.acquireUse()).rejects.toThrow()
      expect(await owner.installForUse(new AbortController().signal)).toMatchObject({
        installedRevision: 'v2',
        error: undefined
      })
      expect(installFile.mock.calls.map(([url]) => url)).toEqual(
        corrupt ? [engine.url, weight.url] : [engine.url]
      )
      expect(
        await readFile(join(root, 'models', namespace, 'revisions', 'v2', weight.file))
      ).toEqual(content)
    } finally {
      await owner.close()
    }
  }
)

it('restores the successful Whisper installation identifier after the owner restarts', async () => {
  const root = await prepare(),
    options = {
      namespace: 'speech-recognition-whisper',
      dataRoot: () => root,
      revisions: [revision('v1')],
      download: installFile
    }
  const owner = createLocalModelOwner(options)
  const id = crypto.randomUUID()
  try {
    expect(await owner.install(id)).toMatchObject({
      installAttemptId: id,
      availability: 'installing'
    })
    await waitForIdle(owner)
    expect(await owner.getSnapshot()).toMatchObject({ installAttemptId: id, availability: 'ready' })
  } finally {
    await owner.close()
  }
  const reopened = createLocalModelOwner(options)
  try {
    expect(await reopened.getSnapshot()).toMatchObject({
      installAttemptId: id,
      availability: 'ready'
    })
  } finally {
    await reopened.close()
  }
})

it('accepts every catalog revision identifier', () => {
  for (const revisions of [PDF_TABLE_MODEL_REVISIONS, Object.values(OCR_LANGUAGE_PACK_REVISIONS)]) {
    expect(() => createLocalModelOwner({ revisions, dataRoot: () => tmpdir() })).not.toThrow()
  }
})

const seed = async (root: string, name = 'v1'): Promise<void> => {
  const folder = join(root, 'models', 'pdf-tables', 'revisions', name)
  await mkdir(folder, { recursive: true })
  for (const asset of revision(name).assets) await writeFile(join(folder, asset.file), content)
  await writeFile(
    join(root, 'models', 'pdf-tables', 'active.json'),
    JSON.stringify({ schemaVersion: 1, revision: name, installedAt: 1 })
  )
}

it('uses the proxy-aware mirror downloader and activates only the complete verified pack', async () => {
  const root = await prepare()
  const fixture = revision('v1')
  const mirrored = {
    ...fixture,
    assets: fixture.assets.map((asset, index) => ({
      ...asset,
      url: PDF_TABLE_MODEL_REVISIONS[0].assets[index].url
    }))
  }
  vi.mocked(net.fetch).mockImplementation(async (url, init) => {
    const probe = new Headers(init?.headers).has('Range')
    if (!probe && String(url).startsWith('https://huggingface.co/'))
      return new Response(null, { status: 403 })
    return new Response(content, { headers: { 'Content-Length': String(content.length) } })
  })
  const owner = createLocalModelOwner({
    dataRoot: () => root,
    revisions: [mirrored],
    acquireWriter: () => () => undefined
  })
  try {
    await owner.install()
    await waitForIdle(owner)
    expect(await owner.getSnapshot()).toMatchObject({
      availability: 'ready',
      installedRevision: 'v1',
      installedBytes: content.length * 2
    })
    const requests = vi.mocked(net.fetch).mock.calls
    expect(requests.filter(([, init]) => new Headers(init?.headers).has('Range'))).toHaveLength(6)
    expect(
      requests.some(
        ([url, init]) =>
          !new Headers(init?.headers).has('Range') &&
          !String(url).startsWith('https://huggingface.co/')
      )
    ).toBe(true)
    const use = await owner.acquireUse()
    expect(await Promise.all(use.assets.map((asset) => readFile(asset.path)))).toEqual([
      content,
      content
    ])
    use.release()
    const calls = requests.length
    await owner.install()
    await waitForIdle(owner)
    expect(net.fetch).toHaveBeenCalledTimes(calls)
  } finally {
    await owner.close()
  }
})

describe('local model use leases', () => {
  it('does not start an install if its caller cancelled during initialization', async () => {
    const root = await prepare()
    await seed(root, 'v1')
    const receiptRead = Promise.withResolvers<void>()
    const continueRead = Promise.withResolvers<void>()
    const download = vi.fn(installFile)
    const readReceipt = durableJson.readFileWithinLimit
    const spy = vi
      .spyOn(durableJson, 'readFileWithinLimit')
      .mockImplementationOnce(async (...args) => {
        receiptRead.resolve()
        await continueRead.promise
        return readReceipt(...args)
      })
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v2'), revision('v1')],
      download
    })
    const controller = new AbortController()
    try {
      const cancelled = expect(owner.installForUse(controller.signal)).rejects.toThrow()
      await receiptRead.promise
      controller.abort()
      continueRead.resolve()
      await cancelled
      expect(download).not.toHaveBeenCalled()
      expect(await owner.getSnapshot()).toMatchObject({
        installedRevision: 'v1',
        updateAvailable: true
      })
    } finally {
      continueRead.resolve()
      await owner.close()
      spy.mockRestore()
    }
  })

  it('lets parsing join an initial install without starting a duplicate download', async () => {
    const root = await prepare()
    let finishDownload!: () => void
    const blocked = new Promise<void>((resolve) => {
      finishDownload = resolve
    })
    const download = vi.fn(async (_url: string, path: string) => {
      await blocked
      await writeFile(path, content)
      return path
    })
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      download
    })
    try {
      await owner.install()
      await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())
      await expect(owner.acquireUse()).rejects.toThrow(LOCAL_MODEL_NOT_INSTALLED)
      expect(await owner.install()).toMatchObject({ availability: 'installing', inUse: false })
      expect(download).toHaveBeenCalledOnce()
      const ready = owner.installForUse(new AbortController().signal)
      finishDownload()
      expect((await ready).availability).toBe('ready')
      const use = await owner.acquireUse()
      expect(use.revision).toBe('v1')
      use.release()
      expect(download).toHaveBeenCalledTimes(2)
    } finally {
      finishDownload()
      await owner.close()
    }
  })
  it('does not overwrite a published update with a late old-revision verification failure', async () => {
    const root = await prepare()
    await seed(root)
    let finishDownload!: () => void
    const download = vi.fn(async (_url: string, path: string) => {
      if (download.mock.calls.length === 1)
        await new Promise<void>((resolve) => {
          finishDownload = resolve
        })
      await writeFile(path, updated)
      return path
    })
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v2', updated), revision('v1')],
      download
    })
    await owner.install()
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())
    let finishRead!: () => void
    let sawRead!: () => void
    const readBlocked = new Promise<void>((resolve) => {
      finishRead = resolve
    })
    const readStarted = new Promise<void>((resolve) => {
      sawRead = resolve
    })
    const readReceipt = durableJson.readFileWithinLimit
    const spy = vi
      .spyOn(durableJson, 'readFileWithinLimit')
      .mockImplementationOnce(async (...args) => {
        const receipt = await readReceipt(...args)
        sawRead()
        await readBlocked
        return receipt
      })
    try {
      const rejected = expect(owner.acquireUse()).rejects.toBeInstanceOf(DownloadChecksumError)
      await readStarted
      finishDownload()
      await waitForIdle(owner)
      await writeFile(
        join(root, 'models', 'pdf-tables', 'revisions', 'v1', 'detection.onnx'),
        'broken'
      )
      finishRead()
      await rejected
      expect(await owner.getSnapshot()).toMatchObject({
        availability: 'ready',
        installedRevision: 'v2',
        inUse: false,
        error: undefined
      })
      const current = await owner.acquireUse()
      expect(current.revision).toBe('v2')
      current.release()
    } finally {
      finishRead()
      finishDownload()
      spy.mockRestore()
      await owner.close()
    }
  })
  it('preserves download progress and cancellation when an old revision fails use verification', async () => {
    const root = await prepare()
    await seed(root)
    let finishDownload!: () => void
    const download = vi.fn(async (_url: string, path: string) => {
      await new Promise<void>((resolve) => {
        finishDownload = resolve
      })
      await writeFile(path, updated)
      return path
    })
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v2', updated), revision('v1')],
      download
    })
    await owner.install()
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())
    await writeFile(
      join(root, 'models', 'pdf-tables', 'revisions', 'v1', 'detection.onnx'),
      'broken'
    )
    await expect(owner.acquireUse()).rejects.toBeInstanceOf(DownloadChecksumError)
    expect(await owner.getSnapshot()).toMatchObject({
      availability: 'installing',
      inUse: false,
      error: undefined
    })
    const cancelling = owner.cancel()
    finishDownload()
    await cancelling
    expect((await owner.getSnapshot()).availability).not.toBe('installing')
    await owner.close()
    await waitForDataRootWriters()
  })
  it('refuses new use after same-revision repair admission', async () => {
    const root = await prepare()
    await seed(root)
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      download: installFile
    })
    await owner.getSnapshot()
    await writeFile(
      join(root, 'models', 'pdf-tables', 'revisions', 'v1', 'detection.onnx'),
      'broken'
    )
    // The snapshot still names v1 when repair starts. Its files may be replaced one by one.
    expect((await owner.install()).installedRevision).toBe('v1')
    await expect(owner.acquireUse()).rejects.toThrow('management is in progress')
    await waitForIdle(owner)
    const use = await owner.acquireUse()
    expect(await readFile(use.assets[0].path)).toEqual(content)
    use.release()
    await owner.close()
  })
  it('reserves use before verification and prevents removal until the last release', async () => {
    const root = await prepare()
    await seed(root)
    const owner = createLocalModelOwner({ dataRoot: () => root, revisions: [revision('v1')] })
    await owner.getSnapshot()
    const acquiring = owner.acquireUse()
    expect(await owner.remove()).toMatchObject({ inUse: true, hasFiles: true })
    const first = await acquiring
    const second = await owner.acquireUse()
    expect(first.revision).toBe('v1')
    expect(first.assets).toEqual(
      revision('v1').assets.map((asset) => ({
        file: asset.file,
        size: asset.size,
        sha256: asset.sha256,
        path: join(root, 'models', 'pdf-tables', 'revisions', 'v1', asset.file)
      }))
    )
    first.release()
    first.release()
    expect((await owner.remove()).inUse).toBe(true)
    expect(await readFile(second.assets[0].path)).toEqual(content)
    second.release()
    expect(await owner.remove()).toMatchObject({ inUse: false, hasFiles: false })
    await owner.close()
  })

  it('refuses a use racing after removal admission and releases failed missing-model uses', async () => {
    const root = await prepare()
    await seed(root)
    const owner = createLocalModelOwner({ dataRoot: () => root, revisions: [revision('v1')] })
    await owner.getSnapshot()
    const removing = owner.remove()
    await expect(owner.acquireUse()).rejects.toThrow('management is in progress')
    await removing
    await expect(owner.acquireUse()).rejects.toThrow('not installed')
    expect((await owner.getSnapshot()).inUse).toBe(false)
    await owner.close()
    await waitForDataRootWriters()
  })

  it('rechecks integrity for every use and never repairs an actively used revision', async () => {
    const root = await prepare()
    await seed(root)
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      download: installFile
    })
    const use = await owner.acquireUse()
    await writeFile(use.assets[0].path, 'broken')
    await expect(owner.acquireUse()).rejects.toBeInstanceOf(DownloadChecksumError)
    expect((await owner.install()).inUse).toBe(true)
    expect(installFile).not.toHaveBeenCalled()
    expect(await readFile(use.assets[0].path, 'utf8')).toBe('broken')
    use.release()
    await owner.install()
    await waitForIdle(owner)
    const repaired = await owner.acquireUse()
    expect(await readFile(repaired.assets[0].path)).toEqual(content)
    repaired.release()
    await owner.close()
  })

  it('pins old uses through an update while new uses follow the published revision', async () => {
    const root = await prepare()
    await seed(root)
    let finishDownload!: () => void
    const download = vi.fn(async (_url: string, path: string) => {
      if (download.mock.calls.length === 1)
        await new Promise<void>((resolve) => {
          finishDownload = resolve
        })
      await writeFile(path, updated)
      return path
    })
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v2', updated), revision('v1')],
      download
    })
    const old = await owner.acquireUse()
    await owner.install()
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())
    const during = await owner.acquireUse()
    expect(during.revision).toBe('v1')
    finishDownload()
    await waitForIdle(owner)
    const latest = await owner.acquireUse()
    expect(latest.revision).toBe('v2')
    for (const use of [old, during]) {
      expect(use.revision).toBe('v1')
      expect(await readFile(use.assets[0].path)).toEqual(content)
    }
    expect((await owner.remove()).inUse).toBe(true)
    for (const use of [old, during, latest]) use.release()
    await owner.close()
  })

  it('rejects migration starting between initialization and use without leaking a writer', async () => {
    const root = await prepare()
    await seed(root)
    let acquisitions = 0
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      acquireWriter: () => {
        acquisitions++
        const release = acquireDataRootWriter()
        return () => {
          release()
          if (acquisitions === 1) beginMigration()
        }
      }
    })
    try {
      await expect(owner.acquireUse()).rejects.toThrow('moving your data')
      expect(acquisitions).toBe(2)
      expect((await owner.getSnapshot()).inUse).toBe(false)
      await waitForDataRootWriters()
    } finally {
      endMigration()
      await owner.close()
    }
  })

  it('keeps one writer through use, cancellation of management and shutdown', async () => {
    const root = await prepare()
    await seed(root)
    let acquisitions = 0
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      acquireWriter: () => {
        acquisitions++
        return acquireDataRootWriter()
      }
    })
    const use = await owner.acquireUse()
    beginMigration()
    try {
      let drained = false
      const drain = waitForDataRootWriters().then(() => {
        drained = true
      })
      await owner.cancel()
      expect((await owner.getSnapshot()).inUse).toBe(true)
      let closed = false
      const closing = owner.close().then(() => {
        closed = true
      })
      await expect(owner.acquireUse()).rejects.toThrow('closed')
      expect(closed).toBe(false)
      expect(drained).toBe(false)
      expect(acquisitions).toBe(2)
      expect(await readFile(use.assets[0].path)).toEqual(content)
      use.release()
      await Promise.all([closing, drain])
      expect(closed).toBe(true)
      expect(drained).toBe(true)
    } finally {
      use.release()
      endMigration()
      await owner.close()
    }
  })

  it('joins a use still verifying when close begins', async () => {
    const root = await prepare()
    await seed(root)
    const owner = createLocalModelOwner({ dataRoot: () => root, revisions: [revision('v1')] })
    await owner.getSnapshot()
    const acquiring = owner.acquireUse()
    const rejected = expect(acquiring).rejects.toThrow('closed')
    await Promise.resolve()
    expect((await owner.getSnapshot()).inUse).toBe(true)
    await owner.close()
    await rejected
    expect((await owner.getSnapshot()).inUse).toBe(false)
    await waitForDataRootWriters()
  })

  it('retains use protection after the runtime advances past a timed-out worker disposer', async () => {
    const root = await prepare()
    await seed(root)
    const owner = createLocalModelOwner({ dataRoot: () => root, revisions: [revision('v1')] })
    const use = await owner.acquireUse()
    let finishWorker!: () => void
    const stopped = new Promise<void>((resolve) => {
      finishWorker = resolve
    })
    const closing = vi.fn(() => owner.close())
    const runtime = await composeApplicationRuntime(async (modules) => {
      await modules.add({}, () => ({
        name: 'models',
        capability: undefined,
        dispose: closing,
        disposeTimeoutMs: 10
      }))
      await modules.add({}, () => ({
        name: 'structure',
        capability: undefined,
        dispose: () => stopped.then(() => use.release()),
        disposeTimeoutMs: 10
      }))
    })
    await expect(runtime.dispose()).rejects.toThrow('disposal failed')
    expect(closing).toHaveBeenCalledOnce()
    expect((await owner.getSnapshot()).inUse).toBe(true)
    await expect(owner.acquireUse()).rejects.toThrow('closed')
    let drained = false
    const drain = waitForDataRootWriters().then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    expect(await readFile(use.assets[0].path)).toEqual(content)
    finishWorker()
    await Promise.all([owner.close(), drain])
    expect((await owner.getSnapshot()).inUse).toBe(false)
  })
})

describe('local model lifecycle', () => {
  it('reports package-wide progress and live transfer speed across model files', async () => {
    const root = await prepare()
    const seen: DownloadProgress[] = []
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      acquireWriter: () => () => undefined,
      download: async (_url, path, options = {}) => {
        for (const phase of ['reconnecting', 'downloading'] as const) {
          options.onProgress?.({
            phase,
            transferred: 6,
            total: content.length,
            percent: 46,
            bytesPerSecond: phase === 'reconnecting' ? 0 : 2,
            etaSeconds: 4,
            attempt: 2
          })
          seen.push((await owner.getSnapshot()).downloadProgress!)
        }
        await writeFile(path, content)
        return path
      }
    })
    await owner.install()
    await waitForIdle(owner)
    expect(seen).toEqual([
      {
        phase: 'reconnecting',
        transferred: 6,
        total: 26,
        percent: 23,
        bytesPerSecond: 0,
        etaSeconds: undefined,
        attempt: 2
      },
      {
        phase: 'downloading',
        transferred: 6,
        total: 26,
        percent: 23,
        bytesPerSecond: 2,
        etaSeconds: 10,
        attempt: 2
      },
      {
        phase: 'reconnecting',
        transferred: 19,
        total: 26,
        percent: 73,
        bytesPerSecond: 0,
        etaSeconds: undefined,
        attempt: 2
      },
      {
        phase: 'downloading',
        transferred: 19,
        total: 26,
        percent: 73,
        bytesPerSecond: 2,
        etaSeconds: 4,
        attempt: 2
      }
    ])
    expect((await owner.getSnapshot()).downloadProgress).toBeUndefined()
    await owner.close()
  })
  it('blocks an installation racing with application shutdown', async () => {
    const root = await prepare()
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      download: installFile,
      acquireWriter: () => () => undefined
    })
    const installing = owner.install()
    await owner.close()
    await installing
    expect(installFile).not.toHaveBeenCalled()
    expect((await owner.install()).availability).not.toBe('installing')
  })
  it('publishes only complete verified weights and restores them after restart', async () => {
    const root = await prepare()
    const deps = {
      dataRoot: () => root,
      revisions: [revision('v1')],
      download: installFile,
      acquireWriter: () => () => undefined
    }
    const owner = createLocalModelOwner(deps)
    expect((await owner.getSnapshot()).availability).toBe('notInstalled')
    expect((await owner.install()).availability).toBe('installing')
    await waitForIdle(owner)
    expect(await owner.getSnapshot()).toMatchObject({
      availability: 'ready',
      installedRevision: 'v1',
      installedBytes: content.length * 2
    })
    expect(await createLocalModelOwner(deps).getSnapshot()).toMatchObject({
      availability: 'ready',
      installedRevision: 'v1'
    })
  })

  it.each([
    { update: false, publishedAssets: 1 },
    { update: false, publishedAssets: 2 },
    { update: true, publishedAssets: 1 },
    { update: true, publishedAssets: 2 }
  ])(
    'retries interrupted publication (update=$update, publishedAssets=$publishedAssets)',
    async ({ update, publishedAssets }) => {
      const root = await prepare()
      if (update) await seed(root)
      const recommended = revision('v2')
      const base = join(root, 'models', 'pdf-tables')
      const destination = join(base, 'revisions', recommended.revision)
      const staging = join(base, 'staging', recommended.revision)
      await mkdir(destination, { recursive: true })
      await mkdir(staging, { recursive: true })
      // Recreate a process exit between asset moves, or before the receipt is committed.
      for (const [index, asset] of recommended.assets.entries()) {
        await writeFile(join(index < publishedAssets ? destination : staging, asset.file), content)
      }
      const deps = {
        dataRoot: () => root,
        revisions: [recommended, revision('v1')],
        download: installFile,
        acquireWriter: () => () => undefined
      }
      const owner = createLocalModelOwner(deps)
      try {
        expect(await owner.getSnapshot()).toMatchObject({
          availability: update ? 'ready' : 'notInstalled',
          installedRevision: update ? 'v1' : undefined
        })
        await owner.install()
        await waitForIdle(owner)
        expect(await owner.getSnapshot()).toMatchObject({
          availability: 'ready',
          installedRevision: 'v2',
          error: undefined
        })
        expect(JSON.parse(await readFile(join(base, 'active.json'), 'utf8')).revision).toBe('v2')
        for (const asset of recommended.assets) {
          expect(await readFile(join(destination, asset.file))).toEqual(content)
          await expect(readFile(join(staging, asset.file))).rejects.toMatchObject({
            code: 'ENOENT'
          })
          // The superseded revision is reclaimed once the update is active and unused.
          if (update)
            await expect(readFile(join(base, 'revisions', 'v1', asset.file))).rejects.toMatchObject(
              { code: 'ENOENT' }
            )
        }
      } finally {
        await owner.close()
      }
      const restarted = createLocalModelOwner(deps)
      try {
        const use = await restarted.acquireUse()
        use.release()
        expect(use.revision).toBe('v2')
      } finally {
        await restarted.close()
      }
    }
  )

  it('deduplicates downloads and joins cancellation before releasing the writer', async () => {
    const root = await prepare()
    let writers = 0
    const download = vi.fn(async (_url, path, options) => {
      const cancelled = new Promise<void>((resolve) => {
        if (options?.signal?.aborted) resolve()
        else options?.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      await writeFile(path + '.part', 'partial')
      await cancelled
      expect(writers).toBe(1)
      throw new Error('cancelled')
    })
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      download,
      acquireWriter: () => {
        writers++
        return () => {
          writers--
        }
      }
    })
    await Promise.all([owner.install(), owner.install()])
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1))
    const controller = new AbortController()
    const joined = owner.installForUse(controller.signal)
    controller.abort()
    await expect(joined).rejects.toThrow()
    expect((await owner.getSnapshot()).availability).toBe('notInstalled')
    expect(writers).toBe(0)
    expect(
      await readFile(join(root, 'models/pdf-tables/staging/v1/detection.onnx.part'), 'utf8')
    ).toBe('partial')
    expect((await owner.getSnapshot()).hasFiles).toBe(true)
    const restarted = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      acquireWriter: () => () => undefined
    })
    expect((await restarted.getSnapshot()).hasFiles).toBe(true)
    expect((await restarted.remove()).hasFiles).toBe(false)
    await expect(
      readFile(join(root, 'models/pdf-tables/staging/v1/detection.onnx.part'))
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('holds the migration gate until an active download has joined shutdown', async () => {
    const root = await prepare()
    let finishDownload!: () => void
    let sawAbort = false
    const download = vi.fn(async (_url, path, options) => {
      await new Promise<void>((resolve) => {
        finishDownload = resolve
        options?.signal?.addEventListener(
          'abort',
          () => {
            sawAbort = true
          },
          { once: true }
        )
      })
      return path
    })
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      download
    })
    try {
      await owner.install()
      await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())
      beginMigration()
      let drained = false
      const drain = waitForDataRootWriters().then(() => {
        drained = true
      })
      let closed = false
      const closing = owner.close().then(() => {
        closed = true
      })
      await Promise.resolve()
      expect(sawAbort).toBe(true)
      expect(drained).toBe(false)
      expect(closed).toBe(false)
      finishDownload()
      await Promise.all([closing, drain])
      expect(drained).toBe(true)
      await expect(readFile(join(root, 'models/pdf-tables/active.json'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
    } finally {
      finishDownload?.()
      await owner.close()
      endMigration()
    }
  })

  it('does not publish corrupt assets and can retry the failed installation', async () => {
    const root = await prepare()
    let corrupt = true
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      acquireWriter: () => () => undefined,
      download: async (_url, path) => {
        await writeFile(path, corrupt ? 'corrupt' : content)
        return path
      }
    })
    await owner.install()
    await waitForIdle(owner)
    expect(await owner.getSnapshot()).toMatchObject({
      availability: 'error',
      error: 'integrity',
      installedBytes: 0
    })
    await expect(readFile(join(root, 'models/pdf-tables/active.json'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    corrupt = false
    await owner.install()
    await waitForIdle(owner)
    expect((await owner.getSnapshot()).availability).toBe('ready')
  })

  it('keeps the installed revision usable when an update fails', async () => {
    const root = await prepare()
    const shared = { dataRoot: () => root, acquireWriter: () => () => undefined }
    const first = createLocalModelOwner({
      ...shared,
      revisions: [revision('v1')],
      download: installFile
    })
    try {
      await first.install()
      await waitForIdle(first)
    } finally {
      await first.close()
    }
    const next = createLocalModelOwner({
      ...shared,
      revisions: [revision('v2', updated), revision('v1')],
      download: async () => {
        throw new DownloadChecksumError()
      }
    })
    try {
      expect((await next.getSnapshot()).updateAvailable).toBe(true)
      await next.install()
      await waitForIdle(next)
      expect(await next.getSnapshot()).toMatchObject({
        availability: 'ready',
        installedRevision: 'v1',
        error: 'integrity',
        updateAvailable: true
      })
      expect(
        JSON.parse(await readFile(join(root, 'models/pdf-tables/active.json'), 'utf8')).revision
      ).toBe('v1')
    } finally {
      await next.close()
    }
  })

  it('removes only known model files and preserves documents, results and unknown revisions', async () => {
    const root = await prepare()
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      download: installFile,
      acquireWriter: () => () => undefined
    })
    await owner.install()
    await waitForIdle(owner)
    await writeFile(join(root, 'source.pdf'), 'source')
    await writeFile(join(root, 'results.json'), 'results')
    await mkdir(join(root, 'models/pdf-tables/revisions/future'))
    await writeFile(join(root, 'models/pdf-tables/revisions/future/model.onnx'), 'future')
    expect((await owner.remove()).availability).toBe('notInstalled')
    expect(await readFile(join(root, 'source.pdf'), 'utf8')).toBe('source')
    expect(await readFile(join(root, 'results.json'), 'utf8')).toBe('results')
    expect(
      await readFile(join(root, 'models/pdf-tables/revisions/future/model.onnx'), 'utf8')
    ).toBe('future')
  })

  it.each([true, false])(
    'uninstalls without reading weight contents (initialized=%s)',
    async (initialized) => {
      const root = await prepare()
      await seed(root)
      const owner = createLocalModelOwner({ dataRoot: () => root, revisions: [revision('v1')] })
      try {
        if (initialized) await owner.getSnapshot()
        vi.mocked(createReadStream).mockClear()
        expect(await owner.remove()).toMatchObject({
          availability: 'notInstalled',
          hasFiles: false
        })
        expect(createReadStream).not.toHaveBeenCalled()
        await expect(readFile(join(root, 'models/pdf-tables/active.json'))).rejects.toMatchObject({
          code: 'ENOENT'
        })
      } finally {
        await owner.close()
      }
    }
  )

  it('leaves the receipt and external files intact when a revision directory becomes a symlink', async () => {
    const root = await prepare(),
      outside = await prepare()
    await seed(root)
    const base = join(root, 'models/pdf-tables'),
      folder = join(base, 'revisions/v1'),
      receipt = await readFile(join(base, 'active.json'))
    const owner = createLocalModelOwner({ dataRoot: () => root, revisions: [revision('v1')] })
    try {
      await owner.getSnapshot()
      await rm(folder, { recursive: true })
      await writeFile(join(outside, 'detection.onnx'), content)
      await symlink(outside, folder, process.platform === 'win32' ? 'junction' : 'dir')
      expect(await owner.remove()).toMatchObject({ error: 'storage' })
      expect(await readFile(join(base, 'active.json'))).toEqual(receipt)
      expect(await readFile(join(outside, 'detection.onnx'))).toEqual(content)
    } finally {
      await owner.close()
    }
  })

  it('preserves a newer receipt and refuses install and removal', async () => {
    const root = await prepare()
    await mkdir(join(root, 'models/pdf-tables'), { recursive: true })
    const path = join(root, 'models/pdf-tables/active.json')
    const receipt = JSON.stringify({ schemaVersion: 2, revision: 'future' })
    await writeFile(path, receipt)
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      acquireWriter: () => () => undefined
    })
    expect((await owner.getSnapshot()).error).toBe('incompatible')
    await owner.install()
    await owner.remove()
    expect(await readFile(path, 'utf8')).toBe(receipt)
  })

  it('keeps malformed receipts classified as storage failures without mutating model files', async () => {
    const root = await prepare()
    const shared = {
      dataRoot: () => root,
      revisions: [revision('v1')],
      acquireWriter: () => () => undefined
    }
    const installed = createLocalModelOwner({ ...shared, download: installFile })
    await installed.install()
    await waitForIdle(installed)
    await installed.close()
    const receiptPath = join(root, 'models/pdf-tables/active.json')
    const receipt = '{"schemaVersion":1,"revision":'
    await writeFile(receiptPath, receipt)
    const download = vi.fn(async () => {
      throw new Error('Unexpected download for a malformed receipt')
    })
    const owner = createLocalModelOwner({ ...shared, download })

    for (const action of [owner.getSnapshot, owner.install, owner.remove]) {
      await action()
      await waitForIdle(owner)
      expect(await owner.getSnapshot()).toMatchObject({ availability: 'error', error: 'storage' })
      expect(await readFile(receiptPath, 'utf8')).toBe(receipt)
      for (const asset of shared.revisions[0].assets) {
        expect(await readFile(join(root, 'models/pdf-tables/revisions/v1', asset.file))).toEqual(
          content
        )
      }
    }
    expect(download).not.toHaveBeenCalled()
    await owner.close()
  })

  it.each(['speech-recognition', 'research-narration', 'kokoro-zh-quantized'])(
    'repairs a truncated %s receipt offline and preserves a future speech receipt',
    async (namespace) => {
      const root = await prepare()
      const options = {
        dataRoot: () => root,
        revisions: [revision('v1')],
        namespace,
        download: installFile
      }
      const owner = createLocalModelOwner(options)
      await owner.installForUse(new AbortController().signal)
      await owner.close()
      const path = join(root, 'models', options.namespace, 'active.json')
      await writeFile(path, '{')
      const repair = createLocalModelOwner(options)
      installFile.mockClear()
      expect((await repair.getSnapshot()).error).toBe('integrity')
      expect((await repair.installForUse(new AbortController().signal)).availability).toBe('ready')
      expect(JSON.parse(await readFile(path, 'utf8')).revision).toBe('v1')
      expect(installFile).not.toHaveBeenCalled()
      const future = '{"schemaVersion":2,"revision":"future"}'
      await writeFile(path, future)
      await repair.remove()
      expect((await repair.getSnapshot()).error).toBe('incompatible')
      await repair.install()
      expect(await readFile(path, 'utf8')).toBe(future)
      await repair.close()
    }
  )

  it('does not classify a downloader SyntaxError as a receipt storage failure', async () => {
    const root = await prepare()
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      acquireWriter: () => () => undefined,
      download: async () => {
        throw new SyntaxError('Invalid network response')
      }
    })
    await owner.install()
    await waitForIdle(owner)
    expect(await owner.getSnapshot()).toMatchObject({ availability: 'error', error: 'download' })
    await owner.close()
  })

  it('does not follow a model directory symlink', async () => {
    const root = await prepare()
    const outside = await prepare()
    await symlink(outside, join(root, 'models'), process.platform === 'win32' ? 'junction' : 'dir')
    const download = vi.fn(installFile)
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      download,
      acquireWriter: () => () => undefined
    })
    await owner.install()
    await waitForIdle(owner)
    expect((await owner.getSnapshot()).error).toBe('storage')
    expect(download).not.toHaveBeenCalled()
  })

  it('does not start a download when the data-root writer gate is closed', async () => {
    const root = await prepare()
    const download = vi.fn(installFile)
    const owner = createLocalModelOwner({
      dataRoot: () => root,
      download,
      acquireWriter: () => {
        throw new Error('migration pending')
      }
    })
    expect((await owner.install()).error).toBe('storage')
    expect(download).not.toHaveBeenCalled()
  })
})

describe('local model revision reuse and reclamation', () => {
  const extra = Buffer.from('extra runtime asset')
  const sha = (body: Buffer): string => createHash('sha256').update(body).digest('hex')
  // v2 renames the shared weight and adds one new asset, so reuse must match by hash, not name.
  const sharedUpdate: LocalModelRevision = {
    revision: 'v2',
    assets: [
      {
        file: 'shared.onnx',
        url: 'https://example.invalid/v2/shared.onnx',
        size: content.length,
        sha256: sha(content)
      },
      {
        file: 'extra.bin',
        url: 'https://example.invalid/v2/extra.bin',
        size: extra.length,
        sha256: sha(extra)
      }
    ]
  }
  const bodies: Record<string, Buffer> = {
    [sharedUpdate.assets[0].url]: content,
    [sharedUpdate.assets[1].url]: extra
  }
  const downloadBody = vi.fn(async (url: string, path: string): Promise<string> => {
    await writeFile(path, bodies[url] ?? content)
    return path
  })
  const exists = (path: string): Promise<boolean> =>
    stat(path).then(
      () => true,
      () => false
    )
  const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const owner = (root: string): ReturnType<typeof createLocalModelOwner> =>
    createLocalModelOwner({
      dataRoot: () => root,
      revisions: [sharedUpdate, revision('v1')],
      download: downloadBody,
      acquireWriter: () => () => undefined
    })

  it('links a verified identical asset from an installed revision instead of downloading it', async () => {
    const root = await prepare()
    await seed(root, 'v1')
    const models = owner(root)
    const base = join(root, 'models', 'pdf-tables')
    const old = await models.acquireUse()
    try {
      await models.install()
      await waitForIdle(models)
      expect(await models.getSnapshot()).toMatchObject({
        installedRevision: 'v2',
        error: undefined
      })
      expect(downloadBody.mock.calls.map(([url]) => url)).toEqual([sharedUpdate.assets[1].url])
      const [linked, source] = await Promise.all([
        stat(join(base, 'revisions', 'v2', 'shared.onnx')),
        stat(join(base, 'revisions', 'v1', 'detection.onnx'))
      ])
      expect(linked.ino).toBe(source.ino)
      expect(linked.nlink).toBe(2)
      expect(await exists(join(base, 'staging', 'v2'))).toBe(false)
    } finally {
      old.release()
      await models.close()
    }
  })

  it('downloads instead of reusing an installed asset that fails verification', async () => {
    const root = await prepare()
    await seed(root, 'v1')
    const base = join(root, 'models', 'pdf-tables')
    await writeFile(join(base, 'revisions', 'v1', 'detection.onnx'), 'model fixturX')
    await writeFile(join(base, 'revisions', 'v1', 'structure.onnx'), 'model fixturX')
    const models = owner(root)
    try {
      await models.install()
      await waitForIdle(models)
      expect(await models.getSnapshot()).toMatchObject({
        installedRevision: 'v2',
        error: undefined
      })
      expect(downloadBody.mock.calls.map(([url]) => url)).toEqual(
        sharedUpdate.assets.map((asset) => asset.url)
      )
      expect(await readFile(join(base, 'revisions', 'v2', 'shared.onnx'))).toEqual(content)
    } finally {
      await models.close()
    }
  })

  it('reclaims superseded revisions after the switch but keeps unknown files and revisions', async () => {
    const root = await prepare()
    await seed(root, 'v1')
    const base = join(root, 'models', 'pdf-tables')
    await writeFile(join(base, 'revisions', 'v1', 'notes.txt'), 'user notes')
    await mkdir(join(base, 'revisions', 'future'))
    await writeFile(join(base, 'revisions', 'future', 'detection.onnx'), 'future')
    await mkdir(join(base, 'staging', 'v1'), { recursive: true })
    const staleTemp = join(base, 'staging', 'v1', `detection.onnx.part.meta.${uuid}.tmp`)
    const unrelatedTemp = join(base, 'staging', 'v1', 'detection.onnx.part.meta.backup.tmp')
    await writeFile(staleTemp, '{}')
    await writeFile(unrelatedTemp, 'keep')
    const models = owner(root)
    try {
      await models.install()
      await waitForIdle(models)
      for (const file of ['detection.onnx', 'structure.onnx'])
        expect(await exists(join(base, 'revisions', 'v1', file))).toBe(false)
      expect(await readFile(join(base, 'revisions', 'v1', 'notes.txt'), 'utf8')).toBe('user notes')
      expect(await readFile(join(base, 'revisions', 'future', 'detection.onnx'), 'utf8')).toBe(
        'future'
      )
      expect(await exists(staleTemp)).toBe(false)
      expect(await readFile(unrelatedTemp, 'utf8')).toBe('keep')
      expect(await exists(join(base, 'staging', 'v2'))).toBe(false)
      // The active revision keeps the shared bytes after the old name is unlinked.
      const use = await models.acquireUse()
      expect(await readFile(use.assets[0].path)).toEqual(content)
      use.release()
    } finally {
      await models.close()
    }
  })

  it('defers reclamation while an old revision is in use until its last release', async () => {
    const root = await prepare()
    await seed(root, 'v1')
    const base = join(root, 'models', 'pdf-tables')
    const models = owner(root)
    const first = await models.acquireUse()
    const second = await models.acquireUse()
    try {
      await models.install()
      await waitForIdle(models)
      expect((await models.getSnapshot()).installedRevision).toBe('v2')
      first.release()
      await new Promise((resolve) => setTimeout(resolve, 20))
      for (const use of [first, second]) expect(use.revision).toBe('v1')
      expect(await readFile(second.assets[0].path)).toEqual(content)
      expect(await readFile(second.assets[1].path)).toEqual(content)
      second.release()
      await vi.waitFor(async () => expect(await exists(join(base, 'revisions', 'v1'))).toBe(false))
      expect(await readFile(join(base, 'revisions', 'v2', 'shared.onnx'))).toEqual(content)
    } finally {
      first.release()
      second.release()
      await models.close()
    }
  })

  it('reclaims revisions left by an earlier install when the owner initializes', async () => {
    const root = await prepare()
    await seed(root, 'v1')
    const base = join(root, 'models', 'pdf-tables')
    await mkdir(join(base, 'revisions', 'v2'))
    for (const asset of sharedUpdate.assets)
      await writeFile(join(base, 'revisions', 'v2', asset.file), bodies[asset.url])
    await writeFile(
      join(base, 'active.json'),
      JSON.stringify({ schemaVersion: 1, revision: 'v2', installedAt: 2 })
    )
    const models = owner(root)
    try {
      expect(await models.getSnapshot()).toMatchObject({ installedRevision: 'v2' })
      expect(await exists(join(base, 'revisions', 'v1'))).toBe(false)
      expect(await readFile(join(base, 'revisions', 'v2', 'extra.bin'))).toEqual(extra)
    } finally {
      await models.close()
    }
  })

  it('keeps an older active revision and its files when the update is not installed', async () => {
    const root = await prepare()
    await seed(root, 'v1')
    const models = owner(root)
    try {
      expect(await models.getSnapshot()).toMatchObject({
        installedRevision: 'v1',
        updateAvailable: true
      })
      expect(
        await exists(join(root, 'models', 'pdf-tables', 'revisions', 'v1', 'detection.onnx'))
      ).toBe(true)
    } finally {
      await models.close()
    }
  })

  it('removes resume metadata temp files and empty staging folders', async () => {
    const root = await prepare()
    const staging = join(root, 'models', 'pdf-tables', 'staging', 'v1')
    await mkdir(staging, { recursive: true })
    await writeFile(join(staging, 'detection.onnx.part'), 'partial')
    await writeFile(join(staging, 'detection.onnx.part.meta'), '{}')
    await writeFile(join(staging, `structure.onnx.part.meta.${uuid}.tmp`), '{}')
    const models = createLocalModelOwner({
      dataRoot: () => root,
      revisions: [revision('v1')],
      acquireWriter: () => () => undefined
    })
    try {
      expect((await models.remove()).hasFiles).toBe(false)
      expect(await exists(staging)).toBe(false)
    } finally {
      await models.close()
    }
  })
})

it('isolates flat translation assets and receipts from parser model management', async () => {
  const root = await prepare()
  await seed(root)
  const translated = {
    ...revision('translation-v1'),
    assets: revision('translation-v1').assets.map((asset, index) => ({
      ...asset,
      file: index ? 'model_quantized.onnx' : 'tokenizer_config.json'
    }))
  }
  const owner = createLocalModelOwner({
    dataRoot: () => root,
    namespace: 'pdf-translation',
    revisions: [translated],
    download: installFile
  })
  await owner.install()
  await waitForIdle(owner)
  const api = createLocalModelApi(createLocalModelOwner({ dataRoot: () => root }), owner)
  const before = await api.getSnapshot('pdf-translation')
  const receiptPath = join(root, 'models/pdf-translation/active.json')
  const receipt = await readFile(receiptPath, 'utf8')
  await expect(api.install('pdf-translation')).rejects.toThrow('Local translation is unavailable.')
  expect(await api.getSnapshot('pdf-translation')).toEqual(before)
  expect(before).toMatchObject({ availability: 'ready', installedRevision: 'translation-v1' })
  expect(await readFile(receiptPath, 'utf8')).toBe(receipt)
  const use = await owner.acquireUse()
  expect(await Promise.all(use.assets.map((asset) => readFile(asset.path)))).toEqual([
    content,
    content
  ])
  expect(
    use.assets.every(
      (asset) =>
        dirname(asset.path) ===
        join(root, 'models', 'pdf-translation', 'revisions', 'translation-v1')
    )
  ).toBe(true)
  expect((await owner.remove()).inUse).toBe(true)
  use.release()
  await owner.remove()
  expect(
    JSON.parse(await readFile(join(root, 'models/pdf-tables/active.json'), 'utf8')).revision
  ).toBe('v1')
  await owner.close()
})
await configureTestElectronHost(await import('electron'))

it('routes narration through its own verified model owner and blocks removal during generation', async () => {
  const root = await prepare()
  await seed(root)
  const narration = createLocalModelOwner({
    dataRoot: () => root,
    namespace: 'research-narration',
    revisions: [revision('voice-v1')],
    download: installFile
  })
  const tables = createLocalModelOwner({ dataRoot: () => root, revisions: [revision('v1')] })
  const api = createLocalModelApi(tables, tables, undefined, narration)
  await api.install('research-narration')
  await waitForIdle(narration)
  const use = await narration.acquireUse()
  expect((await api.getSnapshot('research-narration')).availability).toBe('ready')
  expect((await api.remove('research-narration')).inUse).toBe(true)
  use.release()
  expect((await api.remove('research-narration')).availability).toBe('notInstalled')
  expect((await api.getSnapshot()).availability).toBe('ready')
  await narration.close()
  await tables.close()
})

it('requires the current narration revision without blocking removal or leaking a lease', async () => {
  const root = await prepare()
  await seed(root, 'v1')
  const owner = createLocalModelOwner({
    dataRoot: () => root,
    revisions: [revision('v2'), revision('v1')],
    requireRecommendedRevision: true,
    download: installFile
  })
  expect(await owner.getSnapshot()).toMatchObject({ availability: 'ready', updateAvailable: true })
  await expect(owner.acquireUse()).rejects.toThrow('Install or update Research narration')
  expect((await owner.getSnapshot()).inUse).toBe(false)
  await owner.install()
  await waitForIdle(owner)
  const lease = await owner.acquireUse()
  expect(lease.revision).toBe('v2')
  lease.release()
  await owner.remove()
  expect((await owner.getSnapshot()).availability).toBe('notInstalled')
  await owner.close()
})

it('routes the narration bundle through the CDN and reuses the installed bundle', async () => {
  const root = await prepare()
  const fixture = revision('narration-v1')
  vi.mocked(net.fetch).mockImplementation(
    async () => new Response(content, { headers: { 'Content-Length': String(content.length) } })
  )
  const owner = createLocalModelOwner({
    namespace: 'research-narration',
    dataRoot: () => root,
    revisions: [fixture],
    acquireWriter: () => () => undefined
  })
  await owner.install()
  await waitForIdle(owner)
  expect((await owner.getSnapshot()).availability).toBe('ready')
  expect(vi.mocked(net.fetch).mock.calls.map(([url]) => String(url))).toEqual(
    fixture.assets.map(
      (asset) =>
        `https://statics.aipoch.com/open-science/research-narration/${asset.sha256}/${asset.file}`
    )
  )
  await owner.install()
  await waitForIdle(owner)
  expect(net.fetch).toHaveBeenCalledTimes(fixture.assets.length)
  await owner.close()
})

it('keeps verified same-platform v2 English usable until a complete v3 upgrade', async () => {
  const root = await prepare()
  const old = revision('kokoro-node-v2-darwin-arm64')
  const next = {
    revision: 'kokoro-node-v3-darwin-arm64',
    assets: [...old.assets, { ...revision('voice', updated).assets[0], file: 'voice.bin' }]
  }
  const options = {
    namespace: 'research-narration',
    dataRoot: () => root,
    requireRecommendedRevision: true
  }
  const legacy = createLocalModelOwner({ ...options, revisions: [old], download: installFile })
  await legacy.install()
  await waitForIdle(legacy)
  await legacy.close()
  const download = vi
    .fn(async (_url: string, path: string) => {
      await writeFile(path, updated)
      return path
    })
    .mockRejectedValueOnce(new Error('offline'))
  const owner = createLocalModelOwner({ ...options, revisions: [next, old], download })
  await owner.install()
  await waitForIdle(owner)
  expect(await owner.getSnapshot()).toMatchObject({
    installedRevision: old.revision,
    updateAvailable: true,
    availability: 'ready'
  })
  const lease = await owner.acquireUse()
  expect(lease.revision).toBe(old.revision)
  lease.release()
  await owner.install()
  await waitForIdle(owner)
  expect(await owner.getSnapshot()).toMatchObject({
    installedRevision: next.revision,
    updateAvailable: false
  })
  expect(download).toHaveBeenCalledTimes(2)
  expect(download.mock.calls.every(([url]) => url.includes('/voice/'))).toBe(true)
  await owner.close()
})

it('pins Mandarin weights to verified CDN bytes and permits only matching upstream assets', async () => {
  const { mandarinRevisions } = await import('@aipoch/research-film')
  const { localModelDownloadSources, researchNarrationMirrorUrl } =
    await import('./download-sources')
  const { researchNarrationCdnUrl } = await import('./download-sources')
  const rev = mandarinRevisions(researchNarrationCdnUrl)[0]
  expect(rev.revision).toMatch(/zh-v11-uint8/)
  const names = rev.assets.map((a) => a.file)
  expect(names).toEqual(
    expect.arrayContaining([
      'model_zh_uint8.onnx',
      'tokenizer.json',
      'zm_009.bin',
      'segment.bin.gz',
      'pronunciation.bin.gz',
      'en.bin.gz'
    ])
  )
  expect(names).not.toContain('model_quantized.onnx')
  expect(new Set(names).size).toBe(names.length)
  for (const asset of rev.assets) {
    const sources = localModelDownloadSources(asset, 'kokoro-zh-quantized')
    expect(sources[0]).toBe(
      researchNarrationMirrorUrl(asset) ??
        `https://statics.aipoch.com/open-science/research-narration/${asset.sha256}/${asset.file}`
    )
    if (asset.file.endsWith('.onnx') || asset.file.endsWith('.gz')) expect(sources).toHaveLength(1)
    if (asset.file === 'zm_009.bin') expect(sources[1]).toMatch(/^https:\/\/huggingface.co\//)
  }
})

it.each(['research-narration', 'kokoro-zh-quantized'])(
  'reuses only verified ONNX files from %s without sharing removal or corruption',
  async (namespace) => {
    const root = await prepare()
    const first = revision('v1').assets[0]
    const runtime = { ...first, file: 'runtime-onnxruntime-common.js' }
    const pack = { revision: 'sample', assets: [runtime, first] }
    const common = {
      revisions: [pack],
      reuseNarrationRuntime: [pack],
      dataRoot: () => root,
      download: installFile
    }
    const a = createLocalModelOwner({ ...common, namespace })
    const b = createLocalModelOwner({
      ...common,
      namespace: namespace === 'research-narration' ? 'kokoro-zh-quantized' : 'research-narration'
    })
    const signal = new AbortController().signal
    try {
      await a.installForUse(signal)
      installFile.mockClear()
      expect((await b.installForUse(signal)).availability).toBe('ready')
      expect(installFile).toHaveBeenCalledOnce()
      expect(installFile.mock.calls[0][1]).toMatch(/detection\.onnx$/)
      const lease = await a.acquireUse()
      const file = lease.assets[0].path
      lease.release()
      await writeFile(file, Buffer.alloc(content.length))
      const other = await b.acquireUse()
      other.release()
      await b.remove()
      installFile.mockClear()
      await b.installForUse(signal)
      expect(installFile).toHaveBeenCalledTimes(2)
      await a.remove()
      const standalone = await b.acquireUse()
      standalone.release()
    } finally {
      await a.close()
      await b.close()
    }
  }
)

it('keeps v3 English playable through a failed v5 upgrade and downloads only missing resources on retry', async () => {
  const root = await prepare(),
    old = revision('kokoro-node-v3-darwin-arm64')
  const extra = { ...revision('shared', updated).assets[0], file: 'espeak-ng.bin.gz' }
  const next = { revision: 'kokoro-node-v5-darwin-arm64', assets: [...old.assets, extra] }
  const options = {
    dataRoot: () => root,
    namespace: 'research-narration',
    requireRecommendedRevision: true
  }
  const signal = new AbortController().signal
  const first = createLocalModelOwner({ ...options, revisions: [old], download: installFile })
  await first.installForUse(signal)
  await first.close()
  const download = vi
    .fn(async (_url: string, path: string) => {
      await writeFile(path, updated)
      return path
    })
    .mockRejectedValueOnce(new Error('offline'))
  const owner = createLocalModelOwner({ ...options, revisions: [next, old], download })
  try {
    expect((await owner.installForUse(signal)).installedRevision).toBe(old.revision)
    const lease = await owner.acquireUse()
    lease.release()
    expect((await owner.installForUse(signal)).installedRevision).toBe(next.revision)
    expect(download.mock.calls.map(([url]) => url)).toEqual([extra.url, extra.url])
  } finally {
    await owner.close()
  }
})

it('removes only the retired Mandarin files when uninstalling a development bundle', async () => {
  const root = await prepare()
  const old = revision('kokoro-node-v3-darwin-arm64')
  const owner = createLocalModelOwner({
    namespace: 'research-narration',
    revisions: [old],
    dataRoot: () => root,
    download: installFile
  })
  try {
    await owner.installForUse(new AbortController().signal)
    const folder = join(root, 'models', 'research-narration', 'revisions', old.revision)
    const removed = [
      'runtime-kokoro-js-voices-zm_yunyang.bin',
      'kokoro-zh-license.txt',
      'kokoro-zh-lexicon.txt',
      'kokoro-zh-lexicon.txt.part'
    ]
    for (const name of [...removed, 'other.txt']) await writeFile(join(folder, name), content)
    const lease = await owner.acquireUse()
    expect(lease.assets).toHaveLength(old.assets.length)
    lease.release()
    expect((await owner.remove()).availability).toBe('notInstalled')
    for (const file of removed)
      await expect(stat(join(folder, file))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(folder, 'other.txt'))).toEqual(content)
  } finally {
    await owner.close()
  }
})
