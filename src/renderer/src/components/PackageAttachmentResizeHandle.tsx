import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'

export function PackageAttachmentResizeHandle({
  controls,
  min,
  max,
  height,
  step,
  className,
  getHeight,
  onResize,
  onDragChange
}: {
  controls: string
  min: number
  max: number
  height: number
  step: number
  className?: string
  getHeight?: () => number
  onResize: (height: number) => void
  onDragChange?: (handle: HTMLElement | null) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const drag = useRef<{ pointerId: number; y: number; height: number }>(null)
  const onDragChangeRef = useRef(onDragChange)
  useEffect(() => {
    onDragChangeRef.current = onDragChange
  }, [onDragChange])
  useEffect(
    () => () => {
      if (drag.current) onDragChangeRef.current?.(null)
    },
    []
  )
  const finishDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = null
    onDragChange?.(null)
  }
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={t('Resize attachments panel')}
      aria-orientation="horizontal"
      aria-controls={controls}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={height}
      aria-valuetext={`${height}px`}
      className={cn(
        'group mx-auto grid h-5 w-24 cursor-ns-resize touch-none select-none place-items-center rounded-full outline-none focus-visible:keyboard-focus [@media(pointer:coarse)]:h-11',
        className
      )}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = {
          pointerId: event.pointerId,
          y: event.clientY,
          height: getHeight?.() ?? height
        }
        onDragChange?.(event.currentTarget)
      }}
      onPointerMove={(event) => {
        const start = drag.current
        if (start?.pointerId === event.pointerId) onResize(start.height + event.clientY - start.y)
      }}
      onPointerCancel={finishDrag}
      onPointerUp={finishDrag}
      onLostPointerCapture={finishDrag}
      onKeyDown={(event) => {
        if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault()
          onResize(event.key === 'Home' ? min : max)
          return
        }
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        onResize((getHeight?.() ?? height) + (event.key === 'ArrowDown' ? step : -step))
      }}
    >
      <span
        aria-hidden="true"
        className="h-1 w-12 rounded-full bg-muted-foreground/40 transition-colors group-hover:bg-muted-foreground group-focus-visible:bg-muted-foreground group-active:bg-foreground"
      />
    </div>
  )
}
