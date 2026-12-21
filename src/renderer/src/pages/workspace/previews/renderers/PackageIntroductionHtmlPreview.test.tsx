// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, type RenderResult } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
const frameResource = {
  id: 'frame',
  url: 'about:blank',
  application: { id: 'a'.repeat(64), path: 'introduction.html' }
}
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

describe('HTML package introduction preview', () => {
  const read = vi.fn()
  const list = vi.fn()
  const acquire = vi.fn()
  const readRange = vi.fn()
  const release = vi.fn()
  const listen = vi.fn()

  beforeEach(() => {
    useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false })
    vi.resetAllMocks()
    read.mockResolvedValue(encoded(html))
    list.mockResolvedValue([group])
    acquire.mockResolvedValue(frameResource)
    release.mockResolvedValue(undefined)
    vi.stubGlobal('api', {
      sourcePreview: { onBrowserEvent: listen, onContextMenu: vi.fn() },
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

  it('uses the same interactive browser and source switch for introductions', async () => {
    acquire.mockResolvedValue({
      ...frameResource,
      application: { id: 'a'.repeat(64), path: 'introduction.html' }
    })
    renderIntroduction()
    expect(await screen.findByRole('button', { name: 'Show HTML source' })).toBeTruthy()
    expect(document.querySelector('[data-browser-navigation]')).not.toBeNull()
    expect(document.querySelector('iframe')).toBeNull()
  })

  it.each(['workspace', 'case', 'local web', 'remote web'])(
    'opens the %s introduction in a dedicated application',
    async (surface) => {
      const { unmount } = renderIntroduction(surface)
      await screen.findByRole('button', { name: 'Show HTML source' })
      expect(read).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          attachmentId: file.id,
          expectedSha256: file.sha256,
          encoding: 'base64',
          maxBytes: PACKAGE_INTRODUCTION_HTML_MAX_BYTES
        })
      )
      const browserDocument = acquire.mock.calls[0][0].browserDocument
      expect(acquire).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ...(surface === 'case'
            ? draftFrame
            : { ...workspaceAttachment, introductionFrame: true }),
          browserDocument
        })
      )
      expect(browserDocument.html).toContain(html.slice(html.indexOf('<h1>')))
      const guest = document.querySelector('webview')!
      Object.assign(guest, { getWebContentsId: () => 7 })
      const send = (guestId: number): void =>
        listen.mock.calls.at(-1)![0]({
          type: 'attachment',
          guestId,
          destination: './missing.png'
        })
      act(() => send(9))
      expect(screen.queryByRole('alert')).toBeNull()
      act(() => send(7))
      expect(screen.getByRole('alert').textContent).toContain('could not be found in this package')
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      expect(screen.queryByRole('alert')).toBeNull()
      unmount()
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
    acquire.mockResolvedValueOnce({
      id: 'image',
      size: image.size,
      mimeType: image.mimeType
    })
    readRange.mockResolvedValue({ begin: 0, end: 4, total: 4, data: new Uint8Array(4) })

    renderIntroduction()
    await screen.findByRole('button', { name: 'Show HTML source' })
    expect(acquire.mock.calls[0][0]).toEqual({
      ...workspaceAttachment,
      path,
      maxBytes: image.size,
      mimeType: image.mimeType
    })
    expect(readRange).toHaveBeenCalledExactlyOnceWith({ resourceId: 'image', begin: 0, end: 4 })
    expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'image' })
    expect(acquire).toHaveBeenCalledTimes(3)
    expect(acquire.mock.calls[1][0].browserAsset).toEqual({
      mime: image.mimeType,
      data: 'AAAAAA=='
    })
    const doc = acquire.mock.calls[2][0].browserDocument
    expect(doc.assets).toEqual([{ id: 'frame', path: 'figure-0.png' }])
    expect(doc.html.match(/src="figure-0.png"/g)).toHaveLength(33)
  })

  it('rejects invalid UTF-8 before it reaches the sandbox', async () => {
    read.mockResolvedValue({ content: '/w==', encoding: 'base64', size: 1, truncated: false })
    renderIntroduction()
    await screen.findByText("HTML couldn't be read for preview")
    expect(acquire).not.toHaveBeenCalled()
  })
})
