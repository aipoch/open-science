import { Alert } from '@/components/ui/alert'
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  CircleMinus,
  Loader2,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useWorkspaceSubagentRuntimeSession } from '@/lib/acp/useWorkspaceAgentRuntime'
import { cn } from '@/lib/utils'
import {
  createProjectLibraryPreviewItem,
  createSessionSubagentsPreviewItem,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import type { PreviewToolItem } from '@/stores/preview-workbench-contract'
import type { ChatSession } from '@/stores/session-store-contract'
import { useSessionStore } from '@/stores/session-store'
import type { DelegatedWorkUnavailableReason } from '../../../../shared/acp'
import type { AcpPermissionRequest } from '../../../../shared/acp-permission-contract'

import {
  projectSessionSubagents,
  selectSubagentFrame,
  type SessionSubagentChild,
  type SubagentRawStatus
} from './subagent-release-projection'
import { WorkspaceMessageEditStateProvider } from './workspace-message-edit-state'
import type { LibraryMentionScopeRequest } from './WorkspaceMessageItem'
import { WorkspaceMessageScroller } from './WorkspaceMessageScroller'

const returnFocusBySession = new Map<string, HTMLElement>()

// The raw status is rendered with CSS `capitalize`, which is a no-op outside Latin scripts, so each
// value maps to its own catalog key. `satisfies` keeps the map exhaustive: a new SubagentRawStatus
// added upstream fails to compile here instead of rendering a raw enum value.
const SUBAGENT_STATUS_LABELS = {
  running: 'running',
  awaiting_user: 'awaiting user',
  completed: 'completed',
  cancelled: 'cancelled',
  error: 'error'
} as const satisfies Record<SubagentRawStatus, string>

const statusClassName: Record<SubagentRawStatus, string> = {
  running: 'bg-session-running/10 text-session-running',
  awaiting_user:
    'bg-status-warning-surface text-status-warning-foreground dark:bg-status-warning-dark-surface dark:text-status-warning-dark-foreground',
  completed: 'text-text-100',
  cancelled: 'text-text-300',
  error:
    'bg-status-failure-surface text-status-failure-foreground dark:bg-status-failure-dark-surface dark:text-status-failure-dark-foreground'
}

const statusIcon = {
  running: Loader2,
  awaiting_user: CircleHelp,
  completed: CheckCircle2,
  cancelled: CircleMinus,
  error: AlertCircle
}

const SubagentStatus = ({
  status,
  awaitingPermission = false
}: {
  status: SubagentRawStatus
  awaitingPermission?: boolean
}): React.JSX.Element => {
  const { t } = useTranslation()
  const Icon = awaitingPermission ? CircleHelp : statusIcon[status]

  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-medium leading-4',
        statusClassName[awaitingPermission ? 'awaiting_user' : status]
      )}
    >
      <Icon
        className={cn(
          'size-3.5 shrink-0',
          !awaitingPermission && status === 'running' && 'animate-spin motion-reduce:animate-none',
          !awaitingPermission &&
            status === 'completed' &&
            'text-status-success-foreground dark:text-status-success-dark-foreground'
        )}
        aria-hidden="true"
      />
      <span className="capitalize" data-subagent-status={status}>
        {awaitingPermission ? t('Waiting for permission') : t(SUBAGENT_STATUS_LABELS[status])}
      </span>
    </span>
  )
}

const openSubagentPreview = (
  session: ChatSession,
  child: SessionSubagentChild,
  trigger?: HTMLElement
): void => {
  if (trigger) returnFocusBySession.set(session.id, trigger)
  usePreviewWorkbenchStore
    .getState()
    .upsertAndActivateItem(
      createSessionSubagentsPreviewItem(session.id, session.projectId, child.frameId)
    )
}

type SubagentSurfaceProps = {
  session: ChatSession | undefined
  permissions: readonly AcpPermissionRequest[]
}

const SubagentsBar = ({ session, permissions }: SubagentSurfaceProps): React.JSX.Element | null => {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const summaryTriggerRef = useRef<HTMLButtonElement>(null)
  const summary = useMemo(
    () => projectSessionSubagents(session, permissions),
    [permissions, session]
  )
  useEffect(() => {
    if (!expanded) return
    // Listen on `click` (not `mousedown`) so the trigger button's own onClick toggle still pairs:
    // the button lives inside `containerRef`, so its click never reaches this outside handler and
    // re-toggles the list. Escape closes the list to match the keyboard affordance of aria-haspopup.
    const onOutsideClick = (event: MouseEvent): void => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setExpanded(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setExpanded(false)
      if (containerRef.current?.contains(document.activeElement)) {
        event.stopPropagation()
        summaryTriggerRef.current?.focus()
      }
    }
    document.addEventListener('click', onOutsideClick)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('click', onOutsideClick)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [expanded])

  if (!session || summary.children.length === 0) {
    return null
  }

  const single = summary.children.length === 1 ? summary.children[0] : undefined
  const showAgentLabels = summary.children.some(
    (child) => child.agentLabel !== summary.children[0].agentLabel
  )
  const label =
    single?.title ??
    t('{{count}} subagents', {
      defaultValue_one: '{{count}} subagent',
      count: summary.children.length
    })
  // Built by composing whole clauses rather than concatenating fragments: a locale that puts the
  // count first or drops the comma can express that inside its own catalog entry.
  const accessibleLabel = single
    ? single.status === 'running'
      ? t('{{name}}, running', { name: single.title })
      : single.title
    : summary.runningCount
      ? t('{{count}} subagents, {{running}} running', {
          defaultValue_one: '{{count}} subagent, {{running}} running',
          count: summary.children.length,
          running: summary.runningCount
        })
      : t('{{count}} subagents', {
          defaultValue_one: '{{count}} subagent',
          count: summary.children.length
        })

  const selectChild = (child: SessionSubagentChild): void => {
    setExpanded(false)
    openSubagentPreview(session, child, summaryTriggerRef.current ?? undefined)
  }

  return (
    // The composer strip owns positioning so the list stays inside the conversation pane,
    // including when a Plan chip precedes this trigger or the preview pane is resized.
    <div ref={containerRef} className="min-w-0" data-testid="subagents-bar">
      <button
        ref={summaryTriggerRef}
        type="button"
        aria-label={accessibleLabel}
        aria-expanded={single ? undefined : expanded}
        aria-controls={single ? undefined : `subagents-bar-list-${session.id}`}
        aria-live="polite"
        title={single?.title}
        className="flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md px-2 text-[11px] text-text-300 hover:bg-bg-300 hover:text-text-100 focus-visible:keyboard-focus"
        onClick={(event) => {
          if (single) {
            openSubagentPreview(session, single, event.currentTarget)
            return
          }
          setExpanded((value) => !value)
        }}
      >
        <Bot className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate font-medium text-text-100">{label}</span>
        {single?.status === 'running' ? (
          <Loader2
            className="size-3 shrink-0 animate-spin text-primary motion-reduce:animate-none"
            aria-label={t('Running')}
          />
        ) : !single && summary.runningCount > 0 ? (
          <span className="shrink-0 font-medium text-primary">
            ·{' '}
            {t('{{count}} running', {
              defaultValue_one: '{{count}} running',
              count: summary.runningCount
            })}
          </span>
        ) : null}
        {single ? null : (
          <ChevronDown
            className={cn('size-3 shrink-0 transition-transform', expanded && 'rotate-180')}
            aria-hidden="true"
          />
        )}
      </button>

      {expanded ? (
        <div
          id={`subagents-bar-list-${session.id}`}
          aria-label={t('Subagents')}
          className="absolute bottom-full left-2 right-2 z-40 mb-1 max-h-72 max-w-lg overflow-y-auto rounded-xl border border-border-200 bg-bg-000 p-1 shadow-card"
        >
          {summary.children.map((child) => (
            <button
              key={child.frameId}
              type="button"
              aria-describedby={
                child.originUnavailable
                  ? `subagent-origin-warning-${session.id}-${child.frameId}`
                  : undefined
              }
              aria-label={
                child.awaitingPermission
                  ? t('{{name}}, {{status}}, waiting for permission', {
                      name: child.title,
                      status: t(SUBAGENT_STATUS_LABELS[child.status])
                    })
                  : t('{{name}}, {{status}}', {
                      name: child.title,
                      status: t(SUBAGENT_STATUS_LABELS[child.status])
                    })
              }
              className="grid min-h-11 w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 rounded-lg px-2.5 py-2 text-left hover:bg-bg-100 active:bg-bg-200 focus-visible:keyboard-focus focus-visible:-outline-offset-2"
              onClick={() => selectChild(child)}
            >
              <span className="min-w-0">
                <span
                  className="block truncate text-[12px] font-semibold leading-4 text-text-000"
                  title={child.title}
                >
                  {child.title}
                </span>
                {showAgentLabels || child.originUnavailable ? (
                  <span className="mt-0.5 block truncate text-[10px] leading-4 text-text-300">
                    {showAgentLabels ? child.agentLabel : null}
                    {child.originUnavailable ? (
                      <>
                        {showAgentLabels ? ' · ' : null}
                        <span
                          id={`subagent-origin-warning-${session.id}-${child.frameId}`}
                          className="text-status-warning-foreground dark:text-status-warning-dark-foreground"
                        >
                          {t('Imported history may be incomplete')}
                        </span>
                      </>
                    ) : null}
                  </span>
                ) : null}
              </span>
              <span className="flex items-center gap-1.5">
                <SubagentStatus
                  status={child.status}
                  awaitingPermission={child.awaitingPermission}
                />
                <ChevronRight className="size-3.5 shrink-0 text-text-300" aria-hidden="true" />
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

// The notice surfaces why a Session with no Subagents yet cannot admit them. The policy case
// points at the composer agent controls menu — the one place the Delegation switch lives; the
// configuration case keeps its Settings recovery, and its reason copy is already user-facing.
const SubagentAvailabilityNotice = ({
  unavailable,
  onTurnOnDelegation,
  onOpenSettings
}: {
  unavailable?: DelegatedWorkUnavailableReason
  onTurnOnDelegation: () => void
  onOpenSettings: () => void
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  if (!unavailable) return null
  const policyDisabled = unavailable.kind === 'delegation-disabled'

  return (
    <div
      role="status"
      className="mb-2 flex items-start gap-2 rounded-lg border border-border-200 bg-bg-200 px-3 py-2 text-[11px] leading-4 text-text-300"
    >
      <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <strong className="block text-text-100">
          {policyDisabled
            ? t('Delegation is off for this conversation')
            : t('Subagents unavailable for this configuration')}
        </strong>
        {policyDisabled
          ? t(
              'The agent cannot create new Subagents. Enable Delegation from the composer agent controls menu.'
            )
          : unavailable.reason}
      </span>
      <button
        type="button"
        className="shrink-0 rounded-md border border-border-200 bg-bg-000 px-2 py-1 text-text-100 hover:bg-bg-300 focus-visible:keyboard-focus"
        onClick={policyDisabled ? onTurnOnDelegation : onOpenSettings}
      >
        {policyDisabled ? t('Turn on Delegation') : t('Open Settings')}
      </button>
    </div>
  )
}

type SubagentFrameDetail = NonNullable<ReturnType<typeof selectSubagentFrame>>

const SubagentTranscript = ({
  session,
  detail,
  isActive
}: {
  session: ChatSession
  detail: SubagentFrameDetail
  isActive: boolean
}): React.JSX.Element => {
  const projectedSession = useWorkspaceSubagentRuntimeSession(session, detail)
  const containerRef = useRef<HTMLDivElement>(null)
  const scrollPositionRef = useRef<number | undefined>(undefined)
  const restoringScrollRef = useRef(false)
  const followIntentRef = useRef(true)
  const hiddenFollowIntentRef = useRef(true)
  const [autoScroll, setAutoScroll] = useState(true)
  const rememberFollowIntent = useCallback((following: boolean): void => {
    if (restoringScrollRef.current) return
    followIntentRef.current = following
    setAutoScroll(following)
  }, [])
  const rememberScroll = (event: React.UIEvent<HTMLDivElement>): void => {
    if (
      !isActive ||
      restoringScrollRef.current ||
      (event.target as HTMLElement).dataset.slot !== 'message-scroller-viewport'
    )
      return
    scrollPositionRef.current = (event.target as HTMLElement).scrollTop
  }
  useEffect(() => {
    if (!isActive) {
      hiddenFollowIntentRef.current = followIntentRef.current
      restoringScrollRef.current = true
      return
    }
    if (scrollPositionRef.current === undefined) {
      restoringScrollRef.current = false
      return
    }
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      const viewport = containerRef.current?.querySelector<HTMLElement>(
        '[data-slot="message-scroller-viewport"]'
      )
      const position = scrollPositionRef.current
      if (viewport && position !== undefined)
        viewport.scrollTop = hiddenFollowIntentRef.current ? viewport.scrollHeight : position
      restoringScrollRef.current = false
    })
    return () => {
      cancelled = true
    }
  }, [isActive])
  const onOpenLibraryMention = useCallback(
    (scope: LibraryMentionScopeRequest): void => {
      const preview = usePreviewWorkbenchStore.getState()
      if (!session.projectId || preview.activeProjectId !== session.projectId) return
      preview.upsertAndActivateItem(createProjectLibraryPreviewItem(scope))
    },
    [session.projectId]
  )
  return (
    <div
      ref={containerRef}
      className="min-h-0 flex-1"
      data-slot="subagent-transcript"
      onScrollCapture={rememberScroll}
    >
      <WorkspaceMessageScroller
        activeSession={projectedSession}
        autoScroll={autoScroll}
        onScrollFollowingChange={rememberFollowIntent}
        scrollIntentActive={isActive}
        onOpenLibraryMention={onOpenLibraryMention}
        onSendEditedMessage={() => ({ ok: false })}
      />
    </div>
  )
}

const SubagentPreview = ({
  item,
  isActive = true,
  returnFocus
}: {
  item: PreviewToolItem
  isActive?: boolean
  returnFocus?: HTMLElement
}): React.JSX.Element => {
  const { t } = useTranslation()
  const session = useSessionStore((state) =>
    state.sessions.find((candidate) => candidate.id === item.sessionId)
  )
  // A previously opened tab can outlive the root Session's loaded content. Keep the last
  // committed transcript visible while the selected Session is read back from persistence.
  const [lastLoadedSession, setLastLoadedSession] = useState<ChatSession | undefined>(() =>
    session?.contentLoaded === false ? undefined : session
  )
  if (session && session.contentLoaded !== false && lastLoadedSession !== session) {
    setLastLoadedSession(session)
  }
  const displayedSession =
    session && session.contentLoaded !== false
      ? session
      : lastLoadedSession?.id === item.sessionId &&
          lastLoadedSession.projectId === (session?.projectId ?? item.projectId)
        ? lastLoadedSession
        : undefined
  const summary = useMemo(() => projectSessionSubagents(displayedSession, []), [displayedSession])
  const effectiveFrameId = item.selectedAgentFrameId ?? summary.children[0]?.frameId ?? ''
  const [isRetrying, setIsRetrying] = useState(false)
  const [readFailed, setReadFailed] = useState(false)
  const readInFlight = useRef(false)
  const attemptedAutomaticRead = useRef(false)
  const [automaticReadFinished, setAutomaticReadFinished] = useState(false)
  const projectId = session?.projectId ?? item.projectId
  const needsHydration = !session || session.contentLoaded === false
  const detail = useMemo(
    () => selectSubagentFrame(displayedSession, effectiveFrameId),
    [displayedSession, effectiveFrameId]
  )

  const selectFrame = (frameId: string): void => {
    usePreviewWorkbenchStore
      .getState()
      .upsertItem(createSessionSubagentsPreviewItem(item.sessionId, item.projectId, frameId))
  }

  const close = (): void => {
    usePreviewWorkbenchStore.getState().collapsePanel()
    const target = returnFocus ?? returnFocusBySession.get(item.sessionId)
    returnFocusBySession.delete(item.sessionId)
    target?.focus()
  }

  const retryRead = useCallback(async (): Promise<void> => {
    if (readInFlight.current) return
    readInFlight.current = true
    setIsRetrying(true)
    setReadFailed(false)
    try {
      if (!item.sessionId) return
      // Restored legacy tabs may not carry a Project until their Session is hydrated.
      const durable = projectId
        ? await window.api.sessions.loadOne({ projectId, sessionId: item.sessionId })
        : (await window.api.sessions.loadAll()).sessions.find(
            (candidate) => candidate.id === item.sessionId
          )
      if (durable) useSessionStore.getState().upsertPersistedSession(durable)
      else setReadFailed(true)
    } catch {
      setReadFailed(true)
    } finally {
      readInFlight.current = false
      setIsRetrying(false)
      setAutomaticReadFinished(true)
    }
  }, [item.sessionId, projectId])

  useEffect(() => {
    // Hidden restored tabs are mounted too. Never hydrate them during startup, and never
    // use the legacy loadAll fallback automatically: wait for the lightweight Session catalog.
    if (!needsHydration) attemptedAutomaticRead.current = false
    if (!isActive || !needsHydration || !projectId || attemptedAutomaticRead.current) return
    attemptedAutomaticRead.current = true
    void retryRead()
  }, [isActive, needsHydration, projectId, retryRead])

  const isLoading =
    !displayedSession &&
    (isRetrying || (needsHydration && Boolean(projectId) && !automaticReadFinished))
  const hasSavedResult = Boolean(
    detail?.attempt?.terminalMessageId &&
    detail.messages.some((message) => message.id === detail.attempt?.terminalMessageId)
  )

  return (
    <section className="flex size-full min-h-0 flex-col bg-bg-000" aria-label={t('Subagents')}>
      <header className="flex min-w-0 shrink-0 items-center gap-2 border-b border-border-200 bg-bg-10 px-3 py-2">
        <label htmlFor={`subagent-frame-${item.sessionId}`} className="sr-only">
          {t('Subagent Frame')}
        </label>
        <Select value={effectiveFrameId} onValueChange={selectFrame}>
          <SelectTrigger
            id={`subagent-frame-${item.sessionId}`}
            aria-label={t('Subagent Frame')}
            className="h-9 min-w-0 flex-1 text-xs [&>span]:min-w-0 [&>span]:flex-1"
          >
            <SelectValue>
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-left" title={detail?.title}>
                  {detail?.title}
                </span>
                {detail ? <SubagentStatus status={detail.status} /> : null}
              </span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent className="w-[var(--radix-select-trigger-width)] [&_[data-radix-select-viewport]]:min-w-0">
            {summary.children.map((child) => (
              <SelectItem
                key={child.frameId}
                value={child.frameId}
                textValue={child.title}
                aria-labelledby={undefined}
                aria-label={t('{{name}}, {{status}}', {
                  name: child.title,
                  status: t(SUBAGENT_STATUS_LABELS[child.status])
                })}
                className="min-h-10 [&>span:first-child]:min-w-0 [&>span:first-child]:flex-1"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate" title={child.title}>
                    {child.title}
                  </span>
                  <SubagentStatus status={child.status} />
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={t('Close Subagents preview')}
                className="grid size-8 shrink-0 place-items-center rounded-md text-text-300 hover:bg-bg-200 hover:text-text-000 focus-visible:keyboard-focus"
                onClick={close}
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent>{t('Close Subagents preview')}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </header>

      {isLoading ? (
        <div role="status" className="m-auto flex items-center gap-2 text-sm text-text-300">
          <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          {t('Loading…')}
        </div>
      ) : !detail || !displayedSession ? (
        <Alert
          level="warning"
          role="alert"
          className="m-auto max-w-sm"
          description={t('This Subagent conversation could not be read.')}
          actions={{
            primary: {
              label: t('Retry Subagent preview'),
              loading: isRetrying,
              onClick: () => void retryRead()
            }
          }}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col" aria-live="off">
          {readFailed && needsHydration ? (
            <Alert
              level="warning"
              role="alert"
              className="mx-3 mt-3 shrink-0"
              description={t('This Subagent conversation could not be read.')}
              actions={{
                primary: {
                  label: t('Retry Subagent preview'),
                  loading: isRetrying,
                  onClick: () => void retryRead()
                }
              }}
            />
          ) : null}
          <div className="shrink-0 border-b border-border-200 px-4 py-2 text-[11px] leading-5 text-text-200">
            <span className="font-medium text-text-100">{detail.agentLabel}</span>
            {detail.originUnavailable ? (
              <span className="text-status-warning-foreground dark:text-status-warning-dark-foreground">
                {' · '}
                {t('Imported history may be incomplete')}
              </span>
            ) : null}
            {detail.status === 'completed' ? (
              <p className="pt-1">
                {t(
                  hasSavedResult
                    ? 'Result saved below; check the Main Agent conversation for receipt.'
                    : 'Execution completed; check the Main Agent conversation for receipt.'
                )}
              </p>
            ) : null}
            {hasSavedResult && detail.status !== 'completed' ? (
              <p className="pt-1">{t('Saved result available below.')}</p>
            ) : null}
            {detail.attempt?.cancellationReason ? (
              <span> · {detail.attempt.cancellationReason}</span>
            ) : null}
            {detail.attempt?.error?.message ? (
              <span className="block pt-1 text-danger-000">{detail.attempt.error.message}</span>
            ) : null}
          </div>
          <WorkspaceMessageEditStateProvider canEditMessage={false}>
            <SubagentTranscript
              key={`${displayedSession.id}:${detail.frameId}:${detail.attempt?.id ?? 'no-attempt'}:${detail.attempt?.runtimeSegmentIds.at(-1) ?? 'no-runtime'}`}
              session={displayedSession}
              detail={detail}
              isActive={isActive}
            />
          </WorkspaceMessageEditStateProvider>
        </div>
      )}
    </section>
  )
}

export { SubagentAvailabilityNotice, SubagentPreview, SubagentsBar }
