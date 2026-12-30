// @vitest-environment jsdom
import { noteView } from '@/components/source-editor/test-helpers'
import { ActionMenuProvider } from '@/components/action-menu'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getByRole, queryByRole } from '@testing-library/dom'

import { usePreviewWorkbenchStore, type PreviewFileItem } from '@/stores/preview-workbench-store'
import type { PreviewFileRendererProps } from './preview-types'
import { createCachedImageFetchResponse } from './cached-preview-image.test-support'
import { createManagedPreviewTestTransport } from './managed-preview-test-support'
import { PreviewFileContent } from './PreviewFileContent'
import { useCachedPreviewImage } from './useCachedPreviewImage'
import { PREVIEW_TEXT_MAX_BYTES } from './usePreviewFileContent'
import { IMAGE_PREVIEW_BUSY_MESSAGE } from '../../../../../shared/preview-resources'
import {
  formatPackageNoteLink,
  packageNoteFileDestination,
  packageNoteResourceDestination,
  type PackageAttachmentApi
} from '../../../../../shared/package-attachment'
import { PdfAnnotationsProvider } from '../pdf-annotations/PdfAnnotationsProvider'
import type { PreviewDownloadVersionContext } from './preview-runtime-context'

const highlightSpy = vi.hoisted(() => vi.fn())
const registerPreviewFrameSpy = vi.hoisted(() => vi.fn())

vi.mock('../preview-actions/preview-action-hooks', () => ({
  useRegisterPreviewContextMenuFrame: registerPreviewFrameSpy
}))

const addModel = vi.fn()
const setStyle = vi.fn()
const addSurface = vi.fn()
const removeAllSurfaces = vi.fn()
const zoomTo = vi.fn()
const renderViewer = vi.fn()
const resizeViewer = vi.fn()
const clearViewer = vi.fn()
const createViewer = vi.fn(() => ({
  addModel,
  setStyle,
  addSurface,
  removeAllSurfaces,
  zoomTo,
  render: renderViewer,
  resize: resizeViewer,
  clear: clearViewer
}))

vi.mock('3dmol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('3dmol')>()
  addModel.mockImplementation((content: string, _format: string, options: object) => ({
    selectedAtoms: () => actual.Parsers.pdb(content, options)[0] ?? []
  }))
  return { createViewer, SurfaceType: { VDW: 'VDW' } }
})

vi.mock('@/components/streamdown/code-highlighter-runtime', () => ({
  code: {
    supportsLanguage: (language: string) =>
      ['bash', 'css', 'javascript', 'jsx', 'python', 'r', 'typescript', 'tsx'].includes(language),
    getThemes: () => ['github-light', 'github-dark'],
    highlight: (
      options: { code: string; language: string },
      callback?: (result: { tokens: Array<Array<Record<string, unknown>>> }) => void
    ) => {
      highlightSpy(options)
      if (options.code === 'print("fresh")') {
        const staleResult = {
          tokens: [[{ content: 'print("stale")', color: '#24292f' }]]
        }
        callback?.(staleResult)
        return null
      }
      const firstToken = options.language === 'r' ? 'library' : 'import'
      const result = {
        tokens: [
          [
            {
              content: firstToken,
              htmlStyle: { color: '#0969da', '--shiki-dark': '#79c0ff' }
            },
            { content: options.code.slice(firstToken.length), color: '#24292f' }
          ]
        ]
      }
      callback?.(result)
      return null
    }
  }
}))

let previewElementWidth = 640
let previewElementHeight = 480
let resizeObserverCallbacks: ResizeObserverCallback[] = []
let restorePdbLayoutMocks: (() => void) | undefined

const createFileItem = (overrides: Partial<PreviewFileItem>): PreviewFileItem => ({
  id: 'file-1',
  projectId: 'project-1',
  sessionId: 'session-1',
  title: 'data.json',
  type: 'file',
  source: 'artifact',
  path: '/workspace/data.json',
  name: 'data.json',
  format: 'json',
  managedFileId: 'file-1',
  ...overrides
})

const installPdbLayoutMocks = (): (() => void) => {
  const originalResizeObserver = globalThis.ResizeObserver
  const originalClientWidthDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'clientWidth'
  )
  const originalClientHeightDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'clientHeight'
  )

  previewElementWidth = 640
  previewElementHeight = 480
  resizeObserverCallbacks = []
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => previewElementWidth
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => previewElementHeight
  })
  globalThis.ResizeObserver = class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()

    constructor(callback: ResizeObserverCallback) {
      resizeObserverCallbacks.push(callback)
    }
  } as unknown as typeof ResizeObserver

  return () => {
    if (originalResizeObserver) {
      globalThis.ResizeObserver = originalResizeObserver
    } else {
      delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver
    }
    if (originalClientWidthDescriptor) {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidthDescriptor)
    } else {
      delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
    }
    if (originalClientHeightDescriptor) {
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeightDescriptor)
    } else {
      delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
    }
  }
}

async function chooseVideoResolution(button: HTMLButtonElement, label = '720p'): Promise<void> {
  await act(async () =>
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  )
  const option = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
    item.textContent?.startsWith(label)
  )
  expect(option).toBeDefined()
  await act(async () => option!.click())
}

describe('PreviewFileContent', () => {
  let container: HTMLDivElement
  let root: Root
  type Listener = Parameters<NonNullable<Window['api']['sourcePreview']>['onBrowserEvent']>[0]
  const listeners = new Set<Listener>()
  async function filmReady(element: HTMLElement, duration?: number): Promise<void> {
    const guest = element.querySelector('webview')!
    const guestId = element === container ? 7 : 8
    Object.assign(guest, { getWebContentsId: () => guestId })
    await act(async () => {
      for (const notify of listeners) notify({ type: 'film-ready', guestId, duration })
    })
  }

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    restorePdbLayoutMocks = undefined
    listeners.clear()
    window.api = {
      sourcePreview: {
        onContextMenu: vi.fn(),
        onBrowserEvent: (notify: Listener) => {
          listeners.add(notify)
          return () => listeners.delete(notify)
        }
      },
      artifacts: {
        openFile: vi.fn().mockResolvedValue(undefined),
        readPreview: vi.fn().mockResolvedValue({
          content: '',
          encoding: 'utf8',
          size: 0,
          truncated: false
        }),
        finalizeRunArtifacts: vi.fn()
      },
      uploads: {
        deleteUpload: vi.fn(),
        finalizeSession: vi.fn(),
        readPreview: vi.fn().mockResolvedValue({
          content: '',
          encoding: 'utf8',
          size: 0,
          truncated: false
        })
      }
    } as unknown as Window['api']
    const transport = createManagedPreviewTestTransport({
      read: (source, request) =>
        source === 'upload'
          ? window.api.uploads.readPreview(request)
          : window.api.artifacts.readPreview(request)
    })
    window.api.previewResources = {
      researchVideoExportProgress: vi.fn(async () => null),
      exportResearchVideo: vi.fn(async () => ({ canceled: false })),
      cancelResearchVideoExport: vi.fn(async () => {}),
      acquire: vi.fn(async (request: Parameters<typeof transport.acquire>[0]) => {
        const resource = await transport.acquire(request)
        return { ...resource, application: { id: 'a'.repeat(64), path: 'report.html' } }
      }),
      readRange: vi.fn(),
      release: vi.fn(transport.release)
    }
    vi.stubGlobal('fetch', vi.fn(transport.fetch))
    vi.clearAllMocks()
    highlightSpy.mockClear()
    registerPreviewFrameSpy.mockClear()
  })

  it('releases a failed video capability and plays from a fresh URL after retry', async () => {
    await renderFile(
      createFileItem({ name: 'experiment.mp4', path: '/workspace/experiment.mp4', format: 'video' })
    )
    const video = container.querySelector('video')!
    expect(video?.controls).toBe(false)
    expect(container.querySelector('[data-testid="video-preview-controls"]')).not.toBeNull()
    expect(video.getAttribute('src')).toBe('open-science-preview://resource-1/file-1')
    expect(window.api.previewResources.acquire).toHaveBeenCalledWith({
      source: 'artifact',
      projectId: 'project-1',
      fileId: 'file-1',
      mimeType: 'video/mp4'
    })
    expect(container.querySelector('[aria-label="Playback speed"]')).not.toBeNull()

    await act(async () => video.dispatchEvent(new Event('error')))
    expect(window.api.previewResources.release).toHaveBeenCalledWith({ resourceId: 'resource-1' })
    expect(container.textContent).toContain('This video could not be played.')
    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(1)

    await act(async () => getByRole(container, 'button', { name: /^Retry$/ }).click())

    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(2)
    expect(container.querySelector('video')?.getAttribute('src')).toBe(
      'open-science-preview://resource-2/file-1'
    )
    expect(container.textContent).not.toContain('This video could not be played.')
  })

  it('downloads the selected historical version from the unsupported-preview fallback menu', async () => {
    const saveManagedFile = vi.fn().mockResolvedValue({ saved: false })
    window.api.saveManagedFile = saveManagedFile
    const unsupportedItem: PreviewFileItem = {
      id: 'upload:upload-1',
      projectId: 'project-1',
      sessionId: 'session-1',
      title: 'archive.bin',
      type: 'file',
      source: 'upload',
      path: 'upload-version:stale-projection',
      name: 'archive.bin',
      format: 'unknown',
      managedFileId: 'upload-1',
      selectedVersionId: 'upload-v5',
      versionNumber: 5
    }

    await renderFile(unsupportedItem, {
      downloadVersionContext: {
        versionId: 'upload-v5',
        versionNumber: 5,
        latestVersionId: 'upload-v7',
        latestVersionNumber: 7
      }
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="Download options for archive.bin"]')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await Promise.resolve()
    })
    expect(saveManagedFile).not.toHaveBeenCalled()

    const selectedVersion = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')
    ].find((item) => item.textContent === 'Download version v5')
    expect(selectedVersion).toBeDefined()
    await act(async () => {
      selectedVersion?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })

    expect(saveManagedFile).toHaveBeenCalledWith({
      source: 'upload',
      projectId: 'project-1',
      fileId: 'upload-1',
      versionId: 'upload-v5',
      suggestedName: 'archive.bin'
    })
  })

  it('does not download a managed fallback while version context is pending', async () => {
    const saveManagedFile = vi.fn().mockResolvedValue({ saved: false })
    window.api.saveManagedFile = saveManagedFile

    await renderFile(
      createFileItem({
        source: 'upload',
        projectId: 'project-1',
        managedFileId: 'upload-1',
        selectedVersionId: 'upload-v5',
        path: 'upload-version:stale-projection',
        name: 'archive.bin',
        title: 'archive.bin',
        format: 'unknown'
      })
    )

    const trigger = container.querySelector<HTMLButtonElement>('button')
    expect(trigger?.disabled).toBe(true)
    await act(async () => {
      trigger?.click()
      await Promise.resolve()
    })

    expect(saveManagedFile).not.toHaveBeenCalled()
    expect(document.body.querySelector('[role="menuitem"]')).toBeNull()
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restorePdbLayoutMocks?.()
    restorePdbLayoutMocks = undefined
    vi.unstubAllGlobals()
  })

  const renderFile = async (
    item: PreviewFileItem,
    options: Omit<PreviewFileRendererProps, 'item'> & {
      downloadVersionContext?: PreviewDownloadVersionContext
      onRetry?: () => Promise<void>
    } = {}
  ): Promise<void> => {
    root = createRoot(container)
    await act(async () => {
      root.render(<PreviewFileContent item={item} {...options} />)
    })
    // React.lazy starts imports during the first render; drain them inside act before assertions.
    await act(async () => {
      await vi.dynamicImportSettled()
    })
  }

  it('opens relative links from a legacy package note tab using its pinned Session index', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const note = {
      id: 'att_note',
      name: 'introduction.md',
      originalName: 'introduction.md',
      sha256: 'a'.repeat(64),
      mimeType: 'text/markdown',
      categoryId: null,
      addedAt: '2026-12-02T08:09:00Z',
      size: 120
    }
    const data = { ...note, id: 'att_data', name: 'Data [A] (1)#%.csv', originalName: 'Data.csv' }
    const otherFile = { ...data, id: 'att_other', sha256: 'b'.repeat(64) }
    const resource = { kind: 'connector' as const, id: 'catalog/tools#x', name: 'Tools' }
    const content = [
      formatPackageNoteLink(data.name, packageNoteFileDestination(data.name)),
      formatPackageNoteLink(resource.name, packageNoteResourceDestination(resource)),
      '[Missing](../Data.csv)',
      '[External](https://example.test)'
    ].join('\n\n')
    const index = {
      schemaVersion: 1 as const,
      projectId: 'project-1',
      sessionId: 'session-1',
      revision: 1,
      categories: [],
      files: [note, data],
      resourceReferences: [resource]
    }
    window.api.packageAttachments = {
      preparePreview: vi.fn().mockResolvedValue({ status: 'file' }),
      list: vi.fn().mockResolvedValue([
        { index: { ...index, sessionId: 'other', files: [note, otherFile] }, readOnly: true },
        { index, readOnly: true }
      ]),
      read: vi.fn<PackageAttachmentApi['read']>(async ({ encoding = 'utf8' }) => ({
        content: encoding === 'base64' ? Buffer.from(content).toString('base64') : content,
        encoding,
        size: Buffer.byteLength(content),
        truncated: false
      })),
      delete: vi.fn(),
      stageForChat: vi.fn(),
      expandDroppedPaths: vi.fn()
    }
    const workbench = usePreviewWorkbenchStore.getState()
    try {
      await renderFile(
        createFileItem({
          format: 'markdown',
          source: 'packageAttachment',
          name: note.name,
          path: note.id + ':' + note.sha256,
          managedFileId: undefined
        })
      )
      await act(async () => getByRole(container, 'link', { name: data.name }).click())
      expect(usePreviewWorkbenchStore.getState().items).toContainEqual(
        expect.objectContaining({
          type: 'file',
          sessionId: index.sessionId,
          path: data.id + ':' + data.sha256
        })
      )
      await act(async () => getByRole(container, 'link', { name: resource.name }).click())
      expect(usePreviewWorkbenchStore.getState().items).toContainEqual(
        expect.objectContaining({
          toolKind: 'package-resource',
          sessionId: index.sessionId,
          packageResource: resource
        })
      )
      await act(async () => getByRole(container, 'link', { name: 'Missing' }).click())
      const quote = getByRole(container, 'blockquote')
      expect(quote.textContent).toContain('Missing')
      expect(getByRole(quote, 'alert').textContent).toBe(
        'The linked attachment could not be found in this package.'
      )
      expect(document.activeElement).toBe(quote)
      expect(queryByRole(container, 'link', { name: 'Missing' })).toBeNull()
      expect(usePreviewWorkbenchStore.getState().items).toHaveLength(workbench.items.length + 2)
      await act(async () => getByRole(container, 'button', { name: 'External' }).click())
      expect(getByRole(document.body, 'dialog', { name: 'Open external link?' })).toBeTruthy()
    } finally {
      usePreviewWorkbenchStore.setState(workbench)
    }
  })

  it.each([
    [
      'line slice',
      '````markdown\n' + 'code\n'.repeat(1999),
      '\n'.repeat(2001) + 'x'.repeat(PREVIEW_TEXT_MAX_BYTES)
    ],
    ['byte page', '````markdown\n' + 'x'.repeat(PREVIEW_TEXT_MAX_BYTES + 1) + '\n', ''],
    [
      'split code line ending in fence markers',
      '````\n' + 'x'.repeat(PREVIEW_TEXT_MAX_BYTES - 5) + '````\n```\n',
      ''
    ]
  ])('keeps code examples literal across a package note %s', async (_, prefix, suffix) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const content = Buffer.from(
      prefix + '[Example](./data.csv)\n````\n\n[Open data](./data.csv)' + suffix
    )
    const read = vi.fn<PackageAttachmentApi['read']>(
      async ({ encoding = 'utf8', maxBytes = 8192, offset = 0 }) => {
        const end = Math.min(content.length, offset + maxBytes)
        return {
          content: content.subarray(offset, end).toString(encoding),
          size: content.length,
          encoding,
          offset,
          truncated: end < content.length,
          ...(end < content.length ? { nextOffset: end } : {})
        }
      }
    )
    window.api.packageAttachments = {
      preparePreview: vi.fn().mockResolvedValue({ status: 'file' }),
      list: vi.fn().mockResolvedValue([
        {
          title: 'Package',
          readOnly: true,
          index: {
            schemaVersion: 1,
            projectId: 'project-1',
            sessionId: 'session-1',
            revision: 1,
            categories: [],
            files: [
              {
                id: 'att_note',
                name: 'introduction.md',
                originalName: 'introduction.md',
                sha256: 'a'.repeat(64),
                mimeType: 'text/markdown',
                categoryId: null,
                addedAt: '2026-12-02T08:09:00Z',
                size: content.length
              }
            ]
          }
        }
      ]),
      read,
      delete: vi.fn(),
      stageForChat: vi.fn(),
      expandDroppedPaths: vi.fn()
    }
    await renderFile(
      createFileItem({
        format: 'markdown',
        source: 'packageAttachment',
        name: 'introduction.md',
        isPackageNote: true,
        path: 'att_note:' + 'a'.repeat(64),
        size: content.length,
        managedFileId: undefined
      })
    )
    const turnPage = async (name: string): Promise<void> => {
      await act(async () => getByRole(container, 'button', { name }).click())
    }
    for (let pass = 0; pass < 2; pass += 1) {
      await turnPage('Next preview page')
      expect(queryByRole(container, 'link', { name: 'Example' })).toBeNull()
      expect(container.textContent).toContain('[Example](./data.csv)')
      expect(getByRole(container, 'link', { name: 'Open data' })).toBeTruthy()
      await turnPage('Previous preview page')
      expect(queryByRole(container, 'link', { name: 'Open data' })).toBeNull()
    }
    expect(
      read.mock.calls.every(([request]) => request.maxBytes! <= PREVIEW_TEXT_MAX_BYTES + 8192)
    ).toBe(true)
  })

  it.each([
    ['text', 'notes.txt', 'preview evidence'],
    ['markdown', 'notes.md', '# preview evidence'],
    ['csv', 'results.csv', 'sample,value\npreview evidence,1']
  ] as const)(
    'keeps the %s preview loaded when the first Session binds',
    async (format, name, content) => {
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
      vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
        content,
        encoding: 'utf8',
        size: content.length,
        truncated: false
      })
      const item = createFileItem({ format, name, selectedVersionId: 'version-1' })
      root = createRoot(container)
      const render = async (sessionId?: string): Promise<void> => {
        await act(async () => {
          root.render(
            <PdfAnnotationsProvider
              projectId={sessionId ? item.projectId : undefined}
              sessionId={sessionId}
              loadAnnotations={false}
            >
              <PreviewFileContent item={item} />
            </PdfAnnotationsProvider>
          )
        })
        await act(async () => vi.dynamicImportSettled())
        await vi.waitFor(() => expect(container.textContent).toContain('preview evidence'))
      }
      await render()
      const preview = container.firstElementChild!
      await render('pending-session')
      await render('bound-session')
      expect.soft(container.firstElementChild).toBe(preview)
      expect.soft(window.api.previewResources.acquire).toHaveBeenCalledTimes(1)
      expect.soft(window.api.artifacts.readPreview).toHaveBeenCalledTimes(1)
      expect(window.api.previewResources.release).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['markdown', 'notes.md'],
    ['text', 'notes.txt'],
    ['code', 'analysis.py'],
    ['fasta', 'sequence.fasta']
  ] as const)('enables text annotations for %s previews', async (format, name) => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: 'selectable preview evidence',
      encoding: 'utf8',
      size: 27,
      truncated: false
    })

    await renderFile(
      createFileItem({
        format,
        name,
        projectId: 'project-1',
        selectedVersionId: 'version-2'
      }),
      { onAddAnnotation: vi.fn(() => undefined) }
    )

    await vi.waitFor(() =>
      expect(
        container.querySelector('[data-preview-text-annotation-surface="true"]')
      ).not.toBeNull()
    )
  })

  it.each([true, false])(
    'retries a busy thumbnail only while needed (visible: %s)',
    async (visible) => {
      vi.useFakeTimers()
      const acquire = vi.mocked(window.api.previewResources.acquire)
      acquire.mockRejectedValueOnce(new Error(IMAGE_PREVIEW_BUSY_MESSAGE)).mockResolvedValueOnce({
        id: 'thumbnail',
        url: '/thumb',
        size: 1,
        mimeType: 'image/png',
        version: 1
      })
      vi.mocked(fetch).mockResolvedValueOnce(createCachedImageFetchResponse() as Response)
      const probe = createFileItem({
        format: 'image',
        name: 'busy-thumb.png',
        selectedVersionId: `busy-thumb-${visible}`
      })
      const Thumbnail = ({ enabled }: { enabled: boolean }): React.JSX.Element => {
        const result = useCachedPreviewImage(probe, enabled, false, true)
        return <output>{result.status}</output>
      }
      try {
        root = createRoot(container)
        await act(async () => root.render(<Thumbnail enabled />))
        expect(acquire).toHaveBeenCalledOnce()
        if (!visible) await act(async () => root.render(<Thumbnail enabled={false} />))
        await act(async () => vi.advanceTimersByTimeAsync(250))
        expect(acquire).toHaveBeenCalledTimes(visible ? 2 : 1)
        expect(acquire).toHaveBeenLastCalledWith(
          expect.objectContaining({ imagePreview: 'thumbnail' })
        )
        expect(container.textContent).toBe(visible ? 'ready' : 'idle')
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('waits for an Artifact Version to publish before rendering Markdown', async () => {
    vi.useFakeTimers()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(window.api.previewResources.acquire).mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'preview-resources:acquire': ManagedFileVersionError: Managed file has no published version."
      )
    )
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: '# Published report',
      encoding: 'utf8',
      size: 18,
      truncated: false
    })

    try {
      await renderFile(createFileItem({ format: 'markdown', name: 'report.md' }))

      expect(window.api.previewResources.acquire).toHaveBeenCalledOnce()
      await act(async () => vi.advanceTimersByTimeAsync(200))

      expect(container.textContent).toContain('Published report')
      expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(2)
      expect(consoleError).not.toHaveBeenCalledWith(
        'Failed to read file preview',
        expect.anything()
      )
    } finally {
      consoleError.mockRestore()
      vi.useRealTimers()
    }
  })

  it.each([
    {
      duration: 81.2,
      labels: ['720p (allow 3–9 min)', '1080p (allow 5–14 min)', '4K (allow 9–33 min)']
    },
    {
      duration: undefined,
      labels: [
        '720p (allow 2–6 min per minute of film)',
        '1080p (allow 3–10 min per minute of film)',
        '4K (allow 6–24 min per minute of film)'
      ]
    }
  ])(
    'offers three resolutions with estimates for duration $duration, and waits for a choice',
    async ({ duration, labels }) => {
      await renderFile(
        createFileItem({ format: 'html', name: 'player.html', projectId: 'project-1' })
      )
      await filmReady(container, duration)
      const button = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Render video (MP4)'
      )!
      await act(async () =>
        button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      )
      expect(
        [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)
      ).toEqual(labels)
      expect(window.api.previewResources.exportResearchVideo).not.toHaveBeenCalled()
      await act(async () =>
        document
          .querySelector('[role="menu"]')!
          .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      )
      expect(document.querySelector('[role="menu"]')).toBeNull()
      expect(window.api.previewResources.exportResearchVideo).not.toHaveBeenCalled()
      await chooseVideoResolution(button, '1080p')
      expect(window.api.previewResources.exportResearchVideo).toHaveBeenCalledWith({
        resourceId: expect.any(String),
        resolution: '1080p'
      })
    }
  )

  it('announces a saved video and opens that exact file, surfacing player errors in the dialog', async () => {
    window.api.localFs = {
      openPath: vi.fn(async () => 'No player available'),
      reveal: vi.fn(async () => {})
    } as unknown as Window['api']['localFs']
    vi.mocked(window.api.previewResources.exportResearchVideo).mockResolvedValue({
      canceled: false,
      filePath: '/chosen/film.mp4'
    })
    await renderFile(
      createFileItem({ format: 'html', name: 'player.html', projectId: 'project-1' })
    )
    await filmReady(container, 81.2)
    const render = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Render video (MP4)'
    )!
    await chooseVideoResolution(render, '1080p')
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Video ready')
    expect(dialog.textContent).toContain('Your 1080p video has been saved.')
    expect(dialog.textContent).toContain('/chosen/film.mp4')
    const button = (label: string): HTMLButtonElement =>
      [...dialog.querySelectorAll('button')].find((button) => button.textContent === label)!
    await act(async () => button('Play video').click())
    expect(window.api.localFs.openPath).toHaveBeenCalledWith('/chosen/film.mp4')
    expect(dialog.textContent).toContain('No player available')
    await act(async () => button('Show in folder').click())
    expect(window.api.localFs.reveal).toHaveBeenCalledWith('/chosen/film.mp4')
    expect(dialog.textContent).not.toContain('No player available')
    await act(async () => button('Done').click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('offers MP4 for a saved local Web Film before its HTML sends a playback event', async () => {
    document.documentElement.setAttribute('data-open-science-web-events', 'true')
    document.documentElement.setAttribute('data-open-science-web-caller-location', 'local')
    try {
      vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
        content: '<main>player</main>',
        encoding: 'utf8',
        size: 19,
        truncated: false
      })
      await renderFile(
        createFileItem({
          format: 'html',
          name: 'player.html',
          projectId: 'project-1',
          researchFilmDuration: 46.2
        })
      )
      expect(container.textContent).toContain('Render video (MP4)')
    } finally {
      document.documentElement.removeAttribute('data-open-science-web-events')
      document.documentElement.removeAttribute('data-open-science-web-caller-location')
    }
  })

  it.each([
    ['<meta name="open-science-research-video" content="1">', true],
    ['<title>Other HTML</title>', false]
  ] as const)(
    'checks the restored local Film resource before enabling export (%s)',
    async (header, expected) => {
      document.documentElement.setAttribute('data-open-science-web-caller-location', 'local')
      try {
        const data = new TextEncoder().encode(header)
        vi.mocked(window.api.previewResources.readRange).mockResolvedValue({
          data,
          begin: 0,
          end: data.length,
          total: data.length
        })
        await renderFile(
          createFileItem({
            id: 'research-video-saved-player',
            format: 'html',
            source: 'local',
            managedFileId: undefined,
            name: 'player.html',
            path: '/saved/output/player.html'
          })
        )
        expect(window.api.previewResources.readRange).toHaveBeenCalledWith({
          resourceId: 'resource-1',
          begin: 0,
          end: 4096
        })
        expect(container.textContent?.includes('Render video (MP4)')).toBe(expected)
      } finally {
        document.documentElement.removeAttribute('data-open-science-web-caller-location')
      }
    }
  )

  it('offers video and HTML after the current player is ready, and cancels the pending video export', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: '<main>player</main>',
      encoding: 'utf8',
      size: 19,
      truncated: false
    })
    await renderFile(
      createFileItem({ format: 'html', name: 'player.html', projectId: 'project-1' })
    )
    const button = (): HTMLButtonElement | undefined =>
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Render video (MP4)'
      )
    expect(button()).toBeUndefined()
    expect(container.querySelector('[aria-label="Save shareable HTML"]')).toBeNull()
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'open-science-research-video-ready' },
          source: window
        })
      )
    )
    expect(button()).toBeUndefined()
    expect(container.querySelector('[aria-label="Save shareable HTML"]')).toBeNull()
    await filmReady(container)
    expect(button()).toBeDefined()
    expect(container.querySelector('[aria-label="Save shareable HTML"]')).not.toBeNull()
    const oldProgress = Promise.withResolvers<{ phase: 'encoding'; startedAt: number }>()
    vi.mocked(window.api.previewResources.researchVideoExportProgress).mockReturnValueOnce(
      oldProgress.promise
    )
    let finish!: () => void
    vi.mocked(window.api.previewResources.exportResearchVideo).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ canceled: true })
        })
    )
    await chooseVideoResolution(button()!)
    expect(window.api.previewResources.exportResearchVideo).toHaveBeenCalledWith({
      resourceId: expect.any(String),
      resolution: '720p'
    })
    expect(container.querySelector('[data-research-video-export-status]')).not.toBeNull()
    expect(
      container.querySelector('[data-research-video-export-toolbar]')?.textContent
    ).not.toContain('Exporting MP4…')
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Cancel')!
        .click()
    )
    expect(window.api.previewResources.cancelResearchVideoExport).toHaveBeenCalledWith({
      resourceId: expect.any(String)
    })
    await act(async () => finish())
    expect(button()).toBeDefined()
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    vi.mocked(window.api.previewResources.exportResearchVideo).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ canceled: true })
        })
    )
    await chooseVideoResolution(button()!)
    await act(async () => oldProgress.resolve({ phase: 'encoding', startedAt: Date.now() }))
    expect(container.querySelector('[data-research-video-export-status]')?.textContent).toContain(
      'Exporting MP4…'
    )
    await act(async () =>
      root.render(
        <PreviewFileContent
          item={createFileItem({
            id: 'other-player',
            managedFileId: 'other-player',
            format: 'html',
            name: 'other.html',
            projectId: 'project-1'
          })}
        />
      )
    )
    // Switching away must not cancel an accepted export or revoke its source early.
    expect(window.api.previewResources.cancelResearchVideoExport).toHaveBeenCalledTimes(1)
    expect(window.api.previewResources.release).not.toHaveBeenCalledWith({
      resourceId: 'resource-1'
    })
    await filmReady(container)
    expect(button()).toBeDefined()
    await act(async () => finish())
    expect(window.api.previewResources.release).toHaveBeenCalledWith({ resourceId: 'resource-1' })
    expect(button()).toBeDefined()
  })

  it.each(['local', 'artifact', 'upload'] as const)(
    'saves the previewed %s film as shareable HTML without starting video rendering',
    async (source) => {
      const save = vi.fn().mockResolvedValue({ saved: true })
      window.api.saveManagedFile = save
      const item = createFileItem({
        source,
        format: 'html',
        name: 'Paris-research-film.html',
        path: '/films/Paris/player.html',
        selectedVersionId: source === 'local' ? undefined : 'version-2'
      })
      await renderFile(item)
      await filmReady(container)
      const button = container.querySelector<HTMLButtonElement>(
        '[aria-label="Save shareable HTML"]'
      )!
      const disclosure = document.getElementById(
        button.getAttribute('aria-describedby')!
      )?.textContent
      expect(disclosure).toContain('entire CSV files')
      expect(disclosure).toContain('runnable app code')
      await act(async () => button.click())
      expect(save).toHaveBeenCalledExactlyOnceWith(
        source === 'local'
          ? { source, path: item.path, suggestedName: item.name, compactResearchFilm: true }
          : {
              compactResearchFilm: true,
              source,
              projectId: 'project-1',
              fileId: 'file-1',
              versionId: 'version-2',
              suggestedName: item.name
            }
      )
      expect(button.textContent).toBe('Saved')
      expect(window.api.previewResources.exportResearchVideo).not.toHaveBeenCalled()
      expect(container.querySelector('webview')).not.toBeNull()
    }
  )

  it.each(['complete', 'cancel', 'fail'] as const)(
    'retains an export in source mode until %s and hides idle source export controls',
    async (outcome) => {
      vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
        content: '<main>player</main>',
        encoding: 'utf8',
        size: 19,
        truncated: false
      })
      await renderFile(
        createFileItem({ format: 'html', name: 'player.html', projectId: 'project-1' })
      )
      await filmReady(container)
      const button = (text: string): HTMLButtonElement | undefined =>
        [...container.querySelectorAll('button')].find((button) => button.textContent === text)
      const switchMode = async (label: string): Promise<void> => {
        await act(async () =>
          container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click()
        )
      }
      await switchMode('Show HTML source')
      expect(button('Render video (MP4)')).toBeUndefined()
      expect(container.querySelector('[aria-label="Save shareable HTML"]')).toBeNull()
      await switchMode('Show rendered HTML')
      expect(button('Render video (MP4)')).toBeDefined()
      let finish!: () => void
      vi.mocked(window.api.previewResources.exportResearchVideo).mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () =>
              outcome === 'fail'
                ? reject(new Error('Encoding failed'))
                : resolve({ canceled: outcome === 'cancel' })
          })
      )
      await chooseVideoResolution(button('Render video (MP4)')!)
      const { resourceId } = vi.mocked(window.api.previewResources.exportResearchVideo).mock
        .calls[0][0]
      const request = { resourceId }
      await switchMode('Show HTML source')
      expect(container.querySelector('iframe')).toBeNull()
      expect(container.textContent).toContain('Exporting MP4…')
      expect(button('Cancel')).toBeDefined()
      expect(button('Render video (MP4)')).toBeUndefined()
      expect(window.api.previewResources.cancelResearchVideoExport).not.toHaveBeenCalled()
      expect(window.api.previewResources.release).not.toHaveBeenCalledWith(request)
      if (outcome === 'cancel') {
        await act(async () => button('Cancel')!.click())
        expect(
          window.api.previewResources.cancelResearchVideoExport
        ).toHaveBeenCalledExactlyOnceWith(request)
        expect(window.api.previewResources.release).not.toHaveBeenCalledWith(request)
      }
      await act(async () => finish())
      expect(window.api.previewResources.release).not.toHaveBeenCalledWith(request)
      expect(container.querySelector('webview')).not.toBeNull()
      expect(button('Render video (MP4)')).toBeUndefined()
      expect(button('Cancel')).toBeUndefined()
      if (outcome === 'fail') expect(container.textContent).toContain('Encoding failed')
      await switchMode('Show rendered HTML')
      expect(button('Render video (MP4)')).toBeDefined()
    }
  )

  it('installs export components only on request, waits for readiness, then exports', async () => {
    vi.useFakeTimers()
    const snapshot = {
      availability: 'notInstalled',
      recommendedRevision: 'ffmpeg-test',
      downloadBytes: 1024,
      installedBytes: 0,
      hasFiles: false,
      inUse: false,
      transferredBytes: 0,
      updateAvailable: false
    } as const
    const getSnapshot = vi.fn().mockResolvedValueOnce({ ...snapshot, availability: 'ready' })
    window.api.localModels = {
      getSnapshot,
      install: vi.fn(async () => ({ ...snapshot, availability: 'installing' as const })),
      cancel: vi.fn(),
      remove: vi.fn(),
      setOcrLanguages: vi.fn()
    }
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: '<main>player</main>',
      encoding: 'utf8',
      size: 19,
      truncated: false
    })
    await renderFile(
      createFileItem({ format: 'html', name: 'player.html', projectId: 'project-1' })
    )
    await filmReady(container)
    const button = (text: string): HTMLButtonElement =>
      [...container.querySelectorAll('button')].find((button) => button.textContent === text)!
    vi.mocked(window.api.previewResources.exportResearchVideo).mockResolvedValueOnce({
      canceled: false,
      needsInstallation: { downloadBytes: 1024 }
    })
    await chooseVideoResolution(button('Render video (MP4)'), '4K')
    expect(window.api.localModels.install).not.toHaveBeenCalled()
    await chooseVideoResolution(button('Render video (MP4)'), '1080p')
    expect(window.api.localModels.install).not.toHaveBeenCalled()
    await act(async () => button('Install and export').click())
    expect(window.api.localModels.install).toHaveBeenCalledExactlyOnceWith('video-export')
    expect(window.api.previewResources.exportResearchVideo).toHaveBeenCalledTimes(1)

    // A second preview joins the same download, cancels its export, then closes.
    const other = document.createElement('div')
    document.body.appendChild(other)
    const otherRoot = createRoot(other)
    try {
      await act(async () =>
        otherRoot.render(
          <PreviewFileContent
            item={createFileItem({
              format: 'html',
              name: 'second.html',
              path: '/second.html',
              projectId: 'project-1'
            })}
          />
        )
      )
      await filmReady(other)
      const otherButton = (text: string): HTMLButtonElement =>
        [...other.querySelectorAll('button')].find((entry) => entry.textContent === text)!
      vi.mocked(window.api.previewResources.exportResearchVideo).mockResolvedValueOnce({
        canceled: false,
        needsInstallation: { downloadBytes: 1024 }
      })
      await chooseVideoResolution(otherButton('Render video (MP4)'))
      await act(async () => otherButton('Install and export').click())
      await act(async () => otherButton('Cancel').click())
    } finally {
      await act(async () => otherRoot.unmount())
      other.remove()
    }
    expect(window.api.localModels.cancel).not.toHaveBeenCalled()
    expect(window.api.previewResources.cancelResearchVideoExport).not.toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTimeAsync(500))
    expect(getSnapshot).toHaveBeenCalledWith('video-export')
    expect(window.api.previewResources.exportResearchVideo).toHaveBeenCalledTimes(3)
    expect(window.api.previewResources.exportResearchVideo).toHaveBeenLastCalledWith({
      resourceId: expect.any(String),
      resolution: '1080p'
    })
    expect(button('Render video (MP4)')).toBeDefined()
    vi.useRealTimers()
  })

  it('enables annotations for HTML Source but not HTML Render', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: '<main>selectable source</main>',
      encoding: 'utf8',
      size: 30,
      truncated: false
    })

    await renderFile(
      createFileItem({ format: 'html', name: 'report.html', projectId: 'project-1' }),
      { onAddAnnotation: vi.fn(() => undefined) }
    )

    expect(container.querySelector('webview')).not.toBeNull()
    expect(container.querySelector('[data-preview-text-annotation-surface="true"]')).toBeNull()

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Show HTML source"]')?.click()
    })

    await vi.waitFor(() =>
      expect(
        container.querySelector('[data-preview-text-annotation-surface="true"]')
      ).not.toBeNull()
    )
  })

  it('does not expose text annotation surfaces for CSV previews', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: 'sample,value\ncontrol,1',
      encoding: 'utf8',
      size: 22,
      truncated: false
    })

    await renderFile(
      createFileItem({ format: 'csv', name: 'results.csv', projectId: 'project-1' }),
      { onAddAnnotation: vi.fn(() => undefined) }
    )

    expect(container.querySelector('table')).not.toBeNull()
    expect(container.querySelector('[data-preview-text-annotation-surface="true"]')).toBeNull()
  })

  it('reuses a loaded image when its preview is unmounted and mounted again', async () => {
    const fetchImage = vi.fn().mockResolvedValue(createCachedImageFetchResponse())
    vi.stubGlobal('fetch', fetchImage)
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = vi.fn(() => 'blob:cached-chart')
        static revokeObjectURL = vi.fn()
      }
    )
    const image = createFileItem({
      format: 'image',
      name: 'chart.png',
      path: '/workspace/chart.png',
      mimeType: 'image/png',
      size: 2048,
      mtimeMs: 1710000000100
    })

    await renderFile(image)
    await vi.waitFor(() => expect(container.querySelector('img')).not.toBeNull())

    await act(async () => root.render(<div />))
    await act(async () => root.render(<PreviewFileContent item={image} />))
    await vi.waitFor(() => expect(container.querySelector('img')).not.toBeNull())

    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(1)
    expect(fetchImage).toHaveBeenCalledTimes(1)
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
  })

  it.each([
    { source: 'local', width: 4100 },
    { source: 'caseAttachment', width: 64 }
  ] as const)(
    'streams a $width-pixel $source image and releases it when the preview closes',
    async ({ source, width }) => {
      vi.mocked(window.api.previewResources.acquire).mockResolvedValueOnce({
        id: 'large-image',
        url: 'open-science-preview://large/image',
        size: 2048,
        mimeType: 'image/png',
        version: 1,
        width,
        height: width
      })
      await renderFile(
        createFileItem({
          format: 'image',
          source,
          name: 'large-chart.png',
          path: '/workspace/large-chart.png',
          mimeType: 'image/png'
        })
      )
      await vi.waitFor(() =>
        expect(container.querySelector('img')?.getAttribute('src')).toBe(
          'open-science-preview://large/image'
        )
      )
      expect(fetch).not.toHaveBeenCalled()

      await act(async () => root.render(<div />))
      expect(window.api.previewResources.release).toHaveBeenCalledExactlyOnceWith({
        resourceId: 'large-image'
      })
    }
  )

  it('shows the format-aware quiet progress state while a file is loading', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockReturnValue(new Promise(() => undefined))

    await renderFile(
      createFileItem({ format: 'text', name: 'notes.txt', projectId: 'project-1' }),
      { onAddAnnotation: vi.fn(() => undefined) }
    )

    const status = container.querySelector('[data-preview-status="loading"]')
    expect(status?.getAttribute('role')).toBe('status')
    expect(status?.textContent).toContain('TXT')
    expect(status?.textContent).toContain('Preparing text file')
    expect(status?.textContent).toContain('notes.txt')
    expect(status?.querySelectorAll('[data-preview-activity-dot]')).toHaveLength(3)
    expect(status?.querySelector('[data-preview-progress]')).not.toBeNull()
    expect(container.querySelector('[data-preview-text-annotation-surface="true"]')).toBeNull()
  })

  it('restarts a failed preview when Retry is selected', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(window.api.artifacts.readPreview)
      .mockRejectedValueOnce(new Error('temporary read failure'))
      .mockResolvedValueOnce({
        content: 'recovered preview',
        encoding: 'utf8',
        size: 17,
        truncated: false
      })

    await renderFile(createFileItem({ format: 'text', name: 'notes.txt' }))
    await vi.waitFor(() => expect(container.textContent).toContain("File couldn't be read"))

    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Retry'
    )
    expect(retry).toBeDefined()

    await act(async () => {
      retry?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    await vi.waitFor(() => expect(container.textContent).toContain('recovered preview'))
    expect(window.api.artifacts.readPreview).toHaveBeenCalledTimes(2)
    consoleError.mockRestore()
  })

  it('waits for managed logical identity refresh before restarting a failed preview', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let finishIdentityRefresh: (() => void) | undefined
    const onRetry = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishIdentityRefresh = resolve
        })
    )
    vi.mocked(window.api.artifacts.readPreview)
      .mockRejectedValueOnce(new Error('stale managed identity'))
      .mockResolvedValueOnce({
        content: 'logical preview',
        encoding: 'utf8',
        size: 15,
        truncated: false
      })

    await renderFile(createFileItem({ format: 'text', name: 'notes.txt' }), { onRetry })
    await vi.waitFor(() => expect(container.textContent).toContain("File couldn't be read"))
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Retry'
    )

    await act(async () => {
      retry?.click()
      retry?.click()
      await Promise.resolve()
    })

    expect(onRetry).toHaveBeenCalledOnce()
    expect(window.api.artifacts.readPreview).toHaveBeenCalledTimes(1)

    await act(async () => {
      finishIdentityRefresh?.()
      await Promise.resolve()
      await Promise.resolve()
    })

    await vi.waitFor(() => expect(container.textContent).toContain('logical preview'))
    expect(window.api.artifacts.readPreview).toHaveBeenCalledTimes(2)
    consoleError.mockRestore()
  })

  it('retries with the refreshed logical identity instead of the stale physical path', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const legacyItem = createFileItem({
      managedFileId: undefined,
      path: '/stale/notes.txt',
      format: 'text',
      name: 'notes.txt'
    })
    const canonicalItem = {
      ...legacyItem,
      managedFileId: 'canonical-artifact-id',
      path: 'artifact-version:project-1/session-1/canonical-artifact-id/version-3'
    }
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: 'logical preview',
      encoding: 'utf8',
      size: 15,
      truncated: false
    })
    const RetryHarness = (): React.JSX.Element => {
      const [currentItem, setCurrentItem] = useState(legacyItem)
      return (
        <PreviewFileContent
          item={currentItem}
          onRetry={async () => setCurrentItem(canonicalItem)}
        />
      )
    }

    root = createRoot(container)
    await act(async () => root.render(<RetryHarness />))
    await vi.waitFor(() => expect(container.textContent).toContain("File couldn't be read"))
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Retry'
    )

    await act(async () => {
      retry?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    await vi.waitFor(() => expect(container.textContent).toContain('logical preview'))
    expect(window.api.previewResources.acquire).toHaveBeenCalledOnce()
    expect(window.api.previewResources.acquire).toHaveBeenCalledWith({
      source: 'artifact',
      projectId: 'project-1',
      fileId: 'canonical-artifact-id'
    })
    consoleError.mockRestore()
  })

  it('preserves the original JSON source', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: '{"name":"sample","values":[1,true]}',
      encoding: 'utf8',
      size: 36,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'json', name: 'data.json' }))

    expect(window.api.previewResources.acquire).toHaveBeenCalledWith({
      source: 'artifact',
      projectId: 'project-1',
      fileId: 'file-1'
    })
    expect(container.querySelector('pre')?.textContent).toContain('"name":"sample"')
    expect(container.querySelector('pre')?.textContent).toContain('"values":[')
  })

  it('renders line numbers next to text previews', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: 'alpha\nbeta',
      encoding: 'utf8',
      size: 10,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'text', name: 'notes.txt' }))

    expect(container.querySelector('[data-testid="source-line-number"]')?.textContent).toBe('1')
    expect(container.textContent).toContain('alpha')
    expect(container.textContent).toContain('beta')
  })

  it('does not run highlight byte sizing for plain text previews', async () => {
    const OriginalTextEncoder = globalThis.TextEncoder
    const textEncoderSpy = vi.fn()
    vi.stubGlobal(
      'TextEncoder',
      class extends OriginalTextEncoder {
        constructor() {
          textEncoderSpy()
          super()
        }
      }
    )
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: 'alpha\nbeta',
      encoding: 'utf8',
      size: 10,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'text', name: 'notes.txt' }))

    expect(textEncoderSpy).not.toHaveBeenCalled()
    expect(highlightSpy).not.toHaveBeenCalled()
  })

  it('keeps source preview line numbers inside the grid column and inherited typography', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n'),
      encoding: 'utf8',
      size: 86,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'text', name: 'notes.txt' }))

    const lineNumber = container.querySelector<HTMLElement>('[data-testid="source-line-number"]')
    const row = lineNumber?.parentElement as HTMLElement | null
    expect(row?.style.gridTemplateColumns).toBe('3ch minmax(0, 1fr)')
    expect(lineNumber?.style.minWidth).toBe('')
    expect(row?.parentElement?.className).not.toContain('text-[13px]')
  })

  it('renders Python file previews with GitHub-style syntax tokens', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: 'import pandas as pd',
      encoding: 'utf8',
      size: 19,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'code', name: 'analysis.py' }))

    await vi.waitFor(() =>
      expect(highlightSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'import pandas as pd',
          language: 'python'
        })
      )
    )
    const token = container.querySelector('[data-testid="source-code-token"]') as HTMLElement
    expect(token?.textContent).toBe('import')
    // jsdom retains the declaration; Electron coverage verifies the resolved local-scheme colors.
    expect(token?.style.color).toBe('light-dark(#0969da, var(--shiki-dark, #0969da))')
    expect(token?.style.getPropertyValue('--shiki-dark')).toBe('#79c0ff')
    const plainToken = container.querySelectorAll<HTMLElement>(
      '[data-testid="source-code-token"]'
    )[1]
    expect(plainToken?.style.color).toBe('light-dark(#24292f, var(--shiki-dark, #24292f))')
    expect(container.querySelector('[data-testid="source-line-number"]')?.textContent).toBe('1')
  })

  it('renders R file previews with R syntax tokens', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: 'library(ggplot2)',
      encoding: 'utf8',
      size: 16,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'code', name: 'plot.r' }))

    await vi.waitFor(() =>
      expect(highlightSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'library(ggplot2)',
          language: 'r'
        })
      )
    )
  })

  it('falls back to the current source when cached highlight tokens belong to another file', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: 'print("fresh")',
      encoding: 'utf8',
      size: 14,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'code', name: 'analysis.py' }))

    await vi.waitFor(() => expect(highlightSpy).toHaveBeenCalled())
    expect(container.textContent).toContain('print("fresh")')
    expect(container.textContent).not.toContain('print("stale")')
    expect(container.querySelector('[data-testid="source-code-token"]')).toBeNull()
  })

  it('renders large code previews as plain source without running syntax highlighting', async () => {
    const largeSource = Array.from(
      { length: 14_000 },
      (_, index) => `import pandas as pd # ${index}`
    ).join('\n')
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: largeSource,
      encoding: 'utf8',
      size: largeSource.length,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'code', name: 'large.py' }))

    expect(container.querySelectorAll('[data-testid="source-line-number"]')).toHaveLength(2000)
    for (let page = 0; page < 6; page += 1) {
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="Next preview page"]')?.click()
      })
    }
    expect(container.textContent).toContain('import pandas as pd # 13999')
    expect(highlightSpy).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="source-code-token"]')).toBeNull()
  })

  it('renders a truncated TSV table with bounded rows and columns', async () => {
    const headers = Array.from({ length: 26 }, (_, index) => `column-${index + 1}`)
    const rows = Array.from({ length: 101 }, (_, rowIndex) =>
      headers.map((_, columnIndex) => `r${rowIndex + 1}c${columnIndex + 1}`).join('\t')
    )
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: [headers.join('\t'), ...rows].join('\n'),
      encoding: 'utf8',
      size: 10_000,
      truncated: true
    })

    await renderFile(createFileItem({ format: 'csv', name: 'measurements.tsv' }))

    expect(container.textContent).not.toContain('100+ rows · 26 columns')
    expect(container.textContent).not.toContain('100 rows · 26 columns')
    expect(container.textContent).toContain('Showing 100 rows · 24 columns')
    expect(container.textContent).toContain('2 more columns hidden in this preview')
    expect(container.textContent).toContain('r1c1')
    expect(container.textContent).not.toContain('r101c1')
  })

  it('shows the parser error without discarding CSV rows that can still be previewed', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: 'sample,value\ncontrol,1\n"incomplete,2',
      encoding: 'utf8',
      size: 37,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'csv', name: 'results.csv' }))

    expect(container.textContent).toContain('control')
    expect(container.querySelector('.text-danger-000')?.textContent).not.toBe('')
  })

  it('loads the next bounded page of a large text preview on demand', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockImplementation(async (request) =>
      request.offset === 5
        ? ({
            content: 'second page',
            encoding: 'utf8',
            size: 16,
            offset: 5,
            truncated: false
          } as never)
        : ({
            content: 'first',
            encoding: 'utf8',
            size: 16,
            offset: 0,
            nextOffset: 5,
            truncated: true
          } as never)
    )

    await renderFile(
      createFileItem({ format: 'text', name: 'large.txt', path: '/workspace/large.txt' })
    )
    expect(container.textContent).toContain('first')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Next preview page"]')?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(fetch).toHaveBeenLastCalledWith(
      'open-science-preview://resource-1/file-1',
      expect.objectContaining({ headers: { Range: expect.stringMatching(/^bytes=5-/u) } })
    )
    expect(container.textContent).toContain('second page')
    expect(container.textContent).not.toContain('first')
  })

  // Degradation for design §20.4: a session-referenced file deleted from disk (or on a
  // disconnected drive) must surface a handled "unavailable" state instead of crashing or
  // blanking - readManagedFilePreview rejects with ENOENT, and the renderer must catch it.
  it('shows an unavailable message instead of crashing when the file no longer exists on disk', async () => {
    const enoent = Object.assign(new Error('ENOENT: no such file or directory'), {
      code: 'ENOENT'
    })
    vi.mocked(window.api.artifacts.readPreview).mockRejectedValue(enoent)

    await renderFile(
      createFileItem({ format: 'text', name: 'gone.txt', path: '/workspace/gone.txt' })
    )

    expect(container.textContent).toContain('This file is no longer available')
    expect(container.querySelector('pre')).toBeNull()

    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Retry'
    )
    expect(retry).toBeDefined()

    await act(async () => {
      retry?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(window.api.artifacts.readPreview).toHaveBeenCalledTimes(2)
    expect(window.api.artifacts.openFile).not.toHaveBeenCalled()
  })

  it('reacquires an expired preview after a protocol 404 without reporting a missing file', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 404 }))
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: 'Recovered preview',
      encoding: 'utf8',
      size: 17,
      truncated: false
    })

    await renderFile(
      createFileItem({ format: 'text', name: 'gone.txt', path: '/workspace/gone.txt' })
    )

    expect(container.textContent).not.toContain('This file is no longer available')
    expect(container.textContent).toContain(
      'The preview resource could not be loaded. Retry to request it again.'
    )
    expect(container.querySelector('pre')).toBeNull()
    expect(window.api.previewResources.release).toHaveBeenCalledWith({
      resourceId: 'resource-1'
    })
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Retry'
    )
    expect(retry).toBeDefined()
    await act(async () => retry!.click())
    await vi.waitFor(() => expect(container.textContent).toContain('Recovered preview'))
    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(2)

    consoleError.mockRestore()
  })

  it('renders line numbers next to original JSON previews', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: '{"name":"sample","values":[1,true]}',
      encoding: 'utf8',
      size: 36,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'json', name: 'data.json' }))

    expect(container.querySelector('[data-testid="source-line-number"]')?.textContent).toBe('1')
    expect(container.textContent).toContain('"name":"sample"')
  })

  it('uses paged source instead of parsing truncated JSON', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: '{"partial":',
      encoding: 'utf8',
      size: 20,
      offset: 0,
      nextOffset: 11,
      truncated: true
    })

    await renderFile(createFileItem({ format: 'json', name: 'large.json' }))

    expect(container.querySelector('[aria-label="Next preview page"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="source-line-number"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Invalid JSON')
  })

  it('uses paged source instead of rich rendering for truncated Markdown', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: '# Partial report',
      encoding: 'utf8',
      size: 40,
      offset: 0,
      nextOffset: 16,
      truncated: true
    })

    await renderFile(createFileItem({ format: 'markdown', name: 'large.md' }))

    expect(container.querySelector('[aria-label="Next preview page"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="source-line-number"]')).not.toBeNull()
  })

  it('uses paged source instead of parsing a truncated molecule record', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: 'partial molecule record',
      encoding: 'utf8',
      size: 40,
      offset: 0,
      nextOffset: 23,
      truncated: true
    })

    await renderFile(createFileItem({ format: 'molecule', name: 'large.mol' }))

    expect(container.querySelector('[aria-label="Next preview page"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="source-line-number"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Structure preview of large.mol"]')).toBeNull()
  })

  it.each(['open-science-preview://film/player.html', '/preview/film/player.html'])(
    'keeps published Film %s in the bound browser without exposing its resource URL',
    async (url) => {
      const hosted = url.startsWith('/')
      if (hosted) document.documentElement.dataset.browserClient = 'test'
      try {
        vi.mocked(window.api.previewResources.acquire).mockResolvedValueOnce({
          id: 'film',
          url,
          size: 300,
          version: 1,
          mimeType: 'text/html',
          sceneFilmPlayer: true,
          application: { id: 'a'.repeat(64), path: 'player.html' }
        })
        await renderFile(createFileItem({ format: 'html', name: 'player.html' }))
        expect(container.querySelector('iframe')).toBeNull()
        expect(container.querySelector(hosted ? '[data-hosted-browser]' : 'webview')).not.toBeNull()
        expect(
          container.querySelector<HTMLInputElement>('[data-browser-navigation] input')?.value
        ).toBe('player.html')
        expect(container.textContent).toContain('Render video (MP4)')
        expect(registerPreviewFrameSpy).not.toHaveBeenCalled()
      } finally {
        delete document.documentElement.dataset.browserClient
      }
    }
  )

  it('routes the selected search HTML into the file browser', async () => {
    document.documentElement.dataset.browserClient = 'test'
    try {
      vi.mocked(window.api.previewResources.acquire).mockResolvedValueOnce({
        id: 'r',
        url: 'about:blank',
        size: 1,
        version: 1,
        mimeType: 'text/html',
        application: { id: 'a'.repeat(64), path: 'report.html' }
      })
      await renderFile(createFileItem({ format: 'html', name: 'report.html' }), {
        presentation: 'search'
      })
      expect(container.querySelector('[data-browser-surface]')).not.toBeNull()
    } finally {
      delete document.documentElement.dataset.browserClient
    }
  })

  it('renders a managed HTML stream in an isolated browser without a renderer-side document', async () => {
    await renderFile(createFileItem({ format: 'html', name: 'report.html' }))
    expect(container.querySelector('iframe')).toBeNull()
    const guest = container.querySelector('webview')
    expect(guest?.getAttribute('partition')).toBe('persist:open-science-app-' + 'a'.repeat(64))
    expect(guest?.getAttribute('src')).toBe(
      'open-science-preview://app-' + 'a'.repeat(64) + '/report.html'
    )
    expect(guest?.hasAttribute('preload')).toBe(false)
    expect(guest?.hasAttribute('nodeintegration')).toBe(false)
    expect(window.api.artifacts.readPreview).not.toHaveBeenCalled()
    expect(window.api.sourcePreview?.onContextMenu).toHaveBeenCalled()
  })

  it.each(['artifact', 'upload'] as const)(
    'keeps the HTML %s preview usable when its logical identity is missing',
    async (source) => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

      await renderFile(
        createFileItem({
          id: source === 'upload' ? 'upload:legacy-html' : 'legacy-artifact-version',
          source,
          format: 'html',
          name: 'legacy.html',
          title: 'legacy.html',
          path: '/managed/must-not-be-read-by-path/legacy.html',
          managedFileId: undefined
        })
      )

      expect(container.querySelector('iframe')).toBeNull()
      expect(container.textContent).toContain("HTML couldn't be read for preview")
      expect(container.querySelector('[aria-label="Show rendered HTML"]')).not.toBeNull()
      expect(container.querySelector('[aria-label="Show HTML source"]')).not.toBeNull()
      expect(window.api.previewResources.acquire).not.toHaveBeenCalled()
      expect(window.api.artifacts.readPreview).not.toHaveBeenCalled()
      expect(window.api.uploads.readPreview).not.toHaveBeenCalled()

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="Show HTML source"]')?.click()
      })

      await vi.waitFor(() =>
        expect(
          container.querySelector('[aria-label="Show HTML source"]')?.getAttribute('aria-pressed')
        ).toBe('true')
      )
      expect(container.textContent).toContain("HTML couldn't be read for preview")
      expect(window.api.previewResources.acquire).not.toHaveBeenCalled()
      expect(window.api.artifacts.readPreview).not.toHaveBeenCalled()
      expect(window.api.uploads.readPreview).not.toHaveBeenCalled()

      consoleError.mockRestore()
    }
  )

  it('keeps source available without loading an unbound HTML capability', async () => {
    vi.mocked(window.api.previewResources.acquire).mockResolvedValueOnce({
      id: 'unbound',
      url: 'open-science-preview://example/document',
      version: 1,
      size: 25,
      mimeType: 'text/html'
    })
    await renderFile(createFileItem({ format: 'html', name: 'report.html' }))
    expect(container.querySelector('iframe,webview')).toBeNull()
    expect(container.textContent).toContain("HTML couldn't be read for preview")
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Show HTML source"]')?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(window.api.artifacts.readPreview).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'file-1', projectId: 'project-1', offset: 0 })
    )
  })

  it('can switch HTML previews to numbered source', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: '<!doctype html>\n<h1>Report</h1>',
      encoding: 'utf8',
      size: 31,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'html', name: 'report.html' }))

    vi.mocked(window.api.artifacts.readPreview).mockClear()
    const originalGuest = container.querySelector('webview')!

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Show HTML source"]')?.click()
    })

    await vi.waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull())
    const editor = noteView(container.querySelector<HTMLElement>('.cm-content')!)
    expect(editor.state.readOnly).toBe(true)
    expect(editor.state.doc.line(2).text).toBe('<h1>Report</h1>')
    expect(window.api.artifacts.readPreview).toHaveBeenCalledTimes(1)
    expect(registerPreviewFrameSpy).not.toHaveBeenCalled()
    expect(container.querySelector('webview')).toBe(originalGuest)
    expect(originalGuest.isConnected).toBe(true)
    expect(originalGuest.closest('[hidden]')).not.toBeNull()
  })

  it('retains the original guest and the forward branch across failed handoff and targeted maintenance', async () => {
    root = createRoot(container)
    await act(async () =>
      root.render(
        <ActionMenuProvider>
          <PreviewFileContent item={createFileItem({ format: 'html', name: 'report.html' })} />
        </ActionMenuProvider>
      )
    )
    const file = container.querySelector('webview')!
    const emit = async (event: Parameters<Listener>[0]): Promise<void> => {
      await act(async () => {
        for (const notify of [...listeners]) notify(event)
      })
    }
    const attach = (guest: Element, guestId: number): void => {
      Object.assign(guest, { getWebContentsId: () => guestId })
    }
    const click = async (name: string): Promise<void> => {
      await act(async () => getByRole(container, 'button', { name }).click())
    }
    attach(file, 1)
    const url = file.getAttribute('src')!
    const entry = { url, title: 'Course' }
    await emit({ type: 'history', guestId: 1, index: 1, entries: [entry, entry] })
    expect(getByRole(container, 'button', { name: 'Back' }).hasAttribute('disabled')).toBe(false)
    await emit({ type: 'history', guestId: 1, index: 0, entries: [entry] })
    const site = 'https://paper.test/'
    await emit({ type: 'open-web', guestId: 1, url: site })
    const paper = container.querySelectorAll('webview')[1]
    attach(paper, 2)
    await act(async () =>
      paper.dispatchEvent(
        Object.assign(new Event('did-frame-navigate'), { isMainFrame: true, url: site })
      )
    )
    await emit({ type: 'history', guestId: 2, index: 0, entries: [{ url: site, title: 'Paper' }] })
    await emit({
      type: 'history',
      guestId: 1,
      index: 0,
      entries: [{ ...entry, url: url + '#deferred' }]
    })
    expect(paper.isConnected).toBe(true)
    await click('Back')
    // A replacement updates this entry without creating a branch.
    await emit({
      type: 'history',
      guestId: 1,
      index: 0,
      entries: [{ ...entry, url: url + '#replacement' }]
    })
    expect(paper.isConnected).toBe(true)
    await emit({ type: 'open-web', guestId: 1, url: 'https://offline.test/' })
    const failed = container.querySelectorAll('webview')[2]
    await act(async () =>
      failed.dispatchEvent(
        Object.assign(new Event('did-fail-load'), { isMainFrame: true, errorCode: -102 })
      )
    )
    await click('Back')
    expect(paper.isConnected).toBe(true)
    expect(failed.isConnected).toBe(false)
    await click('Forward')
    expect(paper.closest('[hidden]')).toBeNull()
    await click('Back')
    const { notifyMaintenance } = await import('@/lib/browser/browser-maintenance')
    await act(async () => notifyMaintenance('https://paper.test'))
    expect(paper.isConnected).toBe(false)
    expect(file.isConnected).toBe(true)
    expect(file.closest('[hidden]')).toBeNull()
    await click('Forward')
    expect(container.textContent).toContain('Page stopped for data management.')
    await act(async () =>
      getByRole(container.querySelector('[data-browser-navigation]')!, 'button', {
        name: 'Reload'
      }).click()
    )
    expect(container.textContent).not.toContain('Page stopped for data management.')
    expect(container.querySelector('webview')).toBe(file)
  })

  it('renders FASTA previews as plain text with line numbers', async () => {
    vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
      content: '>seq1\nACGT\n>seq2\nTTAA',
      encoding: 'utf8',
      size: 22,
      truncated: false
    })

    await renderFile(createFileItem({ format: 'fasta', name: 'sample.fasta' }))

    expect(container.textContent).toContain('1')
    expect(container.textContent).toContain('>seq1')
    expect(container.textContent).toContain('2')
    expect(container.textContent).toContain('ACGT')
    expect(container.textContent).not.toContain('Sequences')
    expect(container.textContent).not.toContain('GC')
  })

  describe('PDB previews', () => {
    beforeEach(async () => {
      await import('3dmol')
      restorePdbLayoutMocks = installPdbLayoutMocks()
    })

    it('uses paged source instead of constructing a partial 3D model', async () => {
      vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
        content: 'ATOM      1  N   MET A',
        encoding: 'utf8',
        size: 48,
        offset: 0,
        nextOffset: 23,
        truncated: true
      })

      await renderFile(createFileItem({ format: 'pdb', name: 'large.pdb' }))

      expect(createViewer).not.toHaveBeenCalled()
      expect(container.querySelector('[aria-label="Next preview page"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="source-line-number"]')).not.toBeNull()
    })

    it('renders PDB previews with 3Dmol style controls and model metadata', async () => {
      const pdbContent = [
        'ATOM      1  N   MET A   1      20.154  34.198  27.426  1.00 45.22           N',
        'ATOM      2  CA  MET A   1      21.567  34.361  27.100  1.00 44.13           C',
        'ATOM      3  N   GLY A   2      22.154  35.198  27.426  1.00 45.22           N',
        'ATOM      4  CA  GLY A   2      23.567  35.361  27.100  1.00 44.13           C',
        'END'
      ].join('\n')
      vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
        content: pdbContent,
        encoding: 'utf8',
        size: pdbContent.length,
        truncated: false
      })

      await renderFile(
        createFileItem({
          format: 'pdb' as PreviewFileItem['format'],
          name: 'protein.pdb'
        })
      )

      expect(container.textContent).toContain('Using 3Dmol.js viewer')
      expect(container.textContent).toContain('4 atoms')
      expect(container.querySelector('button[aria-pressed="true"]')?.textContent).toBe('Cartoon')
      expect(container.textContent).toContain('Drag to rotate')
      expect(container.textContent).toContain('Scroll to zoom')
      expect(createViewer).toHaveBeenCalledTimes(1)
      expect(addModel).toHaveBeenCalledWith(pdbContent, 'pdb', {
        multimodel: false,
        keepH: false,
        altLoc: 'A',
        assignBonds: true,
        noComputeSecondaryStructure: false
      })
      expect(setStyle).toHaveBeenCalledWith(
        {},
        {
          cartoon: { color: 'spectrum' },
          stick: { colorscheme: 'Jmol', opacity: 0.22, radius: 0.035 }
        }
      )
      expect(zoomTo).toHaveBeenCalled()
      expect(renderViewer).toHaveBeenCalled()
    })

    it('defaults small-molecule PDB previews to stick instead of cartoon', async () => {
      const pdbContent = [
        'HETATM    1  C1  UNL     1       4.821   1.926  -1.639  1.00  0.00           C',
        'HETATM    2  O1  UNL     1       5.761  -1.624  -0.292  1.00  0.00           O',
        'CONECT    1    2',
        'END'
      ].join('\n')
      vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
        content: pdbContent,
        encoding: 'utf8',
        size: pdbContent.length,
        truncated: false
      })

      await renderFile(
        createFileItem({
          format: 'pdb' as PreviewFileItem['format'],
          name: 'cefradine.pdb'
        })
      )

      const cartoonButton = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Cartoon'
      )

      expect(cartoonButton).not.toBeUndefined()
      expect(cartoonButton?.getAttribute('aria-disabled')).toBe('true')
      expect(cartoonButton?.title).toBe('Cartoon requires a protein or nucleic-acid backbone')
      expect(cartoonButton?.getAttribute('aria-describedby')).toBeTruthy()
      expect(container.querySelector('button[aria-pressed="true"]')?.textContent).toBe('Stick')
      expect(setStyle).toHaveBeenCalledWith({}, { stick: { radius: 0.18, colorscheme: 'Jmol' } })
    })

    it('does not enable cartoon for ligand atoms that happen to be named CA', async () => {
      const pdbContent = [
        'ATOM      1 CA   UNL A   1       4.821   1.926  -1.639  1.00  0.00          Ca',
        'ATOM      2 CA   UNL A   2       5.761  -1.624  -0.292  1.00  0.00          Ca',
        'END'
      ].join('\n')
      vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
        content: pdbContent,
        encoding: 'utf8',
        size: pdbContent.length,
        truncated: false
      })

      await renderFile(
        createFileItem({
          format: 'pdb' as PreviewFileItem['format'],
          name: 'calcium-ligand.pdb'
        })
      )

      const cartoonButton = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Cartoon'
      )

      expect(cartoonButton?.getAttribute('aria-disabled')).toBe('true')
      expect(container.querySelector('button[aria-pressed="true"]')?.textContent).toBe('Stick')
    })

    it('renders PDB surfaces after 3Dmol finishes generating them', async () => {
      const pdbContent = [
        'ATOM      1  N   MET A   1      20.154  34.198  27.426  1.00 45.22           N',
        'ATOM      2  CA  MET A   1      21.567  34.361  27.100  1.00 44.13           C',
        'END'
      ].join('\n')
      let resolveSurface!: () => void
      addSurface.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveSurface = resolve
        })
      )
      vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
        content: pdbContent,
        encoding: 'utf8',
        size: pdbContent.length,
        truncated: false
      })

      await renderFile(
        createFileItem({
          format: 'pdb' as PreviewFileItem['format'],
          name: 'protein.pdb'
        })
      )

      renderViewer.mockClear()
      await act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === 'Surface')
          ?.click()
      })

      expect(addSurface).toHaveBeenCalledWith(
        'VDW',
        expect.objectContaining({ colorscheme: 'Jmol' }),
        {}
      )
      expect(renderViewer).toHaveBeenCalledTimes(1)

      await act(async () => {
        resolveSurface()
      })

      expect(renderViewer).toHaveBeenCalledTimes(2)
    })

    it('does not render a stale PDB surface after switching styles', async () => {
      const pdbContent = [
        'ATOM      1  N   MET A   1      20.154  34.198  27.426  1.00 45.22           N',
        'ATOM      2  CA  MET A   1      21.567  34.361  27.100  1.00 44.13           C',
        'END'
      ].join('\n')
      let resolveSurface!: () => void
      addSurface.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveSurface = resolve
        })
      )
      vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
        content: pdbContent,
        encoding: 'utf8',
        size: pdbContent.length,
        truncated: false
      })

      await renderFile(
        createFileItem({
          format: 'pdb' as PreviewFileItem['format'],
          name: 'protein.pdb'
        })
      )

      renderViewer.mockClear()
      await act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === 'Surface')
          ?.click()
      })
      expect(renderViewer).toHaveBeenCalledTimes(1)

      await act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === 'Stick')
          ?.click()
      })
      expect(renderViewer).toHaveBeenCalledTimes(2)

      await act(async () => {
        resolveSurface()
      })

      expect(renderViewer).toHaveBeenCalledTimes(2)
    })

    it('waits for the PDB viewer to have layout size before first render', async () => {
      const pdbContent = [
        'ATOM      1  N   MET A   1      20.154  34.198  27.426  1.00 45.22           N',
        'ATOM      2  CA  MET A   1      21.567  34.361  27.100  1.00 44.13           C',
        'END'
      ].join('\n')
      previewElementWidth = 0
      previewElementHeight = 0
      vi.mocked(window.api.artifacts.readPreview).mockResolvedValue({
        content: pdbContent,
        encoding: 'utf8',
        size: pdbContent.length,
        truncated: false
      })

      await renderFile(
        createFileItem({
          format: 'pdb' as PreviewFileItem['format'],
          name: 'protein.pdb'
        })
      )

      expect(createViewer).toHaveBeenCalledTimes(1)
      expect(renderViewer).not.toHaveBeenCalled()

      previewElementWidth = 720
      previewElementHeight = 480
      await act(async () => {
        for (const callback of resizeObserverCallbacks) {
          callback([], {} as ResizeObserver)
        }
      })

      expect(resizeViewer).toHaveBeenCalled()
      expect(renderViewer).toHaveBeenCalled()
    })
  })

  it('reads upload-sourced text previews through a managed upload resource', async () => {
    vi.mocked(window.api.uploads.readPreview).mockResolvedValue({
      content: 'uploaded content',
      encoding: 'utf8',
      size: 16,
      truncated: false
    })

    await renderFile(
      createFileItem({
        id: 'upload:file-1',
        source: 'upload',
        format: 'text',
        name: 'notes.txt',
        path: '/Users/example/.open-science/uploads/default-project/session-1/notes.txt'
      })
    )

    expect(window.api.previewResources.acquire).toHaveBeenCalledWith({
      source: 'upload',
      projectId: 'project-1',
      fileId: 'file-1'
    })
    expect(window.api.artifacts.readPreview).not.toHaveBeenCalled()
    expect(container.textContent).toContain('uploaded content')
  })
})
