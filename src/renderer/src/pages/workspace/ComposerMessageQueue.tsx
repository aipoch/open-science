/* Hallmark · component: composer-message-queue · genre: modern-minimal · tone: quiet/technical
 * states: default · hover · focus · active · disabled · loading · error · success
 * contrast: pass (existing application tokens)
 */
/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V5 */
import {
  CircleAlert,
  ChevronDown,
  GripVertical,
  ListOrdered,
  Loader2,
  Pencil,
  Send,
  Trash2
} from 'lucide-react'
import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { redactSensitiveText } from '@aipoch/diagnostics'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'
import { ErrorNotice } from '@/components/error-notice'
import { InlineNotice } from '@/components/ui/inline-notice'
import { Button } from '@/components/ui/button'

import type { MessageQueueError } from './composer-contract'
import { MESSAGE_QUEUE_ANNOUNCEMENTS } from './workspace-message-queue-announcement'
import type { WorkspaceMessageQueueController } from './workspace-message-queue-controller'
import { localizeImageAnnotationSourceError } from './annotations/image-annotation-source-validation'

type ComposerMessageQueueProps = Omit<
  WorkspaceMessageQueueController,
  'lifecycle' | 'hasPendingWork'
>
type ComposerMessageQueueTriggerProps = Pick<ComposerMessageQueueProps, 'items'> & {
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
}
type ComposerMessageQueueContentProps = ComposerMessageQueueProps & { expanded: boolean }
type DropTarget = { itemId: string; edge: 'before' | 'after' }
type PointerDrag = {
  pointerId: number
  itemId: string
  startY: number
  height: number
  active: boolean
  target: DropTarget | undefined
}

const queueActionClassName =
  'relative flex h-7 shrink-0 items-center justify-center rounded-md px-1.5 text-[11px] font-medium text-text-300 transition-colors duration-150 ease-out hover:bg-bg-200 hover:text-text-000 active:translate-y-px focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:active:translate-y-0 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11'
const queueTriggerClassName =
  'relative flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] font-medium text-text-100 transition-colors duration-150 ease-out hover:bg-bg-300 hover:text-text-000 active:translate-y-px focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 motion-reduce:active:translate-y-0 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11'

const describeQueueError = (
  t: TFunction,
  error: MessageQueueError,
  messageAppended: boolean | undefined
): { message: string; detail?: string } => {
  if (error.kind === 'branch')
    return {
      message: t(
        'This queued message belongs to another message branch. Return to that branch to send it.'
      )
    }
  if (error.kind === 'edit')
    return { message: t('Clear the composer before editing this queued message.') }
  if (error.kind === 'cancel')
    return { message: t('Could not confirm that the run stopped.'), detail: error.detail }

  if (error.detail === 'Authentication required')
    return { message: t('Check your model sign-in or API key before sending this message.') }
  const annotation = localizeImageAnnotationSourceError(error.detail, t)
  if (annotation) return { message: annotation }
  if (error.detail === undefined)
    return { message: t('The conversation settings changed. Review this queued message.') }
  if (!messageAppended && error.detail === 'The queued message was not admitted.')
    return { message: t('This message is still in the queue and has not been sent.') }
  return {
    message: t('Could not confirm delivery. Check the conversation before sending again.'),
    detail: error.detail
  }
}

const queueAnnouncementText = (t: TFunction, announcement: string): string => {
  if (announcement === MESSAGE_QUEUE_ANNOUNCEMENTS.sent) return t('Queued message sent.')
  if (announcement === MESSAGE_QUEUE_ANNOUNCEMENTS.added) return t('Message added to queue.')
  if (announcement === MESSAGE_QUEUE_ANNOUNCEMENTS.movedUp) return t('Queued message moved up.')
  if (announcement === MESSAGE_QUEUE_ANNOUNCEMENTS.movedDown) {
    return t('Queued message moved down.')
  }
  if (announcement === MESSAGE_QUEUE_ANNOUNCEMENTS.reordered) {
    return t('Queued messages reordered.')
  }
  if (announcement === MESSAGE_QUEUE_ANNOUNCEMENTS.removed) return t('Queued message removed.')
  if (announcement === MESSAGE_QUEUE_ANNOUNCEMENTS.restoredForEdit) {
    return t('Queued message moved to the composer for editing.')
  }
  if (announcement === MESSAGE_QUEUE_ANNOUNCEMENTS.interrupting) {
    return t('Stopping the current run before sending the queued message.')
  }
  if (announcement === MESSAGE_QUEUE_ANNOUNCEMENTS.steering) {
    return t('Sending the queued message into the current run.')
  }
  if (announcement === MESSAGE_QUEUE_ANNOUNCEMENTS.deliveryUnconfirmed) {
    return t('Could not confirm delivery. Check the conversation before sending again.')
  }
  if (announcement === MESSAGE_QUEUE_ANNOUNCEMENTS.deferredUntilIdle) {
    return t('Queued message will send after the current run finishes.')
  }
  return ''
}

const UnconfirmedDeliveryNotice = ({ text }: { text: string }): React.JSX.Element => {
  const { t } = useTranslation()
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed'>()
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }
  }
  return (
    <ErrorNotice
      inline
      data-queue-error
      description={t('Could not confirm delivery. Check the conversation before sending again.')}
      primaryButton={{ label: t('Copy message'), onClick: () => void copy() }}
    >
      <p role="status">
        {copyStatus === 'copied'
          ? t('Copied')
          : copyStatus === 'failed'
            ? t('Could not copy details. Select the text and copy it manually.')
            : null}
      </p>
    </ErrorNotice>
  )
}

const ComposerMessageQueueTrigger = ({
  items,
  expanded,
  onExpandedChange
}: ComposerMessageQueueTriggerProps): React.JSX.Element | null => {
  const { t } = useTranslation()
  const failedCount = items.filter((item) => item.phase === 'error').length
  if (items.length === 0) return null
  const QueueIcon = failedCount && !expanded ? CircleAlert : ListOrdered

  return (
    <button
      type="button"
      className={cn(
        queueTriggerClassName,
        failedCount > 0 &&
          !expanded &&
          'text-status-warning-foreground dark:text-status-warning-dark-foreground'
      )}
      aria-expanded={expanded}
      aria-controls="composer-message-queue-list"
      onClick={() => onExpandedChange(!expanded)}
      data-testid="composer-queue-trigger"
    >
      <QueueIcon className="size-3.5" strokeWidth={2} aria-hidden="true" />
      {t('Queue ({{count}})', { count: items.length })}
      <span className="sr-only" role="status" aria-live="polite">
        {failedCount > 0 ? t('Needs attention: {{number}}', { number: failedCount }) : ''}
      </span>
      <ChevronDown
        className={cn(
          'size-3.5 transition-transform duration-150 ease-out motion-reduce:transition-none',
          expanded && 'rotate-180'
        )}
        aria-hidden="true"
      />
    </button>
  )
}

const ComposerMessageQueueContent = ({
  items,
  announcement,
  actions,
  removed = [],
  expanded
}: ComposerMessageQueueContentProps): React.JSX.Element | null => {
  const { t } = useTranslation()
  const [draggedId, setDraggedId] = useState<string>()
  const [draggedHeight, setDraggedHeight] = useState(0)
  const [dropTarget, setDropTarget] = useState<DropTarget>()
  const pointerDragRef = useRef<PointerDrag | undefined>(undefined)
  const listRef = useRef<HTMLOListElement>(null)
  const firstFailedId = items.find((item) => item.phase === 'error')?.id
  useEffect(() => {
    if (expanded && firstFailedId)
      listRef.current?.querySelector('[data-queue-error]')?.scrollIntoView?.({ block: 'nearest' })
  }, [expanded, firstFailedId])

  const showDropTarget = (next?: DropTarget): void => {
    const drag = pointerDragRef.current
    if (!drag) return
    const current = drag.target
    if (current?.itemId === next?.itemId && current?.edge === next?.edge) return
    drag.target = next
    setDropTarget(next)
  }

  const finishDrag = (): void => {
    pointerDragRef.current = undefined
    setDraggedId(undefined)
    setDraggedHeight(0)
    setDropTarget(undefined)
  }

  const showDropPosition = (itemId: string, bounds: DOMRect, clientY: number): void => {
    if (pointerDragRef.current?.itemId === itemId) {
      showDropTarget()
      return
    }
    showDropTarget({
      itemId,
      edge: clientY >= bounds.top + bounds.height / 2 ? 'after' : 'before'
    })
  }

  const movePointerDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    const drag = pointerDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (!drag.active) {
      if (Math.abs(event.clientY - drag.startY) < 6) return
      drag.active = true
      setDraggedId(drag.itemId)
      setDraggedHeight(drag.height)
    }
    event.preventDefault()
    const target = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('[data-queue-item-id]')
    if (!target?.dataset.queueItemId) {
      showDropTarget()
      return
    }
    showDropPosition(target.dataset.queueItemId, target.getBoundingClientRect(), event.clientY)
  }

  const endPointerDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    const drag = pointerDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    const target = drag.target
    if (drag.active && target) actions.moveTo(drag.itemId, target.itemId, target.edge)
    finishDrag()
  }

  if (items.length === 0 && removed.length === 0) return null

  return (
    <>
      {removed.map((item) => (
        <InlineNotice key={item.id} level={item.unavailable ? 'warning' : 'info'} role="status">
          <span>{t('Queued message removed.')}</span>
          <span className="block truncate" title={item.text}>
            {item.text || t('Attachment message')}
          </span>
          {item.unavailable ? (
            <span>
              {t('The original conversation or branch changed. Return to it before undoing.')}
            </span>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => actions.undoRemove?.(item.id)}
          >
            {t('Undo')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => actions.dismissRemoved?.(item.id)}
          >
            {t('Dismiss')}
          </Button>
        </InlineNotice>
      ))}
      {expanded ? (
        <section className="border-b border-border-200" aria-label={t('Message queue')}>
          <ol ref={listRef} id="composer-message-queue-list" className="max-h-36 overflow-y-auto">
            {items.map((item, index) => {
              const unconfirmed = item.error?.kind === 'delivery-unconfirmed'
              const failure =
                !unconfirmed &&
                item.error &&
                describeQueueError(t, item.error, item.messageAppended)
              const busy = item.phase === 'interrupting' || item.phase === 'sending'
              const preview = item.text.trim() || t('Attachment message')
              const draggedIndex = items.findIndex((candidate) => candidate.id === draggedId)
              const targetIndex = items.findIndex(
                (candidate) => candidate.id === dropTarget?.itemId
              )
              let translatedRows = 0
              if (draggedIndex >= 0 && targetIndex >= 0 && dropTarget) {
                let insertionIndex = targetIndex + (dropTarget.edge === 'after' ? 1 : 0)
                if (draggedIndex < insertionIndex) insertionIndex -= 1
                if (
                  draggedIndex < insertionIndex &&
                  index > draggedIndex &&
                  index <= insertionIndex
                ) {
                  translatedRows = -1
                } else if (
                  draggedIndex > insertionIndex &&
                  index >= insertionIndex &&
                  index < draggedIndex
                ) {
                  translatedRows = 1
                }
              }
              return (
                <li
                  key={item.id}
                  className={cn(
                    'group grid min-h-9 min-w-0 items-center gap-1 border-t border-border-200 py-1 first:border-t-0',
                    items.length > 1
                      ? 'grid-cols-[auto_minmax(0,1fr)_auto]'
                      : 'grid-cols-[minmax(0,1fr)_auto]',
                    draggedId &&
                      'transition-transform duration-150 ease-out motion-reduce:transition-none',
                    draggedId === item.id && 'opacity-25'
                  )}
                  style={{ transform: `translateY(${translatedRows * draggedHeight}px)` }}
                  data-queue-item-id={item.id}
                  data-testid="composer-queue-item"
                >
                  {items.length > 1 ? (
                    <button
                      type="button"
                      disabled={busy}
                      className={cn(
                        queueActionClassName,
                        'w-7 touch-none cursor-grab px-0 select-none active:cursor-grabbing'
                      )}
                      aria-label={t('Reorder queued message {{index}}', { index: index + 1 })}
                      title={t('Drag or use arrow keys to reorder')}
                      onPointerCancel={finishDrag}
                      onPointerDown={(event) => {
                        if (event.isPrimary === false || event.button !== 0) return
                        event.currentTarget.setPointerCapture?.(event.pointerId)
                        pointerDragRef.current = {
                          pointerId: event.pointerId,
                          itemId: item.id,
                          startY: event.clientY,
                          height:
                            event.currentTarget.closest('li')?.getBoundingClientRect().height ?? 0,
                          active: false,
                          target: undefined
                        }
                      }}
                      onPointerMove={movePointerDrag}
                      onPointerUp={endPointerDrag}
                      onKeyDown={(event) => {
                        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
                        event.preventDefault()
                        actions.move(item.id, event.key === 'ArrowUp' ? 'up' : 'down')
                      }}
                    >
                      <GripVertical className="size-3.5" strokeWidth={2} aria-hidden="true" />
                    </button>
                  ) : null}

                  <div className="min-w-0 overflow-hidden px-1">
                    <p
                      className={cn(
                        'text-[13px] leading-5 text-text-000',
                        unconfirmed
                          ? 'select-text whitespace-pre-wrap [overflow-wrap:anywhere]'
                          : 'truncate'
                      )}
                      title={preview}
                    >
                      {preview}
                    </p>
                    {item.attachmentCount > 0 ? (
                      <p className="text-[11px] leading-4 text-text-300">
                        {t('Attachments: {{count}}', { count: item.attachmentCount })}
                      </p>
                    ) : null}
                    {unconfirmed ? (
                      <UnconfirmedDeliveryNotice text={item.text} />
                    ) : failure ? (
                      <div className="text-[11px] leading-4 text-status-warning-foreground dark:text-status-warning-dark-foreground">
                        {failure.detail ? (
                          <details>
                            <summary
                              data-queue-error
                              className="cursor-pointer"
                              title={t('Error details')}
                            >
                              {failure.message}
                            </summary>
                            <p className="mt-1 whitespace-pre-wrap break-words text-text-300">
                              {redactSensitiveText(failure.detail)}
                            </p>
                          </details>
                        ) : (
                          <p data-queue-error>{failure.message}</p>
                        )}
                      </div>
                    ) : item.deferredUntilIdle ? (
                      <p className="mt-0.5 text-[11px] leading-4 text-text-300">
                        {t('Queued message will send after the current run finishes.')}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex items-center justify-end gap-0.5">
                    <button
                      type="button"
                      className={cn(queueActionClassName, 'gap-1 whitespace-nowrap')}
                      disabled={busy || unconfirmed}
                      aria-busy={busy || undefined}
                      aria-label={
                        item.phase === 'interrupting'
                          ? t('Stopping…')
                          : item.phase === 'sending'
                            ? t('Sending…')
                            : t('Send now')
                      }
                      onClick={() => void actions.sendNow(item.id)}
                    >
                      {busy ? (
                        <Loader2
                          className="size-3.5 animate-spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      ) : (
                        <Send className="size-3.5" strokeWidth={2} aria-hidden="true" />
                      )}
                      <span className="hidden whitespace-nowrap sm:inline">
                        {item.phase === 'interrupting'
                          ? t('Stopping…')
                          : item.phase === 'sending'
                            ? t('Sending…')
                            : t('Send now')}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={cn(queueActionClassName, 'w-7 px-0')}
                      disabled={busy || unconfirmed}
                      aria-label={t('Edit queued message {{index}}', { index: index + 1 })}
                      title={t('Edit queued message')}
                      onClick={() => actions.edit(item.id)}
                    >
                      <Pencil className="size-3.5" strokeWidth={2} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={cn(queueActionClassName, 'w-7 px-0')}
                      disabled={busy}
                      aria-label={t('Remove queued message {{index}}', { index: index + 1 })}
                      title={t('Remove queued message')}
                      onClick={() => actions.remove(item.id)}
                    >
                      <Trash2 className="size-3.5" strokeWidth={2} aria-hidden="true" />
                    </button>
                  </div>
                </li>
              )
            })}
          </ol>
        </section>
      ) : null}

      <span className="sr-only" aria-live="polite">
        {queueAnnouncementText(t, announcement)}
      </span>
    </>
  )
}

export { ComposerMessageQueueContent, ComposerMessageQueueTrigger }
