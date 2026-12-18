import {
  noticeSurfaceClassName,
  noticeCapsuleClassName,
  noticeTitleClassName,
  noticeActionClassName,
  noticeDismissClassName
} from './ui/notice-chrome'
/* Hallmark · component: action toast · genre: modern-minimal · theme: project app tokens */
/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 · contrast: project tokens · slop: pass */
import { useRef, useState, type ReactNode, type Ref } from 'react'
import { X } from 'lucide-react'

import { NoticeText } from './notice-text'
import { useNoticeCountdown } from './use-notice-countdown'

import { Alert, type AlertLevel, type AlertDismissReason } from '@/components/ui/alert'

import { cn } from '@/lib/utils'

type ActionToastProps = {
  title: string
  detail?: string
  compactMeta?: ReactNode
  level?: AlertLevel
  actionLabel?: string
  dismissLabel: string
  onAction?: () => void
  onDismiss: (reason: AlertDismissReason) => void
  autoDismissMs?: number
  className?: string
  testId?: string
}

const ActionToast = ({
  title,
  detail,
  compactMeta,
  level = 'info',
  actionLabel,
  dismissLabel,
  onAction,
  onDismiss,
  autoDismissMs,
  className,
  testId
}: ActionToastProps): React.JSX.Element => {
  const [hovered, setHovered] = useState(false)
  const [focusedWithin, setFocusedWithin] = useState(false)
  const paused = hovered || focusedWithin
  const dismissed = useRef(false)
  const dismiss = (reason: AlertDismissReason): void => {
    if (dismissed.current) return
    dismissed.current = true
    onDismiss(reason)
  }
  useNoticeCountdown(autoDismissMs || undefined, paused, () => dismiss('timeout'))

  return (
    <div
      role={detail ? undefined : 'status'}
      data-testid={testId}
      data-action-toast-compact={!detail ? true : undefined}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocusCapture={() => setFocusedWithin(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedWithin(false)
      }}
      className={cn(
        'pointer-events-auto fixed inset-x-3 top-[calc(var(--windows-titlebar-height,0px)+0.75rem)] mx-auto z-toast flex w-[min(24rem,calc(100vw-1.5rem))] max-h-[calc(100svh-var(--windows-titlebar-height,0px)-1.5rem)] flex-wrap items-start gap-3 overflow-y-auto',
        detail ? 'rounded-2xl shadow-xs' : noticeSurfaceClassName,
        !detail && [
          noticeCapsuleClassName,
          'shadow-notice w-fit max-w-[min(24rem,calc(100vw-1.5rem))]',
          compactMeta && 'flex-wrap gap-y-0'
        ],
        className
      )}
    >
      {detail ? (
        <Alert
          shadow={false}
          role="status"
          level={level}
          title={title}
          description={detail}
          actions={{
            primary: actionLabel && onAction ? { label: actionLabel, onClick: onAction } : undefined
          }}
          dismissLabel={dismissLabel}
          onDismiss={dismiss}
        />
      ) : (
        <>
          <NoticeText text={title} className={cn(noticeTitleClassName, 'font-normal')} />
          {actionLabel && onAction ? (
            <button type="button" onClick={onAction} className={noticeActionClassName}>
              {actionLabel}
            </button>
          ) : null}
          <button
            type="button"
            aria-label={dismissLabel}
            onClick={() => dismiss('user')}
            className={noticeDismissClassName}
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
          {compactMeta && (
            <div className="min-w-0 basis-full pr-2 pb-1 text-xs text-muted-foreground empty:hidden">
              {compactMeta}
            </div>
          )}
        </>
      )}
    </div>
  )
}

// One viewport-wide scroller leaves room around centered cards for their shadows to fade.
// Nested notice owners must not clip shadows; timers and event ownership stay with them.
const ActionToastStack = ({
  children,
  ref
}: {
  children?: ReactNode
  ref?: Ref<HTMLDivElement>
}): React.JSX.Element => (
  <div
    data-action-toast-stack
    ref={ref}
    className="pointer-events-none fixed inset-x-0 top-[var(--windows-titlebar-height,0px)] z-toast flex max-h-[calc(100svh-var(--windows-titlebar-height,0px))] flex-col items-center gap-2 overflow-y-auto px-3 pt-3 pb-10 [&>div]:static [&>div]:max-w-[min(24rem,100%)] [&>div:not([data-action-toast-compact])]:w-full [&>div]:shrink-0"
  >
    {children}
  </div>
)

// Bottom recovery notices share layout only; their owners retain retry and dismissal state.
const BottomNoticeStack = ({ children }: { children: ReactNode }): React.JSX.Element => (
  <div
    data-bottom-notice-stack
    className="pointer-events-none fixed right-0 bottom-0 z-toast flex max-h-svh w-[min(444px,100vw)] flex-col gap-2 overflow-y-auto p-3 [&_[data-bottom-notice]]:static [&_[data-bottom-notice]]:w-full [&_[data-bottom-notice]]:max-w-none [&_[data-bottom-notice]]:shrink-0"
  >
    {children}
  </div>
)

export { ActionToast, ActionToastStack, BottomNoticeStack }
export type { ActionToastProps }
