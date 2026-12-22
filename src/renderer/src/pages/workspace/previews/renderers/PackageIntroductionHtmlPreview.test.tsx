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
  onmessage: (event: { data: FrameImageMessage | string }) => void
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
    const { port } = await connectFrame()
    expect(acquire.mock.calls).toEqual([[draftFrame]])
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({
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
    const { port } = await connectFrame()
    // A message without a generation cannot own a lease.
    await act(async () => {
      // @ts-expect-error Exercise an invalid wire message.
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

  it('rejects invalid UTF-8 before it reaches the sandbox', async () => {
    read.mockResolvedValue({ content: '/w==', encoding: 'base64', size: 1, truncated: false })
    renderIntroduction()
    await screen.findByText("HTML couldn't be read for preview")
    expect(acquire).not.toHaveBeenCalled()
  })
})
