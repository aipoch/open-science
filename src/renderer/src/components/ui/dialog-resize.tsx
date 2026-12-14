import { useEffect, useRef, type ReactNode, type PointerEvent, type RefObject } from 'react'
import { Minus, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'
import { Button } from './button'
import { Popover, PopoverPanel, PopoverTrigger } from './popover'

type Axis = 'width' | 'height'
type Edge = 'left' | 'right' | 'top' | 'bottom'
export type DialogSize = Partial<Record<Axis, number>>

const edgePlacement = {
  left: { axis: 'width', sign: -1, placement: 'inset-y-12 left-0 w-2', popover: 'right' },
  right: { axis: 'width', sign: 1, placement: 'inset-y-12 right-0 w-2', popover: 'left' },
  top: { axis: 'height', sign: -1, placement: 'inset-x-14 top-0 h-2', popover: 'bottom' },
  bottom: { axis: 'height', sign: 1, placement: 'inset-x-14 bottom-0 h-2', popover: 'top' }
} as const

const resizeStep = 32

function availableSize(panel: HTMLElement, axis: Axis): number {
  const win = panel.ownerDocument.defaultView!
  const root = win.getComputedStyle(panel.ownerDocument.documentElement)
  const gutter = 2 * (parseFloat(root.fontSize) || 16)
  const viewport =
    axis === 'width'
      ? win.innerWidth
      : win.innerHeight - (parseFloat(root.getPropertyValue('--windows-titlebar-height')) || 0)
  return Math.max(0, viewport - gutter)
}

function DialogResizeHandle({
  edge,
  label,
  decreaseLabel,
  increaseLabel,
  minimum,
  panelRef,
  onResize,
  onDraggingChange
}: {
  edge: Edge
  label: string
  decreaseLabel: string
  increaseLabel: string
  minimum: number
  panelRef: RefObject<HTMLDivElement | null>
  onResize: (axis: Axis, value: number) => void
  onDraggingChange: (dragging: boolean) => void
}): React.JSX.Element {
  const { axis, sign, placement, popover } = edgePlacement[edge]
  const horizontal = axis === 'width'
  const handleRef = useRef<HTMLButtonElement>(null)
  const drag = useRef<{
    pointerId: number
    initial: number
    x: number
    y: number
    delta: number
  } | null>(null)
  const moved = useRef(false)
  useEffect(
    () => () => {
      if (drag.current) onDraggingChange(false)
    },
    [onDraggingChange]
  )

  const resize = (value: number): void => {
    const panel = panelRef.current
    if (!panel) return
    const maximum = availableSize(panel, axis)
    onResize(axis, Math.round(Math.min(maximum, Math.max(minimum, value))))
  }
  const step = (delta: number): void => {
    const panel = panelRef.current
    if (panel) resize((horizontal ? panel.offsetWidth : panel.offsetHeight) + delta)
  }
  const finishDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = null
    onDraggingChange(false)
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          ref={handleRef}
          type="button"
          data-dialog-resize-edge={edge}
          aria-label={label}
          aria-keyshortcuts={
            horizontal ? 'ArrowLeft ArrowRight Home End' : 'ArrowUp ArrowDown Home End'
          }
          className={cn(
            'group/resize absolute z-10 grid touch-none select-none place-items-center rounded-md outline-none focus-visible:keyboard-focus focus-visible:-outline-offset-2',
            horizontal ? 'cursor-ew-resize' : 'cursor-ns-resize',
            placement
          )}
          onPointerDown={(event) => {
            const panel = panelRef.current
            if (!panel || !event.isPrimary || event.button !== 0) return
            event.currentTarget.setPointerCapture(event.pointerId)
            moved.current = false
            drag.current = {
              pointerId: event.pointerId,
              initial: horizontal ? panel.offsetWidth : panel.offsetHeight,
              x: event.clientX,
              y: event.clientY,
              delta: 0
            }
          }}
          onPointerMove={(event) => {
            const start = drag.current
            if (start?.pointerId !== event.pointerId) return
            const dx = event.clientX - start.x
            const dy = event.clientY - start.y
            if (!moved.current && Math.max(Math.abs(dx), Math.abs(dy)) < 2) return
            moved.current = true
            const delta = horizontal ? dx : dy
            if (delta === start.delta) return
            start.delta = delta
            onDraggingChange(true)
            // Growing both sides keeps the opposite edge equidistant from the center.
            resize(start.initial + 2 * sign * delta)
          }}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onLostPointerCapture={finishDrag}
          onClick={(event) => {
            // Captured pointer-up can produce a click even after crossing the backdrop.
            if (moved.current && event.detail !== 0) event.preventDefault()
            moved.current = false
          }}
          onKeyDown={(event) => {
            switch (event.key) {
              case 'Home':
                resize(minimum)
                break
              case 'End':
                resize(Infinity)
                break
              case horizontal ? 'ArrowLeft' : 'ArrowUp':
                step(-sign * resizeStep)
                break
              case horizontal ? 'ArrowRight' : 'ArrowDown':
                step(sign * resizeStep)
                break
              default:
                return
            }
            event.preventDefault()
          }}
        >
          <span
            aria-hidden="true"
            className={cn(
              'pointer-events-none rounded-full bg-muted-foreground/60 opacity-0 group-hover/resize:opacity-100 group-focus-visible/resize:opacity-100 group-active/resize:opacity-100 group-aria-expanded/resize:opacity-100 pointer-coarse:opacity-60',
              horizontal ? 'h-8 w-1' : 'h-1 w-8'
            )}
          />
        </button>
      </PopoverTrigger>
      <PopoverPanel
        aria-label={label}
        layout="custom"
        side={popover}
        onCloseAutoFocus={(event) => {
          const panel = panelRef.current
          if (panel && !panel.contains(panel.ownerDocument.activeElement)) {
            event.preventDefault()
            handleRef.current?.focus({ preventScroll: true })
          }
        }}
      >
        <div className="flex gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={decreaseLabel}
            onClick={() => step(-resizeStep)}
          >
            <Minus aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={increaseLabel}
            onClick={() => step(resizeStep)}
          >
            <Plus aria-hidden="true" />
          </Button>
        </div>
      </PopoverPanel>
    </Popover>
  )
}

export function DialogResizeHandles({
  minimumSize,
  ...props
}: Pick<
  React.ComponentProps<typeof DialogResizeHandle>,
  'panelRef' | 'onResize' | 'onDraggingChange'
> & { minimumSize: Record<Axis, number> }): ReactNode {
  const { t } = useTranslation()
  const labels: Record<Edge, string> = {
    left: t('Resize dialog from the left'),
    right: t('Resize dialog from the right'),
    top: t('Resize dialog from the top'),
    bottom: t('Resize dialog from the bottom')
  }
  const width = {
    decreaseLabel: t('Decrease dialog width'),
    increaseLabel: t('Increase dialog width')
  }
  const height = {
    decreaseLabel: t('Decrease dialog height'),
    increaseLabel: t('Increase dialog height')
  }
  return (Object.keys(edgePlacement) as Edge[]).map((edge) => (
    <DialogResizeHandle
      key={edge}
      edge={edge}
      label={labels[edge]}
      minimum={minimumSize[edgePlacement[edge].axis]}
      {...(edgePlacement[edge].axis === 'width' ? width : height)}
      {...props}
    />
  ))
}
