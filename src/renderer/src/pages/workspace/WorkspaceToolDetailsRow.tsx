import { Alert } from '@/components/ui/alert'
import { WorkspaceImageToolCard, WorkspaceImageToolOutput } from './WorkspaceImageToolCard'
import type { ToolActivity } from '@/stores/session-store-contract'
import { TriangleAlert } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { NotebookRunRecord, NotebookSessionReference } from '../../../../shared/notebook'
import type { NotebookCodeReview } from './notebook-tool-presentation'

import type { SessionTextAnnotationItemType } from '../../../../shared/annotation-contract'
import type { AnnotationPort } from './annotations/annotation-port'
import { TextAnnotationSurface } from './annotations/TextAnnotationSurface'
import { ExtensionPreservingFileName } from './ExtensionPreservingFileName'
import { notebookRunStatusLabel } from './notebook-cell-utils'
import {
  formatNotebookRunFigureMeta,
  formatNotebookRunOutputLineMeta
} from './notebook-run-figures'
import { NotebookFolderAccessNotice } from './NotebookFolderAccessNotice'
import { NotebookToolFigureOutputs } from './NotebookToolFigureOutputs'
import { useNearViewport } from './previews/useNearViewport'
import type { ToolExecutionPhase } from './tool-execution-phase'
import {
  getNotebookRunStatusFromActivity,
  translateToolDetailCopy,
  type ToolActivityDetails,
  type ToolCodeSection,
  type ToolDetailSection
} from './workspace-tool-activity-details'
import { WorkspaceLiteratureToolCard } from './WorkspaceLiteratureToolCard'
import { AuthorizedDirectoriesList } from './AuthorizedDirectoriesList'
import { WorkspaceToolActivityRowButton } from './WorkspaceToolActivityRowButton'
import { WorkspaceToolCodeBlock } from './WorkspaceToolCodeBlock'
import { WorkspaceToolDiffBlock } from './WorkspaceToolDiffBlock'
import { WorkspaceToolSummaryCard } from './WorkspaceToolSummaryCard'

type WorkspaceToolDetailsRowProps = {
  activity: ToolActivity
  phase?: ToolExecutionPhase
  details: ToolActivityDetails
  notebookRun?: NotebookRunRecord
  retryNotebookRun?: () => void
  showNotebookFigures?: boolean
  notebookReference?: NotebookSessionReference
  allowFolderAccess?: boolean
  isExpanded: boolean
  onNotebookRunNearViewport?: (runId: string, isNearViewport: boolean) => void
  onToggle: (activityId: string, nextExpanded: boolean) => void
  annotationPort?: AnnotationPort
  annotationItemType?: SessionTextAnnotationItemType
  revealRequest?: Readonly<{ requestId: number; itemId: string; sectionId?: string }>
}

// Section label styling shared by static headers and collapsible toggles.
const sectionLabelClassName = 'text-[11px] font-medium uppercase tracking-wide text-text-300'

// Renders a code block plus its optional truncation note.
const renderCodeBody = (
  section: ToolCodeSection,
  t: (key: string) => string,
  annotationContext: Pick<
    WorkspaceToolDetailsRowProps,
    'activity' | 'annotationPort' | 'annotationItemType'
  >
): React.JSX.Element => {
  const body = (
    <WorkspaceToolCodeBlock
      code={section.text}
      language={section.language}
      showLineNumbers={section.showLineNumbers}
    />
  )
  const sectionId = section.label.trim().toLowerCase()
  const annotatableBody = annotationContext.annotationPort ? (
    <TextAnnotationSurface
      source={{
        kind: 'session-item',
        sessionId: annotationContext.annotationPort.sessionId,
        itemType: annotationContext.annotationItemType ?? 'tool-activity',
        itemId: annotationContext.activity.id,
        sectionId
      }}
      activeAnnotations={annotationContext.annotationPort.activeAnnotations}
      onAdd={annotationContext.annotationPort.onAdd}
      onUpdateNote={annotationContext.annotationPort.onUpdateNote}
      onRemove={annotationContext.annotationPort.onRemove}
      onError={annotationContext.annotationPort.onError}
    >
      {body}
    </TextAnnotationSurface>
  ) : (
    body
  )

  return (
    <>
      {annotatableBody}
      {section.truncated ? (
        <div className="text-[11px] text-text-300">{t('Output truncated')}</div>
      ) : null}
    </>
  )
}

// Transcript receipts are compact inspection surfaces, separate from actionable approval cards.
const NotebookCodeReviewReceipt = ({
  review
}: {
  review: NotebookCodeReview
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [revealLine, setRevealLine] = useState<{ line: number }>()
  return (
    <div data-testid="notebook-code-review-receipt" className="min-w-0 space-y-2">
      {review.uncertain ? (
        <p className="text-xs text-muted-foreground">
          {t('This code could not be fully checked. Review it before execution.')}
        </p>
      ) : null}
      {(review.riskCount ?? 0) > review.risks.length ? (
        <p className="text-xs text-muted-foreground">
          {t('Showing {{shown}} of {{total}} findings. Review the full code below.', {
            shown: review.risks.length,
            total: review.riskCount
          })}
        </p>
      ) : null}

      <ul className="space-y-1 text-xs">
        {review.risks.map((risk, index) => (
          <li key={index} className="flex min-w-0 items-start gap-2">
            <TriangleAlert
              className="size-3.5 shrink-0 text-status-warning-foreground dark:text-status-warning-dark-foreground"
              aria-hidden="true"
            />
            <code className="min-w-0 flex-1 whitespace-pre-wrap break-all">
              {risk.source || risk.operation}
            </code>
            <button
              type="button"
              className="shrink-0 rounded-sm text-muted-foreground underline decoration-dotted underline-offset-4 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              onClick={() => setRevealLine({ line: risk.line })}
            >
              {t('Line {{line}}', { line: risk.line })}
            </button>
          </li>
        ))}
      </ul>
      <WorkspaceToolCodeBlock
        code={review.code}
        language={review.language}
        copyable
        highlightedLines={review.risks.map((risk) => risk.line)}
        revealLine={revealLine}
      />
      {review.environment ? (
        <details className="text-xs text-muted-foreground">
          <summary className="w-fit cursor-pointer rounded-sm py-1 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            {t('Execution details')}
          </summary>
          <dl className="mt-1 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            {review.environment ? (
              <>
                <dt>{t('Environment')}</dt>
                <dd className="break-all font-mono">{review.environment}</dd>
              </>
            ) : null}
          </dl>
        </details>
      ) : null}
    </div>
  )
}

// Renders a non-search tool call with an expandable panel showing input, output, or diffs.
const WorkspaceToolDetailsRow = ({
  activity,
  phase,
  details,
  notebookRun,
  retryNotebookRun,
  showNotebookFigures = true,
  notebookReference,
  allowFolderAccess = false,
  isExpanded,
  onNotebookRunNearViewport,
  onToggle,
  annotationPort,
  annotationItemType,
  revealRequest
}: WorkspaceToolDetailsRowProps): React.JSX.Element => {
  const { t } = useTranslation()
  const [setRowElement, isNearViewport] = useNearViewport<HTMLButtonElement>()
  const notebookRunId = details.notebookRunId
  const isSchedule = details.sections.some(
    (section) => section.kind === 'summary' && section.schedule
  )
  const notebookFigureMeta = notebookRun ? formatNotebookRunFigureMeta(notebookRun, t) : undefined
  const notebookOutputLineMeta = notebookRun
    ? formatNotebookRunOutputLineMeta(notebookRun, t)
    : undefined
  const receiptStatus = notebookRunId ? getNotebookRunStatusFromActivity(activity) : undefined
  const runStatus = notebookRun?.status ?? receiptStatus
  const notebookRunStatus = runStatus ? notebookRunStatusLabel(runStatus) : undefined
  const notebookTerminalMeta = notebookRunStatus
    ? t(notebookRunStatus)
    : runStatus === 'completed'
      ? t('done')
      : details.metaLabel
  const notebookRunMeta = notebookFigureMeta
    ? [
        notebookFigureMeta,
        notebookRunStatus ? t(notebookRunStatus) : (notebookOutputLineMeta ?? notebookTerminalMeta)
      ]
        .filter(Boolean)
        .join(' · ')
    : runStatus
      ? notebookTerminalMeta
      : undefined
  const translateKnownCopy = (value: string): string => translateToolDetailCopy(value, t)
  const reviewStatus = details.codeReview
    ? activity.toolDisposition === 'declined' || phase === 'declined'
      ? t('declined by you')
      : activity.toolDisposition === 'permission-closed' || phase === 'closed'
        ? t('request ended')
        : activity.status === 'completed'
          ? t('Allowed once')
          : activity.status === 'failed'
            ? t('Failed')
            : t('waiting for your approval')
    : undefined
  const annotationContext = {
    activity,
    annotationPort,
    annotationItemType
  }
  const collapsibleSectionRefs = useRef(new Map<string, HTMLDetailsElement>())
  useLayoutEffect(() => {
    if (!revealRequest?.sectionId) return
    const detailsElement = collapsibleSectionRefs.current.get(revealRequest.sectionId)
    if (detailsElement) detailsElement.open = true
  }, [revealRequest])

  // Keep every near row registered even after hydration so the owner's LRU cannot evict a figure
  // that remains visible. The owner batches targeted IPC reads and trims records after rows leave.
  useEffect(() => {
    if (!notebookRunId || !onNotebookRunNearViewport) return undefined

    onNotebookRunNearViewport(notebookRunId, isNearViewport)
    return () => {
      if (isNearViewport) onNotebookRunNearViewport(notebookRunId, false)
    }
  }, [isNearViewport, notebookRunId, onNotebookRunNearViewport])

  const renderSection = (section: ToolDetailSection, index: number): React.JSX.Element => {
    if (section.kind === 'authorized-directories')
      return (
        <AuthorizedDirectoriesList
          key={`${activity.id}:directories`}
          directories={section.snapshot.directories}
        />
      )
    if (section.kind === 'summary')
      return (
        <WorkspaceToolSummaryCard
          key={index}
          summary={section.summary}
          file={section.file}
          schedule={section.schedule}
          hideHeader={section.schedule}
        />
      )
    if (section.kind === 'literature') {
      return (
        <WorkspaceLiteratureToolCard
          key={index}
          summary={section.summary}
          activityId={activity.id}
        />
      )
    }

    if (section.kind === 'diff') {
      const diffBody = <WorkspaceToolDiffBlock section={section} />
      return (
        <div key={index} className="space-y-1">
          <div className={sectionLabelClassName}>{translateKnownCopy(section.label)}</div>
          {annotationPort ? (
            <TextAnnotationSurface
              source={{
                kind: 'session-item',
                sessionId: annotationPort.sessionId,
                itemType: annotationItemType ?? 'tool-activity',
                itemId: activity.id,
                sectionId: `diff:${index}`
              }}
              activeAnnotations={annotationPort.activeAnnotations}
              onAdd={annotationPort.onAdd}
              onUpdateNote={annotationPort.onUpdateNote}
              onRemove={annotationPort.onRemove}
              onError={annotationPort.onError}
            >
              {diffBody}
            </TextAnnotationSurface>
          ) : (
            diffBody
          )}
        </div>
      )
    }

    // Collapsible sections (e.g. notebook output) start closed so the code stays the focus.
    if (section.collapsible) {
      const sectionId = section.label.trim().toLowerCase()
      return (
        <details
          key={index}
          ref={(element) => {
            if (element) collapsibleSectionRefs.current.set(sectionId, element)
            else collapsibleSectionRefs.current.delete(sectionId)
          }}
          data-tool-section-id={sectionId}
          className="space-y-1"
        >
          <summary className={`${sectionLabelClassName} cursor-pointer select-none`}>
            {translateKnownCopy(section.label)}
          </summary>
          <div className="mt-1">{renderCodeBody(section, t, annotationContext)}</div>
        </details>
      )
    }

    return (
      <div key={index} className="space-y-1">
        <div className={sectionLabelClassName}>{translateKnownCopy(section.label)}</div>
        {renderCodeBody(section, t, annotationContext)}
      </div>
    )
  }

  return (
    <>
      <WorkspaceToolActivityRowButton
        activity={activity}
        phase={phase}
        label={translateKnownCopy(details.displayName)}
        subtitleSeparator={isSchedule ? '' : undefined}
        subtitle={
          details.displayName === 'Write file' && details.subtitle ? (
            <ExtensionPreservingFileName name={details.subtitle} />
          ) : (
            details.subtitle
          )
        }
        metaLabel={
          reviewStatus ??
          (phase === 'prepared'
            ? t('code shown')
            : phase === 'awaiting-approval'
              ? t('waiting for your approval')
              : phase === 'declined'
                ? t('declined by you')
                : phase === 'closed'
                  ? t('request ended')
                  : (notebookRunMeta ?? details.metaLabel))
        }
        isExpanded={isExpanded}
        panelClassName="mx-1 mb-1.5 space-y-2.5 md:ml-[30px]"
        panelTestId="tool-details"
        buttonRef={setRowElement}
        onToggle={onToggle}
      >
        {details.image ? (
          <WorkspaceImageToolCard
            operation={details.image.operation}
            input={activity.rawInput}
            result={details.image.result}
            error={details.image.error}
            pending={activity.status === 'in_progress'}
          />
        ) : null}
        {details.codeReview ? (
          <NotebookCodeReviewReceipt key={activity.id} review={details.codeReview} />
        ) : (
          details.sections.map(renderSection)
        )}
        {retryNotebookRun && (
          <Alert
            level="warning"
            variant="inline"
            description={t('Preview unavailable.')}
            actions={{ primary: { label: t('Retry'), onClick: retryNotebookRun } }}
          />
        )}
      </WorkspaceToolActivityRowButton>
      {allowFolderAccess && notebookRun ? <NotebookFolderAccessNotice run={notebookRun} /> : null}
      {details.image?.result ? <WorkspaceImageToolOutput result={details.image.result} /> : null}
      {showNotebookFigures && notebookRun ? (
        <NotebookToolFigureOutputs
          key={JSON.stringify([
            notebookReference?.projectId,
            notebookReference?.sessionId,
            notebookRun.runId
          ])}
          run={notebookRun}
          reference={notebookReference}
        />
      ) : null}
    </>
  )
}

export { WorkspaceToolDetailsRow }
