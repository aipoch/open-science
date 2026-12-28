// @vitest-environment jsdom
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../../shared/web-event-connection'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../shared/web-caller-location'
import { fireEvent, waitFor } from '@testing-library/react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { createInitialSessionState, type ChatSession } from '@/stores/session-store'
import type { PreviewToolItem } from '@/stores/preview-workbench-store'
import type { ProjectFileItem } from '../../../../shared/project-files'

const createSession = (overrides: Partial<ChatSession> = {}): ChatSession => ({
  id: 'session-1',
  projectId: 'default',
  title: 'Analysis session',
  cwd: '/workspace',
  status: 'idle',
  messages: [],
  createdAt: 1710000000000,
  updatedAt: 1710000000000,
  ...overrides
})

const createArtifactFile = (overrides: Partial<ProjectFileItem> = {}): ProjectFileItem => ({
  id: 'file-1',
  source: 'artifact',
  sourceFileId: 'logical-1',
  sourceVersionId: 'version-1',
  projectId: 'default',
  sessionId: 'session-1',
  name: 'sin.png',
  path: '/workspace/sin.png',
  mimeType: 'image/png',
  size: 1024,
  sortAtMs: 1710000000000,
  ...overrides
})

const createItem = (overrides: Partial<PreviewToolItem> = {}): PreviewToolItem => ({
  id: 'tool:session-1:artifacts',
  projectId: 'default',
  sessionId: 'session-1',
  title: 'Session artifacts',
  type: 'tool',
  toolKind: 'session-artifacts',
  ...overrides
})

const emptyOverview = {
  totalCount: 0,
  uploadCount: 0,
  artifactCount: 0,
  artifactGroupCount: 0,
  isIndexComplete: true
}

const overviewWithIncompleteSibling: Window['api']['projectFiles']['getOverview'] = async ({
  sessionId
}) => ({ ...emptyOverview, isIndexComplete: sessionId === 'session-1' })

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  window.api = {
    projectFiles: {
      getOverview: vi.fn().mockResolvedValue(emptyOverview),
      listFiles: vi.fn().mockResolvedValue({ items: [], totalCount: 0 }),
      readExportFiles: vi.fn(),
      resolveFile: vi.fn(),
      listArtifactGroups: vi.fn().mockResolvedValue({ items: [], totalCount: 0 }),
      repairIndex: vi.fn().mockResolvedValue(undefined),
      onChanged: vi.fn(() => () => undefined)
    },
    artifacts: {
      readPreview: vi.fn().mockResolvedValue({
        content: 'ZmFrZS1pbWFnZQ==',
        encoding: 'base64',
        size: 10,
        truncated: false
      })
    }
  } as unknown as Window['api']
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  container.remove()
  vi.restoreAllMocks()
})

const renderView = async (
  options: {
    session?: ChatSession
    files?: ProjectFileItem[]
    withSaveSessionArtifacts?: boolean
  } = {}
): Promise<void> => {
  const { useSessionStore } = await import('@/stores/session-store')
  const { SessionArtifactsPreview } = await import('./SessionArtifactsPreview')

  useSessionStore.setState({
    ...createInitialSessionState(),
    sessions: options.session ? [options.session] : []
  })
  usePreviewWorkbenchStore.setState({
    ...usePreviewWorkbenchStore.getState(),
    expandedToolItemId: null
  })

  const files = options.files ?? []
  vi.mocked(window.api.projectFiles.listFiles).mockResolvedValue({
    items: files,
    totalCount: files.length
  })
  if (options.withSaveSessionArtifacts) {
    Object.assign(window.api, { saveSessionArtifacts: vi.fn() })
  }

  root = createRoot(container)
  await act(async () => {
    root.render(<SessionArtifactsPreview item={createItem()} />)
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('SessionArtifactsPreview', () => {
  it('lists the Session Artifacts with the indexed file count', async () => {
    await renderView({
      session: createSession(),
      files: [createArtifactFile(), createArtifactFile({ id: 'file-2', name: 'cos.png' })]
    })

    expect(window.api.projectFiles.listFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'default',
        collection: { kind: 'sessionArtifacts', sessionId: 'session-1' },
        limit: 20
      })
    )
    expect(container.querySelector('[data-testid="session-artifacts-view"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="session-artifacts-count"]')?.textContent).toBe(
      '2 files'
    )
  })

  it('searches the same collection by filename after the query settles', async () => {
    await renderView({ session: createSession(), files: [createArtifactFile()] })

    const input = container.querySelector<HTMLInputElement>('input')
    expect(input).not.toBeNull()
    await act(async () => {
      fireEvent.change(input!, { target: { value: 'sin' } })
    })

    await waitFor(
      () => {
        expect(window.api.projectFiles.listFiles).toHaveBeenCalledWith(
          expect.objectContaining({
            collection: { kind: 'sessionArtifacts', sessionId: 'session-1' },
            search: { filenameContains: 'sin' }
          })
        )
      },
      { timeout: 2000 }
    )
  })

  it('opens bulk download to local Web users with the managed-file save adapter', async () => {
    document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
    try {
      Object.assign(window.api, { saveManagedFile: vi.fn() })
      await renderView({ session: createSession(), files: [createArtifactFile()] })
      expect(
        container.querySelector('[data-testid="session-artifacts-download-all"]')
      ).not.toBeNull()
    } finally {
      document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
      document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
    }
  })

  it('hides the bulk download until the Session exports are available', async () => {
    await renderView({ session: createSession(), files: [createArtifactFile()] })

    expect(container.querySelector('[data-testid="session-artifacts-download-all"]')).toBeNull()
  })

  it('shows the bulk download when Session exports are available', async () => {
    await renderView({
      session: createSession(),
      files: [createArtifactFile()],
      withSaveSessionArtifacts: true
    })
    expect(container.querySelector('[data-testid="session-artifacts-download-all"]')).not.toBeNull()
  })

  it('shows the empty state for a healthy Session when another Session is incomplete', async () => {
    vi.mocked(window.api.projectFiles.getOverview).mockImplementation(overviewWithIncompleteSibling)
    await renderView({ session: createSession() })

    expect(container.textContent).toContain('No artifacts yet')
    expect(container.textContent).toContain('Generated files from this Session will appear here.')
  })

  it('warns about an incomplete index instead of showing the empty state', async () => {
    vi.mocked(window.api.projectFiles.getOverview).mockResolvedValue({
      totalCount: 0,
      uploadCount: 0,
      artifactCount: 0,
      artifactGroupCount: 0,
      isIndexComplete: false
    })
    await renderView({ session: createSession() })
    await waitFor(() =>
      expect(container.textContent).toContain('Some files could not be indexed yet.')
    )
    expect(container.textContent).not.toContain('No artifacts yet')

    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Retry'
    )
    expect(retry).not.toBeNull()
    await act(async () => {
      retry!.click()
      await Promise.resolve()
    })
    expect(vi.mocked(window.api.projectFiles.repairIndex)).toHaveBeenCalled()
  })

  it('explains unsupported legacy artifacts without offering an ineffective repair', async () => {
    vi.mocked(window.api.projectFiles.getOverview).mockResolvedValue({
      totalCount: 0,
      uploadCount: 0,
      artifactCount: 0,
      artifactGroupCount: 0,
      isIndexComplete: false,
      onlyUnsupportedLegacyArtifacts: true
    })
    await renderView({ session: createSession() })
    await waitFor(() =>
      expect(container.textContent).toContain('This version cannot index some older artifacts.')
    )
    expect(container.textContent).not.toContain('Retry')
    expect(container.textContent).not.toContain('No artifacts yet')
  })

  it('shows the empty state only after the overview confirms the index', async () => {
    let releaseOverview: (() => void) | undefined
    vi.mocked(window.api.projectFiles.getOverview).mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseOverview = () =>
            resolve({
              totalCount: 0,
              uploadCount: 0,
              artifactCount: 0,
              artifactGroupCount: 0,
              isIndexComplete: true
            })
        })
    )
    await renderView({ session: createSession() })

    // The file query finished, but the index status is still pending: keep loading.
    expect(container.textContent).toContain('Loading…')
    expect(container.textContent).not.toContain('No artifacts yet')

    await act(async () => {
      releaseOverview?.()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('No artifacts yet')
  })

  it('retries the Session overview after a read failure even with an incomplete sibling', async () => {
    vi.mocked(window.api.projectFiles.getOverview)
      .mockRejectedValueOnce(new Error('overview unavailable'))
      .mockImplementation(overviewWithIncompleteSibling)
    await renderView({ session: createSession() })
    await waitFor(() => expect(container.textContent).toContain('Could not load project files'))
    expect(container.textContent).not.toContain('No artifacts yet')

    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Retry'
    )
    expect(retry).not.toBeNull()
    await act(async () => {
      retry!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(container.textContent).toContain('No artifacts yet'))
  })

  it('offers a retry that re-reads the collection after a load error', async () => {
    vi.mocked(window.api.projectFiles.listFiles).mockRejectedValueOnce(
      new Error('index unavailable')
    )
    await renderView({ session: createSession() })

    expect(container.textContent).toContain('index unavailable')
    expect(vi.mocked(window.api.projectFiles.listFiles).mock.calls.length).toBe(1)

    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Retry'
    )
    expect(retry).not.toBeNull()
    await act(async () => {
      retry!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(vi.mocked(window.api.projectFiles.listFiles).mock.calls.length).toBeGreaterThan(1)
  })
})
