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
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../../../shared/web-caller-location'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../../../../shared/web-event-connection'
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
  postMessage: Mock<(message: unknown) => void>
  close: Mock<() => void>
  onmessage: (event: { data: unknown }) => void
}

async function connectFrame(): Promise<{ frame: HTMLIFrameElement; port: FramePort }> {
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
        data: { htmlDraftFrame: frame.src.split('#')[1] },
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
      expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ parts: [html] })
      act(() => port.onmessage({ data: './missing.png' }))
      expect(screen.getByRole('alert').textContent).toContain('could not be found in this package')
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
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

  it('loads one verified image only after the sandbox requests it', async () => {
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

    const rendered = renderIntroduction()
    const { port } = await connectFrame()
    expect(acquire.mock.calls).toEqual([[draftFrame]])
    expect(port.postMessage).toHaveBeenCalledOnce()
    const { parts } = port.postMessage.mock.calls[0][0] as { parts: unknown[] }
    const imageParts = parts.filter((part) => typeof part !== 'string') as {
      id: string
      destination: string
    }[]
    expect(imageParts).toHaveLength(33)
    expect(new Set(imageParts.map(({ id }) => id)).size).toBe(33)
    expect(imageParts[0]).toEqual({ id: 'image-0', destination: 'plot.png' })
    expect(imageParts[1]).toEqual({ id: 'image-1', destination: './plot.png' })

    act(() => port.onmessage({ data: { type: 'package-image-request', id: 'image-0' } }))
    act(() => port.onmessage({ data: { type: 'package-image-request', id: 'image-1' } }))
    await act(async () => {})
    expect(acquire.mock.calls).toEqual([
      [draftFrame],
      [{ ...workspaceAttachment, path, mimeType: image.mimeType, imagePreview: true }]
    ])
    expect(readRange).toHaveBeenCalledExactlyOnceWith({ resourceId: 'image', begin: 0, end: 4 })
    expect(
      port.postMessage.mock.calls.filter(
        ([message]) =>
          typeof message === 'object' &&
          message !== null &&
          'type' in message &&
          message.type === 'package-image-response'
      )
    ).toHaveLength(2)
    expect(port.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'package-image-response',
        id: 'image-1',
        blob: expect.any(Blob)
      })
    )
    act(() => port.onmessage({ data: { type: 'package-image-release', id: 'image-0' } }))
    act(() => port.onmessage({ data: { type: 'package-image-release', id: 'image-1' } }))
    expect(release).toHaveBeenCalledWith({ resourceId: 'image' })
    const acquireCount = acquire.mock.calls.length
    rendered.unmount()
    act(() => port.onmessage({ data: { type: 'package-image-request', id: 'image-2' } }))
    expect(acquire).toHaveBeenCalledTimes(acquireCount)
  })

  it('accepts a transformed image preview whose bytes differ from the source', async () => {
    const image = { ...file, id: 'att_plot', name: 'plot.png', mimeType: 'image/png', size: 4 }
    const path = packageAttachmentPreviewPath(image.id, image.sha256)
    read.mockResolvedValue(encoded('<img src="plot.png">'))
    list.mockResolvedValue([{ ...group, index: { ...group.index, files: [file, image] } }])
    acquire.mockResolvedValueOnce(frameResource).mockResolvedValueOnce({
      id: 'image',
      size: 6,
      mimeType: image.mimeType
    })
    readRange.mockResolvedValue({ begin: 0, end: 6, total: 6, data: new Uint8Array(6) })

    renderIntroduction()
    const { port } = await connectFrame()
    act(() => port.onmessage({ data: { type: 'package-image-request', id: 'image-0' } }))
    await act(async () => {})

    expect(acquire).toHaveBeenCalledWith({
      ...workspaceAttachment,
      path,
      mimeType: image.mimeType,
      imagePreview: true
    })
    expect(readRange).toHaveBeenCalledExactlyOnceWith({ resourceId: 'image', begin: 0, end: 6 })
    expect(port.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'package-image-response',
        id: 'image-0',
        blob: expect.objectContaining({ size: 6 })
      })
    )
  })

  it('rejects invalid UTF-8 before it reaches the sandbox', async () => {
    read.mockResolvedValue({ content: '/w==', encoding: 'base64', size: 1, truncated: false })
    renderIntroduction()
    await screen.findByText("HTML couldn't be read for preview")
    expect(acquire).not.toHaveBeenCalled()
  })
})
