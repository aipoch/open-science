import type { ComponentProps, PointerEvent } from 'react'
import { ResizableHandle } from './resizable'
import { cn } from '@/lib/utils'

const GRIP_HEIGHT = 48

function trackGrip(event: PointerEvent<HTMLDivElement>): void {
  const handle = event.currentTarget
  const { top, height } = handle.getBoundingClientRect()
  // Move the grip within the divider without changing the library's hit area.
  const maxOffset = Math.max(0, (height - GRIP_HEIGHT) / 2)
  const offset = Math.min(maxOffset, Math.max(-maxOffset, event.clientY - top - height / 2))
  const value = `${offset}px`
  if (handle.style.getPropertyValue('--resize-handle-offset') !== value) {
    handle.style.setProperty('--resize-handle-offset', value)
  }
}

export function VerticalResizeHandle({
  disabled,
  showDivider = true,
  ...props
}: Pick<ComponentProps<typeof ResizableHandle>, 'aria-label' | 'disabled' | 'elementRef'> & {
  showDivider?: boolean
}): React.JSX.Element {
  return (
    <ResizableHandle
      {...props}
      disabled={disabled}
      aria-hidden={disabled}
      className={cn(
        'group/vertical-resize z-20 cursor-grab! hover:cursor-grab! data-[separator=active]:cursor-grabbing! after:w-5 before:[transform:translateY(var(--resize-handle-offset,0px))] before:h-12 before:max-h-full before:w-1.5 before:bg-primary hover:before:opacity-100 focus-visible:before:opacity-100 data-[separator=active]:before:opacity-100 transition-opacity duration-200 ease-out',
        showDivider && 'bg-border shadow-[1px_0_3px_rgba(30,28,24,0.08)]',
        disabled ? 'pointer-events-none opacity-0' : 'opacity-100'
      )}
      onPointerMove={trackGrip}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        trackGrip(event)
        // Keep the drag in this document when it crosses an embedded preview.
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerLeave={(event) => event.currentTarget.style.removeProperty('--resize-handle-offset')}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-text-200 opacity-0 group-hover/vertical-resize:opacity-100 group-focus-visible/vertical-resize:opacity-100 group-data-[separator=active]/vertical-resize:opacity-100"
      />
    </ResizableHandle>
  )
}
