// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProjectFileItem } from '../../../../shared/project-files'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../shared/web-caller-location'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../../shared/web-event-connection'
import type { ChatSession } from '@/stores/session-store'
import { i18next } from '../../i18n'
import { DownloadSessionArtifactsDialog } from './DownloadSessionArtifactsDialog'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session: ChatSession = {
  id: 'session-1',
  projectId: 'project-1',
  title: 'Analysis session',
  cwd: '/workspace',
  status: 'idle',
  messages: [],
  createdAt: 1710000000000,
  updatedAt: 1710000000000
}

const artifacts: ProjectFileItem[] = [
  {
    id: 'artifact-1',
    source: 'artifact',
    sourceFileId: 'artifact-1',
    sourceVersionId: 'artifact-version-1',
    projectId: 'project-1',
    sessionId: 'session-1',
    name: 'report.csv',
    path: 'artifact://report',
    mimeType: 'text/csv',
    size: 1536,
    sortAtMs: 2
  },
  {
    id: 'artifact-2',
    source: 'artifact',
    sourceFileId: 'artifact-2',
    sourceVersionId: 'artifact-version-2',
    projectId: 'project-1',
    sessionId: 'session-1',
    name: 'figure.png',
    path: 'artifact://figure',
    mimeType: 'image/png',
    size: 4096,
    sortAtMs: 1
  }
]

let container: HTMLElement
let root: Root
let readExportFiles: ReturnType<typeof vi.fn>
let saveSessionArtifacts: ReturnType<typeof vi.fn>
let saveManagedFile: ReturnType<typeof vi.fn>

beforeEach(() => {
  readExportFiles = vi.fn().mockResolvedValue(artifacts)
  saveSessionArtifacts = vi.fn().mockResolvedValue({
    saved: true,
    filePaths: ['/downloads/report.csv']
  })
  saveManagedFile = vi.fn().mockResolvedValue({ saved: true })
  ;(window as unknown as { api: unknown }).api = {
    projectFiles: {
      getOverview: vi.fn().mockResolvedValue({
        totalCount: artifacts.length,
        uploadCount: 0,
        artifactCount: artifacts.length,
        artifactGroupCount: 1,
        isIndexComplete: true
      }),
      readExportFiles,
      repairIndex: vi.fn().mockResolvedValue(undefined)
    },
    saveSessionArtifacts,
    saveManagedFile
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
  document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
})

describe('DownloadSessionArtifactsDialog', () => {
  it('downloads the selected immutable versions through the local Web save bridge', async () => {
    document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
    const onClose = vi.fn()
    await act(async () => {
      root.render(<DownloadSessionArtifactsDialog session={session} onClose={onClose} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="download-session-artifacts-confirm"]')
        ?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(saveSessionArtifacts).not.toHaveBeenCalled()
    expect(saveManagedFile).toHaveBeenCalledTimes(2)
    expect(saveManagedFile).toHaveBeenNthCalledWith(1, {
      signal: expect.any(AbortSignal),
      source: 'artifact',
      projectId: 'project-1',
      fileId: 'artifact-1',
      versionId: 'artifact-version-1',
      suggestedName: 'report.csv',
      browserDownload: true
    })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('loads the scoped Artifact selection and reports an incomplete Session on the same dialog', async () => {
    const repairIndex = vi.fn().mockResolvedValue(undefined)
    let sessionIndexComplete = true
    const getOverview = async ({
      sessionId
    }: {
      sessionId?: string
    }): Promise<{ isIndexComplete: boolean }> => ({
      isIndexComplete: sessionId === session.id && sessionIndexComplete
    })
    Object.assign(window.api.projectFiles, { getOverview, repairIndex })
    const render = (value: ChatSession | undefined): Promise<void> =>
      act(async () =>
        root.render(<DownloadSessionArtifactsDialog session={value} onClose={vi.fn()} />)
      )

    await render(session)
    expect(document.body.textContent).toContain('2 of 2 selected')
    expect(repairIndex).not.toHaveBeenCalled()

    await render(undefined)
    sessionIndexComplete = false
    await render(session)
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      'Some files could not be indexed yet.'
    )
    expect(repairIndex).toHaveBeenCalledExactlyOnceWith({ projectId: session.projectId })
    expect(readExportFiles).toHaveBeenCalledExactlyOnceWith({
      projectId: session.projectId,
      sessionId: session.id
    })
  })

  it('translates the incomplete index warning when the language changes without reloading', async () => {
    vi.mocked(window.api.projectFiles.getOverview).mockResolvedValue({
      totalCount: 0,
      uploadCount: 0,
      artifactCount: 0,
      artifactGroupCount: 0,
      isIndexComplete: false
    })
    await act(async () => {
      root.render(<DownloadSessionArtifactsDialog session={session} onClose={vi.fn()} />)
    })

    try {
      await act(async () => i18next.changeLanguage('zh-Hans'))
      expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
        '部分文件尚未完成索引。'
      )
      expect(window.api.projectFiles.repairIndex).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => i18next.changeLanguage('en'))
    }
  })

  it('blocks stale version submission while a reopened session refreshes', async () => {
    const render = async (value: ChatSession | undefined): Promise<void> => {
      await act(async () => {
        root.render(<DownloadSessionArtifactsDialog session={value} onClose={vi.fn()} />)
      })
    }
    await render(session)
    await render(undefined)
    let resolveList!: (files: ProjectFileItem[]) => void
    readExportFiles.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve
        })
    )
    await render(session)
    expect(readExportFiles).toHaveBeenCalledTimes(2)
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="download-session-artifacts-confirm"]'
    )!
    await act(async () => {
      button.click()
    })
    expect(saveSessionArtifacts).not.toHaveBeenCalled()
    expect(button.disabled).toBe(true)
    await act(async () => {
      resolveList([{ ...artifacts[0], sourceVersionId: 'updated-version' }])
    })
    await act(async () => {
      button.click()
    })
    expect(saveSessionArtifacts.mock.calls[0][0].files[0].versionId).toBe('updated-version')
  })

  it('selects every Artifact by default and downloads only the checked rows', async () => {
    const onClose = vi.fn()
    await act(async () => {
      root.render(<DownloadSessionArtifactsDialog session={session} onClose={onClose} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(document.body.textContent).toContain('Download session artifacts')
    expect(document.body.textContent).toContain('2 of 2 selected')
    const dividerClassNames = [...document.body.querySelectorAll<HTMLElement>('div')]
      .map((element) => element.className)
      .filter((className) => className.includes('border-b') || className.includes('border-t'))
    expect(dividerClassNames).toContain(
      'flex shrink-0 items-center justify-between gap-4 border-b border-border-300/90 px-5 py-3.5'
    )
    expect(dividerClassNames).toContain(
      'flex shrink-0 items-center justify-between gap-3 border-t border-border-300/90 px-5 py-3.5'
    )
    expect(document.body.textContent).toContain('report.csv')
    expect(document.body.textContent).toContain('figure.png')
    const checkboxes = [
      ...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    ]
    expect(checkboxes).toHaveLength(2)
    expect(checkboxes.every((checkbox) => checkbox.checked)).toBe(true)

    act(() => checkboxes[1].click())
    expect(document.body.textContent).toContain('1 of 2 selected')

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="download-session-artifacts-confirm"]')
        ?.click()
      await Promise.resolve()
    })

    expect(saveSessionArtifacts).toHaveBeenCalledWith({
      operationId: expect.any(String),
      projectId: 'project-1',
      sessionId: 'session-1',
      files: [
        {
          fileId: 'artifact-1',
          versionId: 'artifact-version-1',
          suggestedName: 'report.csv'
        }
      ]
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('preserves the selection when the same Session receives a live metadata update', async () => {
    await act(async () => {
      root.render(<DownloadSessionArtifactsDialog session={session} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })
    const checkboxes = [
      ...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    ]
    act(() => checkboxes[1].click())
    expect(document.body.textContent).toContain('1 of 2 selected')

    await act(async () => {
      root.render(
        <DownloadSessionArtifactsDialog
          session={{ ...session, title: 'Analysis session updated', status: 'running' }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(readExportFiles).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('1 of 2 selected')
  })

  it('offers Retry when the Artifact snapshot cannot be loaded', async () => {
    readExportFiles
      .mockReset()
      .mockRejectedValueOnce(new Error('file index unavailable'))
      .mockResolvedValueOnce(artifacts)
    await act(async () => {
      root.render(<DownloadSessionArtifactsDialog session={session} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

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
    expect(document.body.textContent).toContain('2 of 2 selected')
  })

  it('keeps only failed Artifacts selected after a partial batch export', async () => {
    const onClose = vi.fn()
    saveSessionArtifacts.mockResolvedValue({
      saved: true,
      filePaths: ['/downloads/report.csv'],
      failures: [{ fileId: 'artifact-2', suggestedName: 'figure.png', message: 'disk full' }]
    })
    await act(async () => {
      root.render(<DownloadSessionArtifactsDialog session={session} onClose={onClose} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="download-session-artifacts-confirm"]')
        ?.click()
      await Promise.resolve()
    })

    const checkboxes = [
      ...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    ]
    expect(checkboxes.map((checkbox) => checkbox.checked)).toEqual([false, true])
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      'Downloaded 1 of 2 artifacts. 1 failed.'
    )
    expect(onClose).not.toHaveBeenCalled()
  })

  it('refuses to close while a download is in flight', async () => {
    let resolveSave: ((result: unknown) => void) | undefined
    saveSessionArtifacts.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve
        })
    )
    const onClose = vi.fn()
    await act(async () => {
      root.render(<DownloadSessionArtifactsDialog session={session} onClose={onClose} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="download-session-artifacts-confirm"]')
        ?.click()
      await Promise.resolve()
    })

    const closeButton = document.body.querySelector<HTMLButtonElement>('button[aria-label="Close"]')
    const cancelButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'Cancel'
    )
    expect(closeButton?.disabled).toBe(true)
    expect(cancelButton?.disabled).toBe(true)
    act(() => closeButton?.click())
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      resolveSave?.({ saved: false })
      await Promise.resolve()
    })
    expect(closeButton?.disabled).toBe(false)
    expect(cancelButton?.disabled).toBe(false)
  })
})

it('keeps only unfinished files selected after a cancelled batch', async () => {
  const onClose = vi.fn()
  saveSessionArtifacts.mockResolvedValueOnce({
    saved: true,
    cancelled: true,
    filePaths: ['/downloads/report.csv'],
    completedFileIds: ['artifact-1']
  })
  await act(async () => {
    root.render(<DownloadSessionArtifactsDialog session={session} onClose={onClose} />)
  })
  await act(async () => {
    document.body
      .querySelector<HTMLButtonElement>('[data-testid="download-session-artifacts-confirm"]')
      ?.click()
    await Promise.resolve()
  })
  expect(onClose).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain(
    'Download cancelled. Completed files were kept; remaining files stay selected.'
  )
  const checkboxes = [...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
  expect(checkboxes[0].checked).toBe(false)
  expect(checkboxes[1].checked).toBe(true)
})
