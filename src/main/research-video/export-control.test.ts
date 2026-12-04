import { ApplicationCallerLeaseRegistry } from '../caller-lifecycle'
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { createResearchVideoExportControl } from './export-control'
import type { ApplicationCallerLease } from '../application-command-router'
import { desktopNativeOperationSchema } from '../desktop-native-contract'
const native = vi.hoisted(() => ({ chooseSavePath: vi.fn(), renderResearchVideo: vi.fn() }))
vi.mock('../desktop-interaction', () => ({ desktopFileInteraction: () => native }))
vi.mock('@aipoch/research-film/chromium', () => ({
  prepareFilmBrowser: vi.fn(),
  renderFilmInChromium: vi.fn()
}))
const lease = (id: string): ApplicationCallerLease =>
  new ApplicationCallerLeaseRegistry().acquire({ leaseId: id, surface: 'electron' }).lease
const tools = {
  available: vi.fn(async () => true),
  snapshot: vi.fn(async () => ({ downloadBytes: 42 }) as never),
  acquire: vi.fn(async () => ({
    encoderPath: '/test/ffmpeg',
    probePath: '/test/ffprobe',
    release: vi.fn()
  }))
}
const content = Buffer.from(
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="open-science-research-video" content="1"><title>Heat &amp; Light: Where?</title><style>body{}</style><div id="root">player</div></html>'
)
it.each([
  [
    'generated document over two chunks',
    Buffer.concat([content, Buffer.alloc(1024 * 1024)]),
    undefined,
    false
  ],
  [
    'explicit head element',
    Buffer.from(
      '<!doctype html><html><head><meta name="open-science-research-video" content="1"><title>Heat &amp; Light: Where?</title></head><body>player</body></html>'
    ),
    '4k' as const,
    true
  ]
])(
  'exports %s with its decoded title and atomically replaces the chosen output',
  async (_shape, content, resolution, sceneVideo) => {
    const root = await mkdtemp(join(tmpdir(), 'video-export-control-'))
    let htmlPath = ''
    try {
      const destination = join(root, 'result.mp4')
      await writeFile(destination, 'old')
      const readRange = vi.fn(async (owner, request) => {
        if (owner.leaseId !== 'owner') throw new Error('not owned')
        return {
          begin: request.begin,
          end: request.end,
          total: content.length,
          data: content.subarray(request.begin, request.end)
        }
      })
      native.chooseSavePath.mockResolvedValue({ canceled: false, filePath: destination })
      native.renderResearchVideo.mockImplementation(async (request) => {
        htmlPath = request.htmlPath
        expect(request.resolution).toBe(resolution ?? '720p')
        expect(request.sceneVideo).toBe(sceneVideo || undefined)
        expect(await readFile(destination, 'utf8')).toBe('old')
        expect(await readFile(htmlPath, 'utf8')).toBe(content.toString())
        await writeFile(`${htmlPath}.mp4`, 'new')
        return `${htmlPath}.mp4`
      })
      const file = { projectId: 'p', sessionId: 's', path: '/owned/player.html' }
      const control = createResearchVideoExportControl(
        { readRange, getLocalFile: () => file },
        tools,
        async (source) => source === file && sceneVideo
      )
      await expect(control.export(lease('other'), { resourceId: 'r' })).rejects.toThrow('not owned')
      await expect(
        control.export(lease('owner'), { resourceId: 'r', resolution })
      ).resolves.toEqual({
        canceled: false,
        filePath: destination
      })
      expect(native.chooseSavePath).toHaveBeenLastCalledWith(
        { defaultPath: 'Heat-&-Light-Where.mp4', filters: [{ name: 'MP4', extensions: ['mp4'] }] },
        undefined
      )
      expect(await readFile(destination, 'utf8')).toBe('new')
      await expect(stat(htmlPath)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)
it('rejects unsupported resolutions at both boundaries before reading or saving a file', async () => {
  const readRange = vi.fn()
  const control = createResearchVideoExportControl({ readRange }, tools)
  const calls = native.chooseSavePath.mock.calls.length
  await expect(
    control.export(lease('owner'), { resourceId: 'r', resolution: '8k' } as never)
  ).rejects.toThrow()
  expect(readRange).not.toHaveBeenCalled()
  expect(native.chooseSavePath).toHaveBeenCalledTimes(calls)
  expect(
    desktopNativeOperationSchema.safeParse({
      operation: 'research-video-mp4',
      htmlPath: '/tmp/player.html',
      encoderPath: '/tmp/ffmpeg',
      probePath: '/tmp/ffprobe',
      resolution: '8k'
    }).success
  ).toBe(false)
})
it('cancels the owning export without publishing, and cannot cancel another caller', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-export-cancel-'))
  let htmlPath = ''
  try {
    const destination = join(root, 'result.mp4')
    await writeFile(destination, 'old')
    const readRange = vi.fn(async (_owner, request) => ({
      begin: request.begin,
      end: request.end,
      total: content.length,
      data: content.subarray(request.begin, request.end)
    }))
    native.chooseSavePath.mockResolvedValue({ canceled: false, filePath: destination })
    let started!: () => void
    const ready = new Promise<void>((r) => {
      started = r
    })
    native.renderResearchVideo.mockImplementation(async (request, signal) => {
      htmlPath = request.htmlPath
      started()
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      )
    })
    const control = createResearchVideoExportControl({ readRange }, tools),
      owner = lease('owner')
    const pending = control.export(owner, { resourceId: 'r' })
    const rejected = expect(pending).rejects.toThrow('cancelled')
    await ready
    control.cancel(lease('other'), { resourceId: 'r' })
    control.cancel(owner, { resourceId: 'r' })
    await rejected
    expect(await readFile(destination, 'utf8')).toBe('old')
    await expect(stat(htmlPath)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('cancels an export while its first source read is stalled', async () => {
  const entered = Promise.withResolvers<void>()
  const disk = Promise.withResolvers<{
    begin: number
    end: number
    total: number
    data: Uint8Array
  }>()
  const control = createResearchVideoExportControl(
    {
      readRange: () => {
        entered.resolve()
        return disk.promise
      }
    },
    tools
  )
  const owner = lease('owner')
  const settled = vi.fn()
  const task = control.export(owner, { resourceId: 'r' }).then(settled, settled)
  const saveDialogs = native.chooseSavePath.mock.calls.length
  try {
    await entered.promise
    control.cancel(owner, { resourceId: 'r' })
    await vi.waitFor(
      () => expect(settled).toHaveBeenCalledWith(new Error('Video export cancelled')),
      { timeout: 300 }
    )
    await expect(control.export(owner, { resourceId: 'r' })).rejects.toThrow(/still waiting/)
    expect(native.chooseSavePath).toHaveBeenCalledTimes(saveDialogs)
  } finally {
    disk.resolve({ begin: 0, end: 0, total: 0, data: new Uint8Array() })
    await task
    await control.close()
  }
})

it('offers installation only after authorizing the preview, without opening a save dialog', async () => {
  const total = 16 * 1024 * 1024
  const readRange = vi.fn(async (_owner, { begin, end }) => {
    const data = Buffer.alloc(end - begin)
    content.copy(data, 0, Math.min(begin, content.length), Math.min(end, content.length))
    return { begin, end, total, data }
  })
  const chooseCalls = native.chooseSavePath.mock.calls.length
  const missing = { ...tools, available: vi.fn(async () => false) }
  const control = createResearchVideoExportControl({ readRange }, missing)
  expect(await control.export(lease('owner'), { resourceId: 'r' })).toEqual({
    canceled: false,
    needsInstallation: { downloadBytes: 42 }
  })
  expect(
    readRange.mock.calls.reduce((bytes, [, { begin, end }]) => bytes + end - begin, 0)
  ).toBeLessThanOrEqual(4097)
  expect(native.chooseSavePath).toHaveBeenCalledTimes(chooseCalls)
  await control.close()
})

it.each([true, false])(
  'passes the scoped scene decision (%s) to the Web renderer',
  async (approved) => {
    const chromium = await import('@aipoch/research-film/chromium')
    const prepared = vi.mocked(chromium.prepareFilmBrowser).mockResolvedValue()
    const render = vi
      .mocked(chromium.renderFilmInChromium)
      .mockRejectedValue(new Error('capture reached'))
    const file = { projectId: 'p', sessionId: 's', path: '/owned/player.html' }
    const verify = vi.fn(async () => approved)
    const control = createResearchVideoExportControl(
      {
        getLocalFile: () => file,
        readRange: async (_lease, { begin, end }) => ({
          begin,
          end,
          total: content.length,
          data: content.subarray(begin, end)
        }),
        acquire: vi.fn(),
        release: vi.fn()
      },
      tools,
      verify
    )
    try {
      const caller = new ApplicationCallerLeaseRegistry().acquire({
        leaseId: 'web',
        surface: 'web'
      }).lease
      await expect(control.export(caller, { resourceId: 'r' }, undefined, true)).rejects.toThrow(
        'capture reached'
      )
      expect(verify).toHaveBeenCalledWith(file)
      expect(render.mock.calls[0]?.[0].sceneVideo).toBe(approved || undefined)
    } finally {
      prepared.mockReset()
      render.mockReset()
    }
  }
)
