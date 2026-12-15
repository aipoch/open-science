import { extractJobIdFromActivity } from '@/components/job-binding-utils'
import { i18next } from '@/i18n'
import type { ToolActivity } from '@/stores/session-store-contract'
import type { TFunction } from 'i18next'
import type { JobSummary } from '../../../../shared/compute'
import type { NotebookRunRecord } from '../../../../shared/notebook'
import type { SessionPermissionRuntimeContext } from '../../../../shared/session-persistence'
import type {
  WindowFindQuery,
  WindowFindQueryReady,
  WindowFindRefreshPhase
} from '../../../../shared/window-controls'
import { isNotebookManagePackagesToolName } from './notebook-tool-names'
import {
  getCorrelatedNotebookRun,
  getToolExecutionPhase,
  isNotebookExecutionActivity,
  type ToolExecutionPhase
} from './tool-execution-phase'
import { formatActivityTitle } from './workspace-conversation-items'
import type { WorkspaceConversationTimelineItem } from './workspace-conversation-timeline'
import { readPackageWebEvidence } from './workspace-package-web-evidence'
import { getLoadedSkillName, isSkillLoadActivity } from './workspace-skill-load'
import {
  buildToolActivityDetails,
  getManagePackagesFallbackText,
  getNotebookRunIdFromActivity,
  getSkillLoadDocument,
  isSkillActivity,
  parseManagePackagesResult,
  translateToolDetailCopy,
  type ToolActivityDetails
} from './workspace-tool-activity-details'
import {
  formatActivityGroupPresentationTitle,
  formatStepCount,
  getRenderableActivityEntries,
  isSearchActivity
} from './workspace-tool-activity-groups'
import {
  getWebFetchRequestUrl,
  isBuiltinWebFetchActivity,
  readWebFetchResult
} from './workspace-web-fetch-details'
import {
  formatWebSearchDetails,
  isBuiltinWebSearchActivity,
  readWebSearchResult
} from './workspace-web-search-details'

const MAX_VALUE_DEPTH = 6
const DATA_IMAGE_SKIP_LENGTH = 256

const isManagePackagesActivity = (activity: ToolActivity): boolean =>
  isNotebookManagePackagesToolName(activity.providerToolName) ||
  isNotebookManagePackagesToolName(activity.title)

const valueContainsQuery = (value: unknown, needle: string, depth = 0): boolean => {
  if (value == null || depth >= MAX_VALUE_DEPTH) return false
  if (typeof value === 'string') {
    if (value.length > DATA_IMAGE_SKIP_LENGTH && value.startsWith('data:image/')) return false
    return value.toLocaleLowerCase().includes(needle)
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value).toLocaleLowerCase().includes(needle)
  }
  if (Array.isArray(value)) {
    return value.some((entry) => valueContainsQuery(entry, needle, depth + 1))
  }
  if (typeof value === 'object') {
    return Object.values(value).some((entry) => valueContainsQuery(entry, needle, depth + 1))
  }
  return false
}

const getActivityPhaseMetaLabel = (phase: ToolExecutionPhase, t: TFunction): string | undefined => {
  switch (phase) {
    case 'prepared':
      return t('code shown')
    case 'awaiting-approval':
      return t('waiting for your approval')
    case 'declined':
      return t('declined by you')
    case 'closed':
      return t('request ended')
    case 'cancelled':
      return t('Cancelled')
    case 'failed':
      return t('Failed')
    default:
      return undefined
  }
}

const projectToolActivityDetails = (details: ToolActivityDetails, t: TFunction): unknown[] => [
  translateToolDetailCopy(details.displayName, t),
  details.subtitle,
  details.metaLabel,
  details.image,
  details.codeReview,
  details.sections.map((section) => {
    switch (section.kind) {
      case 'code':
        return [translateToolDetailCopy(section.label, t), section.text]
      case 'diff':
        return [
          translateToolDetailCopy(section.label, t),
          section.path,
          section.oldText,
          section.newText
        ]
      case 'literature':
      case 'summary':
        return section.summary
      case 'authorized-directories':
        return section.snapshot
    }
  })
]

const projectBoundJob = (job: JobSummary): unknown[] => [
  job.display_name,
  job.intent.length > 60 ? `${job.intent.slice(0, 57)}…` : job.intent
]

const renderableActivityMatchesQuery = (
  activity: ToolActivity,
  groupActivities: ToolActivity[],
  activityIndex: number,
  needle: string,
  notebookRunsById: ReadonlyMap<string, NotebookRunRecord> | undefined,
  jobsByActivityId: ReadonlyMap<string, JobSummary> | undefined,
  permission: SessionPermissionRuntimeContext | undefined,
  t: TFunction
): boolean => {
  const phase = getToolExecutionPhase(activity, permission, notebookRunsById)
  const phaseMetaLabel = getActivityPhaseMetaLabel(phase, t)
  const correlatedNotebookRun = getCorrelatedNotebookRun(activity, notebookRunsById)
  const receiptRunId = isNotebookExecutionActivity(activity)
    ? getNotebookRunIdFromActivity(activity)
    : undefined
  const run =
    correlatedNotebookRun ?? (receiptRunId ? notebookRunsById?.get(receiptRunId) : undefined)

  const packageEvidence = readPackageWebEvidence(activity)
  const ownedWebFetch = isBuiltinWebFetchActivity(activity)
  const fetchResult = ownedWebFetch ? readWebFetchResult(activity) : undefined
  const terminal = phase === 'completed' || phase === 'failed'
  const isWebFetch = ownedWebFetch && (fetchResult !== undefined || !terminal)
  const ownedWebSearch = isBuiltinWebSearchActivity(activity)
  const isSearch =
    !isWebFetch &&
    (ownedWebSearch
      ? readWebSearchResult(activity) !== undefined || !terminal
      : isSearchActivity(activity, groupActivities, activityIndex))
  const searchDetails = isSearch ? formatWebSearchDetails(activity) : undefined
  const skillLoadDocument = !isSearch && !isWebFetch ? getSkillLoadDocument(activity) : undefined
  const skillLoadWithoutDocument = !skillLoadDocument && isSkillLoadActivity(activity)
  const showManagePackagesProgress =
    isManagePackagesActivity(activity) &&
    (phase === 'executing' || phase === 'completed' || phase === 'failed')
  const toolDetails =
    packageEvidence || isWebFetch || isSearch || skillLoadDocument || skillLoadWithoutDocument
      ? undefined
      : buildToolActivityDetails(activity, t, run)

  let matched = false
  if (packageEvidence) {
    matched = valueContainsQuery(
      [
        packageEvidence.operation === 'fetch' ? t('Web Fetch') : t('Web Search'),
        t('Read-only'),
        packageEvidence.query,
        packageEvidence.requestUrl,
        packageEvidence.synthesis?.text,
        packageEvidence.sources,
        packageEvidence.document,
        phaseMetaLabel
      ],
      needle
    )
  } else if (isWebFetch) {
    matched = valueContainsQuery(
      [t('Web Fetch'), getWebFetchRequestUrl(activity), fetchResult?.document, phaseMetaLabel],
      needle
    )
  } else if (showManagePackagesProgress) {
    matched = valueContainsQuery(
      [
        formatActivityTitle(activity, phase, t),
        phaseMetaLabel,
        parseManagePackagesResult(activity),
        getManagePackagesFallbackText(activity),
        toolDetails ? projectToolActivityDetails(toolDetails, t) : undefined
      ],
      needle
    )
  } else if (searchDetails) {
    matched = valueContainsQuery([t('Web Search'), searchDetails, phaseMetaLabel], needle)
  } else if (skillLoadDocument) {
    matched = valueContainsQuery(
      [t('Skill'), getLoadedSkillName(activity), skillLoadDocument, phaseMetaLabel],
      needle
    )
  } else if (skillLoadWithoutDocument) {
    matched = valueContainsQuery(
      [
        t('Skill'),
        getLoadedSkillName(activity),
        formatActivityTitle(activity, phase, t),
        phaseMetaLabel
      ],
      needle
    )
  } else if (toolDetails) {
    matched = valueContainsQuery(
      [
        projectToolActivityDetails(toolDetails, t),
        phaseMetaLabel,
        phase !== 'completed' && phase !== 'executing'
          ? formatActivityTitle(activity, phase, t)
          : undefined
      ],
      needle
    )
  } else if (isSkillActivity(activity)) {
    matched = valueContainsQuery(
      [
        t('Skill'),
        getLoadedSkillName(activity),
        formatActivityTitle(activity, phase, t),
        phaseMetaLabel
      ],
      needle
    )
  } else {
    matched = valueContainsQuery([formatActivityTitle(activity, phase, t)], needle)
  }

  if (matched) return true

  const jobId = extractJobIdFromActivity(activity)
  const boundJob = jobId ? jobsByActivityId?.get(jobId) : undefined
  return Boolean(boundJob && valueContainsQuery(projectBoundJob(boundJob), needle))
}

const activityGroupHeaderMatchesQuery = (
  groupActivities: ToolActivity[],
  visibleActivities: ToolActivity[],
  declaredTitle: string | undefined,
  needle: string,
  notebookRunsById: ReadonlyMap<string, NotebookRunRecord> | undefined,
  permission: SessionPermissionRuntimeContext | undefined,
  t: TFunction
): boolean => {
  const remainingCount = visibleActivities.filter((activity) => {
    const phase = getToolExecutionPhase(activity, permission, notebookRunsById)
    return phase === 'executing' || phase === 'awaiting-approval'
  }).length
  return valueContainsQuery(
    [
      formatActivityGroupPresentationTitle(
        groupActivities,
        declaredTitle,
        permission,
        notebookRunsById,
        t
      ),
      formatStepCount(visibleActivities, permission, notebookRunsById, t, remainingCount)
    ],
    needle
  )
}

const timelineItemMatchesQuery = (
  item: WorkspaceConversationTimelineItem,
  needle: string,
  notebookRunsById: ReadonlyMap<string, NotebookRunRecord> | undefined,
  jobsByActivityId: ReadonlyMap<string, JobSummary> | undefined,
  permission: SessionPermissionRuntimeContext | undefined,
  t: TFunction
): boolean => {
  switch (item.type) {
    case 'message':
      return valueContainsQuery(
        [
          item.message.content,
          item.message.uploads,
          item.message.annotations,
          item.message.parts,
          item.message.agentTarget,
          item.message.delegatedTask
        ],
        needle
      )
    case 'activity':
      return Boolean(
        item.activity.elicitation && valueContainsQuery(item.activity.elicitation, needle)
      )
    case 'plan-activity':
      return valueContainsQuery(
        [
          item.activity.title,
          item.activity.rawInput,
          item.activity.rawOutput,
          item.activity.toolContent
        ],
        needle
      )
    case 'compaction-activity':
      return valueContainsQuery(
        [
          item.activity.title,
          t('Context compacted'),
          t('Context compaction failed'),
          t('Context compaction cancelled')
        ],
        needle
      )
    case 'activity-group': {
      const renderableEntries = getRenderableActivityEntries(item.activities)
      if (renderableEntries.length === 0) return false
      const visibleActivities = renderableEntries.map(({ activity }) => activity)
      return (
        activityGroupHeaderMatchesQuery(
          item.activities,
          visibleActivities,
          item.title,
          needle,
          notebookRunsById,
          permission,
          t
        ) ||
        renderableEntries.some(({ activity, activityIndex }) =>
          renderableActivityMatchesQuery(
            activity,
            item.activities,
            activityIndex,
            needle,
            notebookRunsById,
            jobsByActivityId,
            permission,
            t
          )
        )
      )
    }
    case 'subagent-message':
      return valueContainsQuery(item.message, needle)
    case 'handoff':
      return valueContainsQuery([item.phase, item.target, item.continuation, item.failure], needle)
    case 'session-config-change':
      return valueContainsQuery(item.agentTarget, needle)
    case 'turn-completion':
      return valueContainsQuery(item.message.content, needle)
    case 'turn-outcome':
      return valueContainsQuery(item.outcome, needle)
    case 'permission-denial':
      return false
  }
}

export type WindowFindMatchSet = {
  matchedTurnPromptIds: ReadonlySet<string>
  matchedActivityGroupIds: ReadonlySet<string>
  matchedActivityIds: ReadonlySet<string>
}

const EMPTY_MATCH_SET: WindowFindMatchSet = {
  matchedTurnPromptIds: new Set(),
  matchedActivityGroupIds: new Set(),
  matchedActivityIds: new Set()
}

/**
 * Resolves which collapsed turn processes, activity groups, and activity detail rows contain
 * text matching `query` so whole-window find expands only matching collapsible containers.
 */
export const resolveWindowFindMatches = ({
  query,
  fullConversationItems,
  turnProcesses,
  notebookRunsById,
  jobsByActivityId,
  permission,
  t = i18next.t.bind(i18next)
}: {
  query: string
  fullConversationItems: readonly WorkspaceConversationTimelineItem[]
  turnProcesses: ReadonlyMap<string, { promptMessageId: string }>
  notebookRunsById?: ReadonlyMap<string, NotebookRunRecord>
  jobsByActivityId?: ReadonlyMap<string, JobSummary>
  permission?: SessionPermissionRuntimeContext
  t?: TFunction
}): WindowFindMatchSet => {
  if (query.length === 0) return EMPTY_MATCH_SET
  const needle = query.toLocaleLowerCase()
  const matchedTurnPromptIds = new Set<string>()
  const matchedActivityGroupIds = new Set<string>()
  const matchedActivityIds = new Set<string>()

  for (const item of fullConversationItems) {
    if (item.type === 'activity-group') {
      const renderableEntries = getRenderableActivityEntries(item.activities)
      if (renderableEntries.length === 0) continue

      let groupRowMatched = false
      for (const { activity, activityIndex } of renderableEntries) {
        if (
          renderableActivityMatchesQuery(
            activity,
            item.activities,
            activityIndex,
            needle,
            notebookRunsById,
            jobsByActivityId,
            permission,
            t
          )
        ) {
          groupRowMatched = true
          matchedActivityIds.add(activity.id)
          matchedActivityGroupIds.add(item.id)
        }
      }

      const process = turnProcesses.get(item.id)
      if (process) {
        if (
          groupRowMatched ||
          activityGroupHeaderMatchesQuery(
            item.activities,
            renderableEntries.map(({ activity }) => activity),
            item.title,
            needle,
            notebookRunsById,
            permission,
            t
          )
        ) {
          matchedTurnPromptIds.add(process.promptMessageId)
        }
      }
      continue
    }

    const process = turnProcesses.get(item.id)
    if (
      process &&
      timelineItemMatchesQuery(item, needle, notebookRunsById, jobsByActivityId, permission, t)
    ) {
      matchedTurnPromptIds.add(process.promptMessageId)
    }
  }

  return { matchedTurnPromptIds, matchedActivityGroupIds, matchedActivityIds }
}

export type WindowFindParticipantHandlers = {
  onShow: () => void
  onHide: () => void
  onQuery: (query: WindowFindQuery) => void
  onRefreshDone: (phase: WindowFindRefreshPhase) => void
}

export type WindowFindParticipantHandle = {
  reportContentReady: (scopeId: string | undefined) => void
  reportQueryReady: (payload: WindowFindQueryReady) => void
  unregister: () => void
}

type ParticipantRecord = {
  getHandlers: () => WindowFindParticipantHandlers
  contentReady: boolean
  contentReadyScopeId: string | undefined
  readyQueryId: number
  reexpanded: boolean
}

const windowFindParticipants = new Map<symbol, ParticipantRecord>()
let windowFindCoordinatorOpen = false
let windowFindContentAnnounced = false
let windowFindActiveQuery: WindowFindQuery | undefined
let windowFindQueryAnnounced = false
let windowFindQueryNeedsRescan = false
let stopWindowFindListeners: Array<(() => void) | undefined> = []
let stopWindowFindReady: (() => void) | undefined

const flushWindowFindContentReady = (): void => {
  if (
    !windowFindCoordinatorOpen ||
    windowFindContentAnnounced ||
    windowFindParticipants.size === 0
  ) {
    return
  }
  for (const participant of windowFindParticipants.values()) {
    if (!participant.contentReady) return
  }
  windowFindContentAnnounced = true
  window.api?.window?.announceWindowFindContentReady?.()
}

const flushWindowFindQueryReady = (): void => {
  const activeQueryId = windowFindActiveQuery?.queryId ?? 0
  if (activeQueryId <= 0 || windowFindQueryAnnounced || windowFindParticipants.size === 0) {
    return
  }
  let anyReexpanded = windowFindQueryNeedsRescan
  for (const participant of windowFindParticipants.values()) {
    if (participant.readyQueryId !== activeQueryId) return
    if (participant.reexpanded) anyReexpanded = true
  }
  windowFindQueryAnnounced = true
  windowFindQueryNeedsRescan = false
  window.api?.window?.announceWindowFindQueryReady?.({
    queryId: activeQueryId,
    reexpanded: anyReexpanded
  })
}

const resetWindowFindCoordinator = (): void => {
  for (const stop of stopWindowFindListeners) stop?.()
  stopWindowFindListeners = []
  stopWindowFindReady?.()
  stopWindowFindReady = undefined
  windowFindCoordinatorOpen = false
  windowFindContentAnnounced = false
  windowFindActiveQuery = undefined
  windowFindQueryAnnounced = false
  windowFindQueryNeedsRescan = false
}

const ensureWindowFindCoordinatorStarted = (): void => {
  if (stopWindowFindListeners.length > 0 || stopWindowFindReady) return
  const windowApi = window.api?.window
  if (!windowApi) return

  const stopShow = windowApi.onShowWindowFind?.(() => {
    windowFindCoordinatorOpen = true
    windowFindContentAnnounced = false
    for (const participant of windowFindParticipants.values()) {
      participant.contentReady = false
    }
    for (const participant of [...windowFindParticipants.values()]) {
      participant.getHandlers().onShow()
    }
  })

  const stopHide = windowApi.onHideWindowFind?.(() => {
    windowFindCoordinatorOpen = false
    windowFindContentAnnounced = false
    windowFindActiveQuery = undefined
    windowFindQueryAnnounced = false
    windowFindQueryNeedsRescan = false
    for (const participant of windowFindParticipants.values()) {
      participant.contentReady = false
      participant.contentReadyScopeId = undefined
      participant.readyQueryId = 0
      participant.reexpanded = false
    }
    for (const participant of [...windowFindParticipants.values()]) {
      participant.getHandlers().onHide()
    }
  })

  const stopQuery = windowApi.onWindowFindQuery?.((query) => {
    if (query.queryId > 0) {
      windowFindActiveQuery = query
      windowFindQueryAnnounced = false
      windowFindQueryNeedsRescan = false
      for (const participant of windowFindParticipants.values()) {
        participant.readyQueryId = 0
        participant.reexpanded = false
      }
    } else {
      windowFindActiveQuery = undefined
      windowFindQueryAnnounced = false
      windowFindQueryNeedsRescan = false
    }
    for (const participant of [...windowFindParticipants.values()]) {
      participant.getHandlers().onQuery(query)
    }
  })

  const stopRefreshDone = windowApi.onWindowFindRefreshDone?.((phase) => {
    for (const participant of [...windowFindParticipants.values()]) {
      participant.getHandlers().onRefreshDone(phase)
    }
  })

  stopWindowFindListeners = [stopShow, stopHide, stopQuery, stopRefreshDone]
  stopWindowFindReady = windowApi.announceWindowFindReady?.()
}

/**
 * Coordinates whole-window find readiness and IPC handshakes across mounted transcript
 * scrollers so auxiliary preview tabs neither cancel primary readiness nor acknowledge early.
 */
export const registerWindowFindParticipant = (
  getHandlers: () => WindowFindParticipantHandlers,
  onAttach?: (handle: WindowFindParticipantHandle) => void
): WindowFindParticipantHandle => {
  const token = Symbol('window-find-participant')
  const record: ParticipantRecord = {
    getHandlers,
    contentReady: false,
    contentReadyScopeId: undefined,
    readyQueryId: 0,
    reexpanded: false
  }
  const wasEmpty = windowFindParticipants.size === 0
  windowFindParticipants.set(token, record)
  if (wasEmpty) ensureWindowFindCoordinatorStarted()

  const handle: WindowFindParticipantHandle = {
    reportContentReady: (scopeId) => {
      const current = windowFindParticipants.get(token)
      if (!current) return
      if (
        windowFindContentAnnounced &&
        (!current.contentReady ||
          (current.contentReadyScopeId !== undefined && current.contentReadyScopeId !== scopeId))
      ) {
        windowFindContentAnnounced = false
      }
      current.contentReady = true
      current.contentReadyScopeId = scopeId
      flushWindowFindContentReady()
    },
    reportQueryReady: ({ queryId, reexpanded }) => {
      const current = windowFindParticipants.get(token)
      if (!current) return
      const activeQueryId = windowFindActiveQuery?.queryId ?? 0
      if (queryId <= 0 || queryId !== activeQueryId) return
      const isLateJoinerCompletion =
        windowFindQueryAnnounced && current.readyQueryId !== activeQueryId
      if (windowFindQueryAnnounced && !isLateJoinerCompletion) return
      if (isLateJoinerCompletion) {
        windowFindQueryAnnounced = false
        windowFindQueryNeedsRescan = true
      }
      current.readyQueryId = queryId
      current.reexpanded = Boolean(reexpanded) || isLateJoinerCompletion
      flushWindowFindQueryReady()
    },
    unregister: () => {
      if (!windowFindParticipants.delete(token)) return
      if (windowFindParticipants.size === 0) {
        resetWindowFindCoordinator()
        return
      }
      flushWindowFindContentReady()
      flushWindowFindQueryReady()
    }
  }

  onAttach?.(handle)

  if (windowFindCoordinatorOpen) {
    const activeQuery = windowFindActiveQuery
    record.getHandlers().onShow()
    if (
      activeQuery &&
      windowFindCoordinatorOpen &&
      windowFindActiveQuery === activeQuery &&
      windowFindParticipants.has(token)
    ) {
      record.getHandlers().onQuery(activeQuery)
    }
  }

  return handle
}
