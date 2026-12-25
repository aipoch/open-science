import { browserFileIdentity } from '../pages/workspace/previews/browser-places'
import { rememberClosed } from '../pages/workspace/previews/browser-library'
import {
  createBrowserTab,
  type BrowserDocument,
  type BrowserTab
} from '../../../shared/browser-navigation'
import {
  openWorkspaceTab,
  previewTab,
  panePreviewId,
  tabPane,
  useWorkspaceTabs,
  type WorkspacePane
} from './workspace-tabs-store'
import type {
  PreviewPanelState,
  PreviewFileItem,
  PreviewToolItem,
  ComputeResourceTarget,
  PreviewItem,
  PendingPdfContextSelection,
  PendingPdfContext,
  PreviewFileViewState,
  RestoredPreviewSlice,
  SessionReviewerPreviewInput
} from './preview-workbench-contract'
export type {
  PreviewPanelState,
  PreviewFileFormat,
  PreviewFileSource,
  PreviewFileItem,
  PreviewToolItem,
  PreviewSourceItem,
  PreviewItem,
  PendingPdfContextSelection,
  PendingPdfContext,
  PreviewProvenanceTab,
  PreviewFileViewState,
  RestoredPreviewSlice,
  SessionReviewerPreviewInput
} from './preview-workbench-contract'
import { previewCloseGuards } from './preview-close-guard'
import { create } from 'zustand'

import type { NotebookSessionReference } from '../../../shared/notebook'
import { packageAttachmentPreviewPath } from '../../../shared/package-attachment'
import type { UploadedAttachment } from '../../../shared/uploads'
import { getUploadedAttachmentPath } from '../../../shared/uploads'
import type { PdfReadingPosition } from '../../../shared/session-persistence'
import { validatePdfProseRegions, type PdfProseRegion } from '../../../shared/pdf-text'

import { resolvePlanFileProjection } from '../pages/workspace/session-plan/plan-file-projection'
import {
  dialogPreviewGuardScope,
  previewLeaveGuards,
  workbenchPreviewGuardScope
} from './preview-leave-guard'
import { useSessionStore } from './session-store'

const activeWorkbenchGuardScope = (state: PreviewWorkbenchStoreData): string | undefined =>
  workbenchPreviewGuardScope(state.activeProjectId, state.activeItemId)
export const PROJECT_FILES_PREVIEW_ID = 'tool:project:files'
export const PROJECT_LIBRARY_PREVIEW_ID = 'tool:project:library'
export const PROJECT_MARKETPLACE_PREVIEW_ID = 'tool:project:marketplace'
export const PROJECT_SCHEDULE_PREVIEW_ID = 'tool:project:schedule'
export const PROJECT_COMPUTE_PREVIEW_ID = 'tool:project:compute'
export const sideChatTabId = (sessionId: string): string => `tool:side-chat:${sessionId}`

export const pendingPdfContextBindingId = (selection: PendingPdfContextSelection): string =>
  selection.kind === 'staged-upload'
    ? `staged:${selection.attachmentId}`
    : `version:${selection.sourceKind}:${selection.sourceVersionId}`

export const pdfReadingPositionKey = (bindingId: string, draftScope?: string): string =>
  draftScope ? JSON.stringify([draftScope, bindingId]) : bindingId

export const pendingPdfContextSelections = (
  context: PendingPdfContext | undefined
): readonly PendingPdfContextSelection[] =>
  !context ? [] : context.kind === 'multiple' ? context.selections : [context]

export const createPendingPdfContext = (
  selections: readonly PendingPdfContextSelection[]
): PendingPdfContext | undefined => {
  const unique = [
    ...new Map(
      selections.map((selection) => [pendingPdfContextBindingId(selection), selection])
    ).values()
  ]
  return unique.length > 1 ? { kind: 'multiple', selections: unique } : unique[0]
}

type StoredPreviewItem = PreviewItem & {
  createdAt: number
  updatedAt: number
  // Lightweight view selection lives only as long as this tab, outside durable preview state.
  fileViewState?: PreviewFileViewState
  browser?: BrowserTab
}

// The preview state for a single project. The store keeps the active project's slice at top level and
// stashes inactive projects' slices in `byProject` so switching projects never shows another's tabs.
type PreviewSlice = {
  items: StoredPreviewItem[]
  activeItemId: string | undefined
  panelState: PreviewPanelState
  openRequestVersion: number
}

type PreviewWorkbenchStoreData = PreviewSlice & {
  activeProjectId: string | undefined
  byProject: Record<string, PreviewSlice>
  // A not-yet-created Session has no durable runtime context. Keep only the staged Upload identity
  // here until first-send finalization turns it into an immutable Session PDF binding.
  previewComposerKey?: string
  previewDraftScope?: string
  pendingPdfContextByProject: Record<string, PendingPdfContext>
  // Upload ids currently attached to the active new-conversation draft, mirrored from the composer
  // controller. A staged-upload pending selection can only finalize through one of these, so
  // link affordances for any other staged upload (e.g. a preview tab whose attachment was removed
  // from the draft) must refuse instead of creating a selection nothing can honor.
  draftStagedUploadIds: string[]
  // Staged upload ids owned by an in-flight send. Finalization creates the managed file after agent
  // preparation, so a preview opened from the draft or its optimistic message must wait for this
  // set to clear instead of reporting the file as missing.
  publishingUploadIds: string[]
  // Ephemeral viewport state. Only captureSend copies the active value into a durable Message.
  pdfReadingPositionByBindingId: Record<string, PdfReadingPosition>
  // An empty array explicitly requests native order for the next message; absent means unconfigured.
  pdfProseRegionsByBindingId: Record<string, readonly PdfProseRegion[]>
  pdfProseRegionsScope?: string
  // Tool tab currently shown as a large modal instead of inline panel content (files tab only).
  expandedToolItemId: string | null
  // A one-off file preview stays outside the tab list so Files and Global Search can open the same
  // dialog without creating a durable workbench tab.
  fileDialogItem: PreviewFileItem | undefined
}

type PreviewWorkbenchStore = PreviewWorkbenchStoreData & {
  activateProject: (
    projectId: string,
    restored?: RestoredPreviewSlice,
    skipGuard?: boolean,
    applyRestore?: (apply: () => boolean) => boolean
  ) => boolean
  reconcileFinalizedUploads: (uploads: UploadedAttachment[]) => void
  setPendingPdfContext: (projectId: string, selection: PendingPdfContext | undefined) => void
  clearPendingPdfContext: (projectId: string, selection: PendingPdfContextSelection) => void
  setDraftStagedUploadIds: (ids: string[]) => void
  markUploadsPublishing: (ids: readonly string[]) => void
  settleUploadsPublishing: (ids: readonly string[]) => void
  setPdfReadingPosition: (bindingId: string, position: PdfReadingPosition) => void
  clearPdfReadingPosition: (bindingId: string) => void
  setPdfProseRegions: (bindingId: string, regions: readonly PdfProseRegion[]) => void
  clearPdfProseRegions: (bindingId: string) => void
  setPdfProseRegionsScope: (scope: string) => void
  upsertItem: (item: PreviewItem, skipGuard?: boolean) => boolean
  setFileViewState: (
    projectId: string | undefined,
    itemId: string,
    patch: PreviewFileViewState
  ) => void
  commitBrowserDocument: (
    tabId: string,
    generation: number,
    current: NonNullable<BrowserTab['current']>
  ) => void
  openLinkedBrowserTab: (
    item: Exclude<PreviewItem, PreviewToolItem>,
    opener?: string,
    background?: boolean
  ) => void
  openNewBrowserTab: (
    item: Exclude<PreviewItem, PreviewToolItem>,
    targetPane?: WorkspacePane
  ) => void
  upsertAndActivateItem: (
    item: PreviewItem,
    onActivated?: () => void,
    targetPane?: WorkspacePane,
    explicit?: boolean
  ) => void
  consumeComputeResourceRequest: (request: ComputeResourceTarget) => void
  activateItem: (itemId: string, targetPane?: WorkspacePane, afterActivate?: () => void) => void
  removeItem: (itemId: string) => boolean
  removeOtherItems: (keepItemId: string) => boolean
  removeSessionItems: (sessionId: string) => void
  setToolItemExpanded: (itemId: string | null) => void
  openFileDialog: (item: PreviewFileItem, skipGuard?: boolean) => boolean
  closeFileDialog: (skipGuard?: boolean) => boolean
  openPanel: () => void
  collapsePanel: () => void
  togglePanel: () => void
  syncPanelState: (panelState: PreviewPanelState) => boolean
}

// Creates a fresh transient preview workbench state for the app and isolated tests.
export const createInitialPreviewWorkbenchState = (): PreviewWorkbenchStoreData => ({
  items: [],
  activeItemId: undefined,
  panelState: 'collapsed',
  openRequestVersion: 0,
  activeProjectId: undefined,
  byProject: {},
  previewDraftScope: undefined,
  previewComposerKey: undefined,
  pendingPdfContextByProject: {},
  draftStagedUploadIds: [],
  publishingUploadIds: [],
  pdfReadingPositionByBindingId: {},
  pdfProseRegionsByBindingId: {},
  pdfProseRegionsScope: undefined,
  expandedToolItemId: null,
  fileDialogItem: undefined
})

// The empty slice a project starts from before any preview tabs are opened.
const createEmptyPreviewSlice = (): PreviewSlice => ({
  items: [],
  activeItemId: undefined,
  panelState: 'collapsed',
  openRequestVersion: 0
})

// Preview capabilities are project-scoped. Persisted tabs created before project scope was stored
// are repaired from the owning workbench slice, and callers cannot accidentally omit that scope.
const withProjectScope = (item: PreviewItem, projectId: string | undefined): PreviewItem =>
  (item.type === 'file' || item.type === 'source') && !item.projectId && projectId
    ? { ...item, projectId }
    : item

export const browserDocumentForItem = (item: PreviewItem): BrowserDocument | undefined => {
  if (item.type === 'source')
    return { kind: 'web', url: item.url, method: item.child ? 'unknown' : 'GET' }
  if (item.type !== 'file' || item.format !== 'html') return
  return {
    kind: 'file',
    key: JSON.stringify(browserFileIdentity(item)),
    version: item.selectedVersionId,
    label: item.name
  }
}

const sameBrowserTarget = (a: BrowserDocument, b: BrowserDocument): boolean =>
  a.kind === 'file' && b.kind === 'file'
    ? a.key === b.key && a.version === b.version
    : a.kind === 'web' &&
      b.kind === 'web' &&
      a.method === 'GET' &&
      b.method === 'GET' &&
      a.url === b.url

const browserForItem = (item: PreviewItem, previous?: BrowserTab): BrowserTab | undefined => {
  const entry = browserDocumentForItem(item)
  if (!entry) return
  if (!previous || !sameBrowserTarget(previous.entry, entry))
    return createBrowserTab(item.id, entry)
  return previous
}

// Normalizes incoming preview items so callers never persist or manage timestamps themselves.
const createStoredPreviewItem = (
  item: PreviewItem,
  existingItem?: StoredPreviewItem
): StoredPreviewItem => {
  const now = Date.now()
  const sameFile =
    item.type === 'file' &&
    existingItem?.type === 'file' &&
    item.id === existingItem.id &&
    item.projectId === existingItem.projectId &&
    item.sessionId === existingItem.sessionId &&
    (item.source ?? 'artifact') === (existingItem.source ?? 'artifact') &&
    item.artifactId === existingItem.artifactId &&
    (item.managedFileId ?? item.artifactId) ===
      (existingItem.managedFileId ?? existingItem.artifactId) &&
    (item.artifactId || item.managedFileId || item.path === existingItem.path)

  return {
    ...item,
    browser: browserForItem(item, existingItem?.browser),
    fileViewState: sameFile ? existingItem.fileViewState : undefined,
    createdAt: existingItem?.createdAt ?? now,
    updatedAt: now
  } as StoredPreviewItem
}

const changesActiveFileSelection = (
  state: PreviewWorkbenchStoreData,
  item: PreviewItem
): boolean => {
  if (item.type !== 'file') return false
  const current = state.items.find(
    (candidate): candidate is StoredPreviewItem & PreviewFileItem =>
      candidate.id === item.id && candidate.type === 'file'
  )
  return Boolean(
    current &&
    (current.path !== item.path ||
      current.selectedVersionId !== item.selectedVersionId ||
      current.managedFileId !== item.managedFileId)
  )
}

const upsertPreviewItem = (
  state: PreviewWorkbenchStoreData,
  item: PreviewItem
): Pick<PreviewWorkbenchStoreData, 'items' | 'activeItemId'> => {
  const scopedItem = withProjectScope(item, state.activeProjectId)
  const existingIndex = state.items.findIndex((previewItem) => previewItem.id === scopedItem.id)
  if (existingIndex === -1) {
    const hasActiveItem = state.items.some((previewItem) => previewItem.id === state.activeItemId)
    return {
      items: [...state.items, createStoredPreviewItem(scopedItem)],
      activeItemId: hasActiveItem ? state.activeItemId : (state.items[0]?.id ?? scopedItem.id)
    }
  }
  return {
    items: state.items.map((previewItem, index) =>
      index === existingIndex ? createStoredPreviewItem(scopedItem, previewItem) : previewItem
    ),
    activeItemId: state.activeItemId
  }
}

// Rebuilds a project's live slice from its persisted durable subset, repairing a dangling active tab.
const restoredToSlice = (restored: RestoredPreviewSlice, projectId: string): PreviewSlice => {
  const items = (restored.items ?? []).map((item) => {
    if (item.type === 'file' && item.source === 'packageAttachment' && !item.path.includes(':')) {
      const digest = /:([a-f0-9]{64})$/.exec(item.id)?.[1]
      if (digest) item = { ...item, path: packageAttachmentPreviewPath(item.path, digest) }
    }
    return createStoredPreviewItem(withProjectScope(item, projectId))
  })
  const activeItemId = items.some((item) => item.id === restored.activeItemId)
    ? restored.activeItemId
    : items[0]?.id

  return {
    items,
    activeItemId,
    panelState: items.length > 0 ? (restored.panelState ?? 'collapsed') : 'collapsed',
    openRequestVersion: 0
  }
}

// Persistence owns file tabs and the Session-scoped Subagents selection. Other tool tabs are
// reconstructed by their runtime owners and must survive a durable snapshot refresh.
const isDurablePreviewItem = (item: PreviewItem): boolean =>
  item.type === 'file' || (item.type === 'tool' && item.toolKind === 'subagents')

const mergeRestoredPreviewSlice = (
  current: PreviewSlice,
  restored: RestoredPreviewSlice,
  projectId: string,
  pendingReading: PendingPdfContext | undefined
): PreviewSlice => {
  const authoritative = restoredToSlice(restored, projectId)
  const authoritativeIds = new Set(authoritative.items.map((item) => item.id))
  // Reading can start before Workspace mounts its persistence hook. Those live draft PDFs
  // must survive an older snapshot, just like runtime-owned tool tabs.
  const pendingIds = new Set(
    pendingPdfContextSelections(pendingReading).map((item) => item.previewItemId)
  )
  const runtimeItems = current.items.filter(
    (item) =>
      pendingIds.has(item.id) || (!isDurablePreviewItem(item) && !authoritativeIds.has(item.id))
  )
  const runtimeIds = new Set(runtimeItems.map((item) => item.id))
  const activeRuntimeItem = runtimeItems.some((item) => item.id === current.activeItemId)
  const activeItemId = activeRuntimeItem
    ? current.activeItemId
    : (authoritative.activeItemId ?? runtimeItems[0]?.id)

  return {
    ...authoritative,
    items: [
      ...authoritative.items
        .filter((item) => !runtimeIds.has(item.id))
        .map((item) =>
          createStoredPreviewItem(
            item,
            current.items.find((previous) => previous.id === item.id)
          )
        ),
      ...runtimeItems
    ],
    activeItemId,
    panelState:
      activeRuntimeItem || (!authoritative.activeItemId && runtimeItems.length > 0)
        ? current.panelState
        : authoritative.panelState,
    openRequestVersion: current.openRequestVersion
  }
}

let notebookRunFocusRequest = 0

// Builds the stable preview tab identity for the notebook attached to one chat session.
const createNotebookPreviewItem = (
  notebook: NotebookSessionReference,
  runId?: string
): PreviewToolItem => ({
  id: `tool:${notebook.sessionId}:notebook`,
  sessionId: notebook.sessionId,
  type: 'tool',
  toolKind: 'notebook',
  title: 'Notebook',
  notebook,
  ...(runId ? { notebookRunId: runId, notebookRunFocusRequest: ++notebookRunFocusRequest } : {})
})

const createSessionPlanPreviewItem = (
  sessionId: string,
  projectId: string,
  artifactVersionId?: string
): PreviewToolItem => ({
  id: `tool:${sessionId}:plan${artifactVersionId ? `:${artifactVersionId}` : ''}`,
  projectId,
  sessionId,
  type: 'tool',
  toolKind: 'plan',
  title: 'Session Plan',
  ...(artifactVersionId ? { planArtifactVersionId: artifactVersionId } : {})
})

// Opening a saved Plan artifact file from any file entry point activates the Session Plan tool
// tab — the same version-scoped tab the in-chat "view plan" entries use — so one Plan stays one
// tab and keeps its approval and step-status surface. Files without a matching stored projection
// (archived Session, pruned plan history) stay file previews; the JSON renderer shows the
// document there.
const redirectPlanArtifactFileItem = (item: PreviewItem): PreviewItem => {
  if (item.type !== 'file' || item.format !== 'json' || !item.selectedVersionId) return item
  const session = useSessionStore
    .getState()
    .sessions.find((candidate) => candidate.id === item.sessionId)
  if (!session?.projectId) return item
  if (!resolvePlanFileProjection(session, item.selectedVersionId)) return item
  return createSessionPlanPreviewItem(item.sessionId, session.projectId, item.selectedVersionId)
}

const createSessionSubagentsPreviewItem = (
  sessionId: string,
  projectId: string | undefined,
  selectedAgentFrameId: string
): PreviewToolItem => ({
  id: `tool:${sessionId}:subagents`,
  ...(projectId ? { projectId } : {}),
  sessionId,
  type: 'tool',
  toolKind: 'subagents',
  title: 'Subagents',
  selectedAgentFrameId
})

// Builds the stable project-level preview tab that owns the file library surface.
const createProjectFilesPreviewItem = (): PreviewToolItem => ({
  id: PROJECT_FILES_PREVIEW_ID,
  sessionId: '__project_files__',
  type: 'tool',
  toolKind: 'files',
  title: 'Files'
})

// Builds a stable Session-scoped Artifacts tab. The id is session-scoped so reopening from the
// same Session's menus reuses one tab instead of stacking duplicates.
export const createSessionArtifactsPreviewItem = (
  sessionId: string,
  projectId?: string
): PreviewToolItem => ({
  id: `tool:${sessionId}:artifacts`,
  ...(projectId ? { projectId } : {}),
  sessionId,
  type: 'tool',
  toolKind: 'session-artifacts',
  title: 'Session artifacts'
})

const createProjectLibraryPreviewItem = (
  libraryScopeRequest?: PreviewToolItem['libraryScopeRequest']
): PreviewToolItem => ({
  id: PROJECT_LIBRARY_PREVIEW_ID,
  sessionId: '__project_library__',
  type: 'tool',
  toolKind: 'library',
  title: 'Library',
  ...(libraryScopeRequest ? { libraryScopeRequest } : {})
})

const createProjectMarketplacePreviewItem = (
  resourceDetailRequest?: PreviewToolItem['resourceDetailRequest']
): PreviewToolItem => ({
  id: PROJECT_MARKETPLACE_PREVIEW_ID,
  sessionId: '__project_marketplace__',
  type: 'tool',
  toolKind: 'marketplace',
  title: 'Resource center',
  ...(resourceDetailRequest ? { resourceDetailRequest } : {})
})

export const createProjectSchedulePreviewItem = (): PreviewToolItem => ({
  id: PROJECT_SCHEDULE_PREVIEW_ID,
  sessionId: '__project_schedule__',
  type: 'tool',
  toolKind: 'schedule',
  title: 'Schedule'
})
const createProjectComputePreviewItem = (target?: ComputeResourceTarget): PreviewToolItem => ({
  id: PROJECT_COMPUTE_PREVIEW_ID,
  sessionId: '__project_compute__',
  type: 'tool',
  toolKind: 'compute',
  title: 'Compute',
  ...(target && {
    computeResourceRequest: { projectId: target.projectId, sessionId: target.sessionId }
  })
})

// Builds a stable preview tab for the Session reviewer panel scoped to one session. The id is
// session-scoped so "Go to transcript" from any card in the same session reuses the same tab.
const createSessionReviewerPreviewItem = (input: SessionReviewerPreviewInput): PreviewToolItem => ({
  id: `tool:${input.sessionId}:reviewer`,
  sessionId: input.sessionId,
  type: 'tool',
  toolKind: 'reviewer',
  title: 'Session Reviewer',
  reviewerSessionId: input.sessionId,
  reviewerReviewId: input.reviewId,
  reviewerActiveFindingId: input.findingId
})

// Chooses a stable fallback tab when the active preview item is removed.
const getRepairedActiveItemId = (
  items: StoredPreviewItem[],
  removedIndex: number
): string | undefined => {
  if (items.length === 0) return undefined

  return items[Math.min(removedIndex, items.length - 1)]?.id
}

// Updates matching upload tabs while preserving array identity when no item changes.
const reconcileUploadPreviewItems = (
  items: StoredPreviewItem[],
  uploadByPreviewId: Map<string, UploadedAttachment>,
  updatedAt: number
): StoredPreviewItem[] => {
  let changed = false
  const reconciledItems = items.map((item) => {
    if (item.type !== 'file' || item.source !== 'upload') return item

    const upload = uploadByPreviewId.get(item.id)
    if (!upload) return item
    const path = getUploadedAttachmentPath(upload, item.projectId)
    if (path === item.path && upload.sessionId === item.sessionId) return item

    changed = true
    return { ...item, sessionId: upload.sessionId, path, updatedAt }
  })

  return changed ? reconciledItems : items
}

const canOpenPreviewPanel = (state: PreviewWorkbenchStoreData): boolean => {
  const layout = useWorkspaceTabs.getState().projects[state.activeProjectId ?? '']
  return !!(state.items.length || layout?.preview.tabs.length || layout?.previewEmptiedByMove)
}

export const usePreviewWorkbenchStore = create<PreviewWorkbenchStore>((set, get) => ({
  ...createInitialPreviewWorkbenchState(),

  setFileViewState: (projectId, itemId, patch) => {
    set((state) => {
      const slice =
        state.activeProjectId === projectId
          ? state
          : projectId
            ? state.byProject[projectId]
            : undefined
      const item = slice?.items.find(
        (candidate) => candidate.id === itemId && candidate.type === 'file'
      )
      if (!slice || !item) return state
      const fileViewState = { ...item.fileViewState, ...patch }
      if (
        fileViewState.provenanceOpen === item.fileViewState?.provenanceOpen &&
        fileViewState.provenanceTab === item.fileViewState?.provenanceTab
      )
        return state
      const items = slice.items.map((candidate) =>
        candidate === item ? { ...item, fileViewState } : candidate
      )
      return state.activeProjectId === projectId
        ? { items }
        : { byProject: { ...state.byProject, [projectId!]: { ...slice, items } } }
    })
  },

  // Switches the visible preview slice to a project's own tabs, stashing the outgoing project's slice
  // so returning to it restores its tabs. `restored` replaces the durable subset with authoritative
  // persistence while retaining runtime-owned tool tabs.
  activateProject: (projectId, restored, skipGuard = false, applyRestore = (apply) => apply()) => {
    const initial = get()
    // Deferred restore callbacks must not overwrite a later tab action or another restore.
    let expected = initial
    const restoreIsCurrent = (): boolean => {
      const current = get()
      return (
        !restored ||
        (current.activeProjectId === expected.activeProjectId &&
          current.items === expected.items &&
          current.activeItemId === expected.activeItemId &&
          current.panelState === expected.panelState &&
          current.openRequestVersion === expected.openRequestVersion &&
          current.byProject[projectId] === expected.byProject[projectId])
      )
    }
    const activate = (): boolean => {
      if (!restoreIsCurrent()) return false
      return applyRestore(() => {
        set((state) => {
          if (state.activeProjectId === projectId) {
            if (!restored) return state

            const targetSlice = mergeRestoredPreviewSlice(
              state,
              restored,
              projectId,
              state.pendingPdfContextByProject[projectId]
            )
            const expandedToolItemId = targetSlice.items.some(
              (item) => item.id === state.expandedToolItemId && !isDurablePreviewItem(item)
            )
              ? state.expandedToolItemId
              : null

            return {
              ...targetSlice,
              expandedToolItemId,
              fileDialogItem: state.fileDialogItem
            }
          }

          const byProject = { ...state.byProject }

          if (state.activeProjectId) {
            byProject[state.activeProjectId] = {
              items: state.items,
              activeItemId: state.activeItemId,
              panelState: state.panelState,
              openRequestVersion: state.openRequestVersion
            }
          }

          const cachedSlice = byProject[projectId]
          const targetSlice = restored
            ? mergeRestoredPreviewSlice(
                cachedSlice ?? createEmptyPreviewSlice(),
                restored,
                projectId,
                state.pendingPdfContextByProject[projectId]
              )
            : (cachedSlice ?? createEmptyPreviewSlice())

          // The active slice lives at top level, never duplicated in the stash.
          delete byProject[projectId]

          // The expanded files surface is tied to the outgoing project's workbench layout.
          return {
            ...targetSlice,
            panelState: targetSlice.items.length > 0 ? targetSlice.panelState : 'collapsed',
            activeProjectId: projectId,
            previewDraftScope: undefined,
            previewComposerKey: undefined,
            byProject,
            expandedToolItemId: null,
            fileDialogItem:
              state.fileDialogItem?.projectId === projectId ? state.fileDialogItem : undefined
          }
        })
        return true
      })
    }
    if (!skipGuard && initial.activeProjectId === projectId && restored) {
      const target = mergeRestoredPreviewSlice(
        initial,
        restored,
        projectId,
        initial.pendingPdfContextByProject[projectId]
      )
      const protectedFiles = initial.items.filter((file) => {
        if (file.type !== 'file') return false
        const layout = useWorkspaceTabs.getState().projects[projectId]
        const pane = layout && tabPane(layout, previewTab(file.id))
        const visible = pane && layout[pane].active === previewTab(file.id)
        const selected = file.id === initial.activeItemId
        if (!visible && !selected) return false
        const next = target.items.find((item) => item.id === file.id)
        return (
          (selected && target.activeItemId !== initial.activeItemId) ||
          (pane !== 'conversation' && target.panelState !== initial.panelState) ||
          next?.type !== 'file' ||
          next.source !== file.source ||
          next.managedFileId !== file.managedFileId ||
          next.artifactId !== file.artifactId ||
          next.selectedVersionId !== file.selectedVersionId ||
          (!file.managedFileId && next.path !== file.path)
        )
      })
      if (protectedFiles.length) {
        const requestFile = (index: number): boolean => {
          if (!restoreIsCurrent()) return false
          const file = protectedFiles[index]
          if (!file) return activate()
          let advanced = false
          let deferred = false
          const allowed = previewLeaveGuards.request(
            workbenchPreviewGuardScope(projectId, file.id),
            () => {
              if (!restoreIsCurrent()) return false
              advanced = true
              const allApproved = requestFile(index + 1)
              // This editor can discard its changes even if its peer still needs confirmation.
              return allApproved || deferred
            }
          )
          if (advanced) return allowed
          deferred = true
          // This file is awaiting a decision. Files already approved can adopt the remote state.
          const pending = protectedFiles.slice(index)
          const pendingIds = new Set(pending.map((item) => item.id))
          applyRestore(() => {
            set({
              ...target,
              items: [...target.items.filter((item) => !pendingIds.has(item.id)), ...pending],
              activeItemId:
                initial.activeItemId && pendingIds.has(initial.activeItemId)
                  ? initial.activeItemId
                  : (target.activeItemId ?? file.id),
              panelState: initial.panelState
            })
            return true
          })
          expected = get()
          return false
        }
        return requestFile(0)
      }
    }
    return initial.activeProjectId !== projectId && !skipGuard
      ? previewLeaveGuards.requestAll(activate)
      : activate()
  },

  // Repairs already-open upload tabs after staged files move into their permanent session folder.
  reconcileFinalizedUploads: (uploads) => {
    if (uploads.length === 0) return

    const uploadByPreviewId = new Map(uploads.map((upload) => [`upload:${upload.id}`, upload]))
    const updatedAt = Date.now()
    const current = get()
    const activeItem = current.items.find((item) => item.id === current.activeItemId)
    const activeUpload =
      activeItem?.type === 'file' && activeItem.source === 'upload'
        ? uploadByPreviewId.get(activeItem.id)
        : undefined
    const reconcile = (
      activeUploadByPreviewId: Map<string, UploadedAttachment>,
      stashedUploadByPreviewId = activeUploadByPreviewId
    ): void =>
      set((state) => {
        const items = reconcileUploadPreviewItems(state.items, activeUploadByPreviewId, updatedAt)
        let byProject = state.byProject

        // Repair inactive project slices too without creating tabs for uploads never opened by users.
        for (const [projectId, slice] of Object.entries(state.byProject)) {
          const reconciledItems = reconcileUploadPreviewItems(
            slice.items,
            stashedUploadByPreviewId,
            updatedAt
          )
          if (reconciledItems === slice.items) continue

          if (byProject === state.byProject) byProject = { ...state.byProject }
          byProject[projectId] = { ...slice, items: reconciledItems }
        }

        if (items === state.items && byProject === state.byProject) return state

        return { items, byProject }
      })
    const activeUploadChanges =
      activeItem?.type === 'file' &&
      activeUpload &&
      (getUploadedAttachmentPath(activeUpload, activeItem.projectId) !== activeItem.path ||
        activeUpload.sessionId !== activeItem.sessionId)
    if (activeUploadChanges && activeUpload) {
      // A dirty active upload may keep its staged path until discard is confirmed. Other visible
      // tabs and inactive project slices are not protected by that draft and must reconcile now.
      const unprotectedActiveUploads = new Map(uploadByPreviewId)
      unprotectedActiveUploads.delete(activeItem.id)
      reconcile(unprotectedActiveUploads, uploadByPreviewId)

      const protectedUpload = new Map([[activeItem.id, activeUpload]])
      previewLeaveGuards.request(activeWorkbenchGuardScope(current), () =>
        reconcile(protectedUpload)
      )
      return
    }
    reconcile(uploadByPreviewId)
  },

  setPendingPdfContext: (projectId, selection) => {
    set((state) => {
      const current = state.pendingPdfContextByProject[projectId]
      if (JSON.stringify(current) === JSON.stringify(selection)) return state
      const pendingPdfContextByProject = { ...state.pendingPdfContextByProject }
      if (selection) pendingPdfContextByProject[projectId] = selection
      else delete pendingPdfContextByProject[projectId]
      return { pendingPdfContextByProject }
    })
  },

  clearPendingPdfContext: (projectId, selection) => {
    set((state) => {
      const current = pendingPdfContextSelections(state.pendingPdfContextByProject[projectId])
      const remaining = current.filter(
        (entry) => JSON.stringify(entry) !== JSON.stringify(selection)
      )
      if (remaining.length === current.length) return state
      const pendingPdfContextByProject = { ...state.pendingPdfContextByProject }
      const context = createPendingPdfContext(remaining)
      if (context) pendingPdfContextByProject[projectId] = context
      else delete pendingPdfContextByProject[projectId]
      return { pendingPdfContextByProject }
    })
  },

  setDraftStagedUploadIds: (ids) => {
    set((state) => {
      const current = state.draftStagedUploadIds
      if (current.length === ids.length && current.every((id, index) => id === ids[index])) {
        return state
      }
      return { draftStagedUploadIds: ids }
    })
  },

  markUploadsPublishing: (ids) => {
    if (ids.length === 0) return
    set((state) => {
      const next = new Set(state.publishingUploadIds)
      for (const id of ids) next.add(id)
      return next.size === state.publishingUploadIds.length
        ? state
        : { publishingUploadIds: [...next] }
    })
  },

  settleUploadsPublishing: (ids) => {
    if (ids.length === 0) return
    set((state) => {
      const settled = new Set(ids)
      const publishingUploadIds = state.publishingUploadIds.filter((id) => !settled.has(id))
      return publishingUploadIds.length === state.publishingUploadIds.length
        ? state
        : { publishingUploadIds }
    })
  },

  setPdfReadingPosition: (bindingId, position) => {
    set((state) => {
      const current = state.pdfReadingPositionByBindingId[bindingId]
      if (current?.pageNumber === position.pageNumber && current.pageCount === position.pageCount) {
        return state
      }
      return {
        pdfReadingPositionByBindingId: {
          ...state.pdfReadingPositionByBindingId,
          [bindingId]: position
        }
      }
    })
  },

  clearPdfReadingPosition: (bindingId) => {
    set((state) => {
      if (
        !state.pdfReadingPositionByBindingId[bindingId] &&
        !state.pdfProseRegionsByBindingId[bindingId]
      )
        return state
      const pdfReadingPositionByBindingId = { ...state.pdfReadingPositionByBindingId }
      const pdfProseRegionsByBindingId = { ...state.pdfProseRegionsByBindingId }
      delete pdfReadingPositionByBindingId[bindingId]
      delete pdfProseRegionsByBindingId[bindingId]
      return { pdfReadingPositionByBindingId, pdfProseRegionsByBindingId }
    })
  },

  setPdfProseRegions: (bindingId, regions) => {
    if (regions.length) validatePdfProseRegions(regions)
    set((state) => ({
      pdfProseRegionsByBindingId: {
        ...state.pdfProseRegionsByBindingId,
        [bindingId]: regions.map((region) => ({ ...region }))
      }
    }))
  },

  clearPdfProseRegions: (bindingId) => get().setPdfProseRegions(bindingId, []),

  setPdfProseRegionsScope: (scope) => {
    set((state) =>
      state.pdfProseRegionsScope === scope
        ? state
        : {
            pdfProseRegionsScope: scope,
            pdfProseRegionsByBindingId: {}
          }
    )
  },

  // Inserts a preview item or refreshes the existing tab without changing focus.
  upsertItem: (item, skipGuard = false) => {
    const upsert = (): true => {
      set((state) => upsertPreviewItem(state, item))
      return true
    }
    return changesActiveFileSelection(get(), item) && !skipGuard
      ? previewLeaveGuards.request(
          workbenchPreviewGuardScope(get().activeProjectId, item.id),
          upsert
        )
      : upsert()
  },

  commitBrowserDocument: (tabId, generation, current) =>
    set((state) => {
      const index = state.items.findIndex((item) => item.id === tabId)
      const item = state.items[index]
      if (item?.browser?.generation !== generation) return state
      const items = state.items.slice()
      items[index] = { ...item, browser: { ...item.browser, current } }
      return { items }
    }),
  openLinkedBrowserTab: (item, opener, background) => {
    const state = get()
    const project = state.activeProjectId
    const layout = project ? useWorkspaceTabs.getState().projects[project] : undefined
    const pane = (layout && opener ? tabPane(layout, previewTab(opener)) : undefined) ?? 'preview'
    if (item.type === 'source' && opener) item = { ...item, openerId: opener }
    if (!background || (!layout?.[pane].active && !state.activeItemId)) {
      state.openNewBrowserTab(item, pane)
      return
    }
    if (item.projectId && project && item.projectId !== project) return
    const copy = { ...item, id: 'browser:' + crypto.randomUUID() }
    if (project && layout)
      useWorkspaceTabs.getState().update(project, (current) => ({
        ...current,
        [pane]: { ...current[pane], tabs: [...current[pane].tabs, previewTab(copy.id)] }
      }))
    set((current) => ({ ...upsertPreviewItem(current, copy), activeItemId: current.activeItemId }))
  },
  openNewBrowserTab: (item, pane) => get().upsertAndActivateItem(item, undefined, pane, true),

  // Opens the panel and activates the item for first-time preview requests.
  upsertAndActivateItem: (item, onActivated, targetPane, explicit = false) => {
    const current = get()
    const request = withProjectScope(redirectPlanArtifactFileItem(item), current.activeProjectId)
    const doc = browserDocumentForItem(request)
    const match =
      doc && !explicit
        ? current.items.find(({ browser }) => {
            if (!browser) return false
            const visible = browser.current?.document ?? browser.entry
            if (sameBrowserTarget(visible, doc)) return true
            // A head-following tab reads immutable bytes. The resolved version
            // belongs to its current document, not to the caller's selection.
            return (
              doc.kind === 'file' &&
              !doc.version &&
              visible.kind === 'file' &&
              visible.key === doc.key &&
              sameBrowserTarget(browser.entry, doc)
            )
          })
        : undefined
    const needsInstance =
      doc &&
      ((explicit && request.type === 'source') ||
        current.items.some((candidate) => candidate.id === request.id))
    const activeItem =
      match ?? (needsInstance ? { ...request, id: 'browser:' + crypto.randomUUID() } : request)
    if (
      activeItem.projectId &&
      current.activeProjectId &&
      activeItem.projectId !== current.activeProjectId
    )
      return
    const project = current.activeProjectId ?? activeItem.projectId
    const target =
      targetPane ??
      (project && useWorkspaceTabs.getState().projects[project]
        ? tabPane(useWorkspaceTabs.getState().projects[project], previewTab(activeItem.id))
        : undefined) ??
      'preview'
    const upsertAndActivate = (): void => {
      if (project) openWorkspaceTab(project, previewTab(activeItem.id), target)
      set((state) => ({
        ...upsertPreviewItem(state, activeItem),
        activeItemId: activeItem.id,
        panelState: target === 'preview' ? 'open' : state.panelState,
        openRequestVersion: state.openRequestVersion + (target === 'preview' ? 1 : 0)
      }))
      onActivated?.()
    }
    const outgoing = panePreviewId(
      project,
      target,
      target === 'preview' ? current.activeItemId : undefined
    )
    previewLeaveGuards.requestScopes(
      [
        changesActiveFileSelection(current, activeItem)
          ? workbenchPreviewGuardScope(project, activeItem.id)
          : undefined,
        outgoing !== activeItem.id ? workbenchPreviewGuardScope(project, outgoing) : undefined
      ],
      upsertAndActivate
    )
  },

  consumeComputeResourceRequest: (request) => {
    set((state) => {
      const index = state.items.findIndex(
        (item) =>
          item.type === 'tool' &&
          item.id === PROJECT_COMPUTE_PREVIEW_ID &&
          item.computeResourceRequest === request
      )
      if (index < 0) return state
      return {
        items: state.items.map((item, itemIndex) =>
          itemIndex === index ? { ...item, computeResourceRequest: undefined } : item
        )
      }
    })
  },

  // Moves focus only to an item that is still present in the preview list.
  activateItem: (itemId, targetPane, afterActivate) => {
    const state = get()
    const item = state.items.find((item) => item.id === itemId)
    if (!item) return
    const project = state.activeProjectId
    const layout = project ? useWorkspaceTabs.getState().projects[project] : undefined
    const pane = targetPane ?? (layout && tabPane(layout, previewTab(itemId))) ?? 'preview'
    const outgoing = panePreviewId(
      project,
      pane,
      pane === 'preview' ? state.activeItemId : undefined
    )
    previewLeaveGuards.request(
      workbenchPreviewGuardScope(project, outgoing !== itemId ? outgoing : undefined),
      () => {
        if (project) openWorkspaceTab(project, previewTab(itemId), pane)
        if (get().activeItemId !== itemId)
          set((state) => ({
            activeItemId: itemId,
            items: state.items.map((entry) =>
              entry.id === itemId ? { ...entry, updatedAt: Date.now() } : entry
            )
          }))
        afterActivate?.()
      }
    )
  },

  // Removes one preview tab and repairs focus if the active tab disappeared.
  removeItem: (itemId) => {
    if (!previewCloseGuards.request([itemId], () => get().removeItem(itemId))) return false
    let removed = false
    const remove = (): boolean => {
      const current = get()
      const closed = current.items.find((item) => item.id === itemId)
      if (closed) rememberClosed(closed)
      const opener = closed?.type === 'source' ? closed.openerId : undefined
      const project = current.activeProjectId
      const layout = project && useWorkspaceTabs.getState().projects[project]
      const pane = layout && tabPane(layout, previewTab(itemId))
      const returnTo =
        opener &&
        current.items.some((item) => item.id === opener) &&
        (!layout ||
          (pane &&
            layout[pane].active === previewTab(itemId) &&
            tabPane(layout, previewTab(opener)) === pane))
          ? opener
          : undefined
      if (project && pane && returnTo) openWorkspaceTab(project, previewTab(returnTo), pane)
      set((state) => {
        const removedIndex = state.items.findIndex((item) => item.id === itemId)

        if (removedIndex === -1) return state
        removed = true

        const items = state.items.filter((item) => item.id !== itemId)
        const activeItemId =
          state.activeItemId === itemId
            ? (returnTo ?? getRepairedActiveItemId(items, removedIndex))
            : state.activeItemId

        return {
          items,
          activeItemId,
          panelState:
            items.length ||
            useWorkspaceTabs
              .getState()
              .projects[state.activeProjectId ?? '']?.preview.tabs.some(
                (key) => !key.startsWith('preview:')
              )
              ? state.panelState
              : 'collapsed',
          expandedToolItemId: state.expandedToolItemId === itemId ? null : state.expandedToolItemId,
          fileDialogItem: itemId === PROJECT_FILES_PREVIEW_ID ? undefined : state.fileDialogItem
        }
      })
      return removed
    }
    return previewLeaveGuards.request(
      workbenchPreviewGuardScope(get().activeProjectId, itemId),
      remove
    )
  },

  // Closes every preview tab except the kept one, which becomes the active tab. Owned here (not
  // composed from removeItem by callers) so expanded-surface and file-dialog teardown rules stay
  // in one place.
  removeOtherItems: (keepItemId) => {
    if (
      !previewCloseGuards.request(
        get()
          .items.filter((item) => item.id !== keepItemId)
          .map((item) => item.id),
        () => get().removeOtherItems(keepItemId)
      )
    )
      return false
    const state = get()
    if (!state.items.some((item) => item.id === keepItemId)) return false

    const scopes = state.items
      .filter((item) => item.id !== keepItemId)
      .map((item) => workbenchPreviewGuardScope(state.activeProjectId, item.id))
    const removesProjectFilesTab =
      keepItemId !== PROJECT_FILES_PREVIEW_ID &&
      state.items.some((item) => item.id === PROJECT_FILES_PREVIEW_ID)
    const dialogScope =
      removesProjectFilesTab && state.fileDialogItem
        ? dialogPreviewGuardScope(state.fileDialogItem.projectId, state.fileDialogItem.id)
        : undefined
    const remove = (): true => {
      set((state) => {
        const keepsProjectFilesTab = keepItemId === PROJECT_FILES_PREVIEW_ID
        const closesProjectFilesTab =
          !keepsProjectFilesTab && state.items.some((item) => item.id === PROJECT_FILES_PREVIEW_ID)
        const items = state.items.filter((item) => item.id === keepItemId)

        return {
          items,
          activeItemId: keepItemId,
          expandedToolItemId: items.some((item) => item.id === state.expandedToolItemId)
            ? state.expandedToolItemId
            : null,
          fileDialogItem: closesProjectFilesTab ? undefined : state.fileDialogItem
        }
      })
      return true
    }
    return previewLeaveGuards.requestScopes([dialogScope, ...scopes], remove)
  },

  // Drops all preview tabs owned by a deleted session and keeps focus on a valid tab.
  removeSessionItems: (sessionId) => {
    const state = get()
    const scopes = state.items
      .filter((item) => item.sessionId === sessionId)
      .map((item) => workbenchPreviewGuardScope(state.activeProjectId, item.id))
    const dialogScope =
      state.fileDialogItem?.sessionId === sessionId
        ? dialogPreviewGuardScope(state.fileDialogItem.projectId, state.fileDialogItem.id)
        : undefined
    previewLeaveGuards.request(dialogScope, () =>
      previewLeaveGuards.requestScopes(scopes, () =>
        set((currentState) => {
          const firstRemovedIndex = currentState.items.findIndex(
            (item) => item.sessionId === sessionId
          )

          if (firstRemovedIndex === -1 && currentState.fileDialogItem?.sessionId !== sessionId)
            return currentState

          const items = currentState.items.filter((item) => item.sessionId !== sessionId)
          const activeItemId = items.some((item) => item.id === currentState.activeItemId)
            ? currentState.activeItemId
            : getRepairedActiveItemId(items, Math.max(0, firstRemovedIndex))

          return {
            items,
            activeItemId,
            // A session-scoped tool tab could own the expanded surface; clear it when its tab is gone.
            panelState: items.length > 0 ? currentState.panelState : 'collapsed',
            expandedToolItemId: items.some((item) => item.id === currentState.expandedToolItemId)
              ? currentState.expandedToolItemId
              : null,
            fileDialogItem:
              currentState.fileDialogItem?.sessionId === sessionId
                ? undefined
                : currentState.fileDialogItem
          }
        })
      )
    )
  },

  // Expands a tool tab (files) into a large modal surface, or restores the inline panel layout.
  setToolItemExpanded: (itemId) => {
    set({ expandedToolItemId: itemId })
  },

  openFileDialog: (item, skipGuard = false) => {
    const current = get().fileDialogItem
    return previewLeaveGuards.request(
      skipGuard ? undefined : dialogPreviewGuardScope(current?.projectId, current?.id),
      () => set({ fileDialogItem: item })
    )
  },

  closeFileDialog: (skipGuard = false) => {
    const item = get().fileDialogItem
    return previewLeaveGuards.request(
      skipGuard ? undefined : dialogPreviewGuardScope(item?.projectId, item?.id),
      () => set({ fileDialogItem: undefined })
    )
  },

  // Records an explicit open request so the resizable panel can expand even if it is already open.
  openPanel: () => {
    if (!canOpenPreviewPanel(get())) return

    set((state) => ({
      panelState: 'open',
      openRequestVersion: state.openRequestVersion + 1
    }))
  },

  // Stores the manual collapsed state without changing preview item data.
  collapsePanel: () => {
    previewLeaveGuards.request(
      workbenchPreviewGuardScope(
        get().activeProjectId,
        panePreviewId(get().activeProjectId, 'preview', get().activeItemId)
      ),
      () => set({ panelState: 'collapsed' })
    )
  },

  // Keeps the header toggle behavior centralized with the panel state.
  togglePanel: () => {
    if (get().panelState === 'collapsed') {
      get().openPanel()
      return
    }

    get().collapsePanel()
  },

  // Mirrors resize-library state into the store after drag or imperative panel changes.
  syncPanelState: (panelState) => {
    const sync = (): true => {
      set((state) => ({
        panelState: panelState === 'open' && !canOpenPreviewPanel(state) ? 'collapsed' : panelState
      }))
      return true
    }
    return panelState === 'collapsed'
      ? previewLeaveGuards.request(
          workbenchPreviewGuardScope(
            get().activeProjectId,
            panePreviewId(get().activeProjectId, 'preview', get().activeItemId)
          ),
          sync
        )
      : sync()
  }
}))

export {
  createNotebookPreviewItem,
  createProjectFilesPreviewItem,
  createProjectLibraryPreviewItem,
  createProjectMarketplacePreviewItem,
  createProjectComputePreviewItem,
  createSessionPlanPreviewItem,
  createSessionSubagentsPreviewItem,
  createSessionReviewerPreviewItem
}
