import type { TFunction } from 'i18next'
import { FileText, Image, Pencil, Quote, Trash2, X } from 'lucide-react'
import type { HTMLAttributes } from 'react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AnnotationMoveTarget } from './AnnotationTransferSource'
import { useAnnotationDrag } from './use-annotation-drag'

import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type {
  Annotation,
  SessionTextAnnotationItemType
} from '../../../../../shared/annotation-contract'
import type { AnnotationValidationError } from '../../../../../shared/annotations'
import { replayAnnotationTarget } from '../session-discussion-annotation'
import { composerContextRowClassName, SessionDiscussionBar } from '../SessionDiscussionBar'
import { annotationValidationMessage } from './annotation-validation-message'
import { prepareImagePointAnnotations } from './image-annotation-payload'
import { SentAnnotationCards, type SentAnnotationCardView } from './SentAnnotationCards'

// Keep the source shortcut compact while the quote carries the selected content.
// Accept the old Research header on previously saved annotations.
const replaySourceTitle = (annotation: Annotation, t: TFunction): string | undefined => {
  if (!replayAnnotationTarget(annotation) || annotation.kind !== 'text') return undefined
  return (
    annotation.quote.match(/^(?:Session|Research): ([^\r\n]*)/)?.[1]?.slice(0, 240) ||
    t('Replay step reference')
  )
}

const sessionItemSourceLabel = (itemType: SessionTextAnnotationItemType, t: TFunction): string => {
  const labels: Record<SessionTextAnnotationItemType, string> = {
    'tool-activity': t('Tool activity'),
    plan: t('Execution plan'),
    elicitation: t('Question'),
    'delegated-elicitation': t('Delegated question'),
    'subagent-message': t('Subagent message'),
    'notebook-run': t('Notebook run'),
    review: t('Session Reviewer')
  }
  return labels[itemType]
}

const annotationSourceLabel = (annotation: Annotation, t: TFunction): string => {
  if (annotation.kind === 'image-point') return annotation.source.name
  if (annotation.kind === 'pptx-slide') {
    return `${annotation.source.name} · ${t('Slide {{slide}}', { slide: annotation.slideIndex + 1 })}`
  }
  if (annotation.kind === 'pdf') {
    return `${annotation.source.name} · ${t('Page {{page}}', { page: annotation.selector.pageNumber })}`
  }
  if (annotation.source.kind === 'agent-message') {
    return `${t('Agent Message')} · ${annotation.source.messageId ?? annotation.source.sessionId}`
  }
  if (annotation.source.kind === 'session-item') {
    return sessionItemSourceLabel(annotation.source.itemType, t)
  }
  return annotation.source.name ?? annotation.source.path ?? t('Project File')
}

const sentAnnotationViews = (
  annotations: readonly Annotation[],
  t: TFunction,
  deletedDiscussionSourceId?: string
): readonly SentAnnotationCardView[] => {
  const imagePoints = new Map(
    prepareImagePointAnnotations(annotations).points.map((point) => [point.annotationId, point])
  )
  return annotations.map((annotation) => {
    const replayTitle = replaySourceTitle(annotation, t)
    if (replayTitle) {
      const target = replayAnnotationTarget(annotation)
      const selection =
        target?.contextId && annotation.kind === 'text'
          ? annotation.quote.split('\n')[1]
          : undefined
      const step = selection?.match(/^\[(\d+)\]\s*(.*)$/)
      return {
        id: annotation.id,
        kind: 'replay',
        sourceDeleted: Boolean(
          deletedDiscussionSourceId && target?.sourceSessionId === deletedDiscussionSourceId
        ),
        content: replayTitle,
        scopeLabel:
          target?.scope === 'session'
            ? t('Entire research')
            : step
              ? [t('Step {{step}}', { step: Number(step[1]) }), step[2]].filter(Boolean).join(' · ')
              : selection,
        note: annotation.note
      }
    }
    const imagePoint = imagePoints.get(annotation.id)
    if (imagePoint) {
      return {
        id: annotation.id,
        kind: 'image-point',
        number: imagePoint.number,
        x: imagePoint.x,
        y: imagePoint.y,
        source: annotationSourceLabel(annotation, t),
        note: annotation.note
      }
    }
    if (annotation.kind === 'pdf') {
      if (annotation.selector.kind === 'text') {
        return {
          id: annotation.id,
          kind: 'pdf-text',
          content: annotation.selector.exact,
          source: annotationSourceLabel(annotation, t),
          note: annotation.note
        }
      }
      return {
        id: annotation.id,
        kind: 'pdf-region',
        content: annotation.selector.text ?? t('Selected area'),
        source: annotationSourceLabel(annotation, t),
        note: annotation.note,
        image: annotation.selector.image
      }
    }
    if (annotation.kind === 'pptx-slide') {
      return {
        id: annotation.id,
        kind: 'text',
        content: annotation.region
          ? t('Selected area')
          : annotation.shapeId !== undefined
            ? t('Selected shape')
            : t('Entire slide'),
        source: annotationSourceLabel(annotation, t),
        note: annotation.note
      }
    }
    return {
      id: annotation.id,
      kind: 'text',
      content: annotation.kind === 'text' ? annotation.quote : annotation.source.name,
      source: annotationSourceLabel(annotation, t),
      note: annotation.note
    }
  })
}

const annotationChipLabel = (annotation: Annotation, t: TFunction): string =>
  (replaySourceTitle(annotation, t)
    ? [
        replaySourceTitle(annotation, t),
        replayAnnotationTarget(annotation)?.contextId && annotation.kind === 'text'
          ? annotation.quote.split('\n')[1]
          : undefined
      ]
        .filter(Boolean)
        .join(' · ')
    : annotation.note) ??
  (annotation.kind === 'text'
    ? annotation.quote
    : annotation.kind === 'pdf'
      ? annotation.selector.kind === 'text'
        ? annotation.selector.exact
        : (annotation.selector.text ?? t('Selected area'))
      : (annotation.source.name ?? annotation.source.path))

const DraggableAnnotationCard = ({
  annotation,
  ...props
}: HTMLAttributes<HTMLElement> & { annotation: Annotation }): React.JSX.Element => {
  const drag = useAnnotationDrag(annotation)
  return (
    <AnnotationMoveTarget annotation={annotation}>
      <article {...props} {...drag} />
    </AnnotationMoveTarget>
  )
}

const AnnotationDraftCards = ({
  annotations,
  fixedParent,
  disabled,
  onUpdateNote,
  onRemove,
  onReveal
}: {
  fixedParent?: boolean
  annotations: readonly Annotation[]
  disabled: boolean
  onUpdateNote: (id: string, note: string) => AnnotationValidationError | undefined
  onRemove: (id: string) => void
  onReveal?: (annotation: Annotation) => void
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const [editingId, setEditingId] = useState<string>()
  const [hoveredId, setHoveredId] = useState<string>()
  const [editTooltipId, setEditTooltipId] = useState<string>()
  const [note, setNote] = useState('')
  const [validationError, setValidationError] = useState<AnnotationValidationError>()
  const editButtons = useRef(new Map<string, HTMLButtonElement>())
  const imagePoints = new Map(
    prepareImagePointAnnotations(annotations).points.map((point) => [point.annotationId, point])
  )
  const closeEditor = (id: string): void => {
    setEditingId(undefined)
    setValidationError(undefined)
    setTimeout(() => editButtons.current.get(id)?.focus(), 0)
  }
  const openEditor = (annotation: Annotation): void => {
    setEditingId(annotation.id)
    setValidationError(undefined)
    setNote(annotation.note ?? '')
  }
  const replayAnnotations = annotations.filter((annotation) => replayAnnotationTarget(annotation))
  const latest = replayAnnotations.at(-1)
  const target = latest && replayAnnotationTarget(latest)
  const selectedSteps = replayAnnotations.filter((annotation) => {
    const source = replayAnnotationTarget(annotation)
    return (
      source?.projectId === target?.projectId && source?.sourceSessionId === target?.sourceSessionId
    )
  })
  const ordinaryAnnotations = annotations.filter(
    (annotation) => !replayAnnotationTarget(annotation)
  )
  if (annotations.length === 0) return null

  return (
    <TooltipProvider>
      <section className="min-w-0 space-y-2" aria-label={t('Annotations for Agent')}>
        {latest ? (
          <div className={composerContextRowClassName} data-testid="session-discussion-draft">
            <SessionDiscussionBar
              scope={target?.scope}
              title={replaySourceTitle(latest, t) ?? ''}
              steps={selectedSteps.map((annotation) => {
                const selection =
                  annotation.kind === 'text' && replayAnnotationTarget(annotation)?.contextId
                    ? annotation.quote.split('\n')[1] || replaySourceTitle(annotation, t) || ''
                    : ''
                const step = selection.match(/^\[(\d+)\]\s*(.*)$/)
                return {
                  id: annotation.id,
                  title: step ? step[2] : selection,
                  showTitle:
                    annotation.source.kind === 'session-item' &&
                    annotation.source.itemType === 'notebook-run',
                  stepNumber: step ? Number(step[1]) : undefined
                }
              })}
              disabled={disabled}
              onReveal={(id) => {
                const annotation = selectedSteps.find((step) => step.id === id)
                if (annotation) onReveal?.(annotation)
              }}
              onCancelDraft={
                fixedParent
                  ? undefined
                  : () => replayAnnotations.forEach((annotation) => onRemove(annotation.id))
              }
            />
          </div>
        ) : null}
        {ordinaryAnnotations.length > 0 ? (
          <div
            data-testid="annotation-draft-list"
            className="flex max-h-[132px] flex-wrap gap-1.5 overflow-y-auto border-b border-border-200 pb-2"
          >
            {ordinaryAnnotations.map((annotation) => {
              if (
                annotation.kind === 'text' &&
                annotation.source.kind === 'project-file' &&
                annotation.source.quoteOrigin === 'manuscript-editor'
              ) {
                return (
                  <DraggableAnnotationCard
                    key={annotation.id}
                    annotation={annotation}
                    className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-lg bg-muted ps-2 pe-1 text-sm text-muted-foreground"
                  >
                    <span
                      className="h-3.5 w-0.5 shrink-0 rounded-full bg-muted-foreground/55"
                      aria-hidden="true"
                    />
                    <button
                      type="button"
                      data-annotation-quote="true"
                      className="min-w-0 flex-1 truncate rounded-sm text-start focus-visible:keyboard-focus"
                      aria-label={t('Show annotation source')}
                      aria-description={annotation.quote}
                      title={annotation.quote}
                      onClick={() => onReveal?.(annotation)}
                    >
                      {annotation.quote}
                    </button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={disabled}
                      aria-label={t('Remove annotation')}
                      title={t('Remove annotation')}
                      onClick={() => onRemove(annotation.id)}
                    >
                      <X aria-hidden="true" />
                    </Button>
                  </DraggableAnnotationCard>
                )
              }
              const imagePoint = imagePoints.get(annotation.id)
              const hoverSourceLabel =
                annotation.kind === 'text' && annotation.source.kind === 'agent-message'
                  ? t('Agent Message')
                  : annotationSourceLabel(annotation, t)
              const hoverLabel = `${annotationChipLabel(annotation, t)} - ${hoverSourceLabel}`
              const editing = editingId === annotation.id
              return (
                <Popover
                  key={annotation.id}
                  open={editing}
                  onOpenChange={(open) => {
                    if (open) {
                      setHoveredId(undefined)
                      setEditTooltipId(undefined)
                      openEditor(annotation)
                    } else {
                      closeEditor(annotation.id)
                    }
                  }}
                >
                  <Tooltip
                    open={!editing && hoveredId === annotation.id}
                    onOpenChange={(open) => setHoveredId(open ? annotation.id : undefined)}
                  >
                    <TooltipTrigger asChild>
                      <DraggableAnnotationCard
                        annotation={annotation}
                        data-annotation-draft-chip="true"
                        data-annotation-hover-label={hoverLabel}
                        className="group relative inline-flex h-7 min-w-0 max-w-[13rem] items-center rounded-md border border-border bg-background text-xs hover:bg-muted focus-within:bg-muted"
                      >
                        <button
                          type="button"
                          data-annotation-quote="true"
                          className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch rounded-l-md px-2 text-left focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                          aria-label={t('Show annotation source')}
                          onClick={() => onReveal?.(annotation)}
                        >
                          {imagePoint ? (
                            <Image
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          ) : annotation.kind === 'pdf' ||
                            annotation.source.kind === 'project-file' ? (
                            <FileText
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          ) : (
                            <Quote
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          )}
                          <span className="truncate">{annotationChipLabel(annotation, t)}</span>
                        </button>
                        <div className="flex shrink-0 items-center pr-0.5">
                          <Tooltip
                            open={!editing && editTooltipId === annotation.id}
                            onOpenChange={(open) =>
                              setEditTooltipId(open ? annotation.id : undefined)
                            }
                          >
                            <TooltipTrigger
                              asChild
                              onFocus={(event) => {
                                if (!event.currentTarget.matches(':focus-visible'))
                                  event.preventDefault()
                              }}
                            >
                              <PopoverTrigger asChild>
                                <Button
                                  ref={(element) => {
                                    if (element) editButtons.current.set(annotation.id, element)
                                    else editButtons.current.delete(annotation.id)
                                  }}
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  disabled={disabled}
                                  aria-label={t('Edit annotation note')}
                                  className="bg-transparent"
                                >
                                  <Pencil aria-hidden="true" />
                                </Button>
                              </PopoverTrigger>
                            </TooltipTrigger>
                            <TooltipContent>{t('Edit')}</TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                disabled={disabled}
                                aria-label={t('Remove annotation')}
                                className="bg-transparent"
                                onClick={() => onRemove(annotation.id)}
                              >
                                <Trash2 aria-hidden="true" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>{t('Remove annotation')}</TooltipContent>
                          </Tooltip>
                        </div>
                      </DraggableAnnotationCard>
                    </TooltipTrigger>
                    <TooltipContent
                      data-annotation-hover-note="true"
                      className="max-w-72 truncate bg-muted text-foreground"
                    >
                      <span className="block max-w-full truncate">{hoverLabel}</span>
                    </TooltipContent>
                  </Tooltip>
                  <PopoverContent
                    data-annotation-note-editor="true"
                    side="top"
                    align="end"
                    sideOffset={8}
                    collisionPadding={12}
                    className="z-50 w-80 max-w-[calc(100vw-1.5rem)] space-y-2 border border-border bg-popover p-3 text-popover-foreground shadow-menu"
                    onCloseAutoFocus={(event) => {
                      event.preventDefault()
                    }}
                  >
                    <label className="sr-only" htmlFor={`edit-annotation-${annotation.id}`}>
                      {t('Annotation note')}
                    </label>
                    <Textarea
                      id={`edit-annotation-${annotation.id}`}
                      autoFocus
                      value={note}
                      maxLength={2_000}
                      placeholder={t('Add context for the Agent')}
                      aria-invalid={!!validationError}
                      aria-describedby={
                        validationError ? `annotation-error-${annotation.id}` : undefined
                      }
                      onChange={(event) => {
                        setNote(event.target.value)
                        setValidationError(undefined)
                      }}
                    />
                    {validationError ? (
                      <p
                        id={`annotation-error-${annotation.id}`}
                        role="alert"
                        className="text-xs text-destructive"
                      >
                        {annotation.kind === 'image-point' && !note.trim()
                          ? t('Add a note for this image annotation')
                          : annotationValidationMessage(validationError, t)}
                      </p>
                    ) : null}
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => closeEditor(annotation.id)}
                      >
                        {t('Cancel')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          const error = onUpdateNote(annotation.id, note)
                          setValidationError(error)
                          if (!error) closeEditor(annotation.id)
                        }}
                      >
                        {t('Save')}
                      </Button>
                    </div>
                  </PopoverContent>
                </Popover>
              )
            })}
          </div>
        ) : null}
      </section>
    </TooltipProvider>
  )
}

const AnnotationMessageCards = ({
  deletedDiscussionSourceId,
  annotations,
  onReveal
}: {
  deletedDiscussionSourceId?: string
  annotations: readonly Annotation[]
  onReveal?: (annotation: Annotation) => void
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  return (
    <SentAnnotationCards
      cards={sentAnnotationViews(annotations, t, deletedDiscussionSourceId)}
      placement="message"
      onActivate={
        onReveal
          ? (id) => {
              const annotation = annotations.find((candidate) => candidate.id === id)
              if (annotation) onReveal(annotation)
            }
          : undefined
      }
    />
  )
}

export { AnnotationDraftCards, AnnotationMessageCards }
