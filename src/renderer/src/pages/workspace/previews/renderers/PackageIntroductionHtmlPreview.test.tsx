// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, type RenderResult } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { useDesktopRuntimeRecoveryStore } from '@/stores/desktop-runtime-recovery-store'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import type { ArtifactPreviewResult } from '../../../../../../shared/artifacts'
import { caseAttachmentPreviewPath } from '../../../../../../shared/case-attachments'
import {
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  packageAttachmentPreviewPath,
  type PackageAttachmentGroup
} from '../../../../../../shared/package-attachment'
import { introductionBootstrap } from '../../../../../../shared/introduction-bootstrap'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../../../shared/web-caller-location'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../../../../shared/web-event-connection'
import { directoryReader } from '@/lib/package-attachments/package-introduction-assets'
import { prepareIntroduction } from '../../../../../../shared/introduction-runtime'
import type { FrameImageMessage } from '../PackageIntroductionFrame'
import { PackageIntroductionHtmlPreview } from './PackageIntroductionHtmlPreview'

const html = '\ufeff<!doctype html><h1>实验</h1><script>document.title = "Loaded"</script>'
const encoded = (content: string): ArtifactPreviewResult => ({
  content: Buffer.from(content).toString('base64'),
  encoding: 'base64',
  size: Buffer.byteLength(content),
  truncated: false
})
const draftFrame = { source: 'html-draft-frame', path: 'draft.html' }
const frameResource = { id: 'frame', url: 'about:blank' }
const file = {
  id: 'att_intro',
  name: 'introduction.html',
  originalName: 'introduction.html',
  mimeType: 'text/html',
  categoryId: null,
  addedAt: '2026-12-01T00:00:00Z',
  sha256: 'a'.repeat(64),
  size: Buffer.byteLength(html)
}
const group: PackageAttachmentGroup = {
  title: 'Package',
  hasIntroductionDirectory: true,
  readOnly: false,
  index: {
    schemaVersion: 1,
    projectId: 'project-1',
    sessionId: 'session-1',
    categories: [],
    introductionFormat: 'html',
    revision: 2,
    files: [file]
  }
}
const workspaceAttachment = {
  source: 'packageAttachment',
  projectId: group.index.projectId,
  sessionId: group.index.sessionId,
  path: packageAttachmentPreviewPath(file.id, file.sha256)
} as const
const caseAttachment = {
  source: 'caseAttachment',
  path: caseAttachmentPreviewPath('3ffb2d10-6582-41cb-9ba2-8f13de3bd50c', file.id, file.sha256)
} as const

function renderIntroduction(surface = 'workspace', size?: number): RenderResult {
  const isCase = surface === 'case'
  if (surface.endsWith('web'))
    document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  if (surface === 'local web')
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
  const item: PreviewFileItem = {
    id: 'intro',
    type: 'file',
    format: 'html',
    title: file.name,
    name: file.name,
    isPackageNote: true,
    ...(isCase ? { ...caseAttachment, sessionId: '', size } : workspaceAttachment)
  }
  return render(
    <PackageIntroductionHtmlPreview
      item={item}
      caseIntroduction={isCase ? { revision: 2, onOpenLink: () => false } : undefined}
    />
  )
}

type FramePort = {
  postMessage: Mock<(message: unknown) => void>
  close: Mock<() => void>
  onmessage: (event: { data: unknown }) => void
}

async function connectFrame(version = 1): Promise<{ frame: HTMLIFrameElement; port: FramePort }> {
  const frame = (await screen.findByTitle('Preview of introduction.html')) as HTMLIFrameElement
  const port: FramePort = {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: vi.fn<(event: { data: unknown }) => void>()
  }
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: frame.contentWindow,
        origin: 'null',
        data: { htmlDraftFrame: frame.src.split('#')[1], version, capability: 'offline-assets' },
        ports: [port as unknown as MessagePort]
      })
    )
  })
  return { frame, port }
}

describe('HTML package introduction preview', () => {
  const read = vi.fn()
  const list = vi.fn()
  const acquire = vi.fn()
  const readRange = vi.fn()
  const release = vi.fn()

  beforeEach(() => {
    useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false })
    vi.resetAllMocks()
    read.mockResolvedValue(encoded(html))
    list.mockResolvedValue([group])
    acquire.mockResolvedValue(frameResource)
    release.mockResolvedValue(undefined)
    vi.stubGlobal('api', {
      packageAttachments: { list, read },
      caseAttachments: { read },
      previewResources: { acquire, readRange, release }
    })
  })

  afterEach(() => {
    cleanup()
    document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
    document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('withholds document bytes from incompatible adapters', async () => {
    renderIntroduction()
    const { port } = await connectFrame(2)
    expect(port.postMessage).not.toHaveBeenCalled()
    expect(port.close).toHaveBeenCalledOnce()
    expect(screen.getByText("HTML couldn't be read for preview")).toBeTruthy()
  })

  it.each(['workspace', 'case', 'local web', 'remote web'])(
    'opens the %s introduction in the ordinary HTML sandbox',
    async (surface) => {
      const { unmount } = renderIntroduction(surface)
      const { frame, port } = await connectFrame()
      expect(read).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          attachmentId: file.id,
          expectedSha256: file.sha256,
          encoding: 'base64',
          maxBytes: PACKAGE_INTRODUCTION_HTML_MAX_BYTES
        })
      )
      expect(acquire).toHaveBeenCalledExactlyOnceWith(
        surface === 'remote web' ? { ...workspaceAttachment, introductionFrame: true } : draftFrame
      )
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
      expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
      const nonce = frame.src.split('#')[1]
      expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ parts: [html], nonce })
      act(() => port.onmessage({ data: { introductionReady: 1, nonce } }))
      const data = { type: 'open', sequence: 1, version: 1, nonce, href: './missing.png' }
      act(() => port.onmessage({ data: { ...data, nonce: 'stale' } }))
      expect(screen.queryByRole('alert')).toBeNull()
      act(() => port.onmessage({ data }))
      expect(screen.getByRole('alert').textContent).toContain('could not be found in this package')
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      act(() => port.onmessage({ data }))
      expect(screen.queryByRole('alert')).toBeNull()
      unmount()
      expect(port.close).toHaveBeenCalledOnce()
      expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'frame' })
    }
  )

  it.each(['workspace', 'case'])(
    'offers the original oversized %s introduction as a download',
    async (surface) => {
      const size = PACKAGE_INTRODUCTION_HTML_MAX_BYTES + 1
      list.mockResolvedValue([{ ...group, index: { ...group.index, files: [{ ...file, size }] } }])
      acquire.mockResolvedValue({
        id: 'download',
        url: 'about:blank',
        mimeType: 'application/octet-stream'
      })
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
      const { container, unmount } = renderIntroduction(surface, size)
      const download = await screen.findByRole('button', { name: 'Download' })
      expect(container.querySelector('iframe')).toBeNull()
      expect(read).not.toHaveBeenCalled()
      expect(acquire).not.toHaveBeenCalled()
      await act(async () => fireEvent.click(download))
      const attachment = surface === 'case' ? caseAttachment : workspaceAttachment
      expect(acquire).toHaveBeenCalledExactlyOnceWith({ ...attachment, purpose: 'download' })
      expect(click).toHaveBeenCalledOnce()
      expect(click.mock.contexts[0]).toMatchObject({ download: 'introduction.html' })
      expect(release).not.toHaveBeenCalled()
      unmount()
      expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'download' })
    }
  )

  const image = { ...file, id: 'att_plot', name: 'plot.png', mimeType: 'image/png', size: 4 }
  const request: FrameImageMessage = { type: 'package-image-request', id: 'image-0', requestId: 1 }

  it('shares a transformed preview across requested aliases and uses its actual size', async () => {
    read.mockResolvedValue(encoded('<img src="plot.png"><img src="./plot.png">'))
    list.mockResolvedValue([{ ...group, index: { ...group.index, files: [file, image] } }])
    acquire.mockResolvedValueOnce(frameResource).mockResolvedValueOnce({
      id: 'image',
      size: 6,
      mimeType: image.mimeType
    })
    readRange.mockResolvedValue({ begin: 0, end: 6, total: 6, data: new Uint8Array(6) })

    const rendered = renderIntroduction()
    const { frame, port } = await connectFrame()
    const nonce = frame.src.split('#')[1]
    act(() => port.onmessage({ data: { introductionReady: 1, nonce } }))
    expect(acquire.mock.calls).toEqual([[draftFrame]])
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({
      nonce,
      parts: [
        '<img ',
        { id: 'image-0', destination: 'plot.png' },
        '><img ',
        { id: 'image-1', destination: './plot.png' },
        '>'
      ]
    })
    const alias = { ...request, id: 'image-1', requestId: 2 }
    await act(async () => {
      port.onmessage({ data: request })
      port.onmessage({ data: alias })
    })
    expect(acquire.mock.calls).toEqual([
      [draftFrame],
      [
        {
          ...workspaceAttachment,
          path: packageAttachmentPreviewPath(image.id, image.sha256),
          mimeType: image.mimeType,
          imagePreview: true
        }
      ]
    ])
    expect(readRange).toHaveBeenCalledExactlyOnceWith({ resourceId: 'image', begin: 0, end: 6 })
    for (const message of [request, alias]) {
      expect(port.postMessage).toHaveBeenCalledWith({
        ...message,
        type: 'package-image-response',
        blob: expect.objectContaining({ size: 6 })
      })
      port.onmessage({ data: { ...message, type: 'package-image-release' } })
    }
    expect(release).toHaveBeenCalledWith({ resourceId: 'image' })
    rendered.unmount()
    await act(async () => port.onmessage({ data: { ...request, requestId: 3 } }))
    expect(acquire).toHaveBeenCalledTimes(2)
  })

  it('releases a late acquisition without replacing a newer lease for the same image', async () => {
    read.mockResolvedValue(encoded('<img src="plot.png">'))
    list.mockResolvedValue([{ ...group, index: { ...group.index, files: [file, image] } }])
    const pending = Promise.withResolvers<{ id: string }>()
    acquire
      .mockResolvedValueOnce(frameResource)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ id: 'current', size: 4, mimeType: image.mimeType })
    readRange.mockResolvedValue({ begin: 0, end: 4, total: 4, data: new Uint8Array(4) })
    const rendered = renderIntroduction()
    const { frame, port } = await connectFrame()
    const nonce = frame.src.split('#')[1]
    act(() => port.onmessage({ data: { introductionReady: 1, nonce } }))
    // A message without a generation cannot own a lease.
    await act(async () => {
      port.onmessage({ data: { type: 'package-image-request', id: 'image-0' } })
    })
    expect(acquire).toHaveBeenCalledOnce()
    await act(async () => port.onmessage({ data: request }))
    await act(async () => {
      port.onmessage({ data: { ...request, type: 'package-image-release' } })
      port.onmessage({ data: { ...request, requestId: 2 } })
      port.onmessage({ data: { ...request, requestId: 2 } })
      port.onmessage({ data: { ...request, type: 'package-image-release' } })
    })
    await act(async () => pending.resolve({ id: 'stale' }))
    expect(acquire).toHaveBeenCalledTimes(3)
    expect(readRange).toHaveBeenCalledExactlyOnceWith({ resourceId: 'current', begin: 0, end: 4 })
    expect(release.mock.calls).toEqual([[{ resourceId: 'current' }], [{ resourceId: 'stale' }]])
    expect(port.postMessage).toHaveBeenCalledTimes(2)
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: 'package-image-response',
      id: 'image-0',
      requestId: 2,
      blob: expect.any(Blob)
    })
    rendered.unmount()
  })

  it('shares concurrent guest reads by normalized path and kind and retries failures', async () => {
    const iframe = document.createElement('iframe')
    document.body.append(iframe)
    const guest = iframe.contentWindow as Window & {
      eval: (src: string) => (port: unknown, parts: unknown[], web: boolean, nonce: string) => void
      introduction: {
        getAssetText: (path: string) => Promise<string>
        getAssetUrl: (path: string) => Promise<string>
      }
    }
    const port = {
      postMessage: vi.fn(),
      close: vi.fn(),
      onmessage: null as null | ((event: { data: unknown }) => void)
    }
    Object.defineProperty(guest, 'URL', {
      value: { createObjectURL: () => 'blob:picture', revokeObjectURL: vi.fn() }
    })
    try {
      guest.eval(`(${introductionBootstrap})`)(port, [], true, 'nonce')
      const { getAssetText, getAssetUrl } = guest.introduction
      const reply = (serial: number, value?: unknown): void =>
        port.onmessage?.({ data: { type: 'asset', nonce: 'nonce', serial, value } })
      port.postMessage.mockClear()
      const texts = Array.from({ length: 17 }, (_, i) =>
        getAssetText(i % 2 ? './data/a.txt' : 'data/%61.txt')
      )
      const urls = [getAssetUrl('img/a.png'), getAssetUrl('./img/a.png')]
      expect(port.postMessage).toHaveBeenCalledTimes(2)
      reply(1, 'hello')
      reply(2, new Blob(['image']))
      expect(await Promise.all(texts)).toEqual(Array(17).fill('hello'))
      expect(await Promise.all(urls)).toEqual(['blob:picture', 'blob:picture'])
      expect(await getAssetText('data/a.txt')).toBe('hello')
      const failed = getAssetText('data/b.txt')
      reply(3)
      await expect(failed).rejects.toThrow('INTRODUCTION_ASSET_UNAVAILABLE')
      const retry = getAssetText('data/b.txt')
      reply(4, 'ok')
      expect(await retry).toBe('ok')
    } finally {
      iframe.remove()
    }
  })

  it('materializes font URLs before stylesheet CSS in a real iframe bootstrap', async () => {
    const iframe = document.createElement('iframe')
    document.body.append(iframe)
    const created = new Map<string, Blob>()
    let sequence = 0
    const createObjectURL = (blob: Blob): string => {
      const url = `blob:introduction-${++sequence}`
      created.set(url, blob)
      return url
    }
    const urlApi = { createObjectURL, revokeObjectURL: vi.fn() }
    const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null }
    const font = new Blob(['font'], { type: 'font/woff2' })
    const stylesheet = new Blob(['@font-face{}'], { type: 'text/css' })
    const parts = [
      '<link rel="stylesheet" ',
      {
        asset: 'styles/main.css',
        blob: stylesheet,
        as: 'href',
        css: ['@font-face{font-family:demo;src:', { path: 'styles/font.woff2' }, '}']
      },
      '">',
      { asset: 'styles/font.woff2', blob: font, as: 'font' }
    ]
    const window = iframe.contentWindow as Window & {
      __introductionParts?: typeof parts
      __introductionPort?: typeof port
    }
    Object.defineProperty(window, 'URL', { value: urlApi, configurable: true })
    window.__introductionParts = parts
    window.__introductionPort = port
    ;(window as Window & { eval: (code: string) => unknown }).eval(
      `(${introductionBootstrap})(window.__introductionPort, window.__introductionParts, true, 'nonce')`
    )

    const stylesheetEntry = [...created.entries()].find(([, blob]) => blob.type === 'text/css')
    const fontUrl = [...created.entries()].find(([, blob]) => blob === font)?.[0]
    expect(fontUrl).toMatch(/^blob:introduction-/)
    expect(stylesheetEntry).toBeDefined()
    expect(await stylesheetEntry![1].text()).toContain(`url(${fontUrl})`)
    expect(await stylesheetEntry![1].text()).not.toContain('undefined')
    expect(iframe.contentDocument?.querySelector('link')?.getAttribute('href')).toBe(
      stylesheetEntry![0]
    )
    expect(port.postMessage).toHaveBeenCalledWith({ introductionReady: 1, nonce: 'nonce' })
    iframe.remove()
  })

  it('stops paging oversized Markdown images at the first response', async () => {
    const { PackageIntroductionImages } =
      await import('@/lib/package-attachments/package-introduction-images')
    read.mockResolvedValueOnce({
      ...encoded('a'),
      size: 9 * 1024 ** 2,
      truncated: true,
      nextOffset: 1
    })
    const lease = new PackageIntroductionImages().retain({
      asset: {
        path: 'img/a.png',
        mimeType: 'image/png',
        scope: { requestId: 'req' },
        attachmentId: file.id,
        expectedSha256: file.sha256
      }
    })!
    expect(await lease.blob).toBeUndefined()
    lease.release()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each([{ requestId: 'request-1' }, { projectId: 'project-1', sessionId: 'session-1' }])(
    'rejects oversized HTML assets before decoding or paging for %o',
    async (scope) => {
      const reader = directoryReader({ scope, attachmentId: file.id, expectedSha256: file.sha256 })!
      read.mockResolvedValueOnce({
        ...encoded('x'),
        size: 10 * 1024 ** 2 + 1,
        truncated: true,
        nextOffset: 1
      })
      const decode = vi.spyOn(window, 'atob')
      await expect(reader('scripts/main.js', new AbortController().signal)).rejects.toThrow(
        'too large'
      )
      expect(read).toHaveBeenCalledOnce()
      expect(decode).not.toHaveBeenCalled()
    }
  )

  it('checks draft file size before slicing an HTML asset', async () => {
    const path = 'styles/main.css'
    const size = 10 * 1024 ** 2 + 1
    const file = new File(['body {}'], 'main.css')
    Object.defineProperty(file, 'size', { value: size })
    const slice = vi.spyOn(file, 'slice')
    const reader = directoryReader([{ path, size, file, mimeType: 'text/css' }])!
    await expect(reader(path, new AbortController().signal)).rejects.toThrow('too large')
    expect(slice).not.toHaveBeenCalled()
  })

  it('bounds the combined draft assets before slicing and starts fresh for a new preview', async () => {
    // Simulate the file metadata without allocating 128 MiB in the test runner.
    const file = new File(['png'], 'image.png')
    const size = 8 * 1024 ** 2
    Object.defineProperty(file, 'size', { value: size })
    const slice = vi.spyOn(file, 'slice')
    const assets = Array.from({ length: 17 }, (_, i) => ({
      file,
      size,
      path: 'images/' + i + '.png',
      mimeType: 'image/png'
    }))
    const signal = new AbortController().signal
    const reader = directoryReader(assets)!
    const markup = assets.map(({ path }) => '<img src="./' + path + '">').join('')
    await expect(
      prepareIntroduction(markup, {
        readAsset: reader,
        signal,
        businessImage: async () => undefined
      })
    ).rejects.toThrow('budget')
    expect(slice).toHaveBeenCalledTimes(16)
    await expect(directoryReader(assets)!(assets[0].path, signal)).resolves.toBeDefined()
  })

  it('reserves the reported size while pages are pending and releases failed reads', async () => {
    const reader = directoryReader({
      scope: { requestId: 'request-1' },
      attachmentId: file.id,
      expectedSha256: file.sha256
    })!
    const gate = Promise.withResolvers<ArtifactPreviewResult>()
    read.mockImplementation(({ offset }) =>
      offset
        ? gate.promise
        : {
            ...encoded('x'),
            size: 8 * 1024 ** 2,
            truncated: true,
            nextOffset: 1
          }
    )
    const signal = new AbortController().signal
    const pending = Promise.allSettled(
      Array.from({ length: 16 }, (_, i) => reader('data/' + i + '.txt', signal))
    )
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(32))
    read.mockResolvedValue(encoded('ok'))
    try {
      await expect(reader('data/extra.txt', signal)).rejects.toThrow('budget')
      expect(read).toHaveBeenCalledTimes(32)
    } finally {
      gate.reject(new Error('disconnected'))
      await pending
    }
    await expect(reader('data/extra.txt', signal)).resolves.toBeDefined()
  })

  it('joins bounded case reads and sends offsets until the asset is complete', async () => {
    const reader = directoryReader({
      scope: { requestId: 'request-1' },
      attachmentId: file.id,
      expectedSha256: file.sha256
    })!
    read
      .mockResolvedValueOnce({ ...encoded('abc'), size: 5, truncated: true, nextOffset: 3 })
      .mockResolvedValueOnce({ ...encoded('de'), size: 5, offset: 3 })
    const blob = await reader('data/large.txt', new AbortController().signal)
    expect(await blob.text()).toBe('abcde')
    expect(read.mock.calls.map(([request]) => request.offset)).toEqual([0, 3])
  })

  it('stops starting asset reads after cancellation', async () => {
    const controller = new AbortController()
    const pending: Array<() => void> = []
    read.mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(() => resolve(encoded('{}')))
        })
    )
    const task = prepareIntroduction(
      Array.from({ length: 16 }, (_, i) => '<img src="assets/' + i + '.png">').join(''),
      {
        signal: controller.signal,
        businessImage: async () => undefined,
        readAsset: directoryReader({
          scope: { requestId: 'request-1' },
          attachmentId: file.id,
          expectedSha256: file.sha256
        })
      }
    )
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(8))
    controller.abort()
    pending.forEach((resolve) => resolve())
    await expect(task).rejects.toThrow()
    expect(read).toHaveBeenCalledTimes(8)
  })

  it('binds directory requests to the indexed entry and closes a stale port', async () => {
    const { unmount } = renderIntroduction()
    const { port } = await connectFrame()
    read.mockResolvedValue(encoded('{}'))
    const nonce = (port.postMessage.mock.calls[0][0] as { nonce: string }).nonce
    act(() =>
      port.onmessage({
        data: { type: 'asset', nonce, serial: 1, path: 'data/chart.json', image: false }
      })
    )
    await vi.waitFor(() =>
      expect(port.postMessage).toHaveBeenCalledWith({
        type: 'asset',
        nonce,
        serial: 1,
        value: '{}'
      })
    )
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentId: file.id,
        expectedSha256: file.sha256,
        expectedRevision: group.index.revision,
        relativePath: 'data/chart.json'
      })
    )
    unmount()
    expect(port.close).toHaveBeenCalledOnce()
  })

  it('rejects an incomplete case asset before author scripts can run', async () => {
    const asset = {
      path: 'scripts/main.js',
      size: 10,
      mimeType: 'text/javascript',
      attachmentId: file.id,
      expectedSha256: file.sha256,
      scope: { requestId: '3ffb2d10-6582-41cb-9ba2-8f13de3bd50c' }
    }
    read.mockResolvedValue({ ...encoded('x'), truncated: true })
    await expect(directoryReader(asset)!(asset.path, new AbortController().signal)).rejects.toThrow(
      'Incomplete'
    )
    expect(read).toHaveBeenCalledExactlyOnceWith({
      requestId: asset.scope.requestId,
      offset: 0,
      attachmentId: file.id,
      expectedSha256: file.sha256,
      relativePath: asset.path,
      maxBytes: 8 * 1024 ** 2,
      encoding: 'base64'
    })
  })

  it('restricts external SVGs to inert icons', async () => {
    const { prepareIntroductionImage } =
      await import('../../../../../../shared/introduction-runtime')
    const icon = (body: string): Promise<Blob> =>
      prepareIntroductionImage({
        path: 'assets/icon.svg',
        mimeType: 'image/svg+xml',
        blob: new Blob(['<svg xmlns="http://www.w3.org/2000/svg">' + body + '</svg>'])
      })
    expect((await icon('<circle cx="8" cy="8" r="2" fill="#fff"/>')).type).toBe('image/svg+xml')
    for (const body of [
      '<script>alert(0)</script>',
      '<image href="https://invalid.test"/>',
      '<path onclick="alert(0)"/>',
      '<path fill="url(https://invalid.test)"/>'
    ])
      await expect(icon(body)).rejects.toThrow('Unavailable')
  })

  it('rejects invalid UTF-8 before it reaches the sandbox', async () => {
    read.mockResolvedValue({ content: '/w==', encoding: 'base64', size: 1, truncated: false })
    renderIntroduction()
    await screen.findByText("HTML couldn't be read for preview")
    expect(acquire).not.toHaveBeenCalled()
  })
})
