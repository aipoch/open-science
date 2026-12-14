// @vitest-environment jsdom
import { getByRole, queryByRole } from '@testing-library/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDesktopRuntimeRecoveryStore } from '@/stores/desktop-runtime-recovery-store'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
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
const bytes = Buffer.from(html)
const file = {
  id: 'att_intro',
  name: 'introduction.html',
  originalName: 'introduction.html',
  mimeType: 'text/html',
  categoryId: null,
  addedAt: '2026-12-01T00:00:00Z',
  sha256: 'a'.repeat(64),
  size: bytes.byteLength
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
const item: PreviewFileItem = {
  id: 'intro',
  type: 'file',
  source: 'packageAttachment',
  format: 'html',
  projectId: group.index.projectId,
  sessionId: group.index.sessionId,
  title: file.name,
  name: file.name,
  path: packageAttachmentPreviewPath(file.id, file.sha256),
  isPackageNote: true
}
const caseItem: PreviewFileItem = {
  ...item,
  source: 'caseAttachment',
  path: caseAttachmentPreviewPath('3ffb2d10-6582-41cb-9ba2-8f13de3bd50c', file.id, file.sha256)
}

describe('HTML package introduction preview', () => {
  let container: HTMLDivElement
  let root: Root
  const read = vi.fn()
  const list = vi.fn()
  const acquire = vi.fn()
  const release = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false })
    read.mockReset().mockResolvedValue({
      content: bytes.toString('base64'),
      encoding: 'base64',
      size: bytes.byteLength,
      truncated: false
    })
    list.mockReset().mockResolvedValue([group])
    acquire.mockReset().mockResolvedValue({ id: 'frame', url: 'about:blank' })
    release.mockReset().mockResolvedValue(undefined)
    window.api = {
      packageAttachments: { list, read },
      caseAttachments: { read },
      previewResources: { acquire, release }
    } as unknown as Window['api']
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
    document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['workspace', 'case', 'local web', 'remote web'])(
    'opens the %s introduction in the ordinary HTML sandbox',
    async (surface) => {
      if (surface.endsWith('web'))
        document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
      if (surface === 'local web')
        document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
      const onOpenLink = vi.fn(() => false)
      await act(async () =>
        root.render(
          <PackageIntroductionHtmlPreview
            item={surface === 'case' ? caseItem : item}
            caseIntroduction={surface === 'case' ? { revision: 2, onOpenLink } : undefined}
          />
        )
      )
      expect(read).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          attachmentId: file.id,
          expectedSha256: file.sha256,
          encoding: 'base64',
          maxBytes: PACKAGE_INTRODUCTION_HTML_MAX_BYTES
        })
      )
      expect(acquire).toHaveBeenCalledExactlyOnceWith(
        surface === 'remote web'
          ? {
              source: 'packageAttachment',
              projectId: item.projectId,
              sessionId: item.sessionId,
              path: item.path,
              introductionFrame: true
            }
          : { source: 'html-draft-frame', path: 'draft.html' }
      )
      const frame = container.querySelector('iframe')!
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
      expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
      const channel = {
        postMessage: vi.fn(),
        close: vi.fn(),
        onmessage: undefined as ((event: { data: string }) => void) | undefined
      }
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: frame.contentWindow,
            origin: 'null',
            data: { htmlDraftFrame: frame.src.split('#')[1] },
            ports: [channel as unknown as MessagePort]
          })
        )
      })
      expect(channel.postMessage).toHaveBeenCalledExactlyOnceWith({ parts: [html] })
      await act(async () => channel.onmessage?.({ data: './missing.png' }))
      expect(getByRole(container, 'alert').textContent).toContain(
        'could not be found in this package'
      )
      await act(async () => getByRole(container, 'button', { name: 'Dismiss' }).click())
      expect(queryByRole(container, 'alert')).toBeNull()
      await act(async () => root.render(null))
      expect(channel.close).toHaveBeenCalledOnce()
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
      await act(async () =>
        root.render(
          <PackageIntroductionHtmlPreview
            item={surface === 'case' ? { ...caseItem, size } : item}
            caseIntroduction={
              surface === 'case' ? { revision: 2, onOpenLink: () => false } : undefined
            }
          />
        )
      )
      expect(container.querySelector('iframe')).toBeNull()
      expect(read).not.toHaveBeenCalled()
      expect(acquire).not.toHaveBeenCalled()
      await act(async () => getByRole(container, 'button', { name: 'Download' }).click())
      expect(acquire).toHaveBeenCalledExactlyOnceWith(
        surface === 'case'
          ? { source: 'caseAttachment', path: caseItem.path, purpose: 'download' }
          : {
              source: 'packageAttachment',
              projectId: item.projectId,
              sessionId: item.sessionId,
              path: item.path,
              purpose: 'download'
            }
      )
      expect(click).toHaveBeenCalledOnce()
      expect(click.mock.contexts[0]).toMatchObject({ download: 'introduction.html' })
      expect(release).not.toHaveBeenCalled()
      await act(async () => root.render(null))
      expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'download' })
    }
  )

  it('rejects invalid UTF-8 before it reaches the sandbox', async () => {
    read.mockResolvedValue({ content: '/w==', encoding: 'base64', size: 1, truncated: false })
    await act(async () => root.render(<PackageIntroductionHtmlPreview item={item} />))
    expect(container.textContent).toContain("HTML couldn't be read for preview")
    expect(acquire).not.toHaveBeenCalled()
  })
})
