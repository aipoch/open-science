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
import { introductionFrameTimeoutMs } from '../PackageIntroductionFrame'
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
  postMessage: Mock<(message: { parts: (string | { blob: Blob })[] }) => void>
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

  it('sends one verified image Blob for 33 package path aliases', async () => {
    const image = { ...file, id: 'att_plot', name: 'plot.png', mimeType: 'image/png', size: 4 }
    const path = packageAttachmentPreviewPath(image.id, image.sha256)
    const aliases = ['plot.png', './plot.png', 'attachment/plot.png', './attachment/plot.png']
    read.mockResolvedValue(
      encoded(
        Array.from(
          { length: 33 },
          (_, i) => '<img src="' + aliases[i % aliases.length] + '">'
        ).join('')
      )
    )
    list.mockResolvedValue([{ ...group, index: { ...group.index, files: [file, image] } }])
    acquire.mockResolvedValueOnce(frameResource).mockResolvedValueOnce({
      id: 'image',
      size: image.size,
      mimeType: image.mimeType
    })
    readRange.mockResolvedValue({ begin: 0, end: 4, total: 4, data: new Uint8Array(4) })

    renderIntroduction()
    const { port } = await connectFrame()
    expect(acquire.mock.calls).toEqual([
      [draftFrame],
      [{ ...workspaceAttachment, path, maxBytes: image.size, mimeType: image.mimeType }]
    ])
    expect(readRange).toHaveBeenCalledExactlyOnceWith({ resourceId: 'image', begin: 0, end: 4 })
    expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'image' })
    expect(port.postMessage).toHaveBeenCalledOnce()
    const { parts } = port.postMessage.mock.calls[0][0]
    const images = parts.filter((part) => typeof part !== 'string')
    expect(images).toHaveLength(33)
    expect(new Set(images).size).toBe(1)
    expect(images[0].blob).toMatchObject({ size: image.size, type: image.mimeType })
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

  it('keeps a multi-resource preview alive with bounded slow reads', async () => {
    const assets = Array.from({ length: 32 }, (_, index) => ({
      path: `assets/${index}.json`,
      size: 2,
      mimeType: 'application/json',
      id: `att_asset_${index}`,
      sha256: `${index.toString(16).padStart(2, '0')}`.repeat(32)
    }))
    list.mockResolvedValue([{ ...group, index: { ...group.index, introductionAssets: assets } }])
    let active = 0
    let peak = 0
    read.mockImplementation(async ({ attachmentId }) => {
      if (attachmentId === file.id) return encoded(html)
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => window.setTimeout(resolve, 40))
      active--
      return encoded('{}')
    })

    renderIntroduction()
    const { port } = await connectFrame()
    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledOnce(), { timeout: 2_000 })
    expect(peak).toBeLessThanOrEqual(8)
    expect(screen.queryByText("HTML couldn't be read for preview")).toBeNull()
    expect(introductionFrameTimeoutMs(assets.length)).toBeGreaterThan(60_000)
  })

  it('stops starting asset reads after cancellation', async () => {
    const assets = Array.from({ length: 16 }, (_, index) => ({
      path: `assets/${index}.json`,
      size: 2,
      mimeType: 'application/json',
      id: `att_cancel_${index}`,
      sha256: 'b'.repeat(64)
    }))
    const { readIntroductionAssets } =
      await import('@/lib/package-attachments/package-introduction-assets')
    const controller = new AbortController()
    const pending: Array<() => void> = []
    read.mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(() => resolve(encoded('{}')))
        })
    )
    const task = readIntroductionAssets(
      assets.map((asset) => ({ ...asset, scope: { requestId: 'request-1' } })),
      controller.signal
    )
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(8))
    controller.abort()
    pending.forEach((resolve) => resolve())
    await expect(task).rejects.toThrow()
    expect(read).toHaveBeenCalledTimes(8)
  })

  it('binds assets to a verified workspace snapshot and stops a stale port after unmount', async () => {
    const asset = {
      path: 'assets/chart.json',
      size: 2,
      mimeType: 'application/json',
      id: 'att_asset',
      sha256: 'e'.repeat(64)
    }
    list.mockResolvedValue([{ ...group, index: { ...group.index, introductionAssets: [asset] } }])
    read.mockImplementation(async ({ attachmentId }) =>
      encoded(attachmentId === asset.id ? '{}' : html)
    )
    const { unmount } = renderIntroduction()
    const { port } = await connectFrame()
    expect(read).toHaveBeenCalledWith({
      projectId: group.index.projectId,
      sessionId: group.index.sessionId,
      attachmentId: asset.id,
      expectedSha256: asset.sha256,
      maxBytes: 2,
      encoding: 'base64'
    })
    expect(port.postMessage.mock.calls[0][0].parts[0]).toMatchObject({
      asset: asset.path,
      as: 'text',
      text: '{}'
    })
    unmount()
    expect(port.close).toHaveBeenCalledOnce()
    act(() => port.onmessage({ data: './report.csv' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('rejects an incomplete case asset before author scripts can run', async () => {
    const { readIntroductionAssets } =
      await import('@/lib/package-attachments/package-introduction-assets')
    const asset = {
      path: 'scripts/main.js',
      size: 10,
      mimeType: 'text/javascript',
      id: 'att_script',
      sha256: 'a'.repeat(64),
      scope: { requestId: '3ffb2d10-6582-41cb-9ba2-8f13de3bd50c' }
    }
    read.mockResolvedValue({ ...encoded('x'), truncated: true })
    await expect(readIntroductionAssets([asset], new AbortController().signal)).rejects.toThrow(
      'Incomplete'
    )
    expect(read).toHaveBeenCalledExactlyOnceWith({
      requestId: asset.scope.requestId,
      attachmentId: asset.id,
      expectedSha256: asset.sha256,
      maxBytes: 10,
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
