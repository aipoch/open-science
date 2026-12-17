import { redactSensitiveText } from '@aipoch/diagnostics'
import { ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { TurnOutcome } from '../../../../shared/session-persistence'
import { ComposerNoticeSlot } from '@/components/notices/ComposerNoticeSlot'
import {
  formatNoticeDiagnostics,
  noticeCatalog,
  type ComposerNotice
} from '@/components/notices/composer-notice-catalog'
import type { WorkspaceMessageSendRecovery } from '@/lib/acp/useWorkspaceAgentRuntime'

type TurnOutcomeActions = {
  artifactRetryingPromptMessageId?: string
  artifactRetryDisabled: boolean
  onRetryArtifact: (promptMessageId: string) => void
  onReportError: (error: string) => void
  resolveError: (error: string | undefined) => string
  settingsAction?: (error: string | undefined) => { label: string; onClick: () => void } | undefined
}

const TurnOutcomeNotice = ({
  promptMessageId,
  outcome,
  actions
}: {
  promptMessageId: string
  outcome: Exclude<TurnOutcome, { kind: 'completed' }>
  actions: TurnOutcomeActions
}): React.JSX.Element | null => {
  if (outcome.kind !== 'failed') return null
  const failure = {
    ...(outcome.failure ?? { category: 'internal' as const }),
    diagnostics: {
      ...outcome.failure?.diagnostics,
      raw: outcome.failure?.diagnostics.raw ?? outcome.error
    }
  }
  return (
    <div data-slot="turn-outcome-notice" data-prompt-message-id={promptMessageId}>
      <ComposerNoticeSlot
        notices={[
          {
            id: promptMessageId,
            source: 'turn',
            occurredAt: outcome.settledAt,
            failure,
            promptMessageId,
            recovery: outcome.recovery
          }
        ]}
        handlers={{
          report: {
            run: () =>
              actions.onReportError(redactSensitiveText(actions.resolveError(outcome.error)))
          },
          ...(outcome.recovery === 'retry-artifact-publication'
            ? {
                retry: {
                  run: () => actions.onRetryArtifact(promptMessageId),
                  disabled: () =>
                    actions.artifactRetryDisabled ||
                    actions.artifactRetryingPromptMessageId === promptMessageId
                }
              }
            : {}),
          ...(actions.settingsAction?.(outcome.error)
            ? {
                'open-provider-settings': {
                  run: () => actions.settingsAction?.(outcome.error)?.onClick()
                }
              }
            : {})
        }}
      />
    </div>
  )
}

const HistoricalTurnOutcome = ({
  promptMessageId,
  outcome,
  actions
}: {
  promptMessageId: string
  outcome: Extract<TurnOutcome, { kind: 'failed' }>
  actions: TurnOutcomeActions
}): React.JSX.Element => {
  const { t } = useTranslation()
  return (
    <details
      data-slot="historical-turn-outcome"
      data-prompt-message-id={promptMessageId}
      className="group mb-2"
    >
      <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-md bg-status-failure-surface px-1.5 py-0.5 text-[11px] font-medium text-status-failure-foreground focus-visible:keyboard-focus dark:bg-status-failure-dark-surface dark:text-status-failure-dark-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight
          className="size-3 transition-transform group-open:rotate-90"
          strokeWidth={2.2}
          aria-hidden="true"
        />
        {t('Failed')}
      </summary>
      <div className="mt-1.5">
        <TurnOutcomeNotice promptMessageId={promptMessageId} outcome={outcome} actions={actions} />
      </div>
    </details>
  )
}

const MessageSendFailure = ({
  recovery,
  initiallyOpen,
  retryDisabled,
  onRetry,
  onReportError
}: {
  recovery: WorkspaceMessageSendRecovery
  initiallyOpen: boolean
  retryDisabled?: boolean
  onRetry?: () => Promise<void> | undefined
  onReportError: (error: string) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(initiallyOpen)
  const { promptMessageId, detail } = recovery.failure
  const notice: ComposerNotice = {
    id: promptMessageId,
    source: 'turn',
    occurredAt: 0,
    promptMessageId,
    failure: { category: 'internal', diagnostics: { raw: detail } }
  }

  return (
    <details
      data-slot="message-send-failure"
      data-prompt-message-id={promptMessageId}
      className="group/failure mt-1 w-full min-w-0 max-w-md text-left"
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="ml-auto flex w-fit cursor-pointer list-none items-center gap-1 rounded-md bg-status-failure-surface px-1.5 py-0.5 text-[11px] font-medium text-status-failure-foreground focus-visible:keyboard-focus dark:bg-status-failure-dark-surface dark:text-status-failure-dark-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight
          className="size-3 group-open/failure:rotate-90"
          strokeWidth={2.2}
          aria-hidden="true"
        />
        {t('Failed')}
      </summary>
      <div className="mt-1.5 w-full min-w-0">
        <ComposerNoticeSlot
          messageSend
          notices={[notice]}
          handlers={{
            report: {
              run: () =>
                onReportError(
                  formatNoticeDiagnostics(
                    notice,
                    t(noticeCatalog.internal.titleKey),
                    t(noticeCatalog.internal.descriptionKey)
                  ).fullText
                )
            },
            ...(onRetry ? { retry: { run: onRetry, disabled: () => retryDisabled === true } } : {})
          }}
        />
      </div>
    </details>
  )
}

export { HistoricalTurnOutcome, MessageSendFailure, TurnOutcomeNotice }
export type { TurnOutcomeActions }
