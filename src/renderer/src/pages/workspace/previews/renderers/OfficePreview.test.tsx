// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { i18next } from '@/i18n'
import type { PreviewFileItem } from '@/stores/preview-workbench-store'
import { caseAttachmentPreviewPath } from '../../../../../../shared/case-attachments'
import {
  OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL,
  OFFICE_PREVIEW_FRAME_MESSAGE_VERSION
} from '../../../../../../shared/office-preview'
import { PreviewRuntimeBoundary } from '../preview-runtime'
import type { PreviewDownloadVersionContext } from '../preview-runtime-context'
import { OfficePreviewContent, OfficePreviewRenderer } from './OfficePreview'

const previewActionSpies = vi.hoisted(() => {
  const openContextMenu = vi.fn()
  return {
    openContextMenu,
    currentOpenContextMenu: openContextMenu,
    registerFrame: vi.fn()
  }
})

vi.mock('../../preview-actions/preview-action-hooks', () => ({
  usePreviewActions: () => ({ openContextMenu: previewActionSpies.currentOpenContextMenu }),
  useRegisterPreviewContextMenuFrame: previewActionSpies.registerFrame
}))

const OFFICE_PREVIEW_RUNTIME_ORIGIN = 'open-science-office-preview://runtime'

const flushMicrotasks = async (): Promise<void> => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

const createItem = (overrides: Partial<PreviewFileItem> = {}): PreviewFileItem => ({
  id: 'office-1',
  sessionId: 'session-1',
  title: 'report.docx',
  type: 'file',
  source: 'artifact',
  projectId: 'project-1',
  managedFileId: 'artifact-1',
  path: '/artifacts/report.docx',
  name: 'report.docx',
  format: 'word',
  ...overrides
})

const startedResult = (
  sessionId = 'office-session-1'
): {
  kind: 'started'
  sessionId: string
  runtimeUrl: string
  size: number
  limit: number
} => ({
  kind: 'started' as const,
  sessionId,
  runtimeUrl: `open-science-office-preview://runtime/office-preview.html?sessionId=${sessionId}`,
  size: 1024,
  limit: 40 * 1024 * 1024
})

describe('OfficePreviewRenderer', () => {
  let container: HTMLDivElement
  let root: Root
  let stateListener:
    | ((state: { sessionId: string; requestId?: string; phase: string; error?: string }) => void)
    | undefined
  const open = vi.fn()
  const attachFrame = vi.fn()
  const reportState = vi.fn()
  const close = vi.fn()
  const removeStateListener = vi.fn()

  const emitState = (state: { sessionId: string; phase: string; error?: string }): void => {
    const requestId = (open.mock.calls.at(-1)?.[0] as { requestId?: string } | undefined)?.requestId
    stateListener?.({ ...state, requestId })
  }

  const renderPreview = async (
    item = createItem(),
    withRuntimeBoundary = false,
    downloadVersionContext?: PreviewDownloadVersionContext
  ): Promise<void> => {
    await act(async () => {
      root.render(
        withRuntimeBoundary ? (
          <PreviewRuntimeBoundary item={item} downloadVersionContext={downloadVersionContext}>
            <OfficePreviewRenderer item={item} />
          </PreviewRuntimeBoundary>
        ) : (
          <OfficePreviewRenderer item={item} />
        )
      )
      await flushMicrotasks()
    })
  }

  it('opens a literature DOCX without requiring a workspace project identity', async () => {
    await renderPreview(
      createItem({
        source: 'literature',
        projectId: undefined,
        managedFileId: undefined,
        path: 'literature-attachment-version:version'
      })
    )
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'literature',
        path: 'literature-attachment-version:version',
        extension: 'docx'
      })
    )
    expect(container.querySelector('iframe')).not.toBeNull()
    expect(container.textContent).not.toContain("This file type isn't supported")
  })

  it('opens a case attachment Office file by its preview lease without a project or session', async () => {
    const path = caseAttachmentPreviewPath(crypto.randomUUID(), 'att_report', 'a'.repeat(64))
    await renderPreview(
      createItem({
        source: 'caseAttachment',
        sessionId: '',
        projectId: undefined,
        managedFileId: undefined,
        path
      })
    )
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'caseAttachment', path, extension: 'docx' })
    )
    expect(open.mock.calls[0][0]).not.toHaveProperty('projectId')
    expect(open.mock.calls[0][0]).not.toHaveProperty('sessionId')
    expect(container.querySelector('iframe')).not.toBeNull()
    await act(async () => root.render(null))
    expect(close).toHaveBeenCalledWith('office-session-1')
  })

  beforeEach(() => {
    previewActionSpies.currentOpenContextMenu = previewActionSpies.openContextMenu
    previewActionSpies.openContextMenu.mockClear()
    previewActionSpies.registerFrame.mockClear()
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
    vi.resetAllMocks()
    stateListener = undefined
    open.mockResolvedValue(startedResult())
    attachFrame.mockResolvedValue({
      kind: 'attached',
      start: {
        sessionId: 'office-session-1',
        resource: {
          id: 'resource-1',
          url: 'open-science-preview://resource-1/report.docx',
          size: 1024,
          mimeType: 'application/octet-stream',
          version: 1
        },
        extension: 'docx',
        name: 'report.docx',
        attempt: 0
      }
    })
    close.mockResolvedValue(undefined)
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        saveManagedFile: vi.fn().mockResolvedValue({ saved: false }),
        officePreview: {
          open,
          attachFrame,
          reportState,
          close,
          onState: vi.fn((listener) => {
            stateListener = listener
            return removeStateListener
          })
        }
      }
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    document.querySelectorAll('[data-test-overlay]').forEach((element) => element.remove())
  })

  it('falls back to download when the Web renderer has no native Office preview API', async () => {
    Object.defineProperty(window, 'api', { configurable: true, value: {} })

    await renderPreview()

    expect(container.textContent).toContain('Preview unavailable')
    expect(container.textContent).toContain('Office preview is only available in the desktop app')
    expect(open).not.toHaveBeenCalled()
  })

  it('shows the authoritative file-check stage while opening', async () => {
    open.mockReturnValue(new Promise(() => undefined))

    await renderPreview()

    expect(container.textContent).toContain('Checking the Office file')
  })

  it('opens the exact managed version selected by the preview item', async () => {
    await renderPreview(
      createItem({
        projectId: 'project-1',
        managedFileId: 'artifact-1',
        selectedVersionId: 'artifact-v4',
        path: 'artifact-version:stale-projection'
      })
    )

    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'artifact',
        projectId: 'project-1',
        fileId: 'artifact-1',
        versionId: 'artifact-v4'
      })
    )
  })

  it('embeds the Office runtime as a sandboxed cross-site iframe', async () => {
    await renderPreview()

    const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')
    expect(frame?.src).toBe(startedResult().runtimeUrl)
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin')
    expect(frame?.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(previewActionSpies.registerFrame).toHaveBeenLastCalledWith(
      expect.objectContaining({
        frameUrl: startedResult().runtimeUrl,
        enabled: true,
        frameRef: expect.objectContaining({ current: frame })
      })
    )
  })

  it('maps runtime context-menu coordinates through the iframe bounds', async () => {
    await renderPreview()
    const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')!
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
      x: 100,
      y: 50,
      left: 100,
      top: 50,
      right: 600,
      bottom: 450,
      width: 500,
      height: 400,
      toJSON: () => undefined
    })
    await act(async () => {
      frame.dispatchEvent(new Event('load'))
      await flushMicrotasks()
    })

    window.dispatchEvent(
      new MessageEvent('message', {
        source: frame.contentWindow,
        origin: OFFICE_PREVIEW_RUNTIME_ORIGIN,
        data: {
          channel: OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL,
          version: OFFICE_PREVIEW_FRAME_MESSAGE_VERSION,
          type: 'context-menu',
          contextMenu: { sessionId: 'office-session-1', x: 17, y: 29 }
        }
      })
    )

    expect(previewActionSpies.openContextMenu).toHaveBeenCalledWith({ x: 117, y: 79 }, frame)
  })

  it('opens a staged edit revision, restores its slide and relays slide geometry', async () => {
    const onSlideView = vi.fn()
    await act(async () => {
      root.render(
        <OfficePreviewContent
          item={createItem({ name: 'deck.pptx' })}
          source="local"
          staged={{ key: 'edit-1:2', slideIndex: 3, onSlideView }}
        />
      )
      await flushMicrotasks()
    })
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'staged-edit', path: 'edit-1:2' })
    )
    const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')!
    const postMessage = vi.spyOn(frame.contentWindow!, 'postMessage')
    await act(async () => {
      frame.dispatchEvent(new Event('load'))
      await flushMicrotasks()
    })
    await act(async () => {
      emitState({ sessionId: 'office-session-1', phase: 'ready' })
      await flushMicrotasks()
    })
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'goto-slide',
        sessionId: 'office-session-1',
        slideIndex: 3
      }),
      OFFICE_PREVIEW_RUNTIME_ORIGIN
    )

    const send = (sessionId: string): void => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: OFFICE_PREVIEW_RUNTIME_ORIGIN,
          data: {
            channel: OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL,
            version: OFFICE_PREVIEW_FRAME_MESSAGE_VERSION,
            type: 'slide-view',
            slideView: { sessionId, slideIndex: 3, x: 1, y: 2, width: 30, height: 40 }
          }
        })
      )
    }
    send('another-session')
    expect(onSlideView).not.toHaveBeenCalled()
    send('office-session-1')
    expect(onSlideView).toHaveBeenCalledWith(
      expect.objectContaining({ slideIndex: 3, width: 30, height: 40 })
    )
    await act(async () => {
      emitState({
        sessionId: 'office-session-1',
        phase: 'error',
        error: 'PREVIEW_PROCESS_NOT_ISOLATED'
      })
    })
    expect(container.textContent).toContain('The secure Office preview could not start.')
    expect(container.textContent).not.toContain('Download')
  })

  it('keeps the attached runtime when the preview menu callback changes', async () => {
    await renderPreview()
    const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')!
    await act(async () => {
      frame.dispatchEvent(new Event('load'))
      await flushMicrotasks()
    })
    expect(attachFrame).toHaveBeenCalledOnce()

    const latestOpenContextMenu = vi.fn()
    previewActionSpies.currentOpenContextMenu = latestOpenContextMenu
    await renderPreview()

    window.dispatchEvent(
      new MessageEvent('message', {
        source: frame.contentWindow,
        origin: OFFICE_PREVIEW_RUNTIME_ORIGIN,
        data: {
          channel: OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL,
          version: OFFICE_PREVIEW_FRAME_MESSAGE_VERSION,
          type: 'context-menu',
          contextMenu: { sessionId: 'office-session-1', x: 17, y: 29 }
        }
      })
    )

    expect(attachFrame).toHaveBeenCalledOnce()
    expect(latestOpenContextMenu).toHaveBeenCalledWith({ x: 17, y: 29 }, frame)
  })

  it('passes the current host language when starting the isolated iframe', async () => {
    await act(async () => {
      await i18next.changeLanguage('zh-Hans')
    })
    try {
      await renderPreview()
      const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')!
      const postMessage = vi.spyOn(frame.contentWindow!, 'postMessage')
      await act(async () => {
        frame.dispatchEvent(new Event('load'))
        await flushMicrotasks()
      })
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'start',
          start: expect.objectContaining({ locale: 'zh-Hans' })
        }),
        OFFICE_PREVIEW_RUNTIME_ORIGIN
      )
    } finally {
      await act(async () => {
        await i18next.changeLanguage('en')
      })
    }
  })

  it('updates the isolated preview when the host language changes after attachment', async () => {
    await renderPreview()
    const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')!
    const postMessage = vi.spyOn(frame.contentWindow!, 'postMessage')
    await act(async () => {
      frame.dispatchEvent(new Event('load'))
      await flushMicrotasks()
    })
    await act(async () => {
      emitState({ sessionId: 'office-session-1', phase: 'ready' })
      await flushMicrotasks()
    })
    expect(attachFrame).toHaveBeenCalledOnce()
    postMessage.mockClear()
    try {
      await act(async () => {
        await i18next.changeLanguage('zh-Hans')
        await flushMicrotasks()
      })
      // The installed hook returns a new i18n wrapper when its language changes.
      expect(open).toHaveBeenCalledOnce()
      expect(attachFrame).toHaveBeenCalledTimes(2)
      expect(container.querySelector('[data-office-preview-frame]')).toBe(frame)
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'start',
          start: expect.objectContaining({ locale: 'zh-Hans' })
        }),
        OFFICE_PREVIEW_RUNTIME_ORIGIN
      )
    } finally {
      await act(async () => {
        await i18next.changeLanguage('en')
      })
    }
  })

  it('attaches on iframe load before relaying start and runtime state', async () => {
    await renderPreview()
    const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')
    expect(frame?.contentWindow).toBeTruthy()
    const postMessage = vi.spyOn(frame!.contentWindow!, 'postMessage')

    await act(async () => {
      frame!.dispatchEvent(new Event('load'))
      await flushMicrotasks()
    })

    expect(attachFrame).toHaveBeenCalledWith('office-session-1')
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'start',
        start: expect.objectContaining({ sessionId: 'office-session-1' })
      }),
      OFFICE_PREVIEW_RUNTIME_ORIGIN
    )

    window.dispatchEvent(
      new MessageEvent('message', {
        source: frame!.contentWindow,
        origin: OFFICE_PREVIEW_RUNTIME_ORIGIN,
        data: {
          channel: OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL,
          version: OFFICE_PREVIEW_FRAME_MESSAGE_VERSION,
          type: 'state',
          state: { sessionId: 'office-session-1', phase: 'ready' }
        }
      })
    )
    expect(reportState).toHaveBeenCalledWith('office-session-1', {
      sessionId: 'office-session-1',
      phase: 'ready'
    })
  })

  it('ignores state messages from other windows and sessions', async () => {
    await renderPreview()
    const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')
    await act(async () => {
      frame!.dispatchEvent(new Event('load'))
      await flushMicrotasks()
    })

    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          channel: OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL,
          version: OFFICE_PREVIEW_FRAME_MESSAGE_VERSION,
          type: 'state',
          state: { sessionId: 'office-session-1', phase: 'ready' }
        }
      })
    )
    window.dispatchEvent(
      new MessageEvent('message', {
        source: frame!.contentWindow,
        data: {
          channel: OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL,
          version: OFFICE_PREVIEW_FRAME_MESSAGE_VERSION,
          type: 'state',
          state: { sessionId: 'another-session', phase: 'ready' }
        }
      })
    )

    expect(reportState).not.toHaveBeenCalled()
  })

  it('ignores runtime state from an unexpected origin', async () => {
    await renderPreview()
    const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')
    await act(async () => {
      frame!.dispatchEvent(new Event('load'))
      await flushMicrotasks()
    })

    window.dispatchEvent(
      new MessageEvent('message', {
        source: frame!.contentWindow,
        origin: 'https://malicious.example',
        data: {
          channel: OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL,
          version: OFFICE_PREVIEW_FRAME_MESSAGE_VERSION,
          type: 'state',
          state: { sessionId: 'office-session-1', phase: 'ready' }
        }
      })
    )

    expect(reportState).not.toHaveBeenCalled()
  })

  it('reattaches and resends start when the same iframe reloads', async () => {
    await renderPreview()
    const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')
    const postMessage = vi.spyOn(frame!.contentWindow!, 'postMessage')

    await act(async () => {
      frame!.dispatchEvent(new Event('load'))
      await flushMicrotasks()
    })
    await act(async () => {
      frame!.dispatchEvent(new Event('load'))
      await flushMicrotasks()
    })

    expect(attachFrame).toHaveBeenCalledTimes(2)
    expect(postMessage).toHaveBeenCalledTimes(2)
    expect(postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'start',
        start: expect.objectContaining({ sessionId: 'office-session-1' })
      }),
      OFFICE_PREVIEW_RUNTIME_ORIGIN
    )
  })

  it('closes the main-process session immediately when frame attachment rejects', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    attachFrame.mockRejectedValueOnce(new Error('IPC failed'))
    await renderPreview()
    const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')

    await act(async () => {
      frame!.dispatchEvent(new Event('load'))
      await flushMicrotasks()
    })

    expect(close).toHaveBeenCalledWith('office-session-1')
    expect(container.textContent).toContain("This Office file couldn't be rendered for preview")
    errorSpy.mockRestore()
  })

  it('keeps the same iframe mounted through resize and modal lifecycle changes', async () => {
    await renderPreview()
    const frame = container.querySelector<HTMLIFrameElement>('[data-office-preview-frame]')
    const originalUrl = frame?.src

    window.dispatchEvent(new Event('resize'))
    const dialog = document.createElement('div')
    dialog.dataset.testOverlay = 'true'
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    await renderPreview()
    dialog.remove()
    window.dispatchEvent(new Event('resize'))

    expect(container.querySelector('[data-office-preview-frame]')).toBe(frame)
    expect(frame?.src).toBe(originalUrl)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it.each([
    [createItem(), 'docx'],
    [createItem({ format: 'presentation', name: 'slides.pptx' }), 'pptx'],
    [createItem({ format: 'spreadsheet', name: 'book.xlsx' }), 'xlsx'],
    [createItem({ format: 'spreadsheet', name: 'legacy.xls' }), 'xls'],
    [createItem({ format: 'spreadsheet', name: 'extensionless' }), 'spreadsheet']
  ])('routes each supported Office format to the isolated runtime', async (item, extension) => {
    await renderPreview(item)

    expect(open).toHaveBeenCalledWith(expect.objectContaining({ extension }))
  })

  it('uses runtime phases in one top-level loading state', async () => {
    await renderPreview(createItem({ format: 'spreadsheet', name: 'results.xlsx' }), true)

    await act(async () => {
      emitState({
        sessionId: 'office-session-1',
        phase: 'parsing'
      })
    })
    expect(container.textContent).toContain('Parsing the Excel workbook')
    expect(container.querySelectorAll('[data-preview-status="loading"]')).toHaveLength(1)

    await act(async () => i18next.changeLanguage('zh-Hans'))
    expect(container.textContent).toContain('正在解析 Excel 工作簿')
    expect(container.textContent).not.toContain('Parsing the Excel workbook')
    await act(async () => i18next.changeLanguage('en'))

    await act(async () => {
      emitState({ sessionId: 'office-session-1', phase: 'ready' })
    })
    expect(container.querySelector('[data-preview-status="loading"]')).toBeNull()
    expect(container.querySelector('[data-office-preview-state="ready"]')).not.toBeNull()
  })

  it('shows a download-only fallback when the authoritative size exceeds 40 MiB', async () => {
    open.mockResolvedValue({
      kind: 'unavailable',
      reason: 'FILE_TOO_LARGE',
      size: 40 * 1024 * 1024 + 1,
      limit: 40 * 1024 * 1024
    })

    await renderPreview(createItem(), true)

    expect(container.textContent).toContain('File too large to preview')
    expect(container.textContent).toContain('This file is larger than 40 MB.')
    expect(container.textContent).toContain('Download')
    expect(container.textContent).not.toContain('Retry')
  })

  it('downloads the same exact managed version when Office preview is unavailable', async () => {
    open.mockResolvedValue({
      kind: 'unavailable',
      reason: 'FILE_TOO_LARGE',
      size: 40 * 1024 * 1024 + 1,
      limit: 40 * 1024 * 1024
    })
    const item = createItem({
      source: 'upload',
      projectId: 'project-1',
      managedFileId: 'upload-1',
      selectedVersionId: 'upload-v2',
      versionNumber: 2,
      path: 'upload-version:stale-projection'
    })

    await renderPreview(item, true, {
      versionId: 'upload-v2',
      versionNumber: 2,
      latestVersionId: 'upload-v4',
      latestVersionNumber: 4
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="Download options for report.docx"]')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await flushMicrotasks()
    })
    expect(window.api.saveManagedFile).not.toHaveBeenCalled()

    const selectedVersion = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')
    ].find((menuItem) => menuItem.textContent === 'Download version v2')
    expect(selectedVersion).toBeDefined()
    await act(async () => {
      selectedVersion?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushMicrotasks()
    })

    expect(window.api.saveManagedFile).toHaveBeenCalledWith({
      source: 'upload',
      projectId: 'project-1',
      fileId: 'upload-1',
      versionId: 'upload-v2',
      suggestedName: 'report.docx'
    })
  })

  it.each([
    ['ENCRYPTED_PACKAGE', 'This file contains encrypted content.'],
    ['EXTERNAL_RESOURCES', 'This file uses external content that the preview cannot load.'],
    ['INVALID_PACKAGE', 'This Office file is damaged or unsupported.'],
    ['RESOURCE_LIMIT_EXCEEDED', 'This Office file exceeds the safe preview limits.']
  ])('shows a download-only fallback for %s', async (error, message) => {
    await renderPreview(createItem(), true)

    await act(async () => {
      emitState({ sessionId: 'office-session-1', phase: 'error', error })
    })

    expect(container.textContent).toContain(message)
    expect(container.textContent).toContain('Download')
    expect(container.textContent).not.toContain('Retry')
  })

  it('closes the isolated session and state subscription on unmount', async () => {
    await renderPreview()

    await act(async () => root.unmount())

    expect(close).toHaveBeenCalledWith('office-session-1')
    expect(removeStateListener).toHaveBeenCalledOnce()
    root = createRoot(container)
  })

  it('settles a rejected close acknowledgement when the renderer unmounts during shutdown', async () => {
    await renderPreview()
    close.mockRejectedValueOnce(new Error("No handler registered for 'office-preview:close'"))
    await act(async () => {
      root.unmount()
      await flushMicrotasks()
    })
    expect(close).toHaveBeenCalledWith('office-session-1')
    expect(removeStateListener).toHaveBeenCalledOnce()
    root = createRoot(container)
  })

  it('releases a late open after unmount even when the close acknowledgement rejects', async () => {
    let resolveOpen!: (value: ReturnType<typeof startedResult>) => void
    open.mockReturnValueOnce(new Promise((resolve) => (resolveOpen = resolve)))
    await renderPreview()
    await act(async () => root.unmount())
    close.mockRejectedValueOnce(new Error('Desktop connection closed'))
    await act(async () => {
      resolveOpen(startedResult())
      await flushMicrotasks()
    })
    expect(close).toHaveBeenCalledWith('office-session-1')
    expect(removeStateListener).toHaveBeenCalledOnce()
    root = createRoot(container)
  })

  it('applies a state that arrives before the open response', async () => {
    let resolveOpen: ((value: ReturnType<typeof startedResult>) => void) | undefined
    open.mockReturnValue(new Promise((resolve) => (resolveOpen = resolve)))
    await renderPreview()

    await act(async () => {
      emitState({ sessionId: 'office-session-1', phase: 'ready' })
      resolveOpen?.(startedResult())
      await flushMicrotasks()
    })

    expect(container.querySelector('[data-office-preview-state="ready"]')).not.toBeNull()
  })

  it('ignores a stale state from a previous open generation', async () => {
    await renderPreview()
    const previousRequestId = (open.mock.calls[0][0] as { requestId: string }).requestId
    let rejectCurrentOpen: ((error: Error) => void) | undefined
    open.mockReturnValueOnce(new Promise((_resolve, reject) => (rejectCurrentOpen = reject)))

    await renderPreview(
      createItem({ id: 'office-2', name: 'next.docx', path: '/artifacts/next.docx' })
    )
    await act(async () => {
      stateListener?.({
        sessionId: 'previous-session',
        requestId: previousRequestId,
        phase: 'error',
        error: 'RESOURCE_LIMIT_EXCEEDED'
      })
      rejectCurrentOpen?.(new Error('current startup failed'))
      await flushMicrotasks()
    })

    expect(container.textContent).toContain(
      'The Office file could not be read. Try opening it again.'
    )
    expect(container.textContent).not.toContain('exceeds the safe preview limits')
  })

  it('leases the runtime to only the top preview host', async () => {
    const first = createItem({ id: 'first', name: 'first.docx', path: '/artifacts/first.docx' })
    const second = createItem({ id: 'second', name: 'second.docx', path: '/artifacts/second.docx' })

    await act(async () => {
      root.render(
        <>
          <OfficePreviewRenderer key="first" item={first} />
          <OfficePreviewRenderer key="second" item={second} />
        </>
      )
      await flushMicrotasks()
    })
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'second.docx' }))

    await act(async () => {
      root.render(<OfficePreviewRenderer key="first" item={first} />)
      await flushMicrotasks()
    })
    expect(open).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'first.docx' }))
  })
})
