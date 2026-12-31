import { packagePreviewId } from '@/pages/workspace/preview-file-item'
import { parseReferences } from './package-note-references'
import { changeNote, noteText, noteView } from './source-editor/test-helpers'
import { ImportedSessionControls } from '@/pages/workspace/ImportedSessionActions'
import { previewLeaveGuards } from '@/stores/preview-leave-guard'
import { useSessionStore } from '@/stores/session-store'
import {
  emptyWorkspaceTabs,
  openWorkspaceTab,
  previewTab,
  removeWorkspaceTab,
  sessionTab,
  useWorkspaceTabs,
  type WorkspaceTabs
} from '@/stores/workspace-tabs-store'
import { packageGuideId } from '@/lib/package-attachments/package-attachment-actions'
import { PreviewToolContent } from '@/pages/workspace/previews/PreviewToolContent'
import type { PackageAttachmentGroup } from '../../../shared/package-attachment'
import { ApplicationStartup } from './ApplicationStartup'
import { useNavigationStore } from '@/stores/navigation-store'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../shared/web-event-connection'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../shared/web-caller-location'
// @vitest-environment jsdom
import { fireEvent, getByRole, queryByRole, queryByText, waitFor } from '@testing-library/dom'
import { StrictMode, act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import {
  SessionPackageOperation,
  PackageExportProgressButton,
  PackageOperationIndicator
} from './SessionPackageOperation'
import { PackageNoteEditor } from './PackageNoteEditor'
import { PackageNoteMarkdown } from '@/pages/workspace/previews/PackageNoteMarkdown'
import { sessionExportLocked, usePackageOperationStore } from '@/stores/package-operation-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useTeamCaseStore } from '@/stores/team-cases-store'
import {
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  PACKAGE_NOTE_INLINE_BYTES
} from '../../../shared/package-attachment'
import type {
  PackageOperationRequest,
  PackageOperationSnapshot
} from '../../../shared/session-package'

vi.mock('@/lib/acp/useWorkspaceAgentRuntime', () => ({
  drainWorkspaceRuntimeEventsForPersistence: vi.fn(async () => undefined)
}))
vi.mock('@/lib/session-persistence/session-persistence', () => ({
  flushSessionPersistence: vi.fn(async () => undefined)
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
const snapshot: PackageOperationSnapshot = {
  id: 'operation-1',
  kind: 'export',
  session: { projectId: 'p', sessionId: 's' },
  state: 'awaiting-selection',
  progress: { phase: 'selecting' },
  files: [
    {
      storageKey: 'artifacts/p/s/small',
      filename: 'plot.png',
      sizeBytes: 1024,
      groupId: 'plot',
      source: 'artifact',
      versionNumber: 1,
      dependentFiles: []
    },
    {
      storageKey: 'artifacts/p/s/large',
      filename: 'result.csv',
      sizeBytes: 512 * 1024 ** 2,
      groupId: 'result',
      source: 'artifact',
      versionNumber: 1,
      dependentFiles: ['Notebook run-1']
    },
    {
      storageKey: 'artifacts/p/s/oversized',
      filename: 'raw.bin',
      sizeBytes: 32 * 1024 ** 3 + 1,
      groupId: 'raw',
      source: 'artifact',
      versionNumber: 1,
      dependentFiles: []
    }
  ]
}
const button = (text: string): HTMLButtonElement => {
  const buttons = [...document.querySelectorAll('button')]
  const result =
    buttons.find((item) => item.textContent === text) ??
    buttons.find((item) => item.getAttribute('aria-label') === text)
  expect(result).toBeDefined()
  return result!
}

it.each(['cancelled', 'failed'] as const)(
  'keeps the latest %s receipt result until a new operation takes over',
  async (state) => {
    const previous: PackageOperationSnapshot = {
      id: 'old-import',
      kind: 'import',
      state: 'succeeded',
      importFilename: 'old.science',
      progress: { phase: 'importing' },
      result: { imported: { projectId: 'p', sessionId: 's' } },
      pendingImports: [{ id: 'queued', filename: 'queued.science' }]
    }
    const transfer = {
      id: 'new-transfer',
      filename: 'new.science',
      state: 'receiving' as const,
      completedBytes: 3,
      totalBytes: 5
    }
    vi.stubGlobal('api', { sessions: { packageOperation: vi.fn(async () => undefined) } })
    usePackageOperationStore.getState().receive(previous)
    usePackageOperationStore.getState().receive({ ...previous, browserTransfers: [transfer] })
    await act(async () => root.render(<SessionPackageOperation />))
    await act(async () =>
      usePackageOperationStore
        .getState()
        .receive({ ...previous, browserTransfers: [{ ...transfer, state }] })
    )
    expect(document.querySelector('[title="new.science"]')).not.toBeNull()
    expect(document.body.textContent).toContain(
      state === 'failed' ? 'Package operation failed' : 'Transfer cancelled'
    )
    expect(document.body.textContent).not.toContain('old.science')
    expect(document.body.textContent).not.toContain('Session imported')
    expect(document.querySelector('[aria-label="Waiting packages (1)"]')).not.toBeNull()
    // Expiring the transport tombstone must not resurrect the older result.
    await act(async () =>
      usePackageOperationStore.getState().receive({ ...previous, browserTransfers: [] })
    )
    expect(document.querySelector('[title="new.science"]')).not.toBeNull()
    await act(async () =>
      usePackageOperationStore.getState().receive({
        ...previous,
        id: 'next-import',
        importFilename: 'next.science',
        state: 'running',
        progress: { phase: 'validating' },
        browserTransfers: [{ ...transfer, state }]
      })
    )
    expect(document.querySelector('[title="next.science"]')).not.toBeNull()
    await act(async () =>
      usePackageOperationStore.getState().receive({
        ...previous,
        id: 'next-import',
        importFilename: 'next.science',
        browserTransfers: [{ ...transfer, state }]
      })
    )
    expect(document.querySelector('[title="next.science"]')).not.toBeNull()
    expect(document.body.textContent).toContain('Session imported')
  }
)

it.each([false, true])(
  'releases cached receipt presentation after handoff or cleanup (cleanup: %s)',
  async (cleanupPending) => {
    const operation: PackageOperationSnapshot = {
      id: 'export-owner',
      kind: 'export',
      state: 'running',
      progress: { phase: 'compressing' },
      pendingImports: [{ id: 'queued', filename: 'queued.science' }]
    }
    const transfer = {
      id: 'receipt',
      filename: 'receipt.science',
      state: 'receiving' as const,
      completedBytes: 5,
      totalBytes: 5,
      cleanupPending
    }
    vi.stubGlobal('api', { sessions: { packageOperation: vi.fn(async () => undefined) } })
    usePackageOperationStore.getState().receive(operation)
    usePackageOperationStore.getState().receive({ ...operation, browserTransfers: [transfer] })
    await act(async () => root.render(<SessionPackageOperation />))
    expect(document.body.textContent).toContain('receipt.science')
    await act(async () =>
      usePackageOperationStore.getState().receive({ ...operation, browserTransfers: [] })
    )
    await act(async () =>
      usePackageOperationStore
        .getState()
        .receive({ ...operation, state: 'succeeded', browserTransfers: [] })
    )
    expect(document.body.textContent).not.toContain('receipt.science')
    expect(document.body.textContent).toContain('Session package exported')
    expect(document.querySelector('[aria-label="Waiting packages (1)"]')).not.toBeNull()
  }
)

it('opens hidden export setup from the compact control without discarding choices', async () => {
  usePackageOperationStore.setState({
    operation: snapshot,
    open: false,
    excludedStorageKeys: ['large']
  })
  await act(async () => root.render(<PackageOperationIndicator />))
  expect(document.querySelector('progress, [role="progressbar"]')).toBeNull()
  expect(
    [...document.querySelectorAll('button')].some((item) => item.textContent === 'Cancel')
  ).toBe(false)
  act(() => button('Continue setup').click())
  expect(usePackageOperationStore.getState().open).toBe(true)
  expect(usePackageOperationStore.getState().excludedStorageKeys).toEqual(['large'])
})
beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }))
  )
  usePackageOperationStore.setState({ browserReceipt: undefined })
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  usePackageOperationStore.setState({
    operation: null,
    useCaseSlug: undefined,
    dismissedId: undefined,
    open: false,
    excludedStorageKeys: null,
    selectionPreset: 'full',
    threshold: '256',
    includePdfNotes: false,
    includeResearchFilms: false,
    introductionEditor: undefined,
    teamCaseDraft: null,
    retryTeamCaseUpload: false
  })
  useSettingsStore.setState({ team: undefined, isLoaded: true, onboardingCompletedAt: 1 })
  useTeamCaseStore.getState().reset()
})

it.each([
  ['export', 'awaiting-selection', 4],
  ['export', 'running', 0],
  ['import', 'running', 0],
  ['fork', 'running', 0]
] as const)('sets the resize handles for %s (%s)', async (kind, state, handles) => {
  usePackageOperationStore.getState().receive({
    ...snapshot,
    kind,
    state,
    summary: {
      metadataBytes: 0,
      retainedFiles: [],
      packageAttachments: { index: null, readOnly: false }
    }
  })
  await act(async () => root.render(<SessionPackageOperation />))
  const panel = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(panel.querySelectorAll('[data-dialog-resize-edge]')).toHaveLength(handles)
})

it('releases measured layout when the dialog changes to a fork', async () => {
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(320)
  const disconnect = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn()
      disconnect = disconnect
    }
  )
  try {
    const running = { ...snapshot, state: 'running' as const }
    usePackageOperationStore.getState().receive(running)
    await act(async () => root.render(<SessionPackageOperation />))
    const panel = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(parseFloat(panel.style.height)).toBeGreaterThan(320)
    await act(async () => usePackageOperationStore.getState().receive({ ...running, kind: 'fork' }))
    expect(panel.style.height).toBe('')
    expect(disconnect).toHaveBeenCalledOnce()
  } finally {
    height.mockRestore()
  }
})

it('offers full and compact export without exposing customization and preserves required evidence', async () => {
  const operation: PackageOperationSnapshot = {
    ...snapshot,
    files: snapshot
      .files!.slice(0, 2)
      .map((file, index) => ({ ...file, requiredForEvidence: index === 0 }))
  }
  const packageOperation = vi.fn(async () => operation)
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  const preset = (name: string): HTMLInputElement =>
    document.querySelector(`input[aria-label="${name}"]`)!
  expect(preset('Full export')).not.toBeNull()
  expect(preset('Essential export').checked).toBe(true)
  expect(document.querySelector('input[type=radio]')).toBe(preset('Essential export'))
  expect(document.querySelector('#package-customization')).toBeNull()
  await act(async () => preset('Essential export').click())
  expect(usePackageOperationStore.getState().excludedStorageKeys).toEqual(['artifacts/p/s/large'])
  await act(async () => button('Customize contents').click())
  await act(async () => button('Required files').click())
  expect(document.querySelector('[role="checkbox"][aria-label="plot.png"]')).toBeNull()
  expect(document.body.textContent).toContain('plot.png')
  await act(async () => button('Choose save location…').click())
  expect(packageOperation).toHaveBeenCalledWith({
    action: 'select',
    includePdfNotes: false,
    operationId: operation.id,
    excludedStorageKeys: ['artifacts/p/s/large']
  })
  await act(async () => preset('Full export').click())
  expect(usePackageOperationStore.getState().excludedStorageKeys).toEqual([])
})

it('uploads to a running backend and distinguishes inspection failures from invalid formats', async () => {
  const operation: PackageOperationSnapshot = {
    ...snapshot,
    summary: {
      metadataBytes: 0,
      retainedFiles: [],
      packageAttachments: { index: null, readOnly: false }
    }
  }
  const pendingId = 'e701d5ec-a0e6-4598-8384-d0a021991b17'
  let inspectionFailure: string | undefined
  const packageOperation = vi.fn(async ({ action }: { action: string }) => {
    if (action === 'inspect-attachment-resource' && !inspectionFailure) {
      return {
        ...operation,
        packageResourceUpload: {
          id: `local-${pendingId}`,
          pendingId,
          kind: 'skill',
          name: 'Local skill',
          fileName: 'local.md',
          size: 12
        }
      }
    }
    if (action.startsWith('inspect-')) throw new Error(inspectionFailure ?? 'Unknown command.')
    return operation
  })
  const deleteUpload = vi.fn(async () => undefined)
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined },
    uploads: {
      stageLocalFile: vi.fn(async () => ({ id: pendingId, path: '/pending/local.md' })),
      deleteUpload
    }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  await act(async () => getByRole(document.body, 'button', { name: 'Attachments' }).click())
  act(() =>
    fireEvent.keyDown(getByRole(document.body, 'tab', { name: 'Skills' }), { key: 'Enter' })
  )
  const panel = getByRole(document.body, 'tabpanel', { name: 'Skills' })
  const picker = panel.querySelector<HTMLInputElement>('input[type=file]')!
  const submit = async (): Promise<void> => {
    await act(async () => {
      fireEvent.change(picker, { target: { files: [new File(['contents'], 'local.md')] } })
    })
  }
  await submit()
  expect(getByRole(panel, 'checkbox', { name: 'Local skill' })).toBeDefined()
  await submit()
  expect(getByRole(document.body, 'alert').textContent).toBe(
    'Skipped Local skill because it is already attached.'
  )
  expect(deleteUpload).toHaveBeenCalledWith({ path: '/pending/local.md' })
  inspectionFailure = 'No Skills found in the bundle.'
  await submit()
  expect(getByRole(document.body, 'alert').textContent).toBe(
    'This ZIP does not contain a Skill. Choose a ZIP containing a SKILL.md file.'
  )
  const details = document.body.querySelector<HTMLDetailsElement>(
    '[data-slot="attachment-upload-error"] details'
  )!
  expect(details.open).toBe(false)
  expect(details.querySelector('pre')?.textContent).toBe(
    'SKILL_NOT_FOUND\nNo Skills found in the bundle.'
  )
  inspectionFailure = 'The inspection command is unavailable.'
  await submit()
  expect(getByRole(document.body, 'alert').textContent).toBe(
    'Could not check this file. Reopen the export dialog and try again.'
  )
})

it('keeps the attachment editor independent of file customization and preserves its draft', async () => {
  const operation: PackageOperationSnapshot = {
    ...snapshot,
    packageAttachmentDraft: {
      baseRevision: 0,
      categories: [{ id: 'cat_data', name: 'Data' }],
      files: []
    },
    summary: {
      metadataBytes: 0,
      retainedFiles: [],
      packageAttachments: {
        index: null,
        readOnly: false,
        resources: [
          { kind: 'skill', id: 'skill-reference', name: 'Skill reference', referenceOnly: true },
          { kind: 'skill', id: 'skill-pending', name: 'Skill pending', archiveFormat: 'ZIP' },
          {
            kind: 'connector',
            id: 'connector-reference',
            name: 'Connector reference',
            referenceOnly: true
          },
          {
            kind: 'connector',
            id: 'connector-pending',
            name: 'Connector pending',
            archiveFormat: 'JSON'
          },
          {
            kind: 'specialist',
            id: 'specialist-reference',
            name: 'Specialist reference',
            referenceOnly: true
          },
          {
            kind: 'specialist',
            id: 'specialist-pending',
            name: 'Specialist pending',
            archiveFormat: 'ZIP'
          }
        ]
      }
    }
  }
  const packageOperation = vi.fn(async () => operation)
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))

  const attachments = getByRole(document.body, 'button', { name: 'Attachments' })
  const editor = (): HTMLElement =>
    getByRole(document.body, 'textbox', { name: 'introduction.md' }) as HTMLElement
  expect(attachments.getAttribute('aria-expanded')).toBe('false')
  await act(async () => attachments.click())
  expect(attachments.getAttribute('aria-expanded')).toBe('true')
  for (const [tab, kind, format] of [
    ['Skills', 'Skill', 'ZIP'],
    ['Connectors', 'Connector', 'JSON'],
    ['Specialists', 'Specialist', 'ZIP']
  ]) {
    act(() => fireEvent.keyDown(getByRole(document.body, 'tab', { name: tab }), { key: 'Enter' }))
    const reference = getByRole(document.body, 'checkbox', { name: `${kind} reference` })
    const pending = getByRole(document.body, 'checkbox', { name: `${kind} pending` })
    expect(document.getElementById(reference.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Reference only · From this session'
    )
    expect(document.getElementById(pending.getAttribute('aria-describedby')!)?.textContent).toBe(
      `${format} · From this session`
    )
  }
  act(() => fireEvent.keyDown(getByRole(document.body, 'tab', { name: 'Files' }), { key: 'Enter' }))
  expect(queryByText(document.body, 'Uncategorized', { exact: true })).toBeNull()
  const category = getByRole(document.body, 'button', { name: /^Data$/ })
  act(() => category.click())
  expect(category.getAttribute('aria-expanded')).toBe('false')
  act(() => category.click())
  expect(queryByRole(document.body, 'textbox', { name: 'Rename category' })).toBeNull()
  act(() => getByRole(document.body, 'button', { name: 'Rename category' }).click())
  expect(
    (getByRole(document.body, 'textbox', { name: 'Rename category' }) as HTMLInputElement).value
  ).toBe('Data')
  const resize = getByRole(document.body, 'separator', { name: 'Resize attachments panel' })
  const initialHeight = Number(resize.getAttribute('aria-valuenow'))
  act(() => fireEvent.keyDown(resize, { key: 'ArrowDown' }))
  const expandedHeight = Number(resize.getAttribute('aria-valuenow'))
  expect(expandedHeight).toBeGreaterThan(initialHeight)
  await act(async () => changeNote(editor(), '**Methods**'))
  const source = getByRole(document.body, 'radio', { name: 'Source', checked: true })
  const preview = getByRole(document.body, 'radio', { name: 'Preview', checked: false })
  act(() => preview.click())
  expect(preview.getAttribute('aria-checked')).toBe('true')
  expect(getByRole(document.body, 'region', { name: 'Preview' }).textContent).toBe('Methods')
  act(() => source.click())
  expect(source.getAttribute('aria-checked')).toBe('true')
  await act(async () => attachments.click())
  expect(attachments.getAttribute('aria-expanded')).toBe('false')
  act(() => button('Customize contents').click())
  expect(attachments.getAttribute('aria-expanded')).toBe('false')
  await act(async () => attachments.click())
  expect(noteText(editor())).toBe('**Methods**')
  expect(resize.getAttribute('aria-valuenow')).toBe(String(expandedHeight))
  expect(packageOperation).toHaveBeenCalledWith({
    action: 'update-attachment-draft',
    operationId: operation.id,
    draft: expect.objectContaining({ introductionFormat: 'md', introduction: '**Methods**' })
  })
})

it('keeps export unavailable until the latest attachment note has been saved', async () => {
  const operation: PackageOperationSnapshot = {
    ...snapshot,
    summary: {
      metadataBytes: 0,
      retainedFiles: [],
      packageAttachments: { index: null, readOnly: false }
    }
  }
  const saving = Promise.withResolvers<PackageOperationSnapshot>()
  const packageOperation = vi.fn(async (request: PackageOperationRequest) =>
    request.action === 'update-attachment-draft' ? saving.promise : operation
  )
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  await act(async () => button('Attachments').click())
  const editor = getByRole(document.body, 'textbox', { name: 'introduction.md' })
  await act(async () => changeNote(editor, 'Final text to export'))
  const submit = button('Choose save location…')
  expect(submit.disabled).toBe(true)
  await act(async () => button('Dismiss').click())
  expect(getByRole(document.body, 'alertdialog', { name: 'Discard changes?' })).toBeDefined()
  await act(async () => button('Keep editing').click())
  await act(async () => submit.click())
  expect(packageOperation.mock.calls).not.toContainEqual([
    expect.objectContaining({ action: 'select' })
  ])
  expect(packageOperation).toHaveBeenLastCalledWith(
    expect.objectContaining({
      draft: expect.objectContaining({
        introductionFormat: 'md',
        introduction: 'Final text to export'
      })
    })
  )
  await act(async () => saving.resolve(operation))
  expect(submit.disabled).toBe(false)
  await act(async () => submit.click())
  expect(packageOperation).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'select' }))
})

async function setupIntroductionExport(resume?: string): Promise<{
  operation: PackageOperationSnapshot
  state: { saved: PackageOperationSnapshot['packageAttachmentDraft'] }
  packageOperation: import('vitest').Mock<
    (request: PackageOperationRequest) => Promise<PackageOperationSnapshot>
  >
  selectFormat: (name: 'html' | 'md') => Promise<void>
  editor: (name: string) => HTMLElement
}> {
  const operation: PackageOperationSnapshot = {
    ...snapshot,
    summary: {
      metadataBytes: 0,
      retainedFiles: [],
      pdfNotesAvailable: true,
      researchFilms: { count: 2, sizeBytes: 4096 },
      packageAttachments: { index: null, readOnly: false }
    }
  }
  if (resume) {
    operation.htmlDraftId = crypto.randomUUID()
    operation.packageAttachmentDraft = {
      baseRevision: 0,
      files: [],
      categories: [],
      introductionFormat: 'html'
    }
  }
  const state = { saved: operation.packageAttachmentDraft }
  const packageOperation = vi.fn(async (request: PackageOperationRequest) => {
    if (
      request.action === 'read-attachment-html-draft' &&
      resume &&
      request.htmlDraftId === operation.htmlDraftId
    )
      return { ...operation, htmlDraftBody: { size: resume.length, content: btoa(resume) } }
    if (request.action === 'update-attachment-draft') state.saved = request.draft
    return operation
  })
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  await act(async () => button('Attachments').click())
  Element.prototype.scrollIntoView ??= () => undefined
  const selectFormat = async (name: 'md' | 'html'): Promise<void> => {
    const trigger = getByRole(document.body, 'combobox', { name: 'Introduction format' })
    await act(async () => fireEvent.keyDown(trigger, { key: 'ArrowDown' }))
    const option = getByRole(document.body, 'option', { name })
    await act(async () => fireEvent.keyDown(option, { key: 'Enter' }))
  }
  const editor = (name: string): HTMLElement =>
    getByRole(document.body, 'textbox', { name }) as HTMLElement
  return { operation, state, packageOperation, selectFormat, editor }
}

it('restores format drafts and export options when the same export returns to selection', async () => {
  const { operation, state, packageOperation, selectFormat, editor } =
    await setupIntroductionExport()
  const pdfNotes = /Include shared PDF notes and annotations/
  const researchFilms = /Include research films/
  const html = '<p>' + 'x'.repeat(PACKAGE_NOTE_INLINE_BYTES) + '</p>'
  await act(async () => changeNote(editor('introduction.md'), '# Markdown draft'))
  await selectFormat('html')
  await act(async () => changeNote(editor('introduction.html'), html))
  await act(async () => getByRole(document.body, 'checkbox', { name: pdfNotes }).click())
  await act(async () => getByRole(document.body, 'checkbox', { name: researchFilms }).click())
  await act(async () => button('Choose save location…').click())
  const { saved } = state
  expect(saved?.introduction).toBe(html)
  await act(async () =>
    usePackageOperationStore.getState().receive({
      ...operation,
      state: 'running',
      progress: { phase: 'saving' }
    })
  )
  expect(queryByRole(document.body, 'textbox', { name: 'introduction.html' })).toBeNull()
  expect(queryByRole(document.body, 'checkbox', { name: pdfNotes })).toBeNull()
  await act(async () =>
    usePackageOperationStore.getState().receive({
      ...operation,
      packageAttachmentDraft: saved && { ...saved, introduction: undefined },
      error: 'Export destination unavailable.'
    })
  )
  await act(async () => root.render(<SessionPackageOperation key="remounted-after-save" />))
  await act(async () => button('Attachments').click())
  expect(noteText(editor('introduction.html'))).toBe(html)
  await selectFormat('md')
  expect(noteText(editor('introduction.md'))).toBe('# Markdown draft')
  expect(getByRole(document.body, 'checkbox', { name: pdfNotes, checked: true })).toBeDefined()
  expect(getByRole(document.body, 'checkbox', { name: researchFilms, checked: true })).toBeDefined()

  await act(async () => root.render(<SessionPackageOperation key="remounted" />))
  await act(async () => button('Choose save location…').click())
  expect(packageOperation).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'select',
      operationId: operation.id,
      includePdfNotes: true,
      includeResearchFilms: true
    })
  )

  const nextOperation = { ...operation, id: 'operation-2' }
  await act(async () => usePackageOperationStore.getState().receive(nextOperation))
  expect(getByRole(document.body, 'checkbox', { name: pdfNotes, checked: false })).toBeDefined()
  expect(
    getByRole(document.body, 'checkbox', { name: researchFilms, checked: false })
  ).toBeDefined()
  await act(async () => button('Choose save location…').click())
  expect(packageOperation).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'select',
      operationId: nextOperation.id,
      includePdfNotes: false
    })
  )
  expect(packageOperation.mock.lastCall?.[0]).not.toHaveProperty('includeResearchFilms')
  await act(async () => button('Attachments').click())
  await selectFormat('html')
  expect(noteText(editor('introduction.html'))).toBe('')
})

it('recovers an active HTML draft in a fresh renderer and reuses its version until a failed save', async () => {
  const introduction = '<h1>New proposal</h1>'
  const { operation, editor, packageOperation } = await setupIntroductionExport(introduction)
  expect(noteText(editor('introduction.html'))).toBe(introduction)
  const { queue } = usePackageOperationStore.getState().introductionEditor!
  const draft = {
    ...operation.packageAttachmentDraft!,
    introduction,
    categories: [{ id: 'cat_a', name: 'A' }]
  }
  const save = async (): Promise<boolean> => {
    queue.enqueue(draft)
    return queue.flush()
  }
  await act(async () => {
    packageOperation.mockRejectedValueOnce(new Error('No receipt'))
    expect(await save()).toBe(false)
    expect(packageOperation.mock.lastCall?.[0]).toMatchObject({
      reuseHtmlDraftId: operation.htmlDraftId,
      draft: { introduction: undefined }
    })
    expect(await save()).toBe(true)
    expect(packageOperation.mock.lastCall?.[0]).toMatchObject({ draft: { introduction } })
    for (let i = 0; i < 99; i++) expect(await save()).toBe(true)
  })
  expect(
    packageOperation.mock.calls.filter(
      ([r]) => r.action === 'update-attachment-draft' && r.draft.introduction !== undefined
    )
  ).toHaveLength(1)
})

it('blocks an oversized HTML edit and submits the final shortened text', async () => {
  const { operation, packageOperation, selectFormat, editor } = await setupIntroductionExport()
  await selectFormat('html')
  const htmlEditor = (): HTMLElement => editor('introduction.html')
  const oversized = 'é'.repeat(PACKAGE_INTRODUCTION_HTML_MAX_BYTES / 2) + 'x'
  const calls = packageOperation.mock.calls.length
  await act(async () => changeNote(htmlEditor(), oversized))
  expect(noteText(htmlEditor())).toBe(oversized)
  expect(noteView(htmlEditor()).state.readOnly).toBe(false)
  expect(button('Choose save location…').disabled).toBe(true)
  expect(packageOperation.mock.calls).toHaveLength(calls)

  await act(async () =>
    usePackageOperationStore.getState().receive({
      ...operation,
      packageAttachmentDraft: {
        baseRevision: 0,
        files: [],
        categories: [],
        introductionFormat: 'html',
        introduction: ''
      }
    })
  )
  await act(async () => root.render(<SessionPackageOperation key="resume" />))
  await act(async () => button('Attachments').click())
  expect(noteText(htmlEditor()) === oversized).toBe(true)
  expect(button('Choose save location…').disabled).toBe(true)
  await act(async () => changeNote(htmlEditor(), '<p>Shortened</p>'))
  const submit = button('Choose save location…')
  await act(async () => fireEvent.focusOut(htmlEditor(), { relatedTarget: submit }))
  expect(submit.disabled).toBe(false)
  await act(async () => submit.click())
  expect(packageOperation.mock.calls.slice(calls).filter(([r]) => r.action !== 'snapshot')).toEqual(
    [
      [
        expect.objectContaining({
          action: 'update-attachment-draft',
          draft: expect.objectContaining({ introduction: '<p>Shortened</p>' })
        })
      ],
      [expect.objectContaining({ action: 'select' })]
    ]
  )
})

it('keeps punctuation in clickable note mentions and honors an escaped @', async () => {
  const destination = './results.csv'
  const onOpenLink = vi.fn(() => true)
  function Note(): React.JSX.Element {
    const [value, setValue] = useState('')
    return (
      <>
        <PackageNoteEditor
          value={value}
          readOnly={false}
          candidates={[{ name: 'results.csv', detail: 'results.csv', destination, group: 'Files' }]}
          onEdit={(next) => {
            setValue(next)
            return true
          }}
        />
        <section aria-label="Preview">
          <PackageNoteMarkdown content={value} onOpenLink={onOpenLink} />
        </section>
      </>
    )
  }
  await act(async () => root.render(<Note />))
  const editor = getByRole(document.body, 'textbox') as HTMLElement
  const preview = getByRole(document.body, 'region', { name: 'Preview' })
  editor.style.cssText = 'width: 480px; height: 240px; line-height: 20px'
  vi.spyOn(
    editor.closest('.source-editor')!.parentElement!,
    'getBoundingClientRect'
  ).mockReturnValue(new DOMRect(0, 0, 480, 240))
  const range = vi.spyOn(noteView(editor), 'coordsAtPos').mockReturnValue(new DOMRect(26, 8, 8, 18))
  const edit = (input: string, suffix = ''): void =>
    act(() => {
      changeNote(editor, input + suffix, input.length)
    })
  const picker = (): HTMLElement | null =>
    queryByRole(document.body, 'listbox', { name: 'Insert attachment link' })
  editor.focus()
  try {
    const cases = [
      { prefix: '查看!', markdown: String.raw`查看\!`, visible: '查看!' },
      { prefix: String.raw`查看\!`, markdown: String.raw`查看\!`, visible: '查看!' },
      { prefix: String.raw`查看\\!`, markdown: String.raw`查看\\\!`, visible: '查看\\!' },
      { prefix: String.raw`查看\\`, markdown: String.raw`查看\\`, visible: '查看\\' }
    ]
    for (const { prefix, markdown, visible } of cases) {
      edit(prefix + '@results', ' after.')
      const option = getByRole(document.body, 'option', { name: /^results\.csv/ })
      act(() => fireEvent.keyDown(editor, { key: 'Enter', isComposing: true }))
      expect(noteText(editor)).toBe(prefix + '@results after.')
      act(() => option.click())

      const link = getByRole(preview, 'link', { name: 'results.csv' })
      expect(preview.textContent).toBe(visible + 'results.csv after.')
      onOpenLink.mockClear()
      act(() => link.click())
      expect(onOpenLink).toHaveBeenCalledExactlyOnceWith(destination)
      const inserted = markdown + '[results.csv](./results.csv)'
      expect(noteText(editor)).toBe(inserted + ' after.')
      expect(noteView(editor).state.selection.main.from).toBe(inserted.length)
      expect(noteView(editor).state.selection.main.to).toBe(inserted.length)
      expect(document.activeElement).toBe(editor)
    }

    const escaped = String.raw`查看\@results.csv`
    edit(escaped)
    expect(picker()).toBeNull()
    expect(noteText(editor)).toBe(escaped)
    expect(preview.textContent).toBe('查看@results.csv')

    edit('user@results.csv')
    expect(picker()).toBeNull()
    expect(noteText(editor)).toBe('user@results.csv')
  } finally {
    range.mockRestore()
  }
})

it('inserts selected attachments and resources at the note caret', async () => {
  const operation: PackageOperationSnapshot = {
    ...snapshot,
    packageAttachmentDraft: {
      baseRevision: 0,
      categories: [{ id: 'cat_data', name: 'Measurements' }],
      files: [
        {
          pendingId: '59c304d4-ef49-443a-a687-647a07fb1401',
          originalName: 'Data [A].csv',
          size: 10,
          categoryId: 'cat_data'
        }
      ],
      excludedResourceKeys: ['connector:hidden']
    },
    summary: {
      metadataBytes: 0,
      retainedFiles: [],
      packageAttachments: {
        index: null,
        readOnly: false,
        resources: [
          { kind: 'skill', id: 'methods', name: 'Methods' },
          { kind: 'connector', id: 'hidden', name: 'Hidden connector' }
        ]
      }
    }
  }
  const packageOperation = vi.fn(async () => operation)
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  await act(async () => getByRole(document.body, 'button', { name: 'Attachments' }).click())
  const editor = getByRole(document.body, 'textbox', {
    name: 'introduction.md'
  }) as HTMLElement
  // jsdom does not lay out the editor or its text. Electron covers actual popup geometry.
  editor.style.cssText = 'width: 480px; height: 240px; line-height: 20px'
  const bounds = new DOMRect(0, 0, 480, 240)
  vi.spyOn(
    editor.closest('.source-editor')!.parentElement!,
    'getBoundingClientRect'
  ).mockReturnValue(bounds)
  vi.spyOn(editor.closest('[data-workflow-body]')!, 'getBoundingClientRect').mockReturnValue(bounds)
  const range = vi.spyOn(noteView(editor), 'coordsAtPos').mockReturnValue(new DOMRect(26, 8, 8, 18))
  editor.focus()
  try {
    await act(async () => changeNote(editor, '查看@ after.', 3))
  } finally {
    range.mockRestore()
  }
  expect(queryByRole(document.body, 'option', { name: /Hidden connector/ })).toBeNull()
  expect(getByRole(document.body, 'option', { name: /Data \[A\]\.csv/ })).toBeTruthy()
  await act(async () => fireEvent.keyDown(editor, { key: 'Enter', isComposing: true }))
  expect(noteText(editor)).toBe('查看@ after.')
  await act(async () => fireEvent.keyDown(editor, { key: 'ArrowDown' }))
  await act(async () => fireEvent.keyDown(editor, { key: 'Enter' }))
  const text = '查看[Methods](./.resources/skill/methods)'
  expect(noteText(editor)).toBe(text + ' after.')
  expect(noteView(editor).state.selection.main.from).toBe(text.length)
  expect(noteView(editor).state.selection.main.to).toBe(text.length)
  expect(document.activeElement).toBe(editor)
  expect(packageOperation).toHaveBeenCalledWith({
    action: 'update-attachment-draft',
    operationId: operation.id,
    draft: expect.objectContaining({ introductionFormat: 'md', introduction: text + ' after.' })
  })

  await act(async () =>
    changeNote(
      editor,
      text + '\n\n[Data](Data%20%5BA%5D.csv)\n\n[Excluded](./.resources/connector/hidden)'
    )
  )
  const category = getByRole(document.body, 'button', { name: 'Measurements' })
  act(() => category.click())
  expect(category.getAttribute('aria-expanded')).toBe('false')
  await act(async () => getByRole(document.body, 'radio', { name: 'Preview' }).click())
  const preview = getByRole(document.body, 'region', { name: 'Preview' })
  packageOperation.mockClear()
  await act(async () => getByRole(preview, 'link', { name: 'Methods' }).click())
  await waitFor(() => {
    expect(getByRole(document.body, 'tab', { name: 'Skills' }).getAttribute('aria-selected')).toBe(
      'true'
    )
    const skill = getByRole(document.body, 'checkbox', { name: 'Methods' })
    expect(document.activeElement).toBe(skill.closest('li'))
    expect(skill.getAttribute('aria-checked')).toBe('true')
  })
  await act(async () => getByRole(preview, 'link', { name: 'Data' }).click())
  await waitFor(() => {
    expect(getByRole(document.body, 'tab', { name: 'Files' }).getAttribute('aria-selected')).toBe(
      'true'
    )
    expect(category.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement?.textContent).toContain('Data [A].csv')
  })
  await act(async () => getByRole(preview, 'link', { name: 'Excluded' }).click())
  const quote = getByRole(preview, 'blockquote')
  expect(quote.textContent).toContain('Excluded')
  expect(getByRole(quote, 'alert').textContent).toBe(
    'The linked attachment could not be found in this package.'
  )
  expect(packageOperation).not.toHaveBeenCalled()
})

it('follows an existing note link after skipping a duplicate upload of an uncommitted attachment', async () => {
  const pendingId = '59c304d4-ef49-443a-a687-647a07fb1401'
  const replacementId = '59c304d4-ef49-443a-a687-647a07fb1402'
  const name = `att_${pendingId}-methods.md`
  const markdown = `[Methods file](./${name})`
  const resource = {
    id: 'att_resource',
    name: 'Methods.md',
    originalName: 'Methods.md',
    size: 5,
    categoryId: null,
    sha256: 'a'.repeat(64),
    mimeType: 'text/markdown',
    addedAt: '2026-12-02T08:09:00Z',
    resource: { kind: 'skill' as const, id: 'methods', name: 'Methods' }
  }
  const operation: PackageOperationSnapshot = {
    ...snapshot,
    packageAttachmentDraft: {
      baseRevision: 1,
      categories: [],
      files: [
        {
          id: resource.id,
          originalName: resource.originalName,
          size: resource.size,
          categoryId: null
        },
        { pendingId, originalName: 'methods.md', size: 5, categoryId: null }
      ],
      introduction: markdown
    },
    summary: {
      metadataBytes: 0,
      retainedFiles: [],
      packageAttachments: {
        index: {
          ...snapshot.session!,
          schemaVersion: 1,
          revision: 1,
          categories: [],
          files: [resource]
        },
        readOnly: false
      }
    }
  }
  const packageOperation = vi.fn(async () => operation)
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined },
    uploads: {
      stageLocalFile: vi.fn(async () => ({
        id: replacementId,
        originalName: 'METHODS.md',
        size: 11
      }))
    }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  act(() => getByRole(document.body, 'button', { name: 'Attachments' }).click())
  const filePicker = document.querySelector('input[type="file"][multiple]')!
  await act(async () =>
    fireEvent.change(filePicker, { target: { files: [new File(['replacement'], 'METHODS.md')] } })
  )
  expect(document.body.textContent).toContain('Skipped files already attached (METHODS.md).')
  expect(window.api.uploads.stageLocalFile).not.toHaveBeenCalled()
  await act(async () => getByRole(document.body, 'radio', { name: 'Preview' }).click())
  const preview = getByRole(document.body, 'region', { name: 'Preview' })
  await act(async () => getByRole(preview, 'link', { name: 'Methods file' }).click())
  await waitFor(() => {
    expect(document.activeElement?.getAttribute('data-package-note-row')).toBe(`./${name}`)
    expect(document.activeElement?.textContent).toContain('methods.md')
  })
  expect(queryByRole(preview, 'alert')).toBeNull()
  expect(packageOperation).not.toHaveBeenCalledWith(
    expect.objectContaining({ action: 'update-attachment-draft' })
  )
})

it('does not label an oversized exclusion as full export and blocks oversized required evidence', async () => {
  let operation = snapshot
  vi.stubGlobal('api', {
    sessions: {
      packageOperation: vi.fn(async () => operation),
      onPackageOperation: () => () => undefined
    }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  const full = document.querySelector<HTMLInputElement>('input[aria-label="Full export"]')!
  expect(full.disabled).toBe(true)
  expect(full.checked).toBe(false)
  expect(document.body.textContent).toContain('Full export is unavailable')
  operation = {
    ...snapshot,
    files: snapshot.files!.map((file) => ({ ...file, requiredForEvidence: true }))
  }
  await act(async () => usePackageOperationStore.getState().receive(operation))
  expect(button('Choose save location…').disabled).toBe(true)
  expect(document.body.textContent).toContain('This Session cannot be exported.')
  expect(usePackageOperationStore.getState().excludedStorageKeys).toEqual([])
})

it('keeps speed settings collapsed and changes the current operation budget', async () => {
  const operation: PackageOperationSnapshot = {
    id: 'transfer',
    kind: 'import',
    state: 'running',
    progress: { phase: 'validating' },
    ioBytesPerSecond: 2 * 1024 ** 2
  }
  const packageOperation = vi.fn(async () => operation)
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.setState({ operation, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.body.textContent).toContain('Disk activity: 2.0 MiB/s')
  const settings = [...document.querySelectorAll('details')].find((element) =>
    element.textContent?.includes('Transfer details')
  )!
  expect(settings.open).toBe(false)
  const activity = [...settings.querySelectorAll('p')].find((element) =>
    element.textContent?.includes('Disk activity:')
  )
  expect(activity).toBeDefined()
  const select = settings.querySelector<HTMLButtonElement>('[role="combobox"]')
  expect(select, 'speed selection uses the shared in-app control').not.toBeNull()
  expect(select!.textContent).toContain('Auto')
  Element.prototype.scrollIntoView ??= () => undefined
  await act(async () => {
    settings.open = true
    select!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(document.body.textContent).toContain('128.0 MiB/s')
  expect(document.body.textContent).toContain('256.0 MiB/s')
  expect(document.body.textContent).toContain('512.0 MiB/s')
  expect(document.body.textContent).toContain('1.0 GiB/s')
  for (const rate of ['4.0 MiB/s', '16.0 MiB/s', '64.0 MiB/s']) {
    expect(
      [...document.querySelectorAll('[role="option"]')].some((item) => item.textContent === rate)
    ).toBe(false)
  }
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (item) => item.textContent === '1.0 GiB/s'
  )!
  expect(option).toBeDefined()
  await act(async () => {
    option.click()
  })
  expect(packageOperation).toHaveBeenCalledWith({
    action: 'set-speed',
    operationId: operation.id,
    bytesPerSecond: 1024 ** 3
  })
})

it.each([4, 16, 64])(
  'displays a restored %i MiB/s budget without restoring its preset',
  async (rate) => {
    const operation: PackageOperationSnapshot = {
      id: 'restored-transfer',
      kind: 'import',
      state: 'running',
      progress: { phase: 'validating' },
      transferBytesPerSecond: rate * 1024 ** 2
    }
    const packageOperation = vi.fn(async () => operation)
    vi.stubGlobal('api', {
      sessions: { packageOperation, onPackageOperation: () => () => undefined }
    })
    usePackageOperationStore.setState({ operation, open: true })
    await act(async () => root.render(<SessionPackageOperation />))
    const select = document.querySelector<HTMLElement>('[role="combobox"]')!
    expect(select.textContent).toBe(`${rate}.0 MiB/s`)
    expect(packageOperation).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'set-speed' })
    )
    Element.prototype.scrollIntoView ??= () => undefined
    await act(async () => {
      select.closest('details')!.open = true
      select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(options.map((item) => item.textContent)).toEqual([
      'Auto',
      '128.0 MiB/s',
      '256.0 MiB/s',
      '512.0 MiB/s',
      '1.0 GiB/s'
    ])
    await act(async () => options.find((item) => item.textContent === 'Auto')!.click())
    expect(packageOperation).toHaveBeenCalledWith({
      action: 'set-speed',
      operationId: operation.id,
      bytesPerSecond: null
    })
    await act(async () =>
      usePackageOperationStore.getState().receive({
        ...operation,
        transferBytesPerSecond: undefined
      })
    )
    expect(select.textContent).toBe('Auto')
  }
)

it('does not relock the source Session while retrying temporary cleanup', () => {
  const session = { id: 's', projectId: 'p' }
  expect(
    sessionExportLocked({ ...snapshot, state: 'running', progress: { phase: 'copying' } }, session)
  ).toBe(true)
  expect(
    sessionExportLocked({ ...snapshot, state: 'running', progress: { phase: 'cleaning' } }, session)
  ).toBe(false)
})

it.each(['import', 'export', 'fork'] as const)(
  'uses the Science package icon only for cancelled package transfers (%s)',
  async (kind) => {
    const operation: PackageOperationSnapshot = {
      id: 'cancelled-operation',
      kind,
      state: 'cancelled',
      progress: { phase: 'cleaning' }
    }
    usePackageOperationStore.setState({ operation, open: true })
    await act(async () => root.render(<SessionPackageOperation />))
    const dialog = getByRole(document.body, 'dialog')
    expect(dialog.querySelector('.lucide-science-package') !== null).toBe(kind !== 'fork')
  }
)

it.each(['succeeded', 'failed', 'cancelled'] as const)(
  'retries only cleanup for a %s import',
  async (state) => {
    const completed: PackageOperationSnapshot = {
      id: 'cleanup-result',
      kind: 'import',
      state,
      progress: { phase: 'importing' },
      cleanupPending: true,
      result: state === 'succeeded' ? { imported: { projectId: 'p', sessionId: 's' } } : undefined
    }
    const packageOperation = vi.fn(async () => completed)
    const importPackage = vi.fn()
    vi.stubGlobal('api', {
      sessions: { packageOperation, importPackage, onPackageOperation: () => () => undefined }
    })
    usePackageOperationStore.setState({ operation: completed, open: true })
    await act(async () => root.render(<SessionPackageOperation />))
    if (state === 'succeeded') expect(button('Open imported Session')).toBeDefined()
    expect(
      [...document.querySelectorAll('button')].some((item) => item.textContent === 'Try again')
    ).toBe(false)
    await act(async () => button('Retry cleanup').click())
    expect(packageOperation).toHaveBeenCalledWith({
      action: 'retry-cleanup',
      operationId: completed.id
    })
    expect(importPackage).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain(
      'Some temporary files could not be removed. Retry cleanup without repeating the transfer.'
    )
    expect(document.body.textContent).toContain(
      state === 'succeeded'
        ? 'Session imported'
        : state === 'failed'
          ? 'Package operation failed'
          : 'Package operation cancelled'
    )
  }
)

it.each([{}, { projectId: 'existing-project' }])(
  'keeps the chosen import destination on retry (%j)',
  async (importTarget) => {
    const failed: PackageOperationSnapshot = {
      id: 'failed-import',
      kind: 'import',
      importTarget,
      state: 'failed',
      progress: { phase: 'validating' },
      error: 'Import failed'
    }
    const importPackage = vi.fn(async () => null)
    vi.stubGlobal('api', {
      sessions: {
        importPackage,
        onPackageOperation: () => () => undefined,
        packageOperation: async () => failed
      }
    })
    usePackageOperationStore.setState({ operation: failed, open: true })
    await act(async () => root.render(<SessionPackageOperation />))
    await act(async () => button('Try again').click())
    expect(importPackage).toHaveBeenCalledWith(importTarget)
  }
)

it.each(['confirming', 'choosing-location'] as const)(
  'explains the required action while waiting at %s without a transfer meter',
  async (phase) => {
    const waiting: PackageOperationSnapshot = {
      ...snapshot,
      state: 'running',
      progress: { phase, totalBytes: 100, completedBytes: 50 }
    }
    vi.stubGlobal('api', {
      sessions: {
        onPackageOperation: () => () => undefined,
        packageOperation: vi.fn(async () => waiting)
      }
    })
    await act(async () => root.render(<SessionPackageOperation />))
    expect(document.body.textContent).not.toContain('Waiting for you')
    expect(document.body.textContent).toContain(
      phase === 'confirming'
        ? 'Review the package summary before importing.'
        : 'Choose where to save the package in the system dialog.'
    )
    expect(document.querySelector('progress')).toBeNull()
  }
)

it('labels measurable progress as the current stage and removes stale counters during cleanup', async () => {
  let publish!: (value: PackageOperationSnapshot) => void
  const running: PackageOperationSnapshot = {
    ...snapshot,
    state: 'running',
    progress: { phase: 'copying', totalBytes: 100, completedBytes: 40 }
  }
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: (listener: typeof publish) => {
        publish = listener
        return () => undefined
      },
      packageOperation: vi.fn(async () => running)
    }
  })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.body.textContent).toContain('Copying files…')
  expect(document.body.textContent).toContain('40%')
  act(() => publish({ ...running, progress: { phase: 'compressing' } }))
  const indeterminate = document.querySelector('[role="progressbar"]')
  expect(indeterminate?.getAttribute('aria-valuetext')).toBe('Compressing package…')
  expect(indeterminate?.hasAttribute('aria-valuenow')).toBe(false)
  expect(document.body.textContent).not.toContain('40%')
  act(() => publish({ ...running, state: 'cancelling' }))
  expect(document.querySelector('progress, [role="progressbar"]')).toBeNull()
  expect(document.body.textContent).not.toContain('40%')
  expect(document.body.textContent).toContain(
    'Removing temporary files. Keep the app open until cleanup finishes.'
  )
})
it('distinguishes import checks from the confirmed transfer, including background feedback', async () => {
  const operation: PackageOperationSnapshot = {
    id: 'checked-import',
    kind: 'import',
    state: 'running',
    importFilename: 'research.science',
    progress: { phase: 'copying', completedBytes: 1024, totalBytes: 2048 },
    ioBytesPerSecond: 1024
  }
  vi.stubGlobal('api', {
    sessions: { packageOperation: async () => operation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.setState({ operation, open: true })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  expect(document.querySelector('[aria-current="step"]')).toBeNull()
  expect(document.body.textContent).not.toContain('No Session has been created yet.')
  expect(document.body.textContent).toContain('1.0 KiB / 2.0 KiB')
  expect(document.querySelector('[role="progressbar"], progress')).toBeNull()
  act(() => usePackageOperationStore.getState().setOpen(false))
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Checking Session package…')
  expect(document.body.textContent).not.toContain('Disk activity: 1.0 KiB/s')
  act(() =>
    usePackageOperationStore.getState().receive({
      ...operation,
      progress: { phase: 'validating', completedBytes: 1024, totalBytes: 2048 }
    })
  )
  expect(document.body.textContent).not.toContain('Reading package…')
  act(() =>
    usePackageOperationStore.getState().receive({
      ...operation,
      progress: { phase: 'validating', completedFiles: 2, totalFiles: 10 }
    })
  )
  expect(document.body.textContent).not.toContain('Checking 2 of 10 files…')
  expect(document.body.textContent).not.toContain('1.0 KiB / 2.0 KiB')
  act(() =>
    usePackageOperationStore.getState().receive({ ...operation, progress: { phase: 'validating' } })
  )
  expect(document.body.textContent).not.toContain('Validating package…')
  expect(document.body.textContent).not.toContain('1.0 KiB / 2.0 KiB')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  act(() =>
    usePackageOperationStore.getState().receive({
      ...operation,
      state: 'awaiting-selection',
      progress: { phase: 'confirming' },
      importPreview: {
        title: 'Research',
        projectName: 'Source',
        branchCount: 1,
        messageCount: 2,
        fileCount: 1,
        totalBytes: 2048,
        omissions: []
      }
    })
  )
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  expect(document.querySelector('[aria-current="step"]')).toBeNull()
  expect(document.querySelector('[role="progressbar"], progress')).toBeNull()
  act(() =>
    usePackageOperationStore.getState().receive({
      ...operation,
      progress: { phase: 'importing', completedBytes: 1024, totalBytes: 2048 }
    })
  )
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Importing research…')
  expect(document.querySelector('progress')?.getAttribute('aria-valuetext')).toBe(
    'Importing research…: 50%'
  )
  expect(document.body.textContent).not.toContain('No Session has been created yet.')
})

it.each([false, true])(
  'offers the next queued package only after cleanup finishes (%s)',
  async (cleanupPending) => {
    const operation: PackageOperationSnapshot = {
      id: 'finished-import',
      kind: 'import',
      state: 'succeeded',
      progress: { phase: 'cleaning' },
      importTarget: { projectName: 'Research destination' },
      cleanupPending,
      result: { imported: { projectId: 'destination', sessionId: 'imported' } },
      pendingImports: [{ id: 'next', filename: 'next.science' }]
    }
    const request = vi.fn(async () => operation)
    vi.stubGlobal('api', {
      sessions: { packageOperation: request, onPackageOperation: () => () => undefined }
    })
    usePackageOperationStore.setState({ operation, open: true })
    await act(async () => root.render(<SessionPackageOperation />))
    expect(document.body.textContent).toContain('Session imported')
    expect(document.body.textContent).toContain('Research destination')
    expect(document.body.textContent).not.toContain('Keep the app open')
    expect(document.querySelector('[aria-current="step"]')).toBeNull()
    const next = [...document.querySelectorAll('button')].find((item) =>
      item.textContent?.startsWith('Open next package')
    )
    expect(Boolean(next)).toBe(!cleanupPending)
    if (next) {
      await act(async () => next.click())
      expect(request).toHaveBeenCalledWith({ action: 'next-import', operationId: operation.id })
    }
  }
)

it('distinguishes saving from package creation and shows the exported path', async () => {
  const operation: PackageOperationSnapshot = {
    ...snapshot,
    state: 'running',
    progress: { phase: 'compressing' }
  }
  vi.stubGlobal('api', {
    sessions: { packageOperation: async () => operation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.setState({ operation, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Compressing package…')
  act(() =>
    usePackageOperationStore
      .getState()
      .receive({ ...operation, progress: { phase: 'saving', completedBytes: 80, totalBytes: 100 } })
  )
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Saving package…')
  expect(document.querySelector('progress')?.getAttribute('aria-valuetext')).toBe(
    'Saving package…: 80%'
  )
  act(() =>
    usePackageOperationStore
      .getState()
      .receive({ ...operation, state: 'succeeded', result: { filePath: 'research.science' } })
  )
  expect(document.body.textContent).toContain('Session package exported')
  expect(document.body.textContent).toContain('research.science')
  expect(document.querySelector('[role="progressbar"], progress')).toBeNull()
})

afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
  document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
  useSettingsStore.setState({ team: undefined })
  useTeamCaseStore.getState().reset()
})

it('starts with a simple export summary and reveals optional controls on request', async () => {
  const request = vi.fn(async () => snapshot)
  vi.stubGlobal('api', {
    sessions: { onPackageOperation: () => () => undefined, packageOperation: request }
  })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  expect(document.querySelector('input[type="number"]')).toBeNull()
  expect(document.activeElement?.textContent).toBe('Export Session package')
  expect(document.querySelector('[role="checkbox"]')).toBeNull()
  expect(document.body.textContent).not.toContain('Transfer settings')
  expect(document.body.textContent).toContain('Optional files: 0 / 3 selected')
  expect(document.body.textContent).not.toContain('Some file contents are not included')
  await act(async () => button('Choose save location…').click())
  expect(request).toHaveBeenLastCalledWith({
    action: 'select',
    includePdfNotes: false,
    operationId: snapshot.id,
    excludedStorageKeys: snapshot.files!.map((file) => file.storageKey)
  })
  act(() => button('Customize contents').click())
  const settings = [...document.querySelectorAll('h4')]
    .find((element) => element.textContent === 'Transfer settings')
    ?.closest('section')
  expect(settings?.querySelector('[role="combobox"]')?.textContent).toContain('Auto')
  expect(settings?.closest('details')).toBeNull()
  const optionalFiles = [...document.querySelectorAll('h4')]
    .find((element) => element.textContent === 'Optional files')
    ?.closest('section')
  expect(optionalFiles?.querySelector('[aria-label="Search optional files"]')).not.toBeNull()
  const filters = button('File filters')
  expect(filters.closest('section')).toBe(optionalFiles)
  expect(filters.textContent).toBe('')
  expect(filters.getAttribute('aria-expanded')).toBe('false')
  const filterContent = document.getElementById(filters.getAttribute('aria-controls')!)
  expect(filterContent?.hidden).toBe(true)
  act(() => filters.click())
  expect(filterContent?.hidden).toBe(false)
  expect(
    [...document.querySelectorAll('details')]
      .filter(
        (element) => element.querySelector('summary')?.textContent === 'Versions and dependencies'
      )
      .every((element) => !element.open)
  ).toBe(true)
  expect(document.querySelector('input[type="number"]')).not.toBeNull()
  expect(document.querySelector('[role="checkbox"]')).not.toBeNull()
})

it('allows selecting a 32 GiB file while disabling files over the limit', async () => {
  const inventory = {
    ...snapshot,
    files: [{ ...snapshot.files![0], sizeBytes: 32 * 1024 ** 3 }, snapshot.files![2]]
  }
  const request = vi.fn(async () => inventory)
  vi.stubGlobal('api', {
    sessions: { onPackageOperation: () => () => undefined, packageOperation: request }
  })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.body.textContent).toContain('Optional files: 0 / 2 selected')
  act(() => button('Customize contents').click())
  expect(document.body.textContent).toContain('Files larger than 32.0 GiB cannot be included.')
  expect(document.querySelector('[role="checkbox"][disabled]')?.getAttribute('aria-label')).toBe(
    'raw.bin'
  )
  act(() => button('Select all').click())
  await act(async () => button('Choose save location…').click())
  expect(request).toHaveBeenLastCalledWith({
    action: 'select',
    includePdfNotes: false,
    operationId: snapshot.id,
    excludedStorageKeys: ['artifacts/p/s/oversized']
  })
})

it('shows a matching renamed version beyond the initial version page without changing group selection', async () => {
  const inventory = {
    ...snapshot,
    files: Array.from({ length: 60 }, (_, i) => ({
      ...snapshot.files![0],
      storageKey: `artifacts/p/s/v${i + 1}`,
      versionNumber: i + 1,
      filename: i === 59 ? 'final.csv' : 'draft.csv'
    }))
  }
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: () => () => undefined,
      packageOperation: vi.fn(async () => inventory)
    }
  })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  expect(document.body.textContent).toContain(
    "Some files won't be included in this session package."
  )
  act(() => button('Customize contents').click())
  act(() => button('Select all').click())
  expect(document.body.textContent).not.toContain(
    "Some files won't be included in this session package."
  )
  const search = document.querySelector('input:not([type])') as HTMLInputElement
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'final')
    search.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(document.body.textContent).toContain('final.csv')
  expect(document.body.textContent).toContain('Version 60')
  expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(1)
  expect(document.body.textContent).toContain('All versions')
  act(() => (document.querySelector('[role="checkbox"]') as HTMLElement).click())
  expect(document.body.textContent).toContain('Optional files: 0 / 60 selected')
})

it('shows the reason and Close when export is blocked before packaging', async () => {
  const error =
    'Respond to the permission request in the conversation, then export again after the run finishes.'
  usePackageOperationStore.setState({
    open: true,
    operation: {
      ...snapshot,
      files: undefined,
      state: 'failed',
      progress: { phase: 'preparing' },
      error,
      exportBlocked: true
    }
  })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(error)
  expect(document.querySelector('details')).toBeNull()
  expect(document.body.textContent).not.toContain('Try again')
  expect(button('Close')).toBeDefined()
})

it.each([
  ['export', { phase: 'copying' }],
  ['import', { phase: 'importing', importStage: 'publish' }]
] as const)('shows failed stage details only for imports (%s)', async (kind, progress) => {
  usePackageOperationStore.setState({ open: true })
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: () => () => undefined,
      packageOperation: vi.fn(async () => ({
        ...snapshot,
        kind,
        state: 'failed',
        progress,
        error: 'Disk full'
      }))
    }
  })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  if (kind === 'import') {
    expect(document.body.textContent).toContain('Last stage: Finishing import…')
    expect(document.querySelector('details')?.closest('[role="alert"]')).toBeNull()
  } else expect(document.querySelector('details')).toBeNull()
  expect(button('Try again')).toBeDefined()
  const alert = document.querySelector('[role="alert"]')
  expect(alert?.textContent).toContain('Disk full')
  expect(alert?.textContent).not.toContain('Package operation failed')
  expect(alert?.textContent).not.toContain('Last stage:')
})

it('selects file contents with a size filter and keeps selection separate from metadata', async () => {
  let currentSnapshot = snapshot
  const request = vi.fn(async () => currentSnapshot)
  let publish!: (value: PackageOperationSnapshot) => void
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: (listener: typeof publish) => {
        publish = listener
        return () => undefined
      },
      packageOperation: request
    }
  })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  act(() => button('Customize contents').click())
  act(() => button('Select all').click())
  expect(document.body.textContent).not.toContain(
    'Conversation and evidence metadata are always included'
  )
  const versions = [...document.querySelectorAll('details')].find(
    (element) =>
      element.parentElement?.textContent?.includes('result.csv') &&
      element.querySelector('summary')?.textContent === 'Versions and dependencies'
  )!
  await act(async () => {
    versions.open = true
    versions.dispatchEvent(new Event('toggle'))
  })
  expect(document.body.textContent).toContain('Notebook run-1')
  act(() => button('Exclude large files').click())
  expect(document.body.textContent).toContain('Optional files: 1 / 3 selected')
  act(() => (document.querySelector('[aria-label="Hide progress"]') as HTMLButtonElement).click())
  act(() => button('Continue setup').click())
  expect(document.body.textContent).toContain('Optional files: 1 / 3 selected')
  await act(async () => button('Choose save location…').click())
  expect(request).toHaveBeenLastCalledWith({
    action: 'select',
    includePdfNotes: false,
    operationId: 'operation-1',
    excludedStorageKeys: ['artifacts/p/s/oversized', 'artifacts/p/s/large']
  })
  currentSnapshot = { ...snapshot, id: 'operation-2' }
  await act(async () => publish(currentSnapshot))
  expect(document.body.textContent).toContain('Optional files: 0 / 3 selected')
})

it('keeps a running export in the header and restores detailed progress on demand', async () => {
  const running = {
    ...snapshot,
    state: 'running' as const,
    files: undefined,
    progress: { phase: 'copying' as const, completedBytes: 50, totalBytes: 100 }
  }
  const request = vi.fn(async () => running)
  const remove = vi.fn()
  vi.stubGlobal('api', {
    sessions: { onPackageOperation: () => remove, packageOperation: request }
  })
  await act(async () =>
    root.render(
      <>
        <PackageExportProgressButton />
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  const progress = document.querySelector('progress')!
  expect(progress.value).toBe(50)
  expect(progress.max).toBe(100)
  act(() => (document.querySelector('[aria-label="Hide progress"]') as HTMLButtonElement).click())
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.querySelector('progress')).toBeNull()
  expect(document.querySelector('[aria-label="Package progress"]')).toBeNull()
  const headerButton = document.querySelector<HTMLButtonElement>('button[title="Copying files…"]')!
  expect(headerButton.getAttribute('aria-label')).toContain('View progress')
  act(() => headerButton.click())
  expect(document.querySelector('progress')?.value).toBe(50)
  expect(document.querySelector('progress')?.max).toBe(100)
  await act(async () => button('Cancel').click())
  expect(request).toHaveBeenLastCalledWith({ action: 'cancel', operationId: 'operation-1' })
  act(() => root.render(null))
  expect(remove).toHaveBeenCalledOnce()
})

it('keeps export input requests and failures discoverable in the header', async () => {
  const running: PackageOperationSnapshot = {
    ...snapshot,
    state: 'running',
    files: undefined,
    progress: { phase: 'compressing' }
  }
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: () => () => undefined,
      packageOperation: vi.fn(async () => running)
    }
  })
  usePackageOperationStore.setState({ operation: running, open: false })
  await act(async () =>
    root.render(
      <>
        <PackageExportProgressButton />
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  expect(document.querySelector('button[title="Compressing package…"]')).not.toBeNull()
  act(() =>
    usePackageOperationStore.getState().receive({
      ...running,
      progress: { phase: 'choosing-location' }
    })
  )
  expect(document.querySelector('button[title="Waiting for a save location…"]')).not.toBeNull()
  act(() =>
    usePackageOperationStore.getState().receive({
      ...running,
      state: 'failed',
      error: 'Disk full'
    })
  )
  const failedButton = document.querySelector<HTMLButtonElement>(
    'button[title="Package operation failed"]'
  )!
  act(() => failedButton.click())
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Disk full')
})

it('keeps import progress available when hidden and waits for cancellation cleanup', async () => {
  const running: PackageOperationSnapshot = {
    id: 'import',
    kind: 'import',
    state: 'running',
    progress: {
      phase: 'importing',
      completedBytes: 40,
      totalBytes: 100,
      currentFile: 'results.csv'
    }
  }
  let publish!: (value: PackageOperationSnapshot) => void
  const request = vi.fn(async () => running)
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: (listener: typeof publish) => {
        publish = listener
        return () => undefined
      },
      packageOperation: request
    }
  })
  await act(async () =>
    root.render(
      <>
        <PackageExportProgressButton />
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  expect(document.body.textContent).toContain('Importing research…')
  expect(document.body.textContent).toContain('results.csv')
  expect(document.querySelector('progress')?.value).toBe(40)
  act(() => button('Run in background').click())
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.body.textContent).toContain('Importing research…')
  expect(document.querySelector('button[title="Importing research…"]')).not.toBeNull()
  act(() => button('View progress').click())
  await act(async () => button('Cancel').click())
  expect(request).toHaveBeenLastCalledWith({ action: 'cancel', operationId: 'import' })
  act(() => publish({ ...running, state: 'cancelling' }))
  expect(button('Cancel').disabled).toBe(true)
  expect(document.body.textContent).toContain('Cancelling and cleaning up…')
  act(() => publish({ ...running, state: 'cancelled' }))
  expect(document.body.textContent).toContain('Package operation cancelled')
  act(() => button('Close').click())
  expect(document.querySelector('[aria-label="Package progress"]')).toBeNull()
})

it('dismisses a completed operation instead of leaving an undismissable floating action', async () => {
  const completed: PackageOperationSnapshot = { ...snapshot, state: 'succeeded', files: undefined }
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: () => () => undefined,
      packageOperation: vi.fn(async () => completed)
    }
  })
  usePackageOperationStore.setState({ open: true })
  await act(async () =>
    root.render(
      <>
        <PackageExportProgressButton />
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  act(() => button('Close').click())
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(
    [...document.querySelectorAll('button')].some((item) =>
      item.textContent?.includes('Export Session package')
    )
  ).toBe(false)
})

it('shows retained bytes and small-file units and searches without changing the selection', async () => {
  const inventory = {
    ...snapshot,
    summary: {
      metadataBytes: 0,
      retainedFiles: [
        {
          storageKey: 'notebooks/p/s/results.bin',
          filename: 'results.bin',
          sizeBytes: 128 * 1024 ** 2
        }
      ]
    }
  }
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: () => () => undefined,
      packageOperation: vi.fn(async () => inventory)
    }
  })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  act(() => button('Customize contents').click())
  act(() => button('Select all').click())
  expect(document.body.textContent).toContain('128.0 MiB')
  expect(document.body.textContent).toContain('640.0 MiB')
  expect(document.body.textContent).toContain('1.0 KiB')
  const search = document.querySelector('input:not([type])') as HTMLInputElement
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'plot')
    search.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(document.querySelector('[aria-label="result.csv"]')).toBeNull()
  expect(document.querySelector('[aria-label="plot.png"]')).not.toBeNull()
  expect(document.body.textContent).toContain('Optional files: 2 / 3 selected')
})

it('shows a partly selected group and retains its draft across a failed export retry', async () => {
  const inventory = {
    ...snapshot,
    files: [
      snapshot.files![0],
      { ...snapshot.files![0], storageKey: 'artifacts/p/s/v2', versionNumber: 2 }
    ]
  }
  let currentSnapshot = inventory
  let publish!: (value: PackageOperationSnapshot) => void
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: (listener: typeof publish) => {
        publish = listener
        return () => undefined
      },
      packageOperation: vi.fn(async () => currentSnapshot)
    }
  })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  act(() => button('Customize contents').click())
  act(() =>
    usePackageOperationStore.setState({
      excludedStorageKeys: ['artifacts/p/s/v2'],
      selectionPreset: 'custom',
      threshold: '12'
    })
  )
  expect(document.querySelector('[aria-label="plot.png"]')?.getAttribute('aria-checked')).toBe(
    'mixed'
  )
  act(() => publish({ ...inventory, state: 'failed', files: undefined }))
  act(() => publish({ ...inventory, id: 'retry', state: 'running', files: undefined }))
  currentSnapshot = { ...inventory, id: 'retry' }
  await act(async () => publish(currentSnapshot))
  act(() => button('Customize contents').click())
  expect(document.querySelector('[aria-label="plot.png"]')?.getAttribute('aria-checked')).toBe(
    'mixed'
  )
  expect((document.querySelector('input[type="number"]') as HTMLInputElement).value).toBe('12')
})

it('paginates large inventories while selection applies across all pages', async () => {
  const inventory = {
    ...snapshot,
    files: Array.from({ length: 1000 }, (_, i) => ({
      ...snapshot.files![0],
      storageKey: `artifacts/p/s/f${i}`,
      filename: `file${i}`,
      groupId: `f${i}`,
      sizeBytes: i + 1
    }))
  }
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: () => () => undefined,
      packageOperation: vi.fn(async () => inventory)
    }
  })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  act(() => button('Customize contents').click())
  act(() => button('Select all').click())
  expect(document.querySelectorAll('[role="checkbox"]')).toHaveLength(25)
  expect(document.querySelector('[aria-label="file999"]')).not.toBeNull()
  act(() => button('Next').click())
  expect(document.querySelector('[aria-label="file999"]')).toBeNull()
  expect(document.body.textContent).toContain('Page 2 of 40')
  expect(document.body.textContent).toContain('Optional files: 1000 / 1000 selected')
})

it('does not carry a previous operation action error into a new transfer', async () => {
  let currentSnapshot = snapshot
  let publish!: (value: PackageOperationSnapshot) => void
  const request = vi.fn(async (action) => {
    if (action.action === 'select') throw new Error('Selection submission failed')
    return currentSnapshot
  })
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: (listener: typeof publish) => {
        publish = listener
        return () => undefined
      },
      packageOperation: request
    }
  })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  await act(async () => button('Choose save location…').click())
  const alert = getByRole(document.body, 'alert')
  expect(alert.textContent).toContain('Selection submission failed')
  const notice = alert.closest('[data-alert-level="warning"]')
  expect(notice?.classList).toContain('alert-card')
  currentSnapshot = { ...snapshot, id: 'next-transfer' }
  await act(async () => publish(currentSnapshot))
  expect(document.body.textContent).not.toContain('Selection submission failed')
})

it('lets the user inspect retained files beyond the first page', async () => {
  const inventory = {
    ...snapshot,
    files: [],
    summary: {
      metadataBytes: 0,
      retainedFiles: [
        ...Array.from({ length: 30 }, (_, i) => ({
          storageKey: `notebooks/p/s/f${i}`,
          filename: `retained-${i}.csv`,
          sizeBytes: i + 1
        })),
        {
          storageKey: 'artifacts/p/s/evidence.json',
          filename: 'artifacts/p/s/evidence.json',
          sizeBytes: 1
        }
      ]
    }
  }
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: () => () => undefined,
      packageOperation: vi.fn(async () => inventory)
    }
  })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  act(() => button('Customize contents').click())
  const requiredFiles = button('Required files')
  expect(requiredFiles.getAttribute('aria-expanded')).toBe('false')
  act(() => requiredFiles.click())
  expect(requiredFiles.getAttribute('aria-expanded')).toBe('true')
  expect(document.querySelector('[title="retained-29.csv"]')).not.toBeNull()
  expect(document.querySelector('[title="retained-0.csv"]')).toBeNull()
  act(() => button('Next').click())
  expect(document.querySelector('[title="retained-0.csv"]')).not.toBeNull()
  expect(document.querySelector('[title="retained-29.csv"]')).toBeNull()
  act(() => button('Artifacts1').click())
  expect(document.querySelector('[title="artifacts/p/s/evidence.json"]')?.textContent).toBe(
    'evidence.json'
  )
  expect(document.querySelector('[title="retained-0.csv"]')).toBeNull()
  expect(document.body.textContent).not.toContain('Page 2')
  act(() => button('Notebook30').click())
  expect(document.body.textContent).toContain('Page 1 of 2')
  expect(document.querySelector('[title="retained-29.csv"]')).not.toBeNull()
})

it('requires an explicit destination for an opened file and hides archived projects', async () => {
  const operation: PackageOperationSnapshot = {
    id: 'opened-file',
    kind: 'import',
    state: 'awaiting-selection',
    progress: { phase: 'selecting' },
    importFilename: 'research.science',
    importRequestId: 'file-request'
  }
  const packageOperation = vi.fn(async () => operation)
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined },
    projects: {
      list: async () => [
        { id: 'target', name: 'Cancer research', createdAt: 1, updatedAt: 1 },
        { id: 'archived', name: 'Archived research', createdAt: 1, updatedAt: 1, archivedAt: 2 }
      ]
    }
  })
  usePackageOperationStore.setState({ operation, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(button('Continue').disabled).toBe(true)
  expect(document.body.textContent).not.toContain('Archived research')
  expect(document.body.textContent).not.toContain('Choose package contents')
  await act(async () => (document.querySelector('input[value=target]') as HTMLInputElement).click())
  await act(async () => button('Continue').click())
  expect(packageOperation).toHaveBeenCalledWith({
    action: 'select-project',
    operationId: 'opened-file',
    target: { projectId: 'target' }
  })
})

it.each([
  { marketplace: true, view: 'workspace' as const, selected: true },
  { marketplace: true, view: 'home' as const, selected: false },
  { marketplace: false, view: 'workspace' as const, selected: false }
])(
  'preselects only project Marketplace imports ($marketplace, $view)',
  async ({ marketplace, view, selected }) => {
    const navigation = useNavigationStore.getState()
    const operation: PackageOperationSnapshot = {
      id: 'marketplace-import',
      kind: 'import',
      state: 'awaiting-selection',
      progress: { phase: 'selecting' },
      importFilename: 'research.science'
    }
    const packageOperation = vi.fn(async () => operation)
    vi.stubGlobal('api', {
      sessions: { packageOperation, onPackageOperation: () => () => undefined },
      projects: {
        list: async () => [
          { id: 'other', name: 'Other research', createdAt: 1, updatedAt: 1 },
          { id: 'current', name: 'Current research', createdAt: 1, updatedAt: 1 }
        ]
      }
    })
    useNavigationStore.setState({ view, activeProjectId: 'current' })
    if (marketplace) {
      usePackageOperationStore.getState().receive({
        ...operation,
        state: 'running',
        useCaseDownload: { slug: 'research', completedBytes: 0 }
      })
    }
    usePackageOperationStore.getState().receive(operation)
    usePackageOperationStore.getState().setOpen(true)
    try {
      await act(async () => root.render(<SessionPackageOperation />))
      const inputs = [...document.querySelectorAll<HTMLInputElement>('input[type=radio]')]
      expect(inputs.map((input) => input.value)).toEqual(
        selected ? ['current', 'other'] : ['other', 'current']
      )
      expect(inputs.find((input) => input.value === 'current')?.checked).toBe(selected)
      expect(button('Continue').disabled).toBe(!selected)
      if (selected) {
        await act(async () => button('Continue').click())
        expect(packageOperation).toHaveBeenCalledWith({
          action: 'select-project',
          operationId: operation.id,
          target: { projectId: 'current' }
        })
      }
    } finally {
      await act(async () => useNavigationStore.setState(navigation))
    }
  }
)

it('keeps import confirmation in one dialog with omissions collapsed', async () => {
  const operation: PackageOperationSnapshot = {
    id: 'review-import',
    kind: 'import',
    state: 'awaiting-selection',
    progress: { phase: 'confirming' },
    importTarget: { projectId: 'target' },
    importFilename: 'research.science',
    importPreview: {
      title: 'Source research',
      projectName: 'Source',
      branchCount: 2,
      messageCount: 12,
      fileCount: 3,
      totalBytes: 1024,
      omissions: [{ kind: 'external', description: 'An external Session was not included.' }]
    }
  }
  const packageOperation = vi.fn(async () => operation)
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined },
    projects: {
      list: async () => [{ id: 'target', name: 'My research', createdAt: 1, updatedAt: 1 }]
    }
  })
  usePackageOperationStore.setState({ operation, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  expect(document.body.textContent).toContain('My research')
  expect(document.querySelector('details')?.open).toBe(false)
  expect(document.body.textContent).not.toContain('system dialog')
  await act(async () => button('Import').click())
  expect(packageOperation).toHaveBeenCalledWith({
    action: 'confirm-import',
    operationId: 'review-import'
  })
})

it('does not claim desktop import events on a remote Web client', async () => {
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
  const subscribe = vi.fn(() => () => undefined)
  const query = vi.fn(async () => null)
  vi.stubGlobal('api', { sessions: { packageOperation: query, onPackageOperation: subscribe } })
  try {
    await act(async () => root.render(<SessionPackageOperation />))
    expect(subscribe).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  } finally {
    document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
    document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
  }
})

it('renders the operation dialog for a local Web client', async () => {
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
  const subscribe = vi.fn(() => () => undefined)
  const operation: PackageOperationSnapshot = {
    id: 'local-web',
    kind: 'export',
    state: 'running',
    progress: { phase: 'copying' }
  }
  const query = vi.fn(async () => operation)
  vi.stubGlobal('api', { sessions: { packageOperation: query, onPackageOperation: subscribe } })
  usePackageOperationStore.setState({ operation, open: true })
  try {
    await act(async () => root.render(<SessionPackageOperation />))
    expect(subscribe).toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  } finally {
    document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
    document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
  }
})

it('saves a local Web export result to the browser from the footer button', async () => {
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
  const saveManagedFile = vi.fn(async () => ({ saved: true }))
  const operation: PackageOperationSnapshot = {
    id: 'export-done',
    kind: 'export',
    state: 'succeeded',
    progress: { phase: 'saving' },
    result: { filePath: 'C:\\tmp\\research.science' }
  }
  vi.stubGlobal('api', {
    sessions: {
      packageOperation: vi.fn(async () => operation),
      onPackageOperation: () => () => undefined
    },
    saveManagedFile
  })
  usePackageOperationStore.setState({ operation, open: true })
  try {
    await act(async () => root.render(<SessionPackageOperation />))
    await act(async () => button('Download research.science').click())
    expect(saveManagedFile).toHaveBeenCalledExactlyOnceWith({
      source: 'local',
      path: 'C:\\tmp\\research.science',
      suggestedName: 'research.science'
    })
  } finally {
    document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
    document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
  }
})

it('does not navigate when restoring a completed import snapshot', async () => {
  const operation: PackageOperationSnapshot = {
    id: 'old-import',
    kind: 'import',
    state: 'succeeded',
    progress: { phase: 'importing' },
    result: { imported: { projectId: 'target', sessionId: 'imported' } }
  }
  const navigate = vi.spyOn(useNavigationStore.getState(), 'openSession')
  vi.stubGlobal('api', {
    sessions: { packageOperation: async () => operation, onPackageOperation: () => () => undefined }
  })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(navigate).not.toHaveBeenCalled()
})

it.each([false, true])(
  'navigates once after automatic import even with another receipt (%s)',
  async (receiving) => {
    const operation: PackageOperationSnapshot = {
      id: 'confirmed-import',
      kind: 'import',
      state: 'running',
      progress: { phase: 'importing' },
      importTarget: { projectId: 'target' }
    }
    const navigate = vi.spyOn(useNavigationStore.getState(), 'openSession').mockReturnValue(true)
    navigate.mockClear()
    vi.stubGlobal('api', {
      sessions: {
        packageOperation: async () => operation,
        onPackageOperation: () => () => undefined
      },
      projects: {
        list: async () => [{ id: 'target', name: 'My research', createdAt: 1, updatedAt: 1 }]
      }
    })
    usePackageOperationStore.setState({ operation, open: true })
    await act(async () => root.render(<SessionPackageOperation />))
    const completed: PackageOperationSnapshot = {
      ...operation,
      state: 'succeeded',
      importPreview: undefined,
      result: { imported: { projectId: 'target', sessionId: 'imported' } },
      browserTransfers: receiving
        ? [
            {
              id: 'another-receipt',
              filename: 'another.science',
              state: 'receiving',
              completedBytes: 2,
              totalBytes: 10
            }
          ]
        : []
    }
    await act(async () => usePackageOperationStore.getState().receive(completed))
    await act(async () => usePackageOperationStore.getState().receive(completed))
    expect(navigate).toHaveBeenCalledExactlyOnceWith(
      'target',
      'imported',
      'user',
      expect.any(Function)
    )
  }
)

it.each(['before-completion', 'during-project-refresh'])(
  'does not reclaim navigation %s during automatic import',
  async (when) => {
    const operation: PackageOperationSnapshot = {
      id: 'background-confirmed-import',
      kind: 'import',
      state: 'running',
      progress: { phase: 'importing' },
      importTarget: { projectId: 'target' }
    }
    const navigate = vi.spyOn(useNavigationStore.getState(), 'openSession').mockReturnValue(true)
    navigate.mockClear()
    let resolveProjects!: (rows: never[]) => void
    const listing = new Promise<never[]>((resolve) => {
      resolveProjects = resolve
    })
    vi.stubGlobal('api', {
      sessions: {
        packageOperation: async () => operation,
        onPackageOperation: () => () => undefined
      },
      projects: { list: () => listing }
    })
    usePackageOperationStore.setState({ operation, open: true })
    await act(async () => root.render(<SessionPackageOperation />))
    const leave = (): void =>
      useNavigationStore.setState((state) => ({
        explicitNavigationRevision: state.explicitNavigationRevision + 1
      }))
    if (when === 'before-completion') leave()
    await act(async () =>
      usePackageOperationStore.getState().receive({
        ...operation,
        state: 'succeeded',
        importPreview: undefined,
        result: { imported: { projectId: 'target', sessionId: 'imported' } }
      })
    )
    if (when === 'during-project-refresh') leave()
    await act(async () => resolveProjects([]))
    expect(navigate).not.toHaveBeenCalled()
  }
)

it('restores a hidden transfer only for an explicit presentation request', () => {
  const operation: PackageOperationSnapshot = {
    id: 'background',
    kind: 'import',
    state: 'running',
    progress: { phase: 'copying' }
  }
  const store = usePackageOperationStore.getState()
  store.receive(operation)
  store.setOpen(false)
  store.receive({ ...operation, progress: { phase: 'validating' } })
  expect(usePackageOperationStore.getState().open).toBe(false)
  store.receive({ ...operation, presentationRevision: 1 })
  expect(usePackageOperationStore.getState().open).toBe(true)
})

it('keeps a hidden selection closed across snapshots and opens a newly required step', () => {
  const store = usePackageOperationStore.getState()
  store.receive(snapshot)
  store.setOpen(false)
  store.receive({ ...snapshot, ioBytesPerSecond: 1024 })
  expect(usePackageOperationStore.getState().open).toBe(false)
  const presented = { ...snapshot, presentationRevision: 1 }
  store.receive(presented)
  expect(usePackageOperationStore.getState().open).toBe(true)
  store.setOpen(false)
  store.receive({ ...presented, state: 'running', progress: { phase: 'preparing' } })
  expect(usePackageOperationStore.getState().open).toBe(false)
  store.receive(presented)
  expect(usePackageOperationStore.getState().open).toBe(true)
  store.setOpen(false)
  store.receive({ ...presented, progress: { phase: 'confirming' } })
  expect(usePackageOperationStore.getState().open).toBe(true)
})

it('retains one export dialog and its task context through completion and cleanup', async () => {
  usePackageOperationStore.getState().receive(snapshot)
  await act(async () => root.render(<SessionPackageOperation />))
  const dialog = document.querySelector('[role="dialog"]')!
  const description = document.getElementById(dialog.getAttribute('aria-describedby')!)!
  for (const next of [
    { state: 'running', progress: { phase: 'choosing-location' } },
    { state: 'running', progress: { phase: 'preparing' } },
    { state: 'running', progress: { phase: 'copying' } },
    { state: 'running', progress: { phase: 'validating' } },
    { state: 'running', progress: { phase: 'compressing' } },
    { state: 'running', progress: { phase: 'saving' } },
    { state: 'running', progress: { phase: 'cleaning' } },
    { state: 'succeeded', progress: { phase: 'cleaning' } }
  ] satisfies Partial<PackageOperationSnapshot>[]) {
    await act(async () => usePackageOperationStore.getState().receive({ ...snapshot, ...next }))
    expect(document.querySelector('[role="dialog"]')).toBe(dialog)
    expect(dialog.querySelector('ol')).toBeNull()
    expect(description.textContent).toBe('Research history is always included.')
    expect(usePackageOperationStore.getState().open).toBe(true)
    if (next.progress.phase === 'preparing') {
      expect(dialog.textContent).toContain('Preparing package…')
      expect(dialog.textContent).not.toContain('Waiting for a save location…')
      expect(dialog.querySelector('[role="status"]')?.textContent).toBe('Preparing package…')
    }
  }
  expect(dialog.querySelector('[role="status"]')?.textContent).toBe('Session package exported')
})

for (const kind of ['export', 'import'] as const) {
  const phases =
    kind === 'import'
      ? (['copying', 'validating', 'importing', 'cleaning'] as const)
      : (['copying', 'compressing', 'saving', 'cleaning'] as const)
  for (const phase of phases) {
    it.each(['failed', 'cancelled', 'cancelling'] as const)(
      `shows the ${kind} outcome without redundant steps when %s during ${phase}`,
      async (state) => {
        usePackageOperationStore.getState().receive({
          ...snapshot,
          kind,
          state,
          progress: { phase }
        })
        usePackageOperationStore.getState().setOpen(true)
        await act(async () => root.render(<SessionPackageOperation />))
        expect(document.querySelector('[aria-label="Package steps"]')).toBeNull()
        expect(document.querySelector('[role="status"]')?.textContent).toBe(
          state === 'cancelling'
            ? 'Cancelling and cleaning up…'
            : state === 'failed'
              ? 'Package operation failed'
              : 'Package operation cancelled'
        )
      }
    )
  }
}

it.each([
  { state: 'running' as const, cleanupPending: false, canOpenNext: false },
  { state: 'succeeded' as const, cleanupPending: true, canOpenNext: false },
  { state: 'succeeded' as const, cleanupPending: false, canOpenNext: true }
])(
  'keeps the waiting queue secondary and respects cleanup: $state/$cleanupPending',
  async ({ state, cleanupPending, canOpenNext }) => {
    const operation: PackageOperationSnapshot = {
      id: 'queued',
      kind: 'import',
      state,
      cleanupPending,
      progress: { phase: 'importing' },
      pendingImports: [{ id: 'next', filename: 'next.science' }]
    }
    const packageOperation = vi.fn(async () => operation)
    vi.stubGlobal('api', { sessions: { packageOperation } })
    usePackageOperationStore.setState({ operation, open: true })
    await act(async () => root.render(<SessionPackageOperation />))
    expect(document.body.textContent).not.toContain('next.science')
    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Waiting packages (1)"]'
    )!
    await act(async () => trigger.click())
    expect(document.body.textContent).toContain('next.science')
    expect(document.body.textContent?.includes('Open next package')).toBe(canOpenNext)
    await act(async () => button('Remove').click())
    expect(packageOperation).toHaveBeenCalledWith({
      action: 'discard-import',
      operationId: 'queued',
      requestId: 'next'
    })
    if (canOpenNext) {
      await act(async () => button('Open next package').click())
      expect(packageOperation).toHaveBeenCalledWith({
        action: 'next-import',
        operationId: 'queued'
      })
    }
  }
)

it('shows queue overflow immediately and allows dismissing its warning', async () => {
  const operation: PackageOperationSnapshot = {
    id: 'full',
    kind: 'import',
    state: 'running',
    progress: { phase: 'importing' },
    importQueueFull: true
  }
  const packageOperation = vi.fn(async () => operation)
  vi.stubGlobal('api', { sessions: { packageOperation } })
  usePackageOperationStore.setState({ operation, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Waiting list is full.')
  await act(async () => button('Dismiss').click())
  expect(packageOperation).toHaveBeenCalledWith({
    action: 'dismiss-queue-warning',
    operationId: 'full'
  })
})

it('explains the always-included content without displaying an empty optional selection', async () => {
  const operation: PackageOperationSnapshot = {
    ...snapshot,
    files: [],
    summary: { metadataBytes: 8192, retainedFiles: [] }
  }
  vi.stubGlobal('api', {
    sessions: {
      packageOperation: vi.fn(async () => operation),
      onPackageOperation: () => () => undefined
    }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.body.textContent).not.toContain('Optional files: 0 / 0')
  expect(document.body.textContent).toContain('History and required evidence')
  expect(document.body.textContent).toContain('8.0 KiB')
})

it.each([false, true])(
  'offers a different opened package only after cleanup settles (%s)',
  async (cleanupPending) => {
    const failed: PackageOperationSnapshot = {
      id: 'failed-file',
      kind: 'import',
      state: 'failed',
      progress: { phase: 'validating' },
      importRequestId: 'file-request',
      importTarget: { projectId: 'target-project' },
      error: 'Could not validate package.',
      cleanupPending
    }
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const importPackage = vi.fn(() => pending)
    const packageOperation = vi.fn(async () => failed)
    vi.stubGlobal('api', {
      sessions: { importPackage, packageOperation, onPackageOperation: () => () => undefined }
    })
    usePackageOperationStore.setState({ operation: failed, open: true })
    await act(async () => root.render(<SessionPackageOperation />))
    packageOperation.mockClear()
    if (cleanupPending) {
      expect(
        [...document.querySelectorAll('button')].some(
          (item) => item.textContent === 'Choose another package'
        )
      ).toBe(false)
      expect(button('Retry cleanup')).toBeDefined()
      return
    }
    try {
      act(() => button('Choose another package').click())
      expect(importPackage).toHaveBeenCalledWith({ projectId: 'target-project' })
      expect(button('Choose another package').disabled).toBe(true)
      expect(button('Try again').disabled).toBe(true)
      expect(packageOperation).not.toHaveBeenCalled()
    } finally {
      await act(async () => {
        finish()
        await pending
      })
    }
  }
)

it('includes Literature PDFs in Full, excludes them in Essential, and selects them individually in Custom', async () => {
  const file = {
    storageKey: 'uploads/p/s/paper/versions/v/content',
    filename: 'paper.pdf',
    sizeBytes: 4096,
    groupId: 'paper',
    source: 'literature' as const,
    versionNumber: 1,
    dependentFiles: []
  }
  const operation: PackageOperationSnapshot = { ...snapshot, files: [file] }
  vi.stubGlobal('api', {
    sessions: {
      packageOperation: vi.fn(async () => operation),
      onPackageOperation: () => () => undefined
    }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  expect(usePackageOperationStore.getState().excludedStorageKeys).toEqual([file.storageKey])
  expect(document.body.textContent).not.toContain('Literature metadata is always included.')
  await act(async () =>
    document.querySelector<HTMLInputElement>('input[aria-label="Full export"]')!.click()
  )
  expect(usePackageOperationStore.getState().excludedStorageKeys).toEqual([])
  await act(async () => button('Customize contents').click())
  const checkbox = document.querySelector<HTMLButtonElement>(
    '[role="checkbox"][aria-label="paper.pdf"]'
  )!
  expect(checkbox.getAttribute('data-state')).toBe('checked')
  await act(async () => checkbox.click())
  expect(usePackageOperationStore.getState().selectionPreset).toBe('custom')
  expect(usePackageOperationStore.getState().excludedStorageKeys).toEqual([file.storageKey])
  await act(async () => checkbox.click())
  expect(usePackageOperationStore.getState().excludedStorageKeys).toEqual([])
  await act(async () =>
    document.querySelector<HTMLInputElement>('input[aria-label="Essential export"]')!.click()
  )
  expect(usePackageOperationStore.getState().excludedStorageKeys).toEqual([file.storageKey])
})

it('never labels required Literature PDF evidence as Essential export', async () => {
  const file = {
    storageKey: 'uploads/p/s/a/versions/v/content',
    filename: 'evidence.pdf',
    sizeBytes: 4096,
    groupId: 'a',
    source: 'literature' as const,
    versionNumber: 1,
    dependentFiles: [],
    requiredForEvidence: true
  }
  const operation: PackageOperationSnapshot = { ...snapshot, files: [file] }
  vi.stubGlobal('api', {
    sessions: {
      packageOperation: vi.fn(async () => operation),
      onPackageOperation: () => () => undefined
    }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  expect(usePackageOperationStore.getState().selectionPreset).toBe('custom')
  const essential = document.querySelector<HTMLInputElement>(
    'input[aria-label="Essential export"]'
  )!
  expect(essential.disabled).toBe(true)
  expect(essential.checked).toBe(false)
  expect(usePackageOperationStore.getState().excludedStorageKeys).toEqual([])
  expect(document.body.textContent).toContain(
    'Essential export is unavailable because a Literature PDF is required evidence.'
  )
})

const sensitiveReview: PackageOperationSnapshot = {
  ...snapshot,
  state: 'awaiting-selection',
  progress: { phase: 'confirming' },
  sensitiveExportReview: {
    expiresAt: 2_000_000_000_000,
    destination: '/tmp/review.science',
    fileDigest: { sizeBytes: 7, checksum: 'c'.repeat(64) }
  },
  sensitiveContent: [
    {
      location: 'session.json',
      offset: 0,
      rule: 'url',
      matchLength: 31,
      leftBoundary: 'start',
      rightBoundary: 'end',
      context: 'https://[redacted]@host/...',
      valueHash: 'a'.repeat(64)
    }
  ]
}

it.each([
  { label: 'detected', evidence: sensitiveReview.sensitiveContent, warned: true },
  { label: 'empty', evidence: [], warned: false },
  { label: 'absent', evidence: undefined, warned: false }
])('shows a saved package warning only for findings ($label)', async ({ evidence, warned }) => {
  const operation: PackageOperationSnapshot = {
    ...sensitiveReview,
    state: 'succeeded',
    progress: { phase: 'compressing' },
    result: { filePath: '/tmp/saved.science' },
    sensitiveExportReview: undefined,
    sensitiveContent: evidence
  }
  vi.stubGlobal('api', {
    sessions: { packageOperation: async () => operation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.setState({ operation, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  const text = document.body.textContent ?? ''
  expect(text.includes('Package saved. Review sensitive content before sharing.')).toBe(warned)
  expect(text.includes('Sensitive-content evidence')).toBe(warned)
  expect(text.includes('https://[redacted]@host/...')).toBe(warned)
  expect(text).not.toContain('valueHash')
  if (!warned) expect(text).toContain('Session package exported')
  expect(text).not.toContain('Export anyway')
})

it('requires fresh acknowledgement, sends the bound action once, and resets after failure', async () => {
  let reject!: (error: Error) => void
  const packageOperation = vi.fn((request: { action: string }) =>
    request.action === 'snapshot'
      ? Promise.resolve(sensitiveReview)
      : new Promise((_, rejectPromise) => {
          reject = rejectPromise
        })
  )
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.setState({ operation: sensitiveReview, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  expect(checkbox).not.toBeNull()
  expect(checkbox.checked).toBe(false)
  expect(button('Export anyway').disabled).toBe(true)
  expect(document.body.textContent).toContain('without redaction')
  await act(async () => checkbox.click())
  expect(button('Export anyway').disabled).toBe(false)
  await act(async () => {
    button('Export anyway').click()
    button('Export anyway').click()
  })
  expect(
    packageOperation.mock.calls.filter(
      ([request]) => request.action === 'export-with-sensitive-content'
    )
  ).toEqual([[{ action: 'export-with-sensitive-content', operationId: sensitiveReview.id }]])
  expect(document.body.textContent).toContain('/tmp/review.science')
  expect(button('Export anyway').disabled).toBe(true)
  expect(checkbox.disabled).toBe(true)
  await act(async () => reject(new Error('Export failed again')))
  expect(checkbox.checked).toBe(false)
  expect(button('Export anyway').disabled).toBe(true)
  await act(async () => checkbox.click())
  await act(async () => usePackageOperationStore.getState().setOpen(false))
  await act(async () => usePackageOperationStore.getState().setOpen(true))
  expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false)
  await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  await act(async () =>
    usePackageOperationStore.getState().receive({ ...sensitiveReview, id: 'replacement' })
  )
  expect(button('Export anyway').disabled).toBe(true)
})

it.each([
  { ...sensitiveReview, kind: 'fork' as const },
  { ...sensitiveReview, kind: 'import' as const },
  { ...sensitiveReview, state: 'failed' as const, sensitiveExportReview: undefined },
  { ...sensitiveReview, cleanupPending: true }
])('hides sensitive export acknowledgement for ineligible operation %#', async (operation) => {
  vi.stubGlobal('api', {
    sessions: { packageOperation: async () => operation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.setState({ operation, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.querySelector('input[type="checkbox"]')).toBeNull()
  expect(
    [...document.querySelectorAll('button')].some((item) => item.textContent === 'Export anyway')
  ).toBe(false)
})

it('shows the Desktop handoff without an approval control in the local Web UI', async () => {
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
  vi.stubGlobal('api', {
    sessions: {
      packageOperation: async () => sensitiveReview,
      onPackageOperation: () => () => undefined
    }
  })
  usePackageOperationStore.getState().receive(sensitiveReview)
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.body.textContent).toContain('Open Open-Science Desktop to review this export.')
  expect(document.querySelector('input[type="checkbox"]')).toBeNull()
  expect(document.body.textContent).not.toContain('Export anyway')
})

const imported = { projectId: 'target', sessionId: 'imported' }
const importedSession = {
  projectId: imported.projectId,
  id: imported.sessionId,
  title: 'Study',
  cwd: '',
  messages: [],
  status: 'idle' as const,
  createdAt: 1,
  updatedAt: 1,
  packageOrigin: {
    importId: 'operation',
    sourceProjectId: 'src',
    sourceSessionId: 's',
    importedAt: 1,
    manifestChecksum: 'a'.repeat(64)
  }
}
const controls = <ImportedSessionControls session={importedSession} />
const guideKey = previewTab(packageGuideId(imported.projectId, imported.sessionId))
const introduction = {
  id: 'att_note',
  name: 'introduction.md',
  originalName: 'introduction.md',
  sha256: 'a'.repeat(64),
  mimeType: 'text/markdown',
  categoryId: null,
  size: 4,
  addedAt: '2026-01-01T00:00:00Z'
}
const study: PackageAttachmentGroup = {
  title: 'Study',
  readOnly: true,
  index: { ...imported, schemaVersion: 1, revision: 1, categories: [], files: [introduction] }
}
const receipt: PackageOperationSnapshot = {
  id: 'completed-package',
  kind: 'import',
  state: 'succeeded',
  progress: { phase: 'importing' },
  result: { imported }
}

function prepareImport(): Mock<() => Promise<PackageAttachmentGroup[]>> {
  vi.clearAllMocks()
  useNavigationStore.setState({ view: 'workspace', activeProjectId: 'target' })
  useSessionStore.setState({ selectedSessionId: 'imported', sessions: [importedSession] })
  usePreviewWorkbenchStore.setState({
    activeProjectId: 'target',
    items: [],
    panelState: 'collapsed',
    activeItemId: undefined
  })
  useWorkspaceTabs.setState({ projects: { target: emptyWorkspaceTabs }, panelRequest: undefined })
  openWorkspaceTab('target', sessionTab('imported'), 'conversation')
  const list = vi.fn<() => Promise<PackageAttachmentGroup[]>>().mockResolvedValue([study])
  vi.stubGlobal('api', {
    sessions: {
      packageOperation: async () => usePackageOperationStore.getState().operation,
      onPackageOperation: () => () => undefined
    },
    projects: {
      list: async () => [{ id: 'target', name: 'Imported study', createdAt: 1, updatedAt: 1 }]
    },
    packageAttachments: { list }
  })
  return list
}

async function openImportReceipt(): Promise<void> {
  const navigate = vi.spyOn(useNavigationStore.getState(), 'openSession').mockReturnValue(true)
  usePackageOperationStore.setState({ operation: receipt, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  await act(async () => button('Open imported Session').click())
  await act(async () => navigate.mock.calls[0][3]!())
  await act(async () => root.render(<StrictMode>{controls}</StrictMode>))
}

it('opens the guide without resizing when session history contains a previous import', async () => {
  prepareImport()
  useSessionStore.setState({ sessions: [importedSession, { ...importedSession, id: 'previous' }] })
  await openImportReceipt()
  expect(useWorkspaceTabs.getState().projects.target.preview.active).toBe(guideKey)
  expect(useWorkspaceTabs.getState().panelRequest).toBeUndefined()
})

it.each(['ready', 'resized', 'unmounted'])(
  'keeps a loading guide through StrictMode replay until %s',
  async (state) => {
    const list = prepareImport()
    const attachments = Promise.withResolvers<PackageAttachmentGroup[]>()
    list.mockReturnValue(attachments.promise)
    if (state === 'resized') usePreviewWorkbenchStore.setState({ panelState: 'open' })
    await openImportReceipt()
    expect(useWorkspaceTabs.getState().panelRequest?.action).toBe('collapse-sidebar')
    expect(usePackageOperationStore.getState().pendingGuide).toBeDefined()
    if (state === 'unmounted') await act(async () => root.render(null))
    if (state === 'resized') {
      const tabs = useWorkspaceTabs.getState()
      tabs.clearPanelRequest(tabs.panelRequest!)
      tabs.recordPreviewResize()
    }
    await act(async () => attachments.resolve([study]))
    expect(usePackageOperationStore.getState().pendingGuide).toBeUndefined()
    if (state === 'unmounted') {
      expect(useWorkspaceTabs.getState().panelRequest).toBeUndefined()
      expect(usePreviewWorkbenchStore.getState().items).toEqual([])
      return
    }
    expect(useWorkspaceTabs.getState().projects.target.preview.active).toBe(guideKey)
    expect(useWorkspaceTabs.getState().panelRequest?.action).toBe(
      state === 'ready' ? 'narrow-preview' : undefined
    )
  }
)

it('does not resize on a manual open after cancelling a deferred guide', async () => {
  prepareImport()
  openWorkspaceTab('target', previewTab('notes'), 'preview')
  usePreviewWorkbenchStore.setState({ panelState: 'open', activeItemId: 'notes' })
  const cancel = vi.fn(() => false)
  const unregister = previewLeaveGuards.register('workbench:target:notes', cancel)
  try {
    await openImportReceipt()
    expect(cancel).toHaveBeenCalledOnce()
    expect(useWorkspaceTabs.getState().projects.target.preview.active).toBe(previewTab('notes'))
    expect(useWorkspaceTabs.getState().panelRequest?.action).toBe('collapse-sidebar')
  } finally {
    unregister()
  }
  useWorkspaceTabs.setState({ panelRequest: undefined })
  await act(async () => button('Session package guide').click())
  expect(useWorkspaceTabs.getState().projects.target.preview.active).toBe(guideKey)
  expect(useWorkspaceTabs.getState().panelRequest).toBeUndefined()
})

it('opens a fork without scheduling an imported guide', async () => {
  prepareImport()
  const navigate = vi.spyOn(useNavigationStore.getState(), 'openSession').mockReturnValue(true)
  usePackageOperationStore.setState({ operation: { ...receipt, kind: 'fork' }, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  await act(async () => button('Open forked Session').click())
  expect(navigate).toHaveBeenCalledExactlyOnceWith('target', 'imported', 'user')
  expect(usePreviewWorkbenchStore.getState().items).toEqual([])
})

it.each([
  'cold',
  'cached',
  'in-flight',
  'empty',
  'no introduction',
  'retry',
  'left',
  'switched',
  'preview',
  'preview only',
  'collapsed while loading',
  'left before introduction',
  'closed'
] as const)(
  'consumes the real guide initialization once after the import receipt (%s)',
  async (state) => {
    const list = prepareImport()
    const navigate = vi.spyOn(useNavigationStore.getState(), 'openSession').mockReturnValue(true)
    const old = Promise.withResolvers<PackageAttachmentGroup[]>()
    const fresh = Promise.withResolvers<PackageAttachmentGroup[]>()
    const previous =
      state === 'cached' || state === 'in-flight' ? (
        <PreviewToolContent
          item={{
            ...imported,
            sessionId: 'previous',
            type: 'tool',
            toolKind: 'package-guide',
            id: 'previous',
            title: 'Previous'
          }}
        />
      ) : null
    if (previous) list.mockReturnValueOnce(old.promise)
    list.mockReturnValueOnce(fresh.promise)
    usePackageOperationStore.setState({ operation: receipt, open: true })
    const renderImport = (conversation?: React.ReactNode, guide?: React.ReactNode): void =>
      root.render(
        <>
          <SessionPackageOperation />
          {previous}
          {conversation}
          <StrictMode>{guide}</StrictMode>
        </>
      )
    await act(async () => renderImport())
    if (state === 'cached') await act(async () => old.resolve([]))
    await act(async () => button('Open imported Session').click())
    expect(usePreviewWorkbenchStore.getState().items).toEqual([])
    if (state === 'preview only' || state === 'collapsed while loading') {
      const right = state === 'preview only' ? sessionTab('imported') : previewTab('another')
      openWorkspaceTab('target', right, 'preview')
      usePreviewWorkbenchStore.setState({ panelState: 'open' })
    }
    await act(async () => navigate.mock.calls[0][3]!())
    if (state === 'cold') expect(list).not.toHaveBeenCalled()
    await act(async () => renderImport(controls))
    expect(usePreviewWorkbenchStore.getState().items).toEqual([])
    if (state === 'in-flight') {
      await act(async () => old.resolve([]))
      expect(usePreviewWorkbenchStore.getState().items).toEqual([])
    }
    const tabs = (): WorkspaceTabs => useWorkspaceTabs.getState().projects.target
    const source = state === 'preview only' ? 'preview' : 'conversation'
    expect(tabs()[source].active).toBe(sessionTab('imported'))
    const leave = (): void =>
      useNavigationStore.setState((s) => ({
        explicitNavigationRevision: s.explicitNavigationRevision + 1
      }))
    act(() => {
      if (state === 'left') leave()
      if (state === 'collapsed while loading')
        useWorkspaceTabs
          .getState()
          .update('target', (layout) => ({ ...layout, conversationCollapsed: true }))
      if (state === 'switched') openWorkspaceTab('target', previewTab('another'), 'conversation')
      if (state === 'preview') openWorkspaceTab('target', previewTab('another'), 'preview')
    })
    if (state === 'retry') {
      await act(async () => fresh.reject(new Error('offline')))
      expect(usePreviewWorkbenchStore.getState().items).toEqual([])
      await act(async () => button('Retry').click())
    } else
      await act(async () =>
        fresh.resolve(
          state === 'empty'
            ? [{ ...study, index: { ...study.index, sessionId: 'other' } }]
            : state === 'no introduction'
              ? [
                  {
                    ...study,
                    index: {
                      ...study.index,
                      files: [{ ...introduction, name: 'report.md', originalName: 'report.md' }]
                    }
                  }
                ]
              : [study]
        )
      )
    if (['empty', 'left', 'switched', 'preview', 'collapsed while loading'].includes(state)) {
      expect(usePackageOperationStore.getState().pendingGuide).toBeUndefined()
      expect(useWorkspaceTabs.getState().panelRequest?.action).toBe(
        state === 'empty' ? 'collapse-sidebar' : undefined
      )
      expect(usePreviewWorkbenchStore.getState().items).toEqual([])
      expect(tabs().conversation.active).toBe(
        state === 'switched' ? previewTab('another') : sessionTab('imported')
      )
      return
    }
    const item = usePreviewWorkbenchStore.getState().items[0]
    if (item?.type !== 'tool' || item.toolKind !== 'package-guide')
      throw new Error('Missing imported guide')
    if (state === 'left before introduction') act(leave)
    if (state === 'closed')
      act(() =>
        useWorkspaceTabs
          .getState()
          .update('target', (layout) => removeWorkspaceTab(layout, guideKey))
      )
    await act(async () => renderImport(controls, <PreviewToolContent item={item} />))
    if (state === 'preview only') {
      expect(tabs().conversationCollapsed).toBe(true)
      expect(tabs().preview.active).toBe(guideKey)
      expect(tabs().conversation.tabs).toEqual([])
      return
    }
    const expected = ['cold', 'cached', 'in-flight', 'retry'].includes(state)
    expect(tabs().conversation.active).toBe(
      expected ? previewTab(packagePreviewId(study.index, introduction)) : sessionTab('imported')
    )
    expect(list).toHaveBeenCalledTimes(previous || state === 'retry' ? 2 : 1)
    const items = usePreviewWorkbenchStore.getState().items
    act(() => item.onPackageGuideReady?.(study))
    expect(usePreviewWorkbenchStore.getState().items).toBe(items)
  }
)

it.each([
  'inline',
  'loading',
  'other selected',
  'visible',
  'collapsed',
  'covered',
  'moved',
  'closed'
] as const)(
  'reveals the imported session in place from a background import receipt (%s)',
  async (state) => {
    const list = prepareImport()
    const inline = state === 'inline' || state === 'other selected'
    const loading = Promise.withResolvers<PackageAttachmentGroup[]>()
    if (state === 'loading') list.mockReturnValue(loading.promise)
    if (inline) list.mockResolvedValue([])
    const navigate = vi
      .spyOn(useNavigationStore.getState(), 'openSession')
      .mockImplementation((_p, _s, _reason, after) => {
        after?.()
        return true
      })
    usePackageOperationStore.setState({
      operation: { ...receipt, state: 'running', result: undefined },
      open: false
    })
    await act(async () =>
      root.render(
        <>
          <PackageOperationIndicator />
          <SessionPackageOperation />
          {controls}
        </>
      )
    )
    await act(async () => usePackageOperationStore.getState().receive(receipt))
    const pane = state === 'moved' ? 'conversation' : 'preview'
    const tabs = (): WorkspaceTabs => useWorkspaceTabs.getState().projects.target
    const calls = list.mock.calls.length
    if (state === 'loading') expect(tabs().preview.active).toBeUndefined()
    else if (!inline) expect(tabs().preview.active).toBe(guideKey)
    else expect(button('View replay')).toBeDefined()
    if (state === 'other selected') {
      openWorkspaceTab('target', sessionTab('other'), 'preview')
      usePreviewWorkbenchStore.setState({ panelState: 'open' })
      useSessionStore.setState({ selectedSessionId: 'other' })
    }
    if (state === 'closed') {
      usePreviewWorkbenchStore.getState().removeItem(packageGuideId('target', 'imported'))
      useWorkspaceTabs.getState().update('target', (layout) => removeWorkspaceTab(layout, guideKey))
      expect(tabs().preview.tabs).toEqual([])
    }
    if (state === 'moved') openWorkspaceTab('target', guideKey, pane)
    if (state === 'collapsed') usePreviewWorkbenchStore.setState({ panelState: 'collapsed' })
    if (state === 'covered' || state === 'moved')
      openWorkspaceTab('target', previewTab('replay'), pane)
    const before = tabs()
    await act(async () => button('View progress').click())
    await act(async () => button('Open imported Session').click())
    expect(usePackageOperationStore.getState().open).toBe(false)
    if (state === 'other selected') {
      expect(navigate).toHaveBeenCalledTimes(2)
      expect(navigate).toHaveBeenLastCalledWith('target', 'imported', 'user', expect.any(Function))
      return
    }
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(calls)
    if (state === 'inline') return
    if (state === 'loading') await act(async () => loading.resolve([study]))
    expect(tabs()[pane].active).toBe(guideKey)
    expect(tabs()[pane].tabs).toEqual(
      state === 'closed' || state === 'loading' ? [guideKey] : before[pane].tabs
    )
    if (pane === 'preview') expect(usePreviewWorkbenchStore.getState().panelState).toBe('open')
    if (state === 'visible') expect(tabs()).toBe(before)
  }
)

it('requires explicit opt-in before exporting notes shared across projects', async () => {
  const request = vi.fn(async () => undefined)
  vi.stubGlobal('api', { sessions: { packageOperation: request } })
  usePackageOperationStore.setState({
    operation: {
      ...snapshot,
      summary: { retainedFiles: [], metadataBytes: 0, pdfNotesAvailable: true }
    },
    open: true
  })
  await act(async () => root.render(<SessionPackageOperation />))
  const label = [...document.querySelectorAll('label')].find((node) =>
    node.textContent?.includes('Include shared PDF notes and annotations from all projects')
  )!
  const checkbox = label.querySelector<HTMLInputElement>('input')!
  expect(checkbox.checked).toBe(false)
  await act(async () => checkbox.click())
  await act(async () => button('Choose save location…').click())
  expect(request).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: 'select', includePdfNotes: true })
  )
})

it('shows isolated browser receipt progress and cancels the selected transfer without cancelling export', async () => {
  const operation: PackageOperationSnapshot = {
    ...snapshot,
    state: 'running',
    progress: { phase: 'copying' },
    files: undefined,
    browserTransfers: [
      {
        id: 'browser-a',
        filename: 'waiting.science',
        state: 'waiting',
        completedBytes: 0,
        totalBytes: 10
      },
      {
        id: 'browser-b',
        filename: 'receiving.science',
        state: 'receiving',
        completedBytes: 5,
        totalBytes: 10
      }
    ]
  }
  const packageOperation = vi.fn(async () => operation)
  vi.stubGlobal('api', {
    sessions: { packageOperation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.body.textContent).toContain('Waiting for browser…')
  expect(document.body.textContent).toContain('Receiving package…')
  const receiving = document.querySelector('[aria-label="receiving.science"]')!
  expect(receiving.textContent).toContain('50%')
  expect(receiving.textContent).toContain('5 B / 10 B')
  await act(async () => (receiving.querySelector('button') as HTMLButtonElement).click())
  expect(packageOperation).toHaveBeenCalledWith({
    action: 'cancel-browser-transfer',
    operationId: operation.id,
    transferId: 'browser-b'
  })
  expect(packageOperation).not.toHaveBeenCalledWith({ action: 'cancel', operationId: operation.id })
})

it('opens newly launched receipt progress even after the previous package dialog was dismissed', () => {
  const previous: PackageOperationSnapshot = { ...snapshot, state: 'succeeded', files: undefined }
  const store = usePackageOperationStore.getState()
  store.receive(previous)
  store.dismiss()
  store.receive({
    ...previous,
    browserTransfers: [
      {
        id: 'new-browser-transfer',
        filename: 'new.science',
        state: 'waiting',
        completedBytes: 0,
        totalBytes: 5
      }
    ]
  })
  expect(usePackageOperationStore.getState().open).toBe(true)
})

it('keeps an incoming import pending until onboarding finishes, then shows the destination picker', async () => {
  const incoming: PackageOperationSnapshot = {
    id: 'first-launch-import',
    kind: 'import',
    state: 'running',
    progress: { phase: 'validating' },
    importFilename: 'research.science'
  }
  let notify!: (value: PackageOperationSnapshot) => void
  vi.stubGlobal('api', {
    packagePresentation: {
      getState: async () => incoming,
      onStateChanged: (listener: typeof notify) => {
        notify = listener
        return () => undefined
      }
    }
  })
  useSettingsStore.setState({ isLoaded: false, onboardingCompletedAt: undefined })
  await act(async () => root.render(<ApplicationStartup>{null}</ApplicationStartup>))
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await act(async () => {
    useSettingsStore.setState({ isLoaded: true })
    notify({ ...incoming, state: 'awaiting-selection', progress: { phase: 'selecting' } })
  })
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await act(async () => useSettingsStore.setState({ onboardingCompletedAt: 42 }))
  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog?.textContent).toContain('research.science')
  expect(dialog?.textContent).toContain('Destination project')
})

it('shows native preparation before backend readiness and keeps one dialog through fast receipt', async () => {
  const preparing: PackageOperationSnapshot = {
    id: 'launch',
    kind: 'import',
    state: 'running',
    browserReceiptOnly: true,
    progress: { phase: 'preparing' },
    browserTransfers: [
      {
        id: 'transfer',
        filename: 'startup.science',
        state: 'preparing',
        completedBytes: 0,
        totalBytes: 10
      }
    ]
  }
  let notify!: (value: PackageOperationSnapshot) => void
  let runtimeReady!: (value: { phase: 'ready' }) => void
  let databaseReady!: (value: { phase: 'ready' }) => void
  const backend = vi.fn()
  const cancel = vi.fn(async () => undefined)
  vi.stubGlobal('api', {
    runtimeStartup: {
      getState: () => new Promise(() => undefined),
      onStateChanged: (listener: typeof runtimeReady) => {
        runtimeReady = listener
        return () => undefined
      }
    },
    databaseStartup: {
      getState: async () => ({ phase: 'checking' }),
      onStateChanged: (listener: typeof databaseReady) => {
        databaseReady = listener
        return () => undefined
      }
    },
    packagePresentation: {
      getState: async () => preparing,
      onStateChanged: (listener: typeof notify) => {
        notify = listener
        return () => undefined
      },
      cancelTransfer: cancel
    },
    sessions: { packageOperation: backend }
  })
  await act(async () =>
    root.render(
      <ApplicationStartup>
        <div data-testid="workspace" />
      </ApplicationStartup>
    )
  )
  expect(document.querySelector('[data-testid=workspace]')).toBeNull()
  expect(document.body.textContent).toContain('Preparing to receive package…')
  expect(document.body.textContent).toContain('startup.science')
  expect(backend).not.toHaveBeenCalled()
  const dialog = document.querySelector('[role="dialog"]')
  await act(async () => button('Cancel transfer').click())
  expect(cancel).toHaveBeenCalledWith('transfer')
  for (const state of ['waiting', 'receiving'] as const) {
    await act(async () =>
      notify({
        ...preparing,
        browserTransfers: [
          {
            ...preparing.browserTransfers![0],
            state,
            completedBytes: state === 'receiving' ? 5 : 0
          }
        ]
      })
    )
    expect(document.querySelector('[role="dialog"]')).toBe(dialog)
  }
  expect(document.body.textContent).toContain('50%')
  await act(async () =>
    notify({
      id: 'import',
      kind: 'import',
      state: 'running',
      progress: { phase: 'validating' },
      browserTransfers: []
    })
  )
  expect(document.querySelector('[role="dialog"]')).toBe(dialog)
  expect(document.body.textContent).toContain('Validating package…')
  expect(document.body.textContent).not.toContain('Transfer cancelled')
  await act(async () => runtimeReady({ phase: 'ready' }))
  expect(document.querySelector('[data-testid=workspace]')).toBeNull()
  await act(async () => databaseReady({ phase: 'ready' }))
  expect(document.querySelector('[data-testid=workspace]')).not.toBeNull()
  expect(document.querySelector('[role=dialog]')).toBe(dialog)
})

it('does not rewind a newer validation event to a stale preparing snapshot on late mount', async () => {
  let resolve!: (value: PackageOperationSnapshot) => void
  let notify!: (value: PackageOperationSnapshot) => void
  vi.stubGlobal('api', {
    packagePresentation: {
      getState: () =>
        new Promise<PackageOperationSnapshot>((done) => {
          resolve = done
        }),
      onStateChanged: (listener: typeof notify) => {
        notify = listener
        return () => undefined
      }
    }
  })
  await act(async () => root.render(<SessionPackageOperation />))
  const validating: PackageOperationSnapshot = {
    id: 'fast',
    kind: 'import',
    state: 'running',
    progress: { phase: 'validating' }
  }
  await act(async () => notify(validating))
  await act(async () => resolve({ ...validating, progress: { phase: 'preparing' } }))
  expect(document.body.textContent).toContain('Validating package…')
  expect(usePackageOperationStore.getState().operation).toEqual(validating)
})

it('shows an explicit startup error for a pending browser package', async () => {
  vi.stubGlobal('api', {
    packagePresentation: {
      getState: async () => ({
        id: 'failed-launch',
        kind: 'import',
        state: 'failed',
        browserReceiptOnly: true,
        progress: { phase: 'preparing' },
        browserTransfers: [
          {
            id: 'failed-transfer',
            filename: 'failed.science',
            state: 'failed',
            completedBytes: 0,
            totalBytes: 10
          }
        ]
      }),
      onStateChanged: () => () => undefined
    }
  })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.body.textContent).toContain(
    'Unable to prepare browser import. Resolve the startup error and try again.'
  )
  expect(document.body.textContent).toContain('failed.science')
})

it.each(['cancelled', 'succeeded', 'failed'] as const)(
  'shows the new receipt instead of a previous %s import without changing queue ownership',
  async (state) => {
    const previous: PackageOperationSnapshot = {
      id: 'old-operation',
      kind: 'import',
      state,
      importFilename: 'previous.science',
      progress: { phase: 'importing' },
      error: state === 'failed' ? 'Previous import failed' : undefined,
      result:
        state === 'succeeded'
          ? { imported: { projectId: 'old-project', sessionId: 'old-session' } }
          : undefined,
      pendingImports: [{ id: 'queued', filename: 'queued.science' }],
      browserTransfers: [
        {
          id: 'old-transfer',
          filename: 'old-transfer.science',
          state: 'cancelled',
          completedBytes: 0,
          totalBytes: 10
        },
        {
          id: 'new-transfer',
          filename: 'current.science',
          state: 'receiving',
          completedBytes: 5,
          totalBytes: 10
        }
      ]
    }
    const request = vi.fn(async () => previous)
    vi.stubGlobal('api', { sessions: { packageOperation: request } })
    usePackageOperationStore.getState().receive(previous)
    await act(async () => root.render(<SessionPackageOperation />))
    const dialog = document.querySelector('[role=dialog]')!
    expect(dialog.querySelector('[title="current.science"]')).not.toBeNull()
    expect(dialog.textContent).not.toContain('previous.science')
    expect(dialog.textContent).not.toContain('old-transfer.science')
    expect(dialog.textContent).not.toContain('Package operation cancelled')
    expect(dialog.textContent).not.toContain('Session imported')
    expect(dialog.textContent).not.toContain('Previous import failed')
    expect(dialog.textContent).toContain('Receiving package…')
    expect(dialog.textContent).toContain('5 B / 10 B')
    expect(usePackageOperationStore.getState().operation).toBe(previous)
    await act(async () =>
      (document.querySelector('[aria-label="Waiting packages (1)"]') as HTMLButtonElement).click()
    )
    expect(document.body.textContent).toContain('queued.science')
    await act(async () => button('Open next package').click())
    expect(request).toHaveBeenLastCalledWith({
      action: 'next-import',
      operationId: 'old-operation'
    })
  }
)

it('keeps an active import and separate transfers while hiding settled receipt rows', async () => {
  const current: PackageOperationSnapshot = {
    id: 'active-import',
    kind: 'import',
    state: 'running',
    importFilename: 'validating.science',
    progress: { phase: 'validating' },
    pendingImports: [{ id: 'queue-1', filename: 'queued.science' }],
    browserTransfers: [
      {
        id: 'settled',
        filename: 'settled.science',
        state: 'cancelled',
        completedBytes: 0,
        totalBytes: 10
      },
      {
        id: 'receiver-a',
        filename: 'receiving.science',
        state: 'receiving',
        completedBytes: 3,
        totalBytes: 10
      },
      {
        id: 'receiver-b',
        filename: 'waiting.science',
        state: 'waiting',
        completedBytes: 0,
        totalBytes: 10
      }
    ]
  }
  const request = vi.fn(async () => current)
  vi.stubGlobal('api', { sessions: { packageOperation: request } })
  usePackageOperationStore.getState().receive(current)
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.body.textContent).toContain('Validating package…')
  expect(document.querySelector('[title="validating.science"]')).not.toBeNull()
  expect(document.body.textContent).not.toContain('settled.science')
  expect(document.querySelector('[aria-label="receiving.science"]')?.textContent).toContain('30%')
  const waiting = document.querySelector('[aria-label="waiting.science"]')!
  await act(async () => (waiting.querySelector('button') as HTMLButtonElement).click())
  expect(request).toHaveBeenLastCalledWith({
    action: 'cancel-browser-transfer',
    operationId: 'active-import',
    transferId: 'receiver-b'
  })
  expect(usePackageOperationStore.getState().operation).toBe(current)
})

it('keeps previous cleanup available while presenting the new receipt as the primary task', async () => {
  const current: PackageOperationSnapshot = {
    id: 'cleanup-owner',
    kind: 'import',
    state: 'cancelled',
    importFilename: 'cleanup.science',
    cleanupPending: true,
    progress: { phase: 'cleaning' },
    pendingImports: [{ id: 'queued', filename: 'queued.science' }],
    browserTransfers: [
      {
        id: 'new-transfer',
        filename: 'new.science',
        state: 'waiting',
        completedBytes: 0,
        totalBytes: 10
      }
    ]
  }
  const request = vi.fn(async () => current)
  vi.stubGlobal('api', { sessions: { packageOperation: request } })
  usePackageOperationStore.getState().receive(current)
  await act(async () => root.render(<SessionPackageOperation />))
  expect(document.querySelector('[title="new.science"]')).not.toBeNull()
  expect(document.body.textContent).not.toContain('Package operation cancelled')
  expect(document.body.textContent).toContain('Some temporary files could not be removed.')
  await act(async () => button('Retry cleanup').click())
  expect(request).toHaveBeenLastCalledWith({
    action: 'retry-cleanup',
    operationId: 'cleanup-owner'
  })
})

it('keeps one task context from a new receipt through destination selection and explicit confirmation', async () => {
  const request = vi.fn(async () => null)
  vi.stubGlobal('api', {
    sessions: { packageOperation: request },
    projects: {
      list: async () => [{ id: 'target', name: 'Destination', createdAt: 1, updatedAt: 1 }]
    }
  })
  const previous: PackageOperationSnapshot = {
    id: 'previous-export',
    kind: 'export',
    state: 'succeeded',
    progress: { phase: 'saving' },
    result: { filePath: '/previous.science' }
  }
  usePackageOperationStore.getState().receive(previous)
  await act(async () =>
    root.render(
      <>
        <SessionPackageOperation />
        <PackageOperationIndicator />
        <PackageExportProgressButton />
      </>
    )
  )
  let dialog: Element | null = null
  for (const [state, status] of [
    ['preparing', 'Preparing to receive package…'],
    ['waiting', 'Waiting for browser…'],
    ['receiving', 'Receiving package…']
  ] as const) {
    await act(async () =>
      usePackageOperationStore.getState().receive({
        ...previous,
        browserTransfers: [
          {
            id: 'transfer',
            filename: 'current.science',
            state,
            completedBytes: state === 'receiving' ? 4 : 0,
            totalBytes: 10
          }
        ]
      })
    )
    await act(async () => usePackageOperationStore.getState().setOpen(true))
    dialog ??= document.querySelector('[role=dialog]')
    expect(document.querySelector('[role=dialog]')).toBe(dialog)
    expect(dialog?.querySelector('h2')?.textContent).toBe('Import Session package')
    expect(document.querySelector('[title="current.science"]')).not.toBeNull()
    expect(document.body.textContent).not.toContain('Session package exported')
    expect(dialog?.textContent).toContain(status)
    expect(dialog?.querySelector('[aria-label="Package steps"]')).toBeNull()
    if (state === 'receiving') expect(dialog?.textContent).toContain('40%')
  }
  await act(async () => usePackageOperationStore.getState().setOpen(false))
  expect(document.querySelector('[aria-label="Package progress"]')?.textContent).toContain(
    'Receiving package…'
  )
  expect(document.body.textContent).not.toContain('Session package exported')
  const importing: PackageOperationSnapshot = {
    id: 'current-import',
    kind: 'import',
    state: 'running',
    importFilename: 'current.science',
    importRequestId: 'file-current',
    progress: { phase: 'validating' },
    browserTransfers: []
  }
  await act(async () => usePackageOperationStore.getState().receive(importing))
  dialog = document.querySelector('[role=dialog]')
  expect(document.body.textContent).toContain('Validating package…')
  expect(dialog?.querySelector('[aria-label="Package steps"]')).toBeNull()
  await act(async () =>
    usePackageOperationStore
      .getState()
      .receive({ ...importing, state: 'awaiting-selection', progress: { phase: 'selecting' } })
  )
  expect(document.querySelector('[role=dialog]')).toBe(dialog)
  expect(button('Continue').disabled).toBe(true)
  await act(async () => (document.querySelector('input[value=target]') as HTMLInputElement).click())
  await act(async () => button('Continue').click())
  expect(request).toHaveBeenLastCalledWith({
    action: 'select-project',
    operationId: 'current-import',
    target: { projectId: 'target' }
  })
  await act(async () =>
    usePackageOperationStore.getState().receive({
      ...importing,
      state: 'awaiting-selection',
      progress: { phase: 'confirming' },
      importTarget: { projectId: 'target' },
      importPreview: {
        title: 'Research',
        projectName: 'Source',
        branchCount: 1,
        messageCount: 1,
        fileCount: 0,
        totalBytes: 10,
        omissions: []
      }
    })
  )
  expect(document.querySelector('[role=dialog]')).toBe(dialog)
  expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'confirm-import' }))
  await act(async () => button('Import').click())
  expect(request).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: 'confirm-import', operationId: 'current-import' })
  )
})

it('can hide a cancelled receipt while its cleanup is pending', async () => {
  const operation: PackageOperationSnapshot = {
    id: 'receipt-owner',
    kind: 'import',
    state: 'running',
    browserReceiptOnly: true,
    progress: { phase: 'preparing' },
    browserTransfers: [
      {
        id: 'receipt',
        filename: 'cleanup.science',
        state: 'cancelled',
        cleanupPending: true,
        completedBytes: 2,
        totalBytes: 10
      }
    ]
  }
  vi.stubGlobal('api', { sessions: { packageOperation: vi.fn(async () => operation) } })
  usePackageOperationStore.getState().receive(operation)
  await act(async () => root.render(<SessionPackageOperation />))
  expect(button('Retry cleanup')).toBeDefined()
  await act(async () =>
    (document.querySelector('[aria-label="Hide progress"]') as HTMLButtonElement)?.click()
  )
  expect(usePackageOperationStore.getState().open).toBe(false)
})

it('groups verified duplicate evidence and shows all source paths on hover', async () => {
  const checksum = 'a'.repeat(64)
  const paths = [
    'execution-file-evidence/p/s/activity-a/blobs/sha256-a',
    'execution-file-evidence/p/s/activity-b/blobs/sha256-a',
    'artifacts/p/s/result.csv'
  ]
  const inventory: PackageOperationSnapshot = {
    ...snapshot,
    files: [],
    summary: {
      metadataBytes: 0,
      retainedFiles: paths.map((storageKey) => ({
        storageKey,
        filename: storageKey,
        sizeBytes: 1024 * 1024,
        checksum
      }))
    }
  }
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: () => () => undefined,
      packageOperation: vi.fn(async () => inventory)
    }
  })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  act(() => button('Customize contents').click())
  const requiredFiles = button('Required files')
  act(() => requiredFiles.click())
  const fileList = document.getElementById(requiredFiles.getAttribute('aria-controls')!)!
  expect(fileList.querySelector('li')?.textContent).toContain('×3')
  expect(fileList.querySelector('details')).toBeNull()
  expect(document.body.textContent).toContain('1.0 MiB')
  expect(document.body.textContent).not.toContain('2.0 MiB')
  for (const category of ['All1', 'Artifacts1', 'Execution evidence1']) {
    act(() => button(category).click())
    expect(fileList.querySelectorAll('li')).toHaveLength(1)
    const description = [...fileList.querySelectorAll('[title]')].find(
      (element) => element.getAttribute('title') === paths.join('\n')
    )
    expect(description?.textContent).toBe(paths.join(' · '))
    expect(description?.classList.contains('truncate')).toBe(true)
  }
})

it('shows weighted overall import progress through checking, publication and success', async () => {
  const operation: PackageOperationSnapshot = {
    id: 'weighted-import',
    kind: 'import',
    state: 'running',
    importFilename: 'research.science',
    progress: { phase: 'validating', importStage: 'prepare-preview', overallPercent: 21 }
  }
  vi.stubGlobal('api', {
    sessions: { packageOperation: async () => operation, onPackageOperation: () => () => undefined }
  })
  usePackageOperationStore.setState({ operation, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  const bar = (): Element | null => document.querySelector('[role="progressbar"]')
  expect(bar()?.getAttribute('aria-valuenow')).toBe('21')
  expect(document.body.textContent).toContain('Validating package…')
  expect(document.body.textContent).not.toContain('Stage 3 of 9')
  expect(bar()?.getAttribute('aria-label')).toBe('Overall import progress (estimated)')
  act(() =>
    usePackageOperationStore.getState().receive({
      ...operation,
      progress: { phase: 'importing', importStage: 'publish', overallPercent: 99 }
    })
  )
  expect(bar()?.getAttribute('aria-valuenow')).toBe('99')
  expect(document.body.textContent).toContain('Finishing import…')
  act(() =>
    usePackageOperationStore.getState().receive({
      ...operation,
      state: 'succeeded',
      progress: { phase: 'importing', importStage: 'publish', overallPercent: 99 }
    })
  )
  expect(bar()?.getAttribute('aria-valuenow')).toBe('100')
  act(() =>
    usePackageOperationStore
      .getState()
      .receive({ ...operation, state: 'cancelling', progress: { phase: 'cleaning' } })
  )
  expect(bar()).toBeNull()
})

it('keeps a catalog download cancellable after leaving home and retains its manually opened dialog', async () => {
  const download: PackageOperationSnapshot = {
    id: 'catalog-download',
    kind: 'import',
    state: 'running',
    progress: { phase: 'preparing' },
    useCaseDownload: { slug: 'research', completedBytes: 35, totalBytes: 100 }
  }
  const request = vi.fn(async () => download)
  vi.stubGlobal('api', {
    sessions: { packageOperation: request, onPackageOperation: () => () => undefined }
  })
  useNavigationStore.setState({ view: 'home' })
  usePackageOperationStore.getState().receive(download)
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  expect(document.body.textContent).not.toContain('Downloading 35%')
  await act(async () => useNavigationStore.setState({ view: 'workspace' }))
  expect(document.body.textContent).toContain('Downloading 35%')
  await act(async () => button('View progress').click())
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  await act(async () =>
    usePackageOperationStore.getState().receive({
      ...download,
      useCaseDownload: { ...download.useCaseDownload!, completedBytes: 40 }
    })
  )
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  expect(document.body.textContent).toContain('Downloading 40%')
  await act(async () => button('Cancel').click())
  expect(request).toHaveBeenCalledWith({ action: 'cancel', operationId: 'catalog-download' })
  useNavigationStore.setState({ view: 'home' })
})

it('releases a failed local Web upload when explicitly closing its result', async () => {
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
  const failed: PackageOperationSnapshot = {
    id: 'failed-upload',
    kind: 'import',
    state: 'failed',
    progress: { phase: 'importing' },
    importRequestId: 'upload-1',
    error: 'Import failed'
  }
  const respond = vi.fn(async () => failed)
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: () => () => undefined,
      packageOperation: respond
    }
  })
  usePackageOperationStore.setState({ operation: failed, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  respond.mockClear()
  await act(async () => button('Close').click())
  expect(respond).toHaveBeenCalledWith({
    action: 'discard-import',
    operationId: 'failed-upload',
    requestId: 'upload-1'
  })
  expect(usePackageOperationStore.getState().dismissedId).toBe('failed-upload')
})

it('uses the browser picker to choose another package after a local Web import fails', async () => {
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
  const failed: PackageOperationSnapshot = {
    id: 'failed-upload',
    kind: 'import',
    state: 'failed',
    progress: { phase: 'validating' },
    importRequestId: 'upload-1',
    error: 'Import failed'
  }
  const importPackage = vi.fn()
  vi.stubGlobal('api', {
    sessions: {
      importPackage,
      onPackageOperation: () => () => undefined,
      packageOperation: async () => failed
    }
  })
  usePackageOperationStore.setState({ operation: failed, open: true })
  await act(async () => root.render(<SessionPackageOperation />))
  await act(async () => button('Choose another package').click())
  const picker = document.querySelector<HTMLInputElement>('input[type="file"]')
  expect(picker).not.toBeNull()
  await act(async () => {
    picker!.dispatchEvent(new Event('cancel'))
  })
  expect(importPackage).not.toHaveBeenCalled()
})

it.each(['cancelled', 'succeeded'] as const)(
  'removes the background indicator after %s without dismissing the dialog result',
  async (state) => {
    const operation: PackageOperationSnapshot = {
      id: 'completed-import',
      kind: 'import',
      state,
      progress: { phase: 'importing' }
    }
    usePackageOperationStore.setState({ operation, open: false })
    await act(async () => root.render(<PackageOperationIndicator />))
    expect(document.querySelector('[aria-label="Package progress"]')).toBeNull()
    expect(usePackageOperationStore.getState().operation).toBe(operation)
    act(() =>
      usePackageOperationStore.setState({ operation: { ...operation, cleanupPending: true } })
    )
    expect(document.querySelector('[aria-label="Package progress"]')).not.toBeNull()
  }
)

it('keeps a completed imported result available in the background', async () => {
  const operation: PackageOperationSnapshot = {
    id: 'completed-import',
    kind: 'import',
    state: 'succeeded',
    progress: { phase: 'importing' },
    result: { imported: { projectId: 'project', sessionId: 'session' } }
  }
  usePackageOperationStore.setState({ operation, open: false })
  await act(async () => root.render(<PackageOperationIndicator iconOnly />))
  const indicator = document.querySelector('[aria-label="Package progress"]')
  expect(indicator).not.toBeNull()
  await act(async () => (indicator?.querySelector('button') as HTMLButtonElement).click())
  expect(usePackageOperationStore.getState().open).toBe(true)
})

it.each(['running', 'cancelling', 'failed', 'awaiting-selection'] as const)(
  'keeps %s background imports discoverable',
  async (state) => {
    usePackageOperationStore.setState({
      operation: { id: 'import', kind: 'import', state, progress: { phase: 'importing' } },
      open: false
    })
    await act(async () => root.render(<PackageOperationIndicator />))
    expect(document.querySelector('[aria-label="Package progress"]')).not.toBeNull()
  }
)

it.each([
  { pendingImports: [{ id: 'next', filename: 'next.science' }] },
  { importQueueFull: true },
  {
    result: {
      recovery: {
        projectId: 'p',
        sessionId: 's',
        operationId: 'import',
        outcome: 'unconfirmed' as const
      }
    }
  }
])('preserves attention needed after a terminal import: %j', async (attention) => {
  usePackageOperationStore.setState({
    operation: {
      id: 'import',
      kind: 'import',
      state: 'succeeded',
      progress: { phase: 'importing' },
      ...attention
    },
    open: false
  })
  await act(async () => root.render(<PackageOperationIndicator />))
  expect(document.querySelector('[aria-label="Package progress"]')).not.toBeNull()
})

it.each([false, true])(
  'offers optional films only when complete results exist (%s)',
  async (available) => {
    const request = vi.fn(async () => undefined)
    vi.stubGlobal('api', { sessions: { packageOperation: request } })
    usePackageOperationStore.setState({
      operation: {
        ...snapshot,
        summary: {
          retainedFiles: [],
          metadataBytes: 0,
          ...(available ? { researchFilms: { count: 2, sizeBytes: 4096 } } : {})
        }
      },
      open: true
    })
    await act(async () => root.render(<SessionPackageOperation />))
    const label = [...document.querySelectorAll('label')].find((node) =>
      node.textContent?.includes('Include research films')
    )
    expect(Boolean(label)).toBe(available)
    if (available) {
      const checkbox = label!.querySelector<HTMLInputElement>('input')!
      expect(checkbox.checked).toBe(false)
      await act(async () => checkbox.click())
    }
    await act(async () => button('Choose save location…').click())
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'select',
        ...(available ? { includeResearchFilms: true } : {})
      })
    )
  }
)

it('localizes the known required Web evidence export restriction with an isolated locale', async () => {
  const { createInstance } = await import('i18next')
  const { I18nextProvider } = await import('react-i18next')
  const error = 'Required Web execution evidence cannot be shared under the current data policy.'
  const locale = createInstance()
  await locale.init({
    lng: 'test',
    keySeparator: false,
    nsSeparator: false,
    resources: {
      test: {
        translation: {
          'Could not create the session package. Export diagnostics from the session menu for troubleshooting.':
            'Localized export failure'
        }
      }
    },
    interpolation: { escapeValue: false }
  })
  usePackageOperationStore.setState({ open: true })
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: () => () => undefined,
      packageOperation: vi.fn(async () => ({
        ...snapshot,
        state: 'failed',
        progress: { phase: 'saving' },
        error
      }))
    }
  })
  await act(async () =>
    root.render(
      <I18nextProvider i18n={locale}>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </I18nextProvider>
    )
  )
  const alert = document.querySelector('[role="alert"]')
  expect(alert?.textContent).toContain('Localized export failure')
  expect(alert?.textContent).not.toContain(error)
})

it('shows terminal Web omissions after large selection summaries have been released', async () => {
  const completed: PackageOperationSnapshot = {
    ...snapshot,
    state: 'succeeded',
    progress: { phase: 'saving' },
    files: undefined,
    summary: undefined,
    importPreview: undefined,
    result: {
      filePath: '/exports/research.science',
      webOmissions: [{ component: 'fetch_body', reason: 'policy-unknown', count: 1 }]
    }
  }
  usePackageOperationStore.setState({ open: true })
  vi.stubGlobal('api', {
    sessions: {
      onPackageOperation: () => () => undefined,
      packageOperation: vi.fn(async () => completed)
    }
  })
  await act(async () =>
    root.render(
      <>
        <PackageOperationIndicator />
        <SessionPackageOperation />
      </>
    )
  )
  expect(document.querySelector('[data-testid="package-web-omissions"]')?.textContent).toContain(
    'Sharing permission has not been confirmed'
  )
  expect(document.body.textContent).toContain('Fetched page text')
  expect(document.body.textContent).toContain('/exports/research.science')
})

it('hides Export and upload when Team is not authenticated', async () => {
  vi.stubGlobal('api', { sessions: { packageOperation: vi.fn(async () => undefined) } })
  useSettingsStore.setState({ team: { state: 'signedOut', serverUrl: 'https://lab.example.com' } })
  usePackageOperationStore.getState().receive({
    ...snapshot,
    sessionTitle: 'My Research Session'
  })
  await act(async () => root.render(<SessionPackageOperation />))
  expect(
    [...document.querySelectorAll('button')].some((item) =>
      item.textContent?.includes('Export and upload')
    )
  ).toBe(false)
})

it('expands editable case name and description, uploads when confirmed, displays share code, and refreshes org cases', async () => {
  const packageOperation = vi.fn(async () => undefined)
  const orgCasesList = vi.fn(async () => ({
    ok: true as const,
    page: { items: [], total: 0, page: 1, page_size: 20 }
  }))
  const writeText = vi.fn(async () => undefined)
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true
  })

  vi.stubGlobal('api', {
    sessions: {
      packageOperation,
      orgCasesList
    }
  })
  useSettingsStore.setState({
    team: {
      state: 'authenticated',
      serverUrl: 'https://lab.example.com',
      accountName: 'Alice',
      orgId: 'org_1'
    }
  })
  usePackageOperationStore.getState().receive({
    ...snapshot,
    sessionTitle: 'Alpha Session Title'
  })
  await act(async () => root.render(<SessionPackageOperation />))

  await act(async () => button('Export and upload').click())
  const nameInput = document.querySelector<HTMLInputElement>('input[value="Alpha Session Title"]')!
  expect(nameInput).not.toBeNull()

  const setInputValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
    const prototype =
      el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')!.set!
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }

  await act(async () => {
    setInputValue(nameInput, '   ')
  })
  await act(async () => button('Confirm and upload').click())
  expect(document.body.textContent).toContain('Enter a case name.')
  expect(packageOperation).not.toHaveBeenCalled()

  const descInput = document.querySelector<HTMLTextAreaElement>('textarea')!
  await act(async () => {
    setInputValue(nameInput, 'Curated Org Case')
    setInputValue(descInput, 'Validated steps and parameters')
  })
  await act(async () => button('Confirm and upload').click())

  expect(packageOperation).toHaveBeenCalledWith({
    action: 'select',
    operationId: snapshot.id,
    excludedStorageKeys: ['artifacts/p/s/small', 'artifacts/p/s/large', 'artifacts/p/s/oversized'],
    includePdfNotes: false,
    destination: 'org-case',
    orgCase: {
      name: 'Curated Org Case',
      description: 'Validated steps and parameters'
    }
  })

  await act(async () =>
    usePackageOperationStore.getState().receive({
      id: snapshot.id,
      kind: 'export',
      session: snapshot.session,
      exportDestination: 'org-case',
      state: 'running',
      progress: { phase: 'uploading', completedBytes: 512, totalBytes: 1024 }
    })
  )
  expect(document.body.textContent).toContain('Uploading package…')

  await act(async () =>
    usePackageOperationStore.getState().receive({
      id: snapshot.id,
      kind: 'export',
      session: snapshot.session,
      exportDestination: 'org-case',
      state: 'succeeded',
      progress: { phase: 'uploading', completedBytes: 1024, totalBytes: 1024 },
      result: {
        uploadedCase: {
          id: 'case_99',
          name: 'Curated Org Case',
          code: '7Q2M9X4B'
        }
      }
    })
  )

  expect(document.body.textContent).toContain('Session package uploaded')
  expect(document.body.textContent).toContain('Curated Org Case')
  expect(document.querySelector('[data-testid="uploaded-team-case-code"]')?.textContent).toBe(
    '7Q2M9X4B'
  )
  expect(
    [...document.querySelectorAll('button')].some((item) =>
      item.textContent?.includes('Show in folder')
    )
  ).toBe(false)
  expect(orgCasesList).toHaveBeenCalledWith({ page: 1, pageSize: 20 })

  const copyBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Copy share code"]')!
  await act(async () => copyBtn.click())
  expect(writeText).toHaveBeenCalledWith('7Q2M9X4B')
})

it('preserves edited org-case draft across Try again on upload failure and clears it after Close', async () => {
  const exportPackage = vi.fn(async () => ({ saved: false }))
  const packageOperation = vi.fn(async () => undefined)
  vi.stubGlobal('api', {
    sessions: {
      packageOperation,
      exportPackage,
      orgCasesList: vi.fn(async () => ({
        ok: true as const,
        page: { items: [], total: 0, page: 1, page_size: 20 }
      }))
    }
  })
  useSettingsStore.setState({
    team: {
      state: 'authenticated',
      serverUrl: 'https://lab.example.com',
      accountName: 'Alice',
      orgId: 'org_1'
    }
  })
  usePackageOperationStore.getState().receive({
    ...snapshot,
    id: 'op-fail-1',
    sessionTitle: 'Default Title'
  })
  await act(async () => root.render(<SessionPackageOperation />))
  await act(async () => button('Export and upload').click())

  const nameInput = document.querySelector<HTMLInputElement>('input[value="Default Title"]')!
  const setInputValue = (el: HTMLInputElement, value: string): void => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  await act(async () => setInputValue(nameInput, 'Saved Draft Name'))
  await act(async () => button('Confirm and upload').click())

  await act(async () =>
    usePackageOperationStore.getState().receive({
      id: 'op-fail-1',
      kind: 'export',
      session: snapshot.session,
      exportDestination: 'org-case',
      state: 'failed',
      progress: { phase: 'uploading' },
      error: 'Upload failed'
    })
  )
  await act(async () => button('Try again').click())
  expect(exportPackage).toHaveBeenCalledWith(snapshot.session)

  await act(async () =>
    usePackageOperationStore.getState().receive({
      ...snapshot,
      id: 'op-retry-2',
      sessionTitle: 'Default Title'
    })
  )
  expect(document.querySelector<HTMLInputElement>('input[value="Saved Draft Name"]')).not.toBeNull()

  await act(async () =>
    usePackageOperationStore.getState().receive({
      id: 'op-retry-2',
      kind: 'export',
      session: snapshot.session,
      exportDestination: 'org-case',
      state: 'failed',
      progress: { phase: 'uploading' },
      error: 'Upload failed'
    })
  )
  await act(async () => button('Close').click())
  await act(async () =>
    usePackageOperationStore.getState().receive({
      ...snapshot,
      id: 'op-fresh-3',
      sessionTitle: 'Default Title'
    })
  )
  expect(document.querySelector('input[value="Saved Draft Name"]')).toBeNull()
})

it.each([
  ['md', '[下载](gone.csv)', '[下载](./data.csv)'],
  ['md', '[下载](<gone file.csv>)', '[下载](<./data.csv>)'],
  ['html', '<a href="gone.csv">下载</a>', '<a href="./data.csv">下载</a>'],
  ['html', '<a href=gone.csv>下载</a>', '<a href=./data.csv>下载</a>'],
  ['md', '<file:///gone.csv>', '[数据.csv](./data.csv)'],
  ['md', '![图](gone.csv)', '![图](./data.png)']
] as const)(
  'replaces the selected path through composition in %s %s',
  async (format, initial, expected) => {
    const [warning] = parseReferences(format, initial)
    function Note(): React.JSX.Element {
      const [value, setValue] = useState<string>(initial)
      return (
        <PackageNoteEditor
          format={format}
          value={value}
          readOnly={false}
          warnings={value === initial ? [warning] : []}
          candidates={[
            { name: '数据.csv', detail: 'data.csv', destination: './data.csv', group: 'Files' },
            {
              name: '数据.png',
              detail: 'data.png',
              destination: './data.png',
              group: 'Files',
              image: true
            }
          ]}
          onEdit={(text) => {
            setValue(text)
            return true
          }}
        />
      )
    }
    await act(async () => root.render(<Note />))
    const editor = getByRole(document.body, 'textbox')
    const view = noteView(editor)
    const type = (text: string): void => act(() => view.dispatch(view.state.replaceSelection(text)))
    act(() => view.dispatch({ selection: { anchor: warning.from, head: warning.to } }))
    type('@')
    act(() => fireEvent.compositionStart(editor))
    type('数据')
    act(() => fireEvent.compositionEnd(editor, { data: '数据' }))
    const options = document.querySelectorAll<HTMLElement>('[role=option]')
    expect(options.length).toBeGreaterThan(0)
    act(() => options[0].click())
    expect(noteText(editor)).toBe(expected)
    expect(options.length).toBe(warning.image ? 1 : 2)
  }
)
