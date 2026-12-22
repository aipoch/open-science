import type { ManagedPreviewSource } from '../../../shared/preview-resources'
import type { NotebookSessionReference } from '../../../shared/notebook'
import type { ProjectFileOriginSession } from '../../../shared/project-files'
import type { PersistedPreviewFileItem } from '../../../shared/preview-state'
import type { PackageAttachmentGroup, PackageResource } from '../../../shared/package-attachment'
import type { FindingLocator } from '../../../shared/reviewer'
import type { SessionPdfSourceKind } from '../../../shared/session-persistence'
import type { ResourceCenterIntent } from '@/lib/settings-navigation'

export type PreviewPanelState = 'open' | 'collapsed'

export type PreviewFileFormat =
  | 'code'
  | 'markdown'
  | 'text'
  | 'json'
  | 'csv'
  | 'fasta'
  | 'html'
  | 'image'
  | 'video'
  | 'tiff'
  | 'pdb'
  | 'molecule'
  | 'pdf'
  | 'word'
  | 'spreadsheet'
  | 'presentation'
  | 'unknown'

// Distinguishes generated artifacts from user uploads, notebook inputs, and local ("This computer")
// files when preview readers and header actions differ. 'local' files live outside app storage:
// their path is an absolute filesystem path read via window.api.localFs.
export type PreviewFileSource = ManagedPreviewSource

type PreviewItemBase = {
  id: string
  projectId?: string
  sessionId: string
  title: string
}

export type PreviewFileItem = PreviewItemBase & {
  // In-memory chapter copies acquire their own resource with the same selected files.
  browserChapter?: { path: string; zip?: string }
  browserRootId?: string
  browserFiles?: import('../../../shared/preview-resources').BrowserFiles
  type: 'file'
  source?: PreviewFileSource
  fromNotebookDataLink?: boolean
  // Available when the Film owner opened a saved presentation.
  researchFilmDuration?: number
  path: string
  format: PreviewFileFormat
  name: string
  isPackageNote?: boolean
  // Live index and embedded preview hints only. Neither is persisted.
  attachmentIsZip?: boolean
  attachmentMember?: 'skillManifest' | 'file'
  // Only a layout hint. The main process verifies the current source and bytes.
  attachmentResource?: PersistedPreviewFileItem['attachmentResource']
  mimeType?: string
  size?: number
  mtimeMs?: number
  artifactId?: string
  managedFileId?: string
  selectedVersionId?: string
  versionNumber?: number
  originSession?: ProjectFileOriginSession
}

export type ComputeResourceTarget = Readonly<{ projectId: string; sessionId: string }>

// Tool previews share the workbench chrome with files, but keep their own render path.
export type PreviewToolItem = PreviewItemBase & {
  type: 'tool'
  sideChatId?: string
  // A message chip can request a transient Library scope without changing the durable tab format.
  libraryScopeRequest?: { section?: 'inbox'; collectionId?: string; collectionName?: string }
  // Runtime-only request. A fresh intent can reopen the same resource after Back.
  resourceDetailRequest?: ResourceCenterIntent
  packageResource?: PackageResource
  onPackageGuideReady?: (group?: PackageAttachmentGroup) => void
  // Runtime-only navigation, consumed after the local monitor locates the session or shows the list.
  computeResourceRequest?: ComputeResourceTarget
  toolKind?:
    | 'notebook'
    | 'files'
    | 'library'
    | 'marketplace'
    | 'compute'
    | 'schedule'
    | 'reviewer'
    | 'plan'
    | 'subagents'
    | 'side-chat'
    | 'replay'
    | 'package-resource'
    | 'package-guide'
    // A stable per-Session Artifacts tab: browses and previews one Session's generated files.
    | 'session-artifacts'
  // A replay tab retains its source when the left-hand discussion selects another Session.
  replaySourceProjectId?: string
  replaySourceSessionId?: string
  replayStepId?: string
  replayBranchId?: string
  replayRevealRequest?: number
  notebook?: NotebookSessionReference
  notebookRunId?: string
  notebookRunFocusRequest?: number
  // Reviewer-specific: which session's reviews to show, which review to select, and the active
  // finding to scroll to.
  reviewerSessionId?: string
  reviewerReviewId?: string
  reviewerActiveFindingId?: string
  planArtifactVersionId?: string
  // Session-scoped Subagents Preview: one stable item owns the selected read-only Agent Frame.
  selectedAgentFrameId?: string
}

export type PreviewSourceItem = PreviewItemBase & {
  restored?: boolean
  // Ephemeral, bound to the originating web client and never replayed as a URL.
  child?: string
  openerId?: string
  type: 'source'
  url: string
}

export type PreviewItem = PreviewFileItem | PreviewToolItem | PreviewSourceItem

export type PendingPdfContextSelection =
  | { kind: 'staged-upload'; attachmentId: string; previewItemId: string }
  | {
      kind: 'version'
      sourceKind: SessionPdfSourceKind
      sourceFileId?: string
      sourceVersionId: string
      previewItemId: string
    }

export type PendingPdfContext =
  | PendingPdfContextSelection
  | { kind: 'multiple'; selections: readonly PendingPdfContextSelection[] }

export type PreviewProvenanceTab =
  'code' | 'sources' | 'reproducibility' | 'execution' | 'messages' | 'environment' | 'review'

export type PreviewFileViewState = {
  provenanceOpen?: boolean
  provenanceTab?: PreviewProvenanceTab
}

// The durable subset restored from persistence when a project is first activated in a session.
export type RestoredPreviewSlice = {
  items?: PreviewItem[]
  activeItemId?: string
  panelState?: PreviewPanelState
}

// Input for opening the Session reviewer panel; findingId/locator determine scroll position.
export type SessionReviewerPreviewInput = {
  sessionId: string
  reviewId: string
  findingId: string | undefined
  locator: FindingLocator | undefined
}
