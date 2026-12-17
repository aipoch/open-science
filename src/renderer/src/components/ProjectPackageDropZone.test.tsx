// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectPackageDropZone } from './ProjectPackageDropZone'
import { WorkspacePackageDropZone } from './WorkspacePackageDropZone'
import { usePackageOperationStore } from '@/stores/package-operation-store'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../shared/web-event-connection'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../shared/web-caller-location'
import { useFileDropZone } from '@/hooks/useFileDropZone'
import { createPortal } from 'react-dom'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ActiveTransferOwner } from '../../../main/uploads/active-transfer-owner'
import { useWorkspaceComposerController } from '@/pages/workspace/workspace-composer-controller'
import { WorkspaceComposerDraftsProvider } from '@/pages/workspace/workspace-composer-drafts'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (text: string, values?: { project: string }) =>
      text.replace('{{project}}', values?.project ?? '')
  })
}))
const importPackage = vi.fn(async () => null)
const stageLocalFile = vi.fn(async (file: File) => ({ path: `/uploads/${file.name}` }))
beforeEach(() => {
  importPackage.mockClear()
  stageLocalFile.mockClear()
  vi.stubGlobal('api', { sessions: { importPackage }, uploads: { stageLocalFile } })
  usePackageOperationStore.setState({ operation: null, open: false })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
  document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
})
const drop = (target: Element, names: string[]): void => {
  fireEvent.drop(target, {
    dataTransfer: {
      types: ['Files'],
      files: names.map((name) => new File(['fixture'], name))
    }
  })
}
const paste = (target: Element, names: string[]): boolean =>
  fireEvent.paste(target, {
    clipboardData: {
      types: ['Files'],
      files: names.map((name) => new File(['fixture'], name))
    }
  })
const mount = (canImport = true, canAttach = true): ReturnType<typeof vi.fn> => {
  const attach = vi.fn()
  render(
    <ProjectPackageDropZone
      projectId="target"
      projectName="Research"
      canImport={canImport}
      canAttach={canAttach}
      onFiles={attach}
      data-testid="workspace"
    >
      <div data-testid="composer" onDrop={attach} />
    </ProjectPackageDropZone>
  )
  return attach
}
it('routes a package dropped on the composer to the current Project, without attaching it', async () => {
  const attach = mount()
  drop(screen.getByTestId('composer'), ['research.SCIENCE'])
  expect(importPackage).toHaveBeenCalledWith({ projectId: 'target' }, expect.any(File))
  expect(attach).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(importPackage).toHaveBeenCalledTimes(1))
})
it('stages ordinary file drops exactly once before nested targets', () => {
  const attach = mount()
  drop(screen.getByTestId('composer'), ['data.csv'])
  expect(attach).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ name: 'data.csv' })])
  expect(importPackage).not.toHaveBeenCalled()
})

it('does not report storage exhaustion when a real directory is dropped on the composer', async () => {
  const storageRoot = await mkdtemp(join(tmpdir(), 'composer-directory-drop-'))
  const sourcePath = join(storageRoot, 'raw-data')
  await mkdir(sourcePath)
  await writeFile(join(storageRoot, 'existing.txt'), 'kept')
  const owner = new ActiveTransferOwner(storageRoot)
  const uploadApi = {
    stageLocalFile: (file: File, request: Parameters<typeof owner.beginTransfer>[0]) =>
      owner.stageLocalFile({ ...request, sourcePath: join(storageRoot, file.name) }),
    beginTransfer: owner.beginTransfer.bind(owner),
    appendTransfer: owner.appendTransfer.bind(owner),
    getTransferStatus: owner.getTransferStatus.bind(owner),
    finishTransfer: owner.finishTransfer.bind(owner),
    abortTransfer: owner.abortTransfer.bind(owner),
    deleteUpload: async () => {}
  }
  const Composer = (): React.JSX.Element => {
    const composer = useWorkspaceComposerController({
      currentDraftKey: 'directory-drop',
      newConversationDraftKey: 'new:project',
      activeProjectId: 'project',
      activeSession: { id: 'directory-drop', projectId: 'project' },
      pendingCustomizePrefill: undefined,
      onCustomizePrefillApplied: () => {},
      historyEntries: [],
      historyPolicy: {
        catalogSkillIds: new Set(),
        allowedSkillIds: undefined,
        skillCatalogReady: true,
        refreshSkillCatalog: false,
        specialistCatalogReady: true,
        specialistId: undefined,
        loadSkills: async () => {},
        loadSpecialists: async () => {}
      },
      canStageAttachments: true,
      supportsImageInput: true,
      uploads: uploadApi
    })
    return (
      <ProjectPackageDropZone canImport={false} canAttach onFiles={composer.actions.stageFiles}>
        <div data-testid="directory-composer" />
        <div data-testid="upload-error">{composer.view.error}</div>
        <div data-testid="upload-transfers">{JSON.stringify(composer.view.transfers)}</div>
        <div data-testid="uploaded-files">
          {composer.view.attachments.map((attachment) => attachment.originalName).join(',')}
        </div>
      </ProjectPackageDropZone>
    )
  }
  try {
    render(
      <WorkspaceComposerDraftsProvider>
        <Composer />
      </WorkspaceComposerDraftsProvider>
    )
    fireEvent.drop(screen.getByTestId('directory-composer'), {
      dataTransfer: { types: ['Files'], files: [new File(['kept'], 'existing.txt')] }
    })
    await vi.waitFor(() =>
      expect(screen.getByTestId('uploaded-files').textContent).toBe('existing.txt')
    )
    // Native directory drops expose a File plus a directory entry, rather than child files.
    const file = new File([], 'raw-data')
    fireEvent.drop(screen.getByTestId('directory-composer'), {
      dataTransfer: {
        types: ['Files'],
        files: [file],
        items: [
          {
            kind: 'file',
            getAsFile: () => file,
            webkitGetAsEntry: () => ({ isDirectory: true, isFile: false, name: file.name })
          }
        ]
      }
    })
    await vi.waitFor(() => {
      expect(screen.getByTestId('upload-transfers').textContent).not.toMatch(/queued|uploading/)
    })
    expect(screen.getByTestId('upload-error').textContent).toBe('')
    expect(screen.getByRole('status').textContent).toBe(
      'Folders cannot be attached. Select files inside the folder instead. No files were added.'
    )
    expect(screen.getByTestId('upload-transfers').textContent).toBe('[]')
    expect(screen.getByTestId('uploaded-files').textContent).toBe('existing.txt')
  } finally {
    cleanup()
    await rm(storageRoot, { recursive: true, force: true })
  }
})

it.each([
  ['raw-data'],
  ['raw-data', 'data.csv'],
  ['data.csv', 'raw-data'],
  ['raw-data.science'],
  ['research.science', 'raw-data']
])('rejects the complete native batch containing a folder: %j', (...names) => {
  const attach = mount()
  const target = screen.getByTestId('composer')
  const files = names.map((name) => new File([], name))
  const dataTransfer = {
    types: ['Files'],
    files,
    items: files.map((file) => ({
      kind: 'file',
      webkitGetAsEntry: () => ({ isDirectory: file.name.startsWith('raw-data') })
    }))
  }
  fireEvent.dragEnter(target, { dataTransfer })
  expect(screen.getByText('Drop files to attach or import a .science package')).toBeTruthy()
  expect(fireEvent.drop(target, { dataTransfer })).toBe(false)
  expect(attach).not.toHaveBeenCalled()
  expect(importPackage).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toContain('Folders cannot be attached.')
  expect(screen.queryByText('Drop files to attach or import a .science package')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByRole('status')).toBeNull()
  drop(target, ['data.csv'])
  expect(attach).toHaveBeenCalledOnce()
})

it.each(['file', 'unavailable'])(
  'accepts empty extensionless files when the native entry is %s',
  (entryKind) => {
    const attach = mount()
    const file = new File([], 'README')
    fireEvent.drop(screen.getByTestId('composer'), {
      dataTransfer: {
        types: ['Files'],
        files: [file],
        items: [
          {
            kind: 'file',
            webkitGetAsEntry: () => (entryKind === 'file' ? { isDirectory: false } : null)
          }
        ]
      }
    })
    expect(attach).toHaveBeenCalledExactlyOnceWith([file])
    expect(screen.queryByRole('status')).toBeNull()
  }
)
it.each([
  ['first.science', 'second.science'],
  ['first.science', 'data.csv']
])('rejects the entire mixed or multiple package drop: %s, %s', (...names) => {
  const attach = mount()
  drop(screen.getByTestId('composer'), names)
  expect(importPackage).not.toHaveBeenCalled()
  expect(attach).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toContain('Drop one .science file')
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByRole('status')).toBeNull()
})
it('rejects package drops into an unavailable Project', () => {
  const attach = mount(false)
  drop(screen.getByTestId('composer'), ['study.science'])
  expect(attach).not.toHaveBeenCalled()
  expect(importPackage).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toContain('unavailable')
})
it('routes a package pasted in the composer to the current Project, without attaching it', async () => {
  const attach = mount()
  expect(paste(screen.getByTestId('composer'), ['research.SCIENCE'])).toBe(false)
  await vi.waitFor(() =>
    expect(importPackage).toHaveBeenCalledExactlyOnceWith(
      { projectId: 'target' },
      '/uploads/research.SCIENCE',
      { stagedUpload: true }
    )
  )
  expect(stageLocalFile).toHaveBeenCalledExactlyOnceWith(
    expect.any(File),
    expect.objectContaining({ name: 'research.SCIENCE' })
  )
  expect(attach).not.toHaveBeenCalled()
})
it.each([
  ['first.science', 'second.science'],
  ['first.science', 'data.csv']
])('rejects the entire mixed or multiple package paste: %s, %s', (...names) => {
  const attach = mount()
  expect(paste(screen.getByTestId('composer'), names)).toBe(false)
  expect(importPackage).not.toHaveBeenCalled()
  expect(attach).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toContain('Paste one .science file')
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByRole('status')).toBeNull()
})
it('rejects package pastes into an unavailable Project', () => {
  const attach = mount(false)
  expect(paste(screen.getByTestId('composer'), ['study.science'])).toBe(false)
  expect(attach).not.toHaveBeenCalled()
  expect(importPackage).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toContain('unavailable')
})
it('claims a package paste before the composer paste handler sees it', async () => {
  const attach = vi.fn()
  const composerPaste = vi.fn()
  render(
    <ProjectPackageDropZone
      projectId="target"
      projectName="Research"
      canImport
      canAttach
      onFiles={attach}
    >
      <div data-testid="composer" onPaste={composerPaste} />
    </ProjectPackageDropZone>
  )
  expect(paste(screen.getByTestId('composer'), ['study.science'])).toBe(false)
  expect(composerPaste).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(importPackage).toHaveBeenCalledOnce())
  expect(attach).not.toHaveBeenCalled()
})
it('leaves ordinary file pastes to the composer', () => {
  const attach = mount()
  expect(paste(screen.getByTestId('composer'), ['data.csv'])).toBe(true)
  expect(importPackage).not.toHaveBeenCalled()
  expect(attach).not.toHaveBeenCalled()
  expect(screen.queryByRole('status')).toBeNull()
})
it('ignores package pastes outside the Project DOM', () => {
  render(
    <ProjectPackageDropZone projectId="target" projectName="Research" canImport>
      {createPortal(<div data-testid="paste-modal" />, document.body)}
    </ProjectPackageDropZone>
  )
  expect(paste(screen.getByTestId('paste-modal'), ['study.science'])).toBe(true)
  expect(importPackage).not.toHaveBeenCalled()
  expect(screen.queryByRole('status')).toBeNull()
})
it('does not claim package pastes on remote Web', () => {
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
  mount()
  expect(paste(screen.getByTestId('composer'), ['study.science'])).toBe(true)
  expect(importPackage).not.toHaveBeenCalled()
})
it('opens existing progress instead of starting another operation', () => {
  usePackageOperationStore.setState({
    operation: {
      id: 'busy',
      kind: 'export',
      state: 'running',
      progress: { phase: 'copying' }
    }
  })
  mount()
  drop(screen.getByTestId('composer'), ['study.science'])
  expect(importPackage).not.toHaveBeenCalled()
  expect(usePackageOperationStore.getState().open).toBe(true)
})
it('ignores portal drops outside the Project DOM', () => {
  render(
    <ProjectPackageDropZone projectId="target" projectName="Research" canImport>
      {createPortal(<div data-testid="modal" />, document.body)}
    </ProjectPackageDropZone>
  )
  drop(screen.getByTestId('modal'), ['study.science'])
  expect(importPackage).not.toHaveBeenCalled()
})
it('does not advertise desktop import on remote Web', () => {
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
  mount()
  fireEvent.dragEnter(screen.getByTestId('composer'), { dataTransfer: { types: ['Files'] } })
  expect(screen.getByText('Drop files to attach')).toBeTruthy()
  expect(screen.queryByText(/import a .science/)).toBeNull()
  drop(screen.getByTestId('composer'), ['study.science'])
  expect(importPackage).not.toHaveBeenCalled()
})
it('uses neutral hover feedback when protected drag data has no filenames', () => {
  mount()
  const target = screen.getByTestId('composer')
  fireEvent.dragEnter(target, { dataTransfer: { types: ['text/plain'] } })
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.dragEnter(target, { dataTransfer: { types: ['Files'] } })
  expect(screen.getByText('Drop files to attach or import a .science package')).toBeTruthy()
  drop(target, ['data.csv'])
  expect(screen.queryByRole('status')).toBeNull()
})

it('clears a nested attachment overlay when the Project captures its drop', async () => {
  const attach = vi.fn()
  const Composer = (): React.JSX.Element => {
    const { isDragging, dropZoneProps } = useFileDropZone({ enabled: true, onFiles: attach })
    return <div {...dropZoneProps} data-testid="nested-composer" data-dragging={isDragging} />
  }
  render(
    <ProjectPackageDropZone projectId="target" projectName="Research" canImport>
      <Composer />
    </ProjectPackageDropZone>
  )
  const composer = screen.getByTestId('nested-composer')
  fireEvent.dragEnter(composer, { dataTransfer: { types: ['Files'] } })
  expect(composer.getAttribute('data-dragging')).toBe('true')
  drop(composer, ['research.science'])
  expect(composer.getAttribute('data-dragging')).toBe('false')
  expect(attach).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(importPackage).toHaveBeenCalledOnce())
})

it.each(['data.csv', 'paper.pdf', 'image.png'])(
  'accepts %s on conversation blank space',
  (name) => {
    const attach = mount()
    drop(screen.getByTestId('workspace'), [name])
    expect(attach).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ name })])
    expect(importPackage).not.toHaveBeenCalled()
  }
)

it('rejects ordinary files when attachments are unavailable while retaining package import', () => {
  const attach = mount(true, false)
  drop(screen.getByTestId('workspace'), ['data.csv'])
  expect(attach).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toContain('Files cannot be attached right now.')
  drop(screen.getByTestId('workspace'), ['research.science'])
  expect(importPackage).toHaveBeenCalledOnce()
  expect(screen.queryByRole('status')).toBeNull()
})

it('prevents native navigation on an unavailable drop without claiming an accepted action', () => {
  const attach = mount(false, false)
  const target = screen.getByTestId('workspace')
  const dataTransfer = { types: ['Files'], files: [new File([''], 'data.csv')], dropEffect: 'copy' }
  fireEvent.dragOver(target, { dataTransfer })
  expect(dataTransfer.dropEffect).toBe('none')
  expect(screen.queryByText('Drop files to attach')).toBeNull()
  expect(fireEvent.drop(target, { dataTransfer })).toBe(false)
  expect(attach).not.toHaveBeenCalled()
})

it.each(['blur', 'dragend', 'drop'])('clears the overlay on window %s', (type) => {
  mount()
  fireEvent.dragEnter(screen.getByTestId('workspace'), { dataTransfer: { types: ['Files'] } })
  expect(screen.getByText('Drop files to attach or import a .science package')).toBeTruthy()
  fireEvent(type === 'blur' ? window : document, new Event(type, { bubbles: true }))
  expect(screen.queryByText('Drop files to attach or import a .science package')).toBeNull()
})

it('keeps the overlay across children and clears when leaving the conversation', () => {
  mount()
  const dataTransfer = { types: ['Files'] }
  const workspace = screen.getByTestId('workspace')
  const composer = screen.getByTestId('composer')
  fireEvent.dragEnter(workspace, { dataTransfer })
  fireEvent.dragEnter(composer, { dataTransfer })
  fireEvent.dragLeave(composer, { dataTransfer })
  expect(screen.getByText('Drop files to attach or import a .science package')).toBeTruthy()
  fireEvent.dragLeave(workspace, { dataTransfer })
  expect(screen.queryByText('Drop files to attach or import a .science package')).toBeNull()
})

it('ignores ordinary file drags and drops in portal dialogs', () => {
  const attach = vi.fn()
  render(
    <ProjectPackageDropZone
      projectId="target"
      projectName="Research"
      canImport
      canAttach
      onFiles={attach}
    >
      {createPortal(<div data-testid="portal" />, document.body)}
    </ProjectPackageDropZone>
  )
  const portal = screen.getByTestId('portal')
  fireEvent.dragEnter(portal, { dataTransfer: { types: ['Files'] } })
  expect(screen.queryByText('Drop files to attach or import a .science package')).toBeNull()
  drop(portal, ['data.csv'])
  expect(attach).not.toHaveBeenCalled()
})

it.each(['blur', 'dragend', 'drop'])('clears the destination-free overlay on %s', (type) => {
  render(<ProjectPackageDropZone canImport data-testid="home" />)
  fireEvent.dragEnter(screen.getByTestId('home'), { dataTransfer: { types: ['Files'] } })
  expect(screen.getByText('Drop a .science file to import')).toBeTruthy()
  fireEvent(type === 'blur' ? window : document, new Event(type, { bubbles: true }))
  expect(screen.queryByText('Drop a .science file to import')).toBeNull()
})

it('does not enable destination-free desktop import on remote Web', () => {
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
  render(<ProjectPackageDropZone canImport data-testid="home" />)
  const home = screen.getByTestId('home')
  const dataTransfer = { types: ['Files'], dropEffect: 'copy' }
  fireEvent.dragEnter(home, { dataTransfer })
  fireEvent.dragOver(home, { dataTransfer })
  expect(dataTransfer.dropEffect).toBe('none')
  expect(screen.queryByText('Drop a .science file to import')).toBeNull()
  drop(home, ['research.science'])
  expect(importPackage).not.toHaveBeenCalled()
})

it('advertises and routes package import on local Web through chunk staging', async () => {
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
  const beginTransfer = vi.fn(async () => ({
    transferId: 'transfer',
    name: 'study.science',
    receivedBytes: 0,
    totalBytes: 7
  }))
  const appendTransfer = vi.fn(async (request: { offset: number; chunk: Uint8Array }) => ({
    transferId: 'transfer',
    name: 'study.science',
    receivedBytes: request.offset + request.chunk.byteLength,
    totalBytes: 7
  }))
  const deleteUpload = vi.fn(async () => {})
  const webImportPackage = vi.fn(async () => ({
    imported: { projectId: 'target', sessionId: 'imported' }
  }))
  vi.stubGlobal('api', {
    sessions: { importPackage: webImportPackage, packageOperation: vi.fn(async () => null) },
    uploads: {
      beginTransfer,
      appendTransfer,
      getTransferStatus: vi.fn(async () => null),
      finishTransfer: vi.fn(async () => ({ path: '/uploads/study.science' })),
      abortTransfer: vi.fn(async () => {}),
      deleteUpload
    },
    projects: { list: vi.fn(async () => []) }
  })
  mount()
  fireEvent.dragEnter(screen.getByTestId('composer'), { dataTransfer: { types: ['Files'] } })
  expect(screen.getByText('Drop files to attach or import a .science package')).toBeTruthy()
  drop(screen.getByTestId('composer'), ['study.science'])
  await vi.waitFor(() =>
    expect(webImportPackage).toHaveBeenCalledExactlyOnceWith(
      { projectId: 'target' },
      '/uploads/study.science',
      { stagedUpload: true }
    )
  )
  expect(beginTransfer).toHaveBeenCalledOnce()
  expect(deleteUpload).not.toHaveBeenCalled()
})

it('enables destination-free import on local Web', () => {
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
  render(<ProjectPackageDropZone canImport data-testid="home" />)
  const home = screen.getByTestId('home')
  const dataTransfer = { types: ['Files'], dropEffect: 'copy' as const }
  fireEvent.dragEnter(home, { dataTransfer })
  fireEvent.dragOver(home, { dataTransfer })
  expect(dataTransfer.dropEffect).toBe('copy')
  expect(screen.getByText('Drop a .science file to import')).toBeTruthy()
})

it('keeps an explicitly empty Project target unavailable', () => {
  render(<ProjectPackageDropZone projectId="" projectName="" canImport data-testid="invalid" />)
  drop(screen.getByTestId('invalid'), ['study.science'])
  expect(importPackage).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toContain('unavailable')
})

function renderMixed(projectId = 'forest'): {
  attach: ReturnType<typeof vi.fn>
  local: ReturnType<typeof vi.fn>
  view: ReturnType<typeof render>
} {
  const attach = vi.fn()
  const local = vi.fn()
  const view = render(
    <WorkspacePackageDropZone projectId={projectId} projectName="Forest" canImport>
      <div id="left-panel" data-testid="navigation" />
      <div id="main-content">
        <ProjectPackageDropZone projectId={projectId} canImport canAttach onFiles={attach}>
          <div data-testid="draft" />
        </ProjectPackageDropZone>
      </div>
      <div id="right-panel-resizable">
        <div data-testid="preview" />
        <div data-file-drop-owner="" data-testid="local" onDrop={local} />
        <div role="dialog" data-testid="dialog" onDrop={local} />
        {createPortal(<div data-testid="portal" onDrop={local} />, document.body)}
      </div>
    </WorkspacePackageDropZone>
  )
  return { attach, local, view }
}

it('keeps one workspace hint across panes and only attaches to the hit draft', () => {
  const { attach } = renderMixed()
  const draft = screen.getByTestId('draft')
  const preview = screen.getByTestId('preview')
  const hover = { dataTransfer: { types: ['Files'], files: [] } }
  fireEvent.dragEnter(draft, hover)
  const hint = screen.getByTestId('workspace-package-overlay')
  expect(screen.getAllByText(/Drop files to attach/)).toHaveLength(1)
  fireEvent.dragEnter(preview, hover)
  fireEvent.dragLeave(draft, { ...hover, relatedTarget: preview })
  expect(screen.getByTestId('workspace-package-overlay')).toBe(hint)
  expect(hint.textContent).toContain('Forest')
  expect(hint.textContent).not.toContain('attach')
  drop(preview, ['notes.csv'])
  expect(attach).not.toHaveBeenCalled()
  expect(importPackage).not.toHaveBeenCalled()
  drop(draft, ['notes.csv'])
  expect(attach).toHaveBeenCalledTimes(1)
  drop(draft, ['data.science'])
  expect(attach).toHaveBeenCalledTimes(1)
  expect(importPackage).toHaveBeenCalledExactlyOnceWith({ projectId: 'forest' }, expect.any(File))
})
it('leaves navigation, independent file targets, portals and internal transfers alone', () => {
  const { local, attach } = renderMixed()
  for (const id of ['navigation', 'local', 'dialog', 'portal']) {
    const target = screen.getByTestId(id)
    fireEvent.dragOver(target, { dataTransfer: { types: ['Files'] } })
    expect(screen.queryByTestId('workspace-package-overlay')).toBeNull()
    drop(target, ['study.science'])
  }
  expect(local).toHaveBeenCalledTimes(3)
  for (const type of [
    'application/x-open-science-workspace-tab',
    'application/x-open-science-file-mention',
    'application/x-science-package-attachment',
    'application/x-open-science-annotation'
  ]) {
    const dataTransfer = { types: ['Files', type], files: [new File([], 'study.science')] }
    fireEvent.dragEnter(screen.getByTestId('draft'), { dataTransfer })
    fireEvent.drop(screen.getByTestId('draft'), { dataTransfer })
  }
  expect(attach).not.toHaveBeenCalled()
  expect(importPackage).not.toHaveBeenCalled()
})
it('uses readable names only for feedback and rejects whole invalid batches before import', () => {
  renderMixed()
  const preview = screen.getByTestId('preview')
  const file = new File([], 'study.SCIENCE')
  fireEvent.dragOver(preview, { dataTransfer: { types: ['Files'], files: [file] } })
  expect(screen.getByText('Drop to import the Session package')).toBeTruthy()
  fireEvent.drop(preview, {
    dataTransfer: {
      types: ['Files'],
      files: [file],
      items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }]
    }
  })
  expect(screen.getByRole('status').textContent).toContain('Folders cannot')
  drop(preview, ['study.science', 'notes.csv'])
  expect(screen.getByRole('status').textContent).toContain('Drop one .science')
  expect(importPackage).not.toHaveBeenCalled()
})

it('rejects a drop if the destination changed during the drag and clears on blur', () => {
  const { view } = renderMixed()
  const hover = { dataTransfer: { types: ['Files'], files: [] } }
  fireEvent.dragOver(screen.getByTestId('preview'), hover)
  expect(screen.getByTestId('workspace-package-overlay')).toBeTruthy()
  fireEvent.blur(window)
  expect(screen.queryByTestId('workspace-package-overlay')).toBeNull()

  fireEvent.dragEnter(screen.getByTestId('preview'), hover)
  view.rerender(
    <WorkspacePackageDropZone projectId="river" projectName="River" canImport>
      <div id="main-content" data-testid="empty" />
    </WorkspacePackageDropZone>
  )
  const empty = screen.getByTestId('empty')
  fireEvent.dragOver(empty, hover)
  expect(screen.queryByTestId('workspace-package-overlay')).toBeNull()
  drop(empty, ['study.science'])
  expect(importPackage).not.toHaveBeenCalled()
  fireEvent.dragEnter(empty, hover)
  expect(screen.getByTestId('workspace-package-overlay').textContent).toContain('River')
  drop(empty, ['study.science'])
  expect(importPackage).toHaveBeenCalledExactlyOnceWith({ projectId: 'river' }, expect.any(File))
})
