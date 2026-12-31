import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import { providerErrorExcerpt } from '@aipoch/providers/errors'
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  PauseCircle,
  CircleAlert,
  Info,
  TriangleAlert,
  ChevronDown,
  Check,
  LoaderCircle
} from 'lucide-react'
import { Alert, type AlertAction, type StandardAlertProps } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { useSettingsStore } from '@/stores/settings-store'
import {
  formatNoticeDiagnostics,
  isSessionInUse,
  noticePresentation,
  noticeSummaryDiagnosticFields,
  type ComposerNotice,
  type NoticeActionHandlers,
  type NoticeActionId
} from './composer-notice-catalog'

const TruncatedText = ({
  text,
  lines = 1,
  className
}: {
  text: string
  lines?: 1 | 2
  className?: string
}): React.JSX.Element => {
  const ref = useRef<HTMLSpanElement>(null)
  const [truncated, setTruncated] = useState(false)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = (): void =>
      setTruncated(
        element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight
      )
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [text, lines])
  const content = (
    <span
      ref={ref}
      className={cn(
        'block min-w-0',
        lines === 1 ? 'truncate' : 'line-clamp-2 break-words',
        className
      )}
    >
      {text}
    </span>
  )
  return (
    <Tooltip>
      <TooltipTrigger asChild>{content}</TooltipTrigger>
      {truncated ? (
        <TooltipContent className="max-w-sm whitespace-pre-wrap break-words">{text}</TooltipContent>
      ) : null}
    </Tooltip>
  )
}

const ComposerFailureNoticeSlot = ({
  notices,
  handlers,
  onDismiss,
  primaryButton,
  secondaryButton,
  messageSend = false
}: {
  notices: readonly ComposerNotice[]
  handlers: NoticeActionHandlers
  onDismiss?: (notice: ComposerNotice) => void
  primaryButton?: AlertAction
  secondaryButton?: AlertAction
  messageSend?: boolean
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const agentFrameworkId = useSettingsStore((state) =>
    state.isLoaded ? state.agentFrameworkId : undefined
  )
  const presentationFor = (notice: ComposerNotice): ReturnType<typeof noticePresentation> =>
    noticePresentation(notice.failure, notice.operation, agentFrameworkId)
  const [expanded, setExpanded] = useState(false)
  const [selected, setSelected] = useState<{ id: string; leaderId: string }>()
  const [pending, setPending] = useState<ReadonlyMap<string, NoticeActionId>>(new Map())
  const [inFlight] = useState(() => new Map<string, NoticeActionId>())
  const [copiedId, setCopiedId] = useState<string>()
  useEffect(() => {
    if (!copiedId) return
    const timeout = setTimeout(() => setCopiedId(undefined), 2500)
    return () => clearTimeout(timeout)
  }, [copiedId])
  const [actionFailure, setActionFailure] = useState<{ id: string; message: string }>()
  const current =
    (selected?.leaderId === notices[0]?.id
      ? notices.find(({ id }) => id === selected?.id)
      : undefined) ?? notices[0]
  if (!current) return null
  const presentation = presentationFor(current)
  const sessionInUse = isSessionInUse(current.failure)
  const excerpt =
    current.failure.reason === 'input/context-overflow'
      ? providerErrorExcerpt(current.failure.diagnostics.raw)
      : undefined
  const actionDisabled = (action: NoticeActionId, notice: ComposerNotice): boolean =>
    pending.has(notice.id) ||
    Boolean(handlers[action]?.busy || handlers[action]?.disabled?.(notice))
  const summary =
    current.failure.reason === 'session/send-storage-timeout'
      ? {
          title: t(presentation.titleKey),
          description: actionDisabled('send-again', current)
            ? t('Your draft is in the message box below. Wait until Send again is available.')
            : t(presentation.descriptionKey)
        }
      : current.summary
  const title = summary?.title ?? t(presentation.titleKey)
  const description = summary
    ? (summary.description ?? '')
    : excerpt
      ? `${t(presentation.descriptionKey)} ${excerpt}`
      : !presentation.informationalOnly &&
          current.source === 'session' &&
          current.failure.diagnostics.protocol
        ? t('This turn was interrupted. Resume to continue.')
        : presentation.primaryAction === 'restore-codex-transport' && isRemoteWebSurface()
          ? t(
              'Open this conversation on the computer running Open-Science to restore its original connection. Your chat history and draft will be kept.'
            )
          : t(presentation.descriptionKey)
  const diagnostics = formatNoticeDiagnostics(current, title, description)
  const deliveryNotice =
    current.failure.reason === 'session/send-storage-timeout' ||
    current.failure.reason === 'internal/payload-write-unconfirmed' ||
    current.failure.reason === 'internal/payload-prompt-not-sent'
  const diagnosticFields =
    deliveryNotice || messageSend ? [] : noticeSummaryDiagnosticFields(current.failure)
  const showDiagnostics = current.failure.reason !== 'input/image-pixel-limit' && !sessionInUse
  const canCopyError =
    showDiagnostics && !presentation.informationalOnly && (!summary || Boolean(diagnostics.details))
  const details = [diagnostics.details, actionFailure?.id === current.id && actionFailure.message]
    .filter(Boolean)
    .join('\n')
  const labels: Record<NoticeActionId, string> = {
    'export-diagnostics': t('Export diagnostics…'),
    'open-agent-settings': t('Agent settings'),
    'choose-specialist': t('Choose another specialist'),
    'use-main-agent': t('Use None (Main Agent)'),
    retry: t('Retry'),
    refresh: t('Refresh'),
    'review-storage': t('Review recovery options'),
    'check-send': t('Check send status'),
    'send-again': t('Send again'),
    resume: t('Resume'),
    'restore-codex-transport': t('Restore and retry'),
    'continue-with-current-setup': t('Continue with current setup'),
    'open-provider-settings': t('Model settings'),
    'open-environment': t('Open Settings'),
    compact: t('Compact context'),
    'remove-attachments': t('Remove attachments'),
    'new-session': t('New conversation'),
    'copy-error': t('Copy error'),
    report: t('Report error')
  }
  const run = async (action: NoticeActionId, notice: ComposerNotice): Promise<void> => {
    if (inFlight.has(notice.id)) return
    inFlight.set(notice.id, action)
    setPending(new Map(inFlight))
    setActionFailure(undefined)
    setCopiedId(undefined)
    try {
      if (action === 'copy-error') {
        await navigator.clipboard.writeText(diagnostics.fullText)
        setCopiedId(notice.id)
      } else await handlers[action]?.run(notice)
    } catch (error) {
      setActionFailure({
        id: notice.id,
        message: error instanceof Error ? error.message : String(error)
      })
    } finally {
      inFlight.delete(notice.id)
      setPending(new Map(inFlight))
    }
  }
  const available = (action: NoticeActionId, notice = current): boolean =>
    (canCopyError && action === 'copy-error') ||
    Boolean(handlers[action] && (handlers[action]?.available?.(notice) ?? true))
  const primaryAction = (notice: ComposerNotice): NoticeActionId | undefined => {
    const item = presentationFor(notice)
    if (item.informationalOnly) return undefined
    const action = item.primaryAction
    return notice.source === 'session' && available('resume', notice)
      ? 'resume'
      : action && available(action, notice)
        ? action
        : action === 'open-environment' && available('retry', notice)
          ? 'retry'
          : undefined
  }
  const primary = messageSend ? (available('retry') ? 'retry' : undefined) : primaryAction(current)
  const actionButton = (
    action: NoticeActionId,
    notice: ComposerNotice,
    main = false
  ): React.JSX.Element | null =>
    available(action, notice) ? (
      <Button
        key={action}
        type="button"
        size="default"
        variant={main ? 'default' : action === 'copy-error' ? 'ghost' : 'outline'}
        className={cn(
          'focus-visible:transition-none',
          action === 'copy-error' && 'text-muted-foreground',
          messageSend && 'h-auto min-h-8 max-w-full whitespace-normal wrap-anywhere'
        )}
        data-notice-action={action}
        aria-label={
          action === 'report' && !messageSend
            ? t('Report this error')
            : action === 'resume'
              ? t('Resume session')
              : action === 'retry' && notice.recovery === 'retry-artifact-publication'
                ? t('Retry Artifact publication')
                : labels[action]
        }
        disabled={actionDisabled(action, notice)}
        aria-busy={pending.get(notice.id) === action || handlers[action]?.busy || undefined}
        onClick={() => void run(action, notice)}
      >
        {pending.get(notice.id) === action || handlers[action]?.busy ? (
          <LoaderCircle
            aria-hidden="true"
            className="size-3.5 animate-spin motion-reduce:animate-none"
          />
        ) : action === 'copy-error' && copiedId === notice.id ? (
          <Check aria-hidden="true" className="size-3.5" />
        ) : null}
        {action === 'copy-error' && copiedId === notice.id
          ? t('Copied')
          : action === 'resume' && handlers.resume?.busy
            ? t('Resuming…')
            : action === 'retry' && notice.recovery === 'retry-artifact-publication'
              ? t('Retry Artifact publication')
              : labels[action]}
      </Button>
    ) : null
  // Known Main diagnostics are stored in English; localize them for display only.
  const sessionRecoveryMessage = (notice: ComposerNotice, fallback: string): string => {
    if (notice.recoveryCause === 'notebook-authority-lost')
      return t('Previous Notebook run ended after restart. Continue to start a new run.')
    const raw = notice.failure.diagnostics.raw?.trim()
    if (!raw || raw === 'This turn was interrupted. Resume to continue.') {
      if (notice.recoveryCause === 'connection-lost')
        return t('Connection lost — Resume to reconnect and continue.')
      if (notice.recoveryCause === 'app-restart')
        return t('Session was interrupted before the app closed.')
      return raw || notice.recoveryCause === 'cancelled'
        ? t('This turn was interrupted. Resume to continue.')
        : fallback
    }
    if (raw.startsWith('Built-in Agent tool outcome is unknown:')) return fallback
    switch (raw) {
      case 'ACP connection closed':
      case 'Connection lost — Resume to reconnect and continue.':
        return t('Connection lost — Resume to reconnect and continue.')
      case 'Session was interrupted before the app closed.':
        return t('Session was interrupted before the app closed.')
      default:
        return raw
    }
  }

  const moreNotices =
    notices.length > 1 ? (
      <div className="min-w-0 pt-1">
        <button
          type="button"
          className="inline-flex min-h-8 items-center gap-1 rounded-sm text-xs leading-5 text-muted-foreground hover:text-foreground focus-visible:keyboard-focus active:text-foreground"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded
            ? t('Show less')
            : t('{{count}} more notices', {
                count: notices.length - 1,
                defaultValue_one: '{{count}} more notice'
              })}
          <ChevronDown aria-hidden="true" className={cn('size-3', expanded && 'rotate-180')} />
        </button>
        {expanded ? (
          <ul className="mt-1 flex min-w-0 flex-col gap-1">
            {notices
              .filter(({ id }) => id !== current.id)
              .map((notice) => {
                const item = presentationFor(notice)
                const Icon =
                  notice.failure.category === 'session'
                    ? PauseCircle
                    : item.level === 'error'
                      ? CircleAlert
                      : item.level === 'warning'
                        ? TriangleAlert
                        : Info
                return (
                  <li key={notice.id} className="flex min-w-0 items-center gap-2">
                    <Icon
                      aria-hidden="true"
                      className={cn(
                        'size-4 shrink-0',
                        notice.failure.category === 'session'
                          ? 'text-muted-foreground'
                          : item.level === 'error'
                            ? 'text-status-failure-foreground dark:text-status-failure-dark-foreground'
                            : item.level === 'warning'
                              ? 'text-status-warning-foreground dark:text-status-warning-dark-foreground'
                              : 'text-status-info-foreground dark:text-status-info-dark-foreground'
                      )}
                    />
                    <button
                      type="button"
                      className="min-h-8 min-w-0 flex-1 rounded-sm text-left text-sm text-foreground hover:underline focus-visible:keyboard-focus active:text-foreground"
                      data-select-notice={notice.id}
                      onClick={() => {
                        setSelected({ id: notice.id, leaderId: notices[0].id })
                        setExpanded(false)
                      }}
                    >
                      <TruncatedText text={notice.summary?.title ?? t(item.titleKey)} />
                    </button>
                    {primaryAction(notice) ? actionButton(primaryAction(notice)!, notice) : null}
                  </li>
                )
              })}
          </ul>
        ) : null}
      </div>
    ) : null

  if (
    current.failure.category === 'session' &&
    !sessionInUse &&
    current.failure.reason !== 'session/send-storage-timeout'
  ) {
    return (
      <TooltipProvider delayDuration={800}>
        <div
          data-testid="composer-notice-slot"
          data-slot="session-recovery-notice"
          data-notice-operation={current.operation}
          data-prompt-message-id={current.promptMessageId}
          data-notice-category="session"
          className="mb-2 min-w-0 rounded-lg bg-bg-200/50 px-3 py-2"
        >
          <div className="flex items-center gap-3">
            <PauseCircle aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <div role="status" aria-atomic="true" className="min-w-0 flex-1">
              <h2 className="min-w-0 text-sm font-normal leading-5 text-foreground">
                <TruncatedText text={sessionRecoveryMessage(current, `${title}. ${description}`)} />
              </h2>
            </div>
            {primary ? actionButton(primary, current, true) : null}
          </div>
          {actionFailure?.id === current.id ? (
            <p role="alert" className="pt-1 text-sm text-destructive">
              {primary === 'resume'
                ? t('Could not resume the session.')
                : t('The action could not be completed. See details and try again.')}
            </p>
          ) : null}
          {moreNotices}
        </div>
      </TooltipProvider>
    )
  }

  const showFooter =
    (canCopyError && !deliveryNotice) ||
    primary ||
    presentation.secondaryActions.some((action) => available(action)) ||
    (presentation.feedback === 'link' && handlers.report)
  const extraActions = messageSend ? (
    primary && actionButton(primary, current, true)
  ) : showFooter ? (
    <>
      {primary ? actionButton(primary, current, true) : null}
      {presentation.secondaryActions
        .filter((action) => action !== primary)
        .map((action) => actionButton(action, current))}
      {!deliveryNotice && actionButton('copy-error', current)}
      {presentation.feedback === 'link' && handlers.report ? (
        <button
          type="button"
          className="min-h-8 rounded-sm text-left text-xs leading-5 text-muted-foreground underline decoration-dotted underline-offset-4 hover:text-foreground focus-visible:keyboard-focus active:text-foreground disabled:pointer-events-none disabled:opacity-50"
          disabled={pending.has(current.id)}
          onClick={() => void run('report', current)}
        >
          {t('Still need help? Report this error')}
        </button>
      ) : null}
    </>
  ) : undefined

  return (
    <TooltipProvider delayDuration={800}>
      <Alert
        key={current.id}
        level={presentation.level}
        diagnostics={
          showDiagnostics && details
            ? {
                mode: 'disclosure',
                label: t('Details'),
                text: details,
                summary:
                  !presentation.diagnosticsInDetailsOnly && diagnosticFields.length > 0 ? (
                    <span className="flex min-w-0 flex-1 flex-nowrap items-center gap-2 overflow-hidden tabular-nums border-r border-border pr-3">
                      {diagnosticFields.map(([key, value], index) => (
                        <Fragment key={key}>
                          {index > 0 ? (
                            <span aria-hidden="true" className="h-3 w-px shrink-0 bg-border" />
                          ) : null}
                          <TruncatedText
                            text={`${key}: ${value}`}
                            className={key === 'status' ? 'shrink-0' : 'flex-1'}
                          />
                        </Fragment>
                      ))}
                    </span>
                  ) : undefined,
                children: messageSend ? (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {actionButton('copy-error', current)}
                    {actionButton('report', current)}
                  </div>
                ) : (
                  deliveryNotice && actionButton('copy-error', current)
                )
              }
            : undefined
        }
        data-testid="composer-notice-slot"
        data-slot={
          messageSend
            ? 'message-send-notice'
            : current.source === 'session'
              ? 'session-recovery-notice'
              : current.source === 'turn'
                ? 'turn-outcome-notice'
                : undefined
        }
        data-notice-operation={current.operation}
        data-prompt-message-id={current.promptMessageId}
        data-notice-category={current.failure.category}
        actions={{ primary: primaryButton, secondary: secondaryButton, extra: extraActions }}
        footer={moreNotices}
        className="mb-2 min-w-0 gap-2 [&_pre]:max-h-40 [&_pre]:overflow-auto"
        description={
          <>
            <div
              role={presentation.level === 'error' ? 'alert' : 'status'}
              aria-atomic="true"
              className="space-y-1"
            >
              <h2 className="min-w-0 text-sm font-semibold leading-5 text-foreground wrap-anywhere">
                {messageSend ? title : <TruncatedText text={title} lines={summary ? 2 : 1} />}
              </h2>
              {description ? (
                summary || messageSend ? (
                  <p className="break-words text-sm leading-5 text-muted-foreground">
                    {description}
                  </p>
                ) : (
                  <TruncatedText
                    text={description}
                    lines={2}
                    className="text-sm font-normal leading-5 text-muted-foreground"
                  />
                )
              ) : null}
            </div>
            {actionFailure?.id === current.id ? (
              <p role="alert" className="text-sm text-destructive">
                {t('The action could not be completed. See details and try again.')}
              </p>
            ) : null}
          </>
        }
        dismissLabel={sessionInUse ? t('Close') : t('Dismiss error')}
        onDismiss={
          onDismiss && current.source !== 'session'
            ? () => {
                onDismiss(current)
                setSelected(undefined)
              }
            : undefined
        }
      />
    </TooltipProvider>
  )
}

export const ComposerNoticeSlot = ({
  draftConflict,
  persistence,
  ...props
}: Parameters<typeof ComposerFailureNoticeSlot>[0] & {
  draftConflict?: Pick<StandardAlertProps, 'description' | 'dismissLabel' | 'onDismiss'>
  persistence?: Pick<StandardAlertProps, 'role' | 'level' | 'title' | 'actions'> & {
    description?: string
  }
}): React.JSX.Element => (
  <>
    {draftConflict ? <Alert level="info" variant="inline" {...draftConflict} /> : null}
    {persistence?.level === 'error' && persistence.title ? (
      <ComposerFailureNoticeSlot
        notices={[
          {
            id: 'conversation-storage',
            source: 'operation',
            occurredAt: 0,
            failure: { category: 'internal', diagnostics: {} },
            summary: { title: persistence.title, description: persistence.description }
          }
        ]}
        handlers={{}}
        primaryButton={persistence.actions?.primary}
        secondaryButton={persistence.actions?.secondary}
      />
    ) : persistence ? (
      <Alert variant="inline" {...persistence} className="mb-2" />
    ) : null}
    <ComposerFailureNoticeSlot {...props} />
  </>
)
