import { isLocale, type Locale } from './locale'
import type { AcquireManagedPreviewRequest } from './preview-resources'

export const OFFICE_PREVIEW_MAX_FILE_BYTES = 40 * 1024 * 1024
export const OFFICE_PREVIEW_PROCESS_MEMORY_LIMIT_BYTES = 1_536 * 1024 * 1024
export const OFFICE_PREVIEW_PROCESS_MEMORY_POLL_MS = 1_000
export const OFFICE_PREVIEW_OPEN_CHANNEL = 'office-preview:open'
export const OFFICE_PREVIEW_ATTACH_FRAME_CHANNEL = 'office-preview:attach-frame'
export const OFFICE_PREVIEW_REPORT_STATE_CHANNEL = 'office-preview:report-state'
export const OFFICE_PREVIEW_CLOSE_CHANNEL = 'office-preview:close'
export const OFFICE_PREVIEW_STATE_CHANNEL = 'office-preview:state'
export const OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL = 'open-science-office-preview'
export const OFFICE_PREVIEW_FRAME_MESSAGE_VERSION = 1
export const OFFICE_PREVIEW_RUNTIME_SCHEME = 'open-science-office-preview'
export const OFFICE_PREVIEW_RUNTIME_HOST = 'runtime'
export const OFFICE_PREVIEW_RUNTIME_ORIGIN = `${OFFICE_PREVIEW_RUNTIME_SCHEME}://${OFFICE_PREVIEW_RUNTIME_HOST}`

export const getOfficeSearchSessionId = (frameUrl: string): string | undefined => {
  try {
    const url = new URL(frameUrl)
    if (
      url.protocol !== `${OFFICE_PREVIEW_RUNTIME_SCHEME}:` ||
      url.hostname !== OFFICE_PREVIEW_RUNTIME_HOST ||
      url.pathname !== '/office-preview.html' ||
      !['xls', 'xlsx', 'spreadsheet', 'pptx'].includes(url.searchParams.get('extension') ?? '')
    ) {
      return undefined
    }
    return url.searchParams.get('sessionId') || undefined
  } catch {
    return undefined
  }
}

const LARGE_OFFICE_PREVIEW_BYTES = 20 * 1024 * 1024
const OFFICE_PREVIEW_TIMEOUT_MS = 30_000
const LARGE_OFFICE_PREVIEW_TIMEOUT_MS = 120_000
const MAX_OFFICE_PREVIEW_TIMEOUT_MS = 300_000

// Retries receive one fixed doubled allowance; repeated attempts never compound the deadline.
export const getOfficePreviewTimeoutMs = (size: number, attempt: number): number => {
  const defaultTimeout =
    size > LARGE_OFFICE_PREVIEW_BYTES ? LARGE_OFFICE_PREVIEW_TIMEOUT_MS : OFFICE_PREVIEW_TIMEOUT_MS
  return attempt > 0 ? Math.min(defaultTimeout * 2, MAX_OFFICE_PREVIEW_TIMEOUT_MS) : defaultTimeout
}

export type OfficePreviewExtension = 'docx' | 'xls' | 'xlsx' | 'pptx'
export type OfficePreviewRequestedExtension = OfficePreviewExtension | 'spreadsheet'
export type OfficePreviewSource = Exclude<OfficePreviewOpenRequest['source'], 'staged-edit'>

type OfficePreviewPresentation = {
  requestId: string
  name: string
  extension: OfficePreviewRequestedExtension
  attempt: number
}

export type OfficePreviewOpenRequest = OfficePreviewPresentation &
  (
    | {
        source: 'artifact' | 'upload'
        projectId: string
        fileId: string
        versionId?: string
      }
    | ({ path: string } & (
        | { source: 'compute-output' }
        | { source: 'notebook-input' }
        | { source: 'literature' }
        | { source: 'local' }
        | { source: 'caseAttachment' }
        | { source: 'packageAttachment'; projectId?: string; sessionId?: string }
        | { source: 'staged-edit' }
      ))
  )

export const getOfficeManagedPreviewRequest = (
  request: OfficePreviewOpenRequest
): AcquireManagedPreviewRequest => {
  if (request.source === 'packageAttachment')
    return {
      source: request.source,
      path: request.path,
      projectId: request.projectId,
      sessionId: request.sessionId
    }
  if (
    request.source === 'compute-output' ||
    request.source === 'notebook-input' ||
    request.source === 'literature' ||
    request.source === 'local' ||
    request.source === 'caseAttachment' ||
    request.source === 'staged-edit'
  ) {
    return { source: request.source, path: request.path }
  }
  return {
    source: request.source,
    projectId: request.projectId,
    fileId: request.fileId,
    ...(request.versionId ? { versionId: request.versionId } : {})
  }
}

export type OfficePreviewErrorCode =
  | 'FILE_TOO_LARGE'
  | 'UNSUPPORTED_FORMAT'
  | 'INVALID_PACKAGE'
  | 'ENCRYPTED_PACKAGE'
  | 'EXTERNAL_RESOURCES'
  | 'RESOURCE_LIMIT_EXCEEDED'
  | 'FILE_READ_FAILED'
  | 'PREVIEW_TIMEOUT'
  | 'PREVIEW_PROCESS_CRASHED'
  | 'PREVIEW_PROCESS_NOT_ISOLATED'
  | 'RENDER_FAILED'

export type OfficePreviewOpenResult =
  | { kind: 'started'; sessionId: string; runtimeUrl: string; size: number; limit: number }
  | { kind: 'cancelled' }
  | {
      kind: 'unavailable'
      reason: OfficePreviewErrorCode
      size?: number
      limit?: number
    }

export type OfficePreviewAttachResult =
  | { kind: 'attached'; start: OfficePreviewRuntimeStart }
  | { kind: 'unavailable'; reason: 'PREVIEW_PROCESS_NOT_ISOLATED' }

export type OfficePreviewAdmissionError = Error & {
  code: 'FILE_TOO_LARGE'
  size: number
  limit: number
}

export type OfficePreviewRuntimeResource = {
  id: string
  url: string
  size: number
  mimeType: string
  version: number
}

export type OfficePreviewRuntimeStart = {
  sessionId: string
  resource: OfficePreviewRuntimeResource
  extension: OfficePreviewRequestedExtension
  name: string
  attempt: number
  locale?: Locale
}

export type OfficePreviewPhase =
  'starting' | 'reading' | 'validating' | 'parsing' | 'rendering' | 'ready' | 'error'

export type OfficePreviewRuntimeState = {
  sessionId: string
  requestId?: string
  phase: OfficePreviewPhase
  error?: OfficePreviewErrorCode
}

export type OfficePreviewHostMessage =
  | {
      channel: typeof OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL
      version: typeof OFFICE_PREVIEW_FRAME_MESSAGE_VERSION
      type: 'start'
      start: OfficePreviewRuntimeStart
    }
  | {
      channel: typeof OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL
      version: typeof OFFICE_PREVIEW_FRAME_MESSAGE_VERSION
      type: 'find'
      sessionId: string
    }
  | {
      channel: typeof OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL
      version: typeof OFFICE_PREVIEW_FRAME_MESSAGE_VERSION
      type: 'goto-slide'
      sessionId: string
      slideIndex: number
    }

export type OfficePreviewSlideView = {
  sessionId: string
  slideIndex: number
  // Slide box in iframe viewport coordinates; the host maps model geometry onto it.
  x: number
  y: number
  width: number
  height: number
}

export type OfficePreviewRuntimeMessage =
  | {
      channel: typeof OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL
      version: typeof OFFICE_PREVIEW_FRAME_MESSAGE_VERSION
      type: 'state'
      state: OfficePreviewRuntimeState
    }
  | {
      channel: typeof OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL
      version: typeof OFFICE_PREVIEW_FRAME_MESSAGE_VERSION
      type: 'context-menu'
      contextMenu: { sessionId: string; x: number; y: number }
    }
  | {
      channel: typeof OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL
      version: typeof OFFICE_PREVIEW_FRAME_MESSAGE_VERSION
      type: 'slide-view'
      slideView: OfficePreviewSlideView
    }

const OFFICE_PREVIEW_PHASES = new Set<OfficePreviewPhase>([
  'starting',
  'reading',
  'validating',
  'parsing',
  'rendering',
  'ready',
  'error'
])

const OFFICE_PREVIEW_ERRORS = new Set<OfficePreviewErrorCode>([
  'FILE_TOO_LARGE',
  'UNSUPPORTED_FORMAT',
  'INVALID_PACKAGE',
  'ENCRYPTED_PACKAGE',
  'EXTERNAL_RESOURCES',
  'RESOURCE_LIMIT_EXCEEDED',
  'FILE_READ_FAILED',
  'PREVIEW_TIMEOUT',
  'PREVIEW_PROCESS_CRASHED',
  'PREVIEW_PROCESS_NOT_ISOLATED',
  'RENDER_FAILED'
])

const OFFICE_PREVIEW_EXTENSIONS = new Set<OfficePreviewRequestedExtension>([
  'docx',
  'xls',
  'xlsx',
  'pptx',
  'spreadsheet'
])

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0

export const isOfficePreviewOpenRequest = (value: unknown): value is OfficePreviewOpenRequest => {
  if (typeof value !== 'object' || value === null) return false
  const request = value as Record<string, unknown>
  return (
    isNonEmptyString(request.requestId) &&
    isNonEmptyString(request.name) &&
    OFFICE_PREVIEW_EXTENSIONS.has(request.extension as OfficePreviewRequestedExtension) &&
    Number.isSafeInteger(request.attempt) &&
    (request.attempt as number) >= 0 &&
    (request.source === 'compute-output' ||
    request.source === 'notebook-input' ||
    request.source === 'literature' ||
    request.source === 'local' ||
    (request.source === 'caseAttachment' &&
      request.projectId === undefined &&
      request.sessionId === undefined) ||
    request.source === 'staged-edit' ||
    (request.source === 'packageAttachment' &&
      isNonEmptyString(request.projectId) &&
      isNonEmptyString(request.sessionId))
      ? isNonEmptyString(request.path)
      : (request.source === 'artifact' || request.source === 'upload') &&
        isNonEmptyString(request.projectId) &&
        isNonEmptyString(request.fileId) &&
        (request.versionId === undefined || isNonEmptyString(request.versionId)))
  )
}

export const isOfficePreviewRuntimeState = (value: unknown): value is OfficePreviewRuntimeState => {
  if (typeof value !== 'object' || value === null) return false

  const state = value as Partial<OfficePreviewRuntimeState>
  return (
    isNonEmptyString(state.sessionId) &&
    typeof state.phase === 'string' &&
    OFFICE_PREVIEW_PHASES.has(state.phase as OfficePreviewPhase) &&
    (state.requestId === undefined || typeof state.requestId === 'string') &&
    (state.error === undefined ||
      (typeof state.error === 'string' &&
        OFFICE_PREVIEW_ERRORS.has(state.error as OfficePreviewErrorCode)))
  )
}

const isOfficePreviewRuntimeStart = (value: unknown): value is OfficePreviewRuntimeStart => {
  if (typeof value !== 'object' || value === null) return false

  const start = value as Partial<OfficePreviewRuntimeStart>
  const resource = start.resource as Partial<OfficePreviewRuntimeResource> | undefined
  return (
    isNonEmptyString(start.sessionId) &&
    typeof start.extension === 'string' &&
    OFFICE_PREVIEW_EXTENSIONS.has(start.extension as OfficePreviewRequestedExtension) &&
    isNonEmptyString(start.name) &&
    (start.locale === undefined || isLocale(start.locale)) &&
    Number.isSafeInteger(start.attempt) &&
    (start.attempt ?? -1) >= 0 &&
    typeof resource === 'object' &&
    resource !== null &&
    isNonEmptyString(resource.id) &&
    isNonEmptyString(resource.url) &&
    Number.isFinite(resource.size) &&
    (resource.size ?? -1) >= 0 &&
    isNonEmptyString(resource.mimeType) &&
    Number.isFinite(resource.version)
  )
}

// Both frame directions are untrusted structured-clone inputs, so validate before routing them.
export const isOfficePreviewHostMessage = (value: unknown): value is OfficePreviewHostMessage => {
  if (typeof value !== 'object' || value === null) return false

  const message = value as Partial<OfficePreviewHostMessage>
  return (
    message.channel === OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL &&
    message.version === OFFICE_PREVIEW_FRAME_MESSAGE_VERSION &&
    ((message.type === 'start' &&
      'start' in message &&
      isOfficePreviewRuntimeStart(message.start)) ||
      (message.type === 'find' && 'sessionId' in message && isNonEmptyString(message.sessionId)) ||
      (message.type === 'goto-slide' &&
        'sessionId' in message &&
        isNonEmptyString(message.sessionId) &&
        'slideIndex' in message &&
        Number.isInteger(message.slideIndex) &&
        (message.slideIndex as number) >= 0))
  )
}

const isOfficePreviewSlideView = (value: unknown): value is OfficePreviewSlideView => {
  if (typeof value !== 'object' || value === null) return false
  const view = value as Record<string, unknown>
  return (
    isNonEmptyString(view.sessionId) &&
    Number.isInteger(view.slideIndex) &&
    (view.slideIndex as number) >= 0 &&
    ['x', 'y', 'width', 'height'].every(
      (key) => typeof view[key] === 'number' && Number.isFinite(view[key])
    )
  )
}

export const isOfficePreviewRuntimeMessage = (
  value: unknown
): value is OfficePreviewRuntimeMessage => {
  if (typeof value !== 'object' || value === null) return false

  const message = value as Partial<OfficePreviewRuntimeMessage>
  if (
    message.channel !== OFFICE_PREVIEW_FRAME_MESSAGE_CHANNEL ||
    message.version !== OFFICE_PREVIEW_FRAME_MESSAGE_VERSION
  ) {
    return false
  }
  if (message.type === 'state' && 'state' in message) {
    return isOfficePreviewRuntimeState(message.state)
  }
  if (message.type === 'slide-view' && 'slideView' in message) {
    return isOfficePreviewSlideView(message.slideView)
  }
  if (message.type === 'context-menu' && 'contextMenu' in message) {
    const contextMenu = message.contextMenu as
      { sessionId?: unknown; x?: unknown; y?: unknown } | undefined
    return (
      contextMenu !== undefined &&
      isNonEmptyString(contextMenu.sessionId) &&
      typeof contextMenu.x === 'number' &&
      Number.isFinite(contextMenu.x) &&
      typeof contextMenu.y === 'number' &&
      Number.isFinite(contextMenu.y)
    )
  }
  return false
}
