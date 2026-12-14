// @vitest-environment jsdom
import { unzipSync } from 'fflate'
import { act } from 'react'
import { i18next } from '../../i18n'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProjectFileItem } from '../../../../shared/project-files'
import type { Project } from '../../../../shared/projects'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../shared/web-caller-location'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../../shared/web-event-connection'
import { downloadProjectArchive } from './browser-project-archive'
import { DownloadProjectArtifactsDialog } from './DownloadProjectArtifactsDialog'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const project: Project = {
  id: 'project-1',
  name: 'Research project',
  description: '',
  isExample: false,
  createdAt: 1,
  updatedAt: 1
}

const file = (
  id: string,
  source: ProjectFileItem['source'],
  sessionId: string
): ProjectFileItem => ({
  id,
  source,
  sourceFileId: id,
  sourceVersionId: `${id}-version-1`,
  projectId: project.id,
  sessionId,
  name: `${id}.csv`,
  path: `${source}://${id}`,
  mimeType: 'text/csv',
  size: 1024,
  sortAtMs: 1
})

const files: ProjectFileItem[] = [
  file('report', 'artifact', 'session-1'),
  file('figure', 'artifact', 'session-2'),
  file('dataset', 'upload', 'session-1')
]

let container: HTMLElement
let root: Root
let readExportFiles: ReturnType<typeof vi.fn>
let saveProjectArtifacts: ReturnType<typeof vi.fn>

beforeEach(() => {
  readExportFiles = vi.fn().mockResolvedValue(files)
  saveProjectArtifacts = vi.fn().mockResolvedValue({
    saved: true,
    filePath: '/downloads/research.zip'
  })
  ;(window as unknown as { api: unknown }).api = {
    projectFiles: {
      getOverview: vi.fn().mockResolvedValue({
        totalCount: files.length,
        uploadCount: 1,
        artifactCount: 2,
        artifactGroupCount: 2,
        isIndexComplete: true
      }),
      readExportFiles,
      repairIndex: vi.fn().mockResolvedValue(undefined)
    },
    saveProjectArtifacts
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
  document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
})

const renderDialog = async (
  props?: Partial<React.ComponentProps<typeof DownloadProjectArtifactsDialog>>
): Promise<void> => {
  await act(async () => {
    root.render(<DownloadProjectArtifactsDialog project={project} onClose={vi.fn()} {...props} />)
    await Promise.resolve()
    await Promise.resolve()
  })
}

const confirmButton = (): HTMLButtonElement | null =>
  document.body.querySelector<HTMLButtonElement>(
    '[data-testid="download-project-artifacts-confirm"]'
  )

const checkboxes = (): HTMLInputElement[] => [
  ...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
]

describe('DownloadProjectArtifactsDialog', () => {
  it('writes one ZIP from exact local Web versions and releases each lease', async () => {
    document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
    const chunks: Uint8Array[] = []
    const picker = vi.fn().mockResolvedValue({
      createWritable: async () =>
        new WritableStream<Uint8Array>({
          write(chunk) {
            chunks.push(chunk)
          }
        })
    })
    vi.stubGlobal('showSaveFilePicker', picker)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([42])))
    )
    const acquire = vi.fn(async ({ fileId }: { fileId: string }) => ({
      id: fileId,
      url: '/preview/' + fileId,
      size: 1
    }))
    const release = vi.fn().mockResolvedValue(undefined)
    Object.assign(window.api, { previewResources: { acquire, release } })
    const onClose = vi.fn()
    await renderDialog({ onClose })
    await act(async () => {
      confirmButton()?.click()
    })
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(picker).toHaveBeenCalledWith({ suggestedName: 'Research project-artifacts.zip' })
    expect(saveProjectArtifacts).not.toHaveBeenCalled()
    for (const file of files) {
      expect(acquire).toHaveBeenCalledWith({
        projectId: file.projectId,
        fileId: file.sourceFileId,
        versionId: file.sourceVersionId,
        source: file.source,
        purpose: 'download'
      })
      expect(release).toHaveBeenCalledWith({ resourceId: file.sourceFileId })
    }
    const zip = unzipSync(Buffer.concat(chunks))
    expect(Object.keys(zip)).toEqual([
      'generated/report.csv',
      'generated/figure.csv',
      'uploads/dataset.csv'
    ])
    expect(Array.from(zip['uploads/dataset.csv'])).toEqual([42])
  })

  it('explains a batch size limit instead of reporting every file as failed', async () => {
    document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
    vi.stubGlobal('showSaveFilePicker', async () => ({
      createWritable: async () => new WritableStream({ abort: vi.fn() })
    }))
    Object.assign(window.api, {
      previewResources: {
        acquire: async ({ fileId }: { fileId: string }) => ({
          id: fileId,
          url: '/preview/' + fileId,
          size: 1024 ** 3 + 1
        }),
        release: vi.fn().mockResolvedValue(undefined)
      }
    })
    const onClose = vi.fn()
    await renderDialog({ onClose })
    await act(async () => {
      confirmButton()?.click()
    })
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        'The selected files are too large to download as one archive.'
      )
    )
    expect(onClose).not.toHaveBeenCalled()
    expect(saveProjectArtifacts).not.toHaveBeenCalled()
  })

  it.each(['cancel', 'truncated'] as const)(
    'aborts the ZIP destination on %s and releases the lease',
    async (failure) => {
      const controller = new AbortController()
      const abort = vi.fn()
      const close = vi.fn()
      vi.stubGlobal('showSaveFilePicker', async () => ({
        createWritable: async () => new WritableStream({ abort, close })
      }))
      const release = vi.fn().mockResolvedValue(undefined)
      Object.assign(window.api, {
        previewResources: {
          acquire: async () => ({ id: 'lease', size: 2, url: '/preview/lease' }),
          release
        }
      })
      vi.stubGlobal('fetch', async () => {
        if (failure === 'cancel') controller.abort()
        return new Response(new Uint8Array([1]))
      })
      const save = downloadProjectArchive(
        project.name,
        files.slice(0, 1),
        controller.signal,
        vi.fn()
      )
      if (failure === 'cancel') await expect(save).resolves.toMatchObject({ cancelled: true })
      else await expect(save).rejects.toThrow('Incomplete file download')
      expect(abort).toHaveBeenCalledOnce()
      expect(close).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledWith({ resourceId: 'lease' })
    }
  )

  it('rebuilds the original checked ZIP selection after a partial export', async () => {
    saveProjectArtifacts.mockResolvedValueOnce({
      saved: true,
      filePath: '/downloads/research.zip',
      failures: [
        {
          source: 'artifact',
          sessionId: 'session-2',
          fileId: 'figure',
          suggestedName: 'figure.csv',
          message: 'temporarily unreadable'
        }
      ]
    })
    await renderDialog()
    act(() => checkboxes()[2].click())
    await act(async () => {
      confirmButton()?.click()
    })
    await act(async () => {
      confirmButton()?.click()
    })
    expect(saveProjectArtifacts).toHaveBeenCalledTimes(2)
    expect(saveProjectArtifacts.mock.calls[1][0].files).toEqual(
      saveProjectArtifacts.mock.calls[0][0].files
    )
  })

  it('translates the partial project export summary into the active language', async () => {
    await i18next.changeLanguage('zh-Hans')
    try {
      saveProjectArtifacts.mockResolvedValueOnce({
        saved: true,
        filePath: '/downloads/research.zip',
        failures: [
          {
            source: 'artifact',
            sessionId: 'session-2',
            fileId: 'figure',
            suggestedName: 'figure.csv',
            message: 'temporarily unreadable'
          }
        ]
      })
      await renderDialog()
      await act(async () => {
        confirmButton()?.click()
      })
      const expected = i18next.t(
        'Downloaded {{downloaded}} of {{total}} artifacts. {{failed}} failed.',
        { downloaded: 2, total: 3, failed: 1 }
      )
      expect(expected).not.toContain('Downloaded')
      expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(expected)
    } finally {
      await act(async () => {
        await i18next.changeLanguage('en')
      })
    }
  })

  it('groups every file flat under Generated and Uploads headings without session levels', async () => {
    await renderDialog()

    expect(document.body.textContent).toContain('Download project artifacts')
    expect(document.body.textContent).toContain('3 of 3 selected')
    const dividerClassNames = [...document.body.querySelectorAll<HTMLElement>('div')]
      .map((element) => element.className)
      .filter((className) => className.includes('border-b') || className.includes('border-t'))
    expect(dividerClassNames).toContain(
      'flex shrink-0 items-center justify-between gap-4 border-b border-border-300/90 px-5 py-3.5'
    )
    expect(dividerClassNames).toContain(
      'flex shrink-0 items-center justify-between gap-3 border-t border-border-300/90 px-5 py-3.5'
    )

    const headings = [
      ...document.body.querySelectorAll<HTMLElement>('[data-testid="project-artifacts-group"]')
    ]
    expect(headings.map((heading) => heading.dataset.group)).toEqual(['Generated', 'Uploads'])
    expect(headings[0].getAttribute('role')).toBe('group')
    expect(headings[0].getAttribute('aria-label')).toBe('Generated')
    expect(headings[1].getAttribute('role')).toBe('group')
    expect(headings[1].getAttribute('aria-label')).toBe('Uploads')
    expect(headings[0].textContent).toContain('report.csv')
    expect(headings[0].textContent).toContain('figure.csv')
    expect(headings[0].textContent).not.toContain('dataset.csv')
    expect(headings[1].textContent).toContain('dataset.csv')
    // Rows from different sessions sit side by side: no per-session structure is rendered.
    expect(headings[0].querySelectorAll('input[type="checkbox"]')).toHaveLength(2)
    expect(document.body.textContent).not.toContain('session-1')
    expect(document.body.textContent).not.toContain('session-2')
  })

  it('hides a group heading when that source has no files', async () => {
    readExportFiles.mockResolvedValue([files[0]])
    await renderDialog()

    const headings = [
      ...document.body.querySelectorAll<HTMLElement>('[data-testid="project-artifacts-group"]')
    ]
    expect(headings.map((heading) => heading.dataset.group)).toEqual(['Generated'])
    expect(document.body.textContent).not.toContain('Uploads')
  })

  it('selects every file by default and toggles all rows with Check all', async () => {
    await renderDialog()

    expect(checkboxes().every((checkbox) => checkbox.checked)).toBe(true)
    const toggleAll = [...document.body.querySelectorAll('button')].find(
      (button) => button.textContent === 'Uncheck all'
    )
    expect(toggleAll).toBeDefined()

    act(() => toggleAll?.click())
    expect(document.body.textContent).toContain('0 of 3 selected')
    expect(checkboxes().every((checkbox) => !checkbox.checked)).toBe(true)
    expect(confirmButton()?.disabled).toBe(true)

    const checkAll = [...document.body.querySelectorAll('button')].find(
      (button) => button.textContent === 'Check all'
    )
    act(() => checkAll?.click())
    expect(document.body.textContent).toContain('3 of 3 selected')
    expect(confirmButton()?.disabled).toBe(false)
  })

  it('downloads only the checked subset with source and session metadata', async () => {
    const onClose = vi.fn()
    await renderDialog({ onClose })

    act(() => checkboxes()[1].click())
    expect(document.body.textContent).toContain('2 of 3 selected')

    await act(async () => {
      confirmButton()?.click()
      await Promise.resolve()
    })

    expect(saveProjectArtifacts).toHaveBeenCalledWith({
      operationId: expect.any(String),
      projectId: 'project-1',
      suggestedArchiveName: 'Research project',
      files: [
        {
          source: 'artifact',
          sessionId: 'session-1',
          fileId: 'report',
          versionId: 'report-version-1',
          suggestedName: 'report.csv'
        },
        {
          source: 'upload',
          sessionId: 'session-1',
          fileId: 'dataset',
          versionId: 'dataset-version-1',
          suggestedName: 'dataset.csv'
        }
      ]
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('exports the immutable Version shown in the Project Files snapshot without a path', async () => {
    readExportFiles.mockResolvedValue([files[0]!])
    await renderDialog()

    await act(async () => {
      confirmButton()?.click()
      await Promise.resolve()
    })

    expect(saveProjectArtifacts).toHaveBeenCalledWith({
      operationId: expect.any(String),
      projectId: 'project-1',
      suggestedArchiveName: 'Research project',
      files: [
        {
          source: 'artifact',
          sessionId: 'session-1',
          fileId: 'report',
          versionId: 'report-version-1',
          suggestedName: 'report.csv'
        }
      ]
    })
  })

  it('keeps the complete selection with an inline summary after a partial export', async () => {
    const onClose = vi.fn()
    // A same-name file from another source must not be mistaken for the failed logical file.
    const colliding: ProjectFileItem = {
      ...file('figure-copy', 'upload', 'session-9'),
      name: 'figure.csv',
      path: 'artifact://figure'
    }
    readExportFiles.mockResolvedValue([...files, colliding])
    saveProjectArtifacts.mockResolvedValue({
      saved: true,
      filePath: '/downloads/research.zip',
      failures: [
        {
          source: 'artifact',
          sessionId: 'session-2',
          fileId: 'figure',
          suggestedName: 'figure.csv',
          message: 'disk full'
        }
      ]
    })
    await renderDialog({ onClose })

    await act(async () => {
      confirmButton()?.click()
      await Promise.resolve()
    })

    expect(checkboxes().map((checkbox) => checkbox.checked)).toEqual([true, true, true, true])
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      'Downloaded 3 of 4 artifacts. 1 failed.'
    )
    expect(onClose).not.toHaveBeenCalled()
  })

  it('resets selection and error state when reopened for the same project', async () => {
    const onClose = vi.fn()
    saveProjectArtifacts.mockResolvedValue({
      saved: true,
      filePath: '/downloads/research.zip',
      failures: [
        {
          source: 'artifact',
          sessionId: 'session-1',
          fileId: 'report',
          suggestedName: 'report.csv',
          message: 'disk full'
        }
      ]
    })
    await renderDialog({ onClose })
    await act(async () => {
      confirmButton()?.click()
      await Promise.resolve()
    })
    expect(document.body.querySelector('[role="alert"]')).not.toBeNull()
    expect(checkboxes().map((checkbox) => checkbox.checked)).toEqual([true, true, true])

    await act(async () => {
      root.render(<DownloadProjectArtifactsDialog project={undefined} onClose={onClose} />)
      await Promise.resolve()
    })
    await act(async () => {
      root.render(<DownloadProjectArtifactsDialog project={project} onClose={onClose} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(readExportFiles).toHaveBeenCalledTimes(2)
    expect(document.body.querySelector('[role="alert"]')).toBeNull()
    expect(document.body.textContent).toContain('3 of 3 selected')
    expect(checkboxes().every((checkbox) => checkbox.checked)).toBe(true)
  })

  it('refuses to close while a download is in flight', async () => {
    let resolveSave: ((result: unknown) => void) | undefined
    saveProjectArtifacts.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve
        })
    )
    const onClose = vi.fn()
    await renderDialog({ onClose })

    await act(async () => {
      confirmButton()?.click()
      await Promise.resolve()
    })
    expect(saveProjectArtifacts).toHaveBeenCalledTimes(1)

    const closeButton = document.body.querySelector<HTMLButtonElement>('button[aria-label="Close"]')
    expect(closeButton?.disabled).toBe(true)
    act(() => closeButton?.click())
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).not.toHaveBeenCalled()

    // A cancelled save keeps the dialog open and restores normal close behavior.
    await act(async () => {
      resolveSave?.({ saved: false })
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(closeButton?.disabled).toBe(false)
    act(() => closeButton?.click())
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('offers Retry when the file snapshot cannot be loaded', async () => {
    readExportFiles
      .mockReset()
      .mockRejectedValueOnce(new Error('file index unavailable'))
      .mockResolvedValueOnce(files)
    await renderDialog()

    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      'file index unavailable'
    )

    await act(async () => {
      const retry = [...document.body.querySelectorAll('button')].find(
        (button) => button.textContent === 'Retry'
      )
      retry?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(readExportFiles).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).toContain('report.csv')
    expect(document.body.textContent).toContain('3 of 3 selected')
  })

  it('shows an inline error when the save flow rejects', async () => {
    const onClose = vi.fn()
    saveProjectArtifacts.mockRejectedValue(new Error('disk full'))
    await renderDialog({ onClose })

    await act(async () => {
      confirmButton()?.click()
      await Promise.resolve()
    })

    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('disk full')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('shows an empty state when the project has no files', async () => {
    readExportFiles.mockResolvedValue([])
    await renderDialog()

    expect(document.body.textContent).toContain('No downloadable artifacts in this project.')
    expect(confirmButton()?.disabled).toBe(true)
  })
})

it('reports progress and cancellation failure, and waits for the real save result before unlocking', async () => {
  let finish!: (result: { saved: false; cancelled: true }) => void
  saveProjectArtifacts.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  window.api.getArtifactSaveProgress = vi
    .fn()
    .mockResolvedValue({ phase: 'running', completedFiles: 1, totalFiles: 3 })
  window.api.cancelArtifactSave = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(undefined)
  const onClose = vi.fn()
  await renderDialog({ onClose })
  await act(async () => {
    confirmButton()?.click()
    await Promise.resolve()
  })
  expect(document.body.textContent).toContain('Processed 1 of 3 files.')
  const cancelButton = (): HTMLButtonElement | undefined =>
    [...document.body.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')
  await act(async () => {
    cancelButton()?.click()
    await Promise.resolve()
  })
  expect(document.body.textContent).toContain('Could not cancel the download.')
  expect(confirmButton()?.disabled).toBe(true)
  await act(async () => {
    cancelButton()?.click()
    await Promise.resolve()
  })
  expect(document.body.textContent).toContain('Cancelling download…')
  expect(onClose).not.toHaveBeenCalled()
  expect(confirmButton()?.disabled).toBe(true)
  await act(async () => {
    finish({ saved: false, cancelled: true })
    await Promise.resolve()
  })
  expect(document.body.textContent).toContain('Download cancelled. No archive was replaced.')
  expect(confirmButton()?.disabled).toBe(false)
  expect(checkboxes().every((checkbox) => checkbox.checked)).toBe(true)
})
