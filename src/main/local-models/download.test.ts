import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Agent, fetch as undiciFetch } from 'undici'
import {
  DownloadChecksumError,
  DownloadSourceError,
  resilientDownload
} from '@aipoch/resilient-download'
import dictationModelAssets from '../dictation/model-assets.json'
import { PDF_TABLE_MODEL_REVISIONS } from './catalog'
import { downloadLocalModelAsset } from './download'
import {
  dictationModelCdnUrl,
  localModelDownloadSources,
  researchNarrationCdnUrl
} from './download-sources'

vi.mock('electron', () => ({ net: {} }))

const body = Buffer.from('verified model bytes')
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
const asset = {
  file: 'detection.onnx',
  url: 'https://primary.invalid/model',
  size: body.length,
  sha256: sha(body)
}
const urls = [asset.url, 'https://mirror.invalid/model', 'https://other.invalid/model']
const sources = (): string[] => urls
const roots: string[] = []
const target = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'model-mirror-'))
  roots.push(root)
  return join(root, asset.file)
}
const response = (bytes: Buffer = body): Response =>
  new Response(new Uint8Array(bytes), {
    headers: { 'Content-Length': String(bytes.length), ETag: '"model-v1"' }
  })
const downloadNow = resilientDownload
const isProbe = (init?: RequestInit): boolean =>
  new Headers(init?.headers).get('Range') === `bytes=0-${body.length - 1}`

it.each(['verified', 'corrupt'] as const)(
  'checks %s speech engine bytes from a connection-closing mirror',
  async (kind) => {
    const bytes = Buffer.alloc(697344, 0x35)
    const dispatcher = new Agent()
    const server = createServer((_req, res) => {
      res.writeHead(200, { Connection: 'close', 'Content-Length': bytes.length })
      res.end(kind === 'verified' ? bytes : Buffer.alloc(bytes.length))
    })
    await new Promise<void>((ready, reject) =>
      server.once('error', reject).listen(0, '127.0.0.1', ready)
    )
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing loopback port')
      const path = await target()
      const result = downloadLocalModelAsset(
        {
          file: 'sherpa-onnx.node',
          url: `http://127.0.0.1:${address.port}/sherpa-onnx.node`,
          size: bytes.length,
          sha256: sha(bytes)
        },
        path,
        { namespace: 'speech-recognition' },
        {
          fetchImpl: (url, init) =>
            undiciFetch(String(url), { ...init, dispatcher } as Parameters<
              typeof undiciFetch
            >[1]) as unknown as Promise<Response>
        }
      )
      if (kind === 'verified') {
        await result
        expect(sha(await readFile(path))).toBe(sha(bytes))
      } else {
        await expect(result).rejects.toBeInstanceOf(DownloadChecksumError)
        await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    } finally {
      await dispatcher.destroy()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
)

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('verified source registry', () => {
  it('covers the complete existing pack without changing its extraction recipe', () => {
    const revision = PDF_TABLE_MODEL_REVISIONS[0]
    const before = JSON.stringify(revision)
    const weights = revision.assets.filter((entry) => entry.file.endsWith('.onnx'))
    for (const entry of revision.assets) {
      const candidates = localModelDownloadSources(entry)
      expect(candidates[0]).toBe(entry.url)
      expect(new Set(candidates).size).toBe(entry.file.endsWith('.onnx') ? 3 : 2)
      expect(candidates.every((url) => new URL(url).protocol === 'https:')).toBe(true)
    }
    expect(localModelDownloadSources(weights[0])[1]).toContain(
      '/resolve/e1f6f6333de70d7567f171aff3ace320f4b95f50/onnx/model.onnx'
    )
    expect(localModelDownloadSources(weights[1])[1]).toContain(
      '/resolve/07b9faf118b854e99a9ec290376f39b118435ff4/onnx/model.onnx'
    )
    expect(JSON.stringify(revision)).toBe(before)
    // Pinned pre-mirror serialized recipe: transport changes must not invalidate PDF caches.
    expect(sha(Buffer.from(before))).toBe(
      'b767d8ea45ff232e9868a27a0fc7f6879e2cfd52c7418e59eab4cb1c4d1f9913'
    )
    expect(localModelDownloadSources(asset)).toEqual([asset.url])
  })
})

describe('bounded candidate probes', () => {
  it('starts probes concurrently, follows redirects and ranks the first actual data', async () => {
    const pending = new Map<string, (response: Response) => void>()
    const fetchImpl = vi.fn<typeof fetch>(
      (url) => new Promise((resolve) => pending.set(String(url), resolve))
    )
    const download = vi.fn<typeof resilientDownload>(async (_url, path) => path)
    let now = 0
    const result = downloadLocalModelAsset(
      asset,
      'unused',
      {},
      {
        sources,
        fetchImpl,
        download,
        now: () => now
      }
    )
    expect([...pending.keys()]).toEqual(urls)
    now = 10
    pending.get(urls[1])!(response())
    await vi.waitFor(() => expect(fetchImpl.mock.calls[1][1]?.signal?.aborted).toBe(true))
    now = 20
    pending.get(urls[0])!(response())
    pending.get(urls[2])!(response())
    await result
    expect(download.mock.calls[0][0]).toBe(urls[1])
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.redirect).not.toBe('manual')
      expect(new Headers(init?.headers).get('Range')).toBe(`bytes=0-${body.length - 1}`)
      expect(init?.signal?.aborted).toBe(true)
    }
  })

  it.each([200, 206])(
    'reads only a bounded sample for HTTP %s and cancels the stream',
    async (status) => {
      let reads = 0
      const cancel = vi.fn()
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            reads++
            controller.enqueue(new Uint8Array(1024))
          },
          cancel
        },
        { highWaterMark: 0 }
      )
      const fetchImpl = vi.fn<typeof fetch>(
        async () =>
          new Response(stream, {
            status,
            headers:
              status === 206
                ? { 'Content-Range': 'bytes 0-1023/1000000', 'Content-Length': '1024' }
                : { 'Content-Length': '1000000' }
          })
      )
      const download = vi.fn<typeof resilientDownload>(async (_url, path) => path)
      await downloadLocalModelAsset(
        { ...asset, size: 1000000 },
        'unused',
        {},
        { fetchImpl, download }
      )
      expect(reads).toBe(1)
      expect(cancel).toHaveBeenCalledOnce()
      expect(download).toHaveBeenCalledOnce()
    }
  )

  it.each<{ status: number; headers: Record<string, string> }>([
    { status: 403, headers: {} },
    { status: 206, headers: { 'Content-Range': 'bytes 1-20/20' } },
    { status: 206, headers: { 'Content-Range': 'bytes 0-19/21' } },
    { status: 206, headers: { 'Content-Range': 'bytes 0-19/20', 'Content-Length': '21' } },
    { status: 200, headers: { 'Content-Length': '999' } },
    { status: 200, headers: { 'Content-Length': 'invalid' } }
  ])('ranks invalid probe metadata behind a reachable source: %j', async ({ status, headers }) => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) =>
      String(url) === urls[0] ? new Response(body, { status, headers }) : response()
    )
    const download = vi.fn<typeof resilientDownload>(async (_url, path) => path)
    await downloadLocalModelAsset(
      asset,
      'unused',
      {},
      { fetchImpl, download, sources, now: () => 0 }
    )
    expect(download.mock.calls[0][0]).toBe(urls[1])
  })

  it('does not treat empty or truncated bodies as successful probes', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) =>
      String(url) === urls[0] ? new Response(body.subarray(0, 1)) : response()
    )
    const download = vi.fn<typeof resilientDownload>(async (_url, path) => path)
    await downloadLocalModelAsset(
      asset,
      'unused',
      {},
      { fetchImpl, download, sources, now: () => 0 }
    )
    expect(download.mock.calls[0][0]).toBe(urls[1])
  })

  it('times out a stalled response body and still attempts sources if every probe fails', async () => {
    vi.useFakeTimers()
    const signals: AbortSignal[] = []
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const signal = init!.signal!
      signals.push(signal)
      return new Response(
        new ReadableStream({
          start(controller) {
            signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
          }
        })
      )
    })
    const download = vi.fn<typeof resilientDownload>(async (_url, path) => path)
    const pending = downloadLocalModelAsset(asset, 'unused', {}, { fetchImpl, download, sources })
    await vi.advanceTimersByTimeAsync(4000)
    await pending
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    expect(download.mock.calls[0][0]).toBe(urls[0])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels all pending probes without starting a download', async () => {
    const controller = new AbortController()
    const fetchImpl = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {
            once: true
          })
        )
    )
    const download = vi.fn<typeof resilientDownload>()
    const pending = downloadLocalModelAsset(
      asset,
      'unused',
      { signal: controller.signal },
      {
        fetchImpl,
        download,
        sources
      }
    )
    controller.abort(new Error('cancelled'))
    await expect(pending).rejects.toThrow('cancelled')
    expect(fetchImpl.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true)
    expect(download).not.toHaveBeenCalled()
  })

  it('does not probe an already cancelled operation', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    await expect(
      downloadLocalModelAsset(
        asset,
        'unused',
        { signal: AbortSignal.abort() },
        {
          fetchImpl,
          sources
        }
      )
    ).rejects.toThrow()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('download source failover', () => {
  it.each(['network', 'http', 'integrity', 'range'])(
    'installs verified bytes from the next source after a %s failure',
    async (failure) => {
      const path = await target()
      const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
        if (isProbe(init)) return response()
        if (String(url) !== urls[0]) return response()
        if (failure === 'network') throw new TypeError('fetch failed')
        if (failure === 'http') return new Response(null, { status: 403 })
        if (failure === 'range') return new Response(body, { status: 206 })
        return response(Buffer.alloc(body.length))
      })
      const download = vi.fn(downloadNow)
      await downloadLocalModelAsset(
        asset,
        path,
        {},
        {
          fetchImpl,
          download,
          sources,
          now: () => 0
        }
      )
      expect(await readFile(path)).toEqual(body)
      expect(download.mock.calls.map(([url]) => url)).toEqual(urls.slice(0, 2))
      expect(download.mock.calls[0][2]).toMatchObject({
        maxRetries: 1,
        stallTimeoutMs: 30000,
        expectedSize: asset.size,
        expectedSha256: asset.sha256
      })
      expect(
        fetchImpl.mock.calls.filter(([url, init]) => String(url) === urls[0] && !isProbe(init))
      ).toHaveLength(failure === 'network' ? 2 : 1)
    }
  )

  it('restarts a partial from another source instead of sending its validator or Range', async () => {
    const path = await target()
    await writeFile(path + '.part', body.subarray(0, 5))
    await writeFile(
      path + '.part.meta',
      JSON.stringify({
        version: 1,
        urlSha256: sha(Buffer.from(urls[0])),
        expectedSize: asset.size,
        validator: { kind: 'etag', value: '"primary-version"' }
      })
    )
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (isProbe(init) && String(url) === urls[0]) throw new Error('primary unreachable')
      return response()
    })
    await downloadLocalModelAsset(
      asset,
      path,
      {},
      {
        fetchImpl,
        download: downloadNow,
        sources,
        now: () => 0
      }
    )
    const [url, init] = fetchImpl.mock.calls.find(([, init]) => !isProbe(init))!
    expect(url).toBe(urls[1])
    expect(new Headers(init?.headers).has('Range')).toBe(false)
    expect(new Headers(init?.headers).has('If-Range')).toBe(false)
    expect(await readFile(path)).toEqual(body)
  })

  it('resumes an interrupted source once, then discards its bytes when switching', async () => {
    const path = await target()
    let attempts = 0
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (isProbe(init)) return response()
      const headers = new Headers(init?.headers)
      if (String(url) === urls[0]) {
        attempts++
        if (attempts === 1) {
          // A clean but short stream exercises the real persisted partial and retry lifecycle.
          return new Response(body.subarray(0, 5), {
            headers: { 'Content-Length': String(body.length), ETag: '"primary-version"' }
          })
        }
        expect(headers.get('Range')).toBe('bytes=5-')
        expect(headers.get('If-Range')).toBe('"primary-version"')
        throw new TypeError('connection lost')
      }
      expect(headers.has('Range')).toBe(false)
      expect(headers.has('If-Range')).toBe(false)
      return response()
    })
    await downloadLocalModelAsset(
      asset,
      path,
      {},
      { fetchImpl, download: downloadNow, sources, now: () => 0 }
    )
    expect(attempts).toBe(2)
    expect(await readFile(path)).toEqual(body)
  })

  it('keeps same-source guarded resume for a matching partial', async () => {
    const path = await target()
    await writeFile(path + '.part', body.subarray(0, 5))
    await writeFile(
      path + '.part.meta',
      JSON.stringify({
        version: 1,
        urlSha256: sha(Buffer.from(urls[0])),
        expectedSize: asset.size,
        validator: { kind: 'etag', value: '"model-v1"' }
      })
    )
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      if (isProbe(init)) return response()
      expect(new Headers(init?.headers).get('Range')).toBe('bytes=5-')
      expect(new Headers(init?.headers).get('If-Range')).toBe('"model-v1"')
      return new Response(body.subarray(5), {
        status: 206,
        headers: {
          'Content-Range': `bytes 5-${body.length - 1}/${body.length}`,
          ETag: '"model-v1"'
        }
      })
    })
    await downloadLocalModelAsset(
      asset,
      path,
      {},
      {
        fetchImpl,
        download: downloadNow,
        sources,
        now: () => 0
      }
    )
    expect(await readFile(path)).toEqual(body)
  })

  it('reports actual progress resetting the incomplete file before switching sources', async () => {
    const progress = vi.fn()
    const download = vi.fn<typeof resilientDownload>(async (url, path, options) => {
      if (url === urls[0]) {
        options?.onProgress?.({
          phase: 'reconnecting',
          transferred: 5,
          bytesPerSecond: 0,
          attempt: 1
        })
        throw new DownloadSourceError('unreachable')
      }
      return path
    })
    await downloadLocalModelAsset(
      asset,
      'unused',
      { onProgress: progress },
      {
        fetchImpl: async () => response(),
        download,
        sources,
        now: () => 0
      }
    )
    expect(progress.mock.calls.map(([value]) => [value.phase, value.transferred])).toEqual([
      ['reconnecting', 5],
      ['downloading', 0]
    ])
  })

  it.each(['ENOSPC', 'EACCES', 'EIO'])('does not switch source after %s on disk', async (code) => {
    const path = await target()
    const failure = Object.assign(new Error(code), { code })
    const download = vi.fn<typeof resilientDownload>(async () => {
      throw failure
    })
    await expect(
      downloadLocalModelAsset(
        asset,
        path,
        {},
        {
          fetchImpl: async () => response(),
          download,
          sources,
          now: () => 0
        }
      )
    ).rejects.toBe(failure)
    expect(download).toHaveBeenCalledOnce()
  })

  it('does not start another source after cancellation during a download', async () => {
    const controller = new AbortController()
    const download = vi.fn<typeof resilientDownload>(async () => {
      controller.abort(new Error('cancelled'))
      throw new DownloadSourceError('network abort')
    })
    await expect(
      downloadLocalModelAsset(
        asset,
        'unused',
        { signal: controller.signal },
        {
          fetchImpl: async () => response(),
          download,
          sources
        }
      )
    ).rejects.toThrow('cancelled')
    expect(download).toHaveBeenCalledOnce()
  })

  it.each([
    { kind: 'checksum', suffix: '.part' },
    { kind: 'checksum', suffix: '.part.meta' },
    { kind: 'response', suffix: '.part' },
    { kind: 'response', suffix: '.part.meta' },
    { kind: 'http', suffix: '.part.meta' }
  ])(
    'does not switch source when the downloader reports storage failure cleaning $suffix after $kind',
    async ({ kind }) => {
      const path = await target()
      const failure = Object.assign(new Error('cannot remove partial'), { code: 'EACCES' })
      const download = vi.fn<typeof resilientDownload>(async () => {
        throw failure
      })
      await expect(
        downloadLocalModelAsset(
          asset,
          path,
          {},
          {
            sources,
            download,
            fetchImpl: async (_url, init) => {
              if (isProbe(init)) return response()
              if (kind === 'http') return new Response(null, { status: 403 })
              return kind === 'checksum'
                ? response(Buffer.alloc(body.length))
                : new Response(body, { status: 206 })
            }
          }
        )
      ).rejects.toBe(failure)
      expect(download).toHaveBeenCalledOnce()
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  )

  it('preserves integrity failure when no source supplies correct bytes', async () => {
    const path = await target()
    const download = vi.fn(downloadNow)
    await expect(
      downloadLocalModelAsset(
        asset,
        path,
        {},
        {
          fetchImpl: async (_url, init) =>
            isProbe(init) ? response() : response(Buffer.alloc(body.length)),
          download,
          sources
        }
      )
    ).rejects.toBeInstanceOf(DownloadChecksumError)
    expect(download).toHaveBeenCalledTimes(urls.length)
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('research narration CDN preference', () => {
  it('uses content-addressed internal objects without changing the model recipe', () => {
    const before = JSON.stringify(asset)
    expect(localModelDownloadSources(asset, 'research-narration')).toEqual([
      `https://statics.aipoch.com/open-science/research-narration/${asset.sha256}/${asset.file}`,
      asset.url
    ])
    expect(localModelDownloadSources(asset, 'video-export')).toEqual([asset.url])
    expect(JSON.stringify(asset)).toBe(before)
    expect(() => researchNarrationCdnUrl({ ...asset, file: '../escape' })).toThrow()
  })

  it('downloads from the CDN immediately without probing or contacting upstream', async () => {
    const path = await target()
    const fetchImpl = vi.fn<typeof fetch>(async () => response())
    await downloadLocalModelAsset(asset, path, { namespace: 'research-narration' }, { fetchImpl })
    expect(await readFile(path)).toEqual(body)
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(fetchImpl.mock.calls[0][0]).toBe(researchNarrationCdnUrl(asset))
  })

  it.each(['http', 'integrity'])(
    'falls back to verified upstream bytes after CDN %s failure',
    async (failure) => {
      const path = await target()
      const fetchImpl = vi.fn<typeof fetch>(async (url) =>
        url === asset.url
          ? response()
          : failure === 'http'
            ? new Response(null, { status: 404 })
            : response(Buffer.alloc(body.length))
      )
      await downloadLocalModelAsset(asset, path, { namespace: 'research-narration' }, { fetchImpl })
      expect(await readFile(path)).toEqual(body)
      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
        researchNarrationCdnUrl(asset),
        asset.url
      ])
    }
  )
})

it('abandons a stalled narration CDN after 30 seconds and downloads from upstream', async () => {
  vi.useFakeTimers()
  const path = await target()
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    if (url === asset.url) return response()
    return await new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })
    })
  })
  const pending = downloadLocalModelAsset(
    asset,
    path,
    { namespace: 'research-narration' },
    { fetchImpl }
  )
  // Allow real filesystem setup to reach the first request before advancing the stall clock.
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
  await vi.advanceTimersByTimeAsync(30001)
  await pending
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    researchNarrationCdnUrl(asset),
    asset.url
  ])
  expect(await readFile(path)).toEqual(body)
})

it.each(['success', 'missing', 'corrupt'])(
  'uses npmmirror for ONNX runtime and upstream fallback without internal CDN: %s',
  async (outcome) => {
    const fixture = { ...asset, url: 'https://unpkg.com/onnxruntime-node@1.21.0/dist/index.js' }
    const mirror = 'https://registry.npmmirror.com/onnxruntime-node/1.21.0/files/dist/index.js'
    expect(localModelDownloadSources(fixture, 'research-narration')).toEqual([mirror, fixture.url])
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      if (url === fixture.url || outcome === 'success') return response()
      return outcome === 'missing'
        ? new Response(null, { status: 404 })
        : response(Buffer.alloc(body.length))
    })
    const path = await target()
    await downloadLocalModelAsset(fixture, path, { namespace: 'research-narration' }, { fetchImpl })
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(
      outcome === 'success' ? [mirror] : [mirror, fixture.url]
    )
    expect(await readFile(path)).toEqual(body)
    expect(
      localModelDownloadSources(
        { ...fixture, url: fixture.url.replace('1.21.0', '1.22.0') },
        'research-narration'
      )[0]
    ).toBe(researchNarrationCdnUrl(fixture))
  }
)

describe('dictation model CDN preference', () => {
  it.each([
    ['speech-recognition', dictationModelAssets.sensevoice],
    ['speech-recognition-whisper', dictationModelAssets.whisper]
  ] as const)('only adds the pinned catalog files to %s', async (namespace, assets) => {
    for (const asset of assets) {
      const download = vi.fn<typeof resilientDownload>().mockResolvedValue('target')
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }))
      await downloadLocalModelAsset(asset, 'target', { namespace }, { fetchImpl, download })
      expect(download.mock.calls[0]?.[0]).toBe(dictationModelCdnUrl(asset))
      expect(fetchImpl).not.toHaveBeenCalled()
      for (const localAsset of [
        { ...asset, sha256: 'a'.repeat(64) },
        { ...asset, file: 'sherpa-onnx.node' }
      ]) {
        download.mockClear()
        await downloadLocalModelAsset(localAsset, 'target', { namespace }, { fetchImpl, download })
        expect(download.mock.calls[0]?.[0]).toBe(asset.url)
      }
    }
  })

  it.each(['success', 'missing', 'stalled body', 'cancelled'] as const)(
    'downloads ASR without probing upstream and handles %s',
    async (outcome) => {
      vi.useFakeTimers()
      const fixture = { ...asset, file: 'model.int8.onnx' }
      const cdn = dictationModelCdnUrl(fixture)
      const path = await target()
      const controller = new AbortController()
      const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
        if (url === fixture.url || outcome === 'success') return response()
        if (outcome === 'missing') return new Response(null, { status: 404 })
        return new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(new Uint8Array(body.subarray(0, 4)))
              init?.signal?.addEventListener('abort', () => stream.error(init.signal?.reason), {
                once: true
              })
            }
          }),
          { headers: { 'Content-Length': String(body.length), ETag: '"fixture"' } }
        )
      })
      const pending = downloadLocalModelAsset(
        fixture,
        path,
        { namespace: 'speech-recognition', signal: controller.signal },
        { fetchImpl, sources: () => [cdn, fixture.url] }
      )
      if (outcome === 'cancelled') {
        const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
        controller.abort()
        await cancelled
      } else {
        if (outcome === 'stalled body') {
          await vi.waitFor(async () => expect((await readFile(path + '.part')).length).toBe(4))
          await vi.advanceTimersByTimeAsync(30_001)
        }
        await pending
        expect(await readFile(path)).toEqual(body)
      }
      const fallback = outcome === 'missing' || outcome === 'stalled body'
      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(
        fallback ? [cdn, fixture.url] : [cdn]
      )
      expect(
        fetchImpl.mock.calls.every(([, init]) => !new Headers(init?.headers).has('Range'))
      ).toBe(true)
    }
  )
})

it.each(['research-narration', 'kokoro-zh-quantized'])(
  'uses one immutable source for derived %s files, never an original graph',
  async (namespace) => {
    const file = namespace === 'research-narration' ? 'espeak-ng.bin.gz' : 'model_zh_uint8.onnx'
    const fixture = { ...asset, file, url: researchNarrationCdnUrl({ ...asset, file }) }
    expect(localModelDownloadSources(fixture, namespace)).toEqual([fixture.url])
    const download = vi.fn<typeof resilientDownload>().mockResolvedValue('done')
    await downloadLocalModelAsset(fixture, 'unused', { namespace }, { download })
    expect(download).toHaveBeenCalledExactlyOnceWith(
      fixture.url,
      'unused',
      expect.objectContaining({
        expectedSize: fixture.size,
        expectedSha256: fixture.sha256,
        maxRetries: 1
      })
    )
  }
)
