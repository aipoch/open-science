import * as React from 'react'
import { Dialog as DialogPrimitive } from 'radix-ui'

import { DialogResizeHandles, type DialogSize } from './dialog-resize'
import { useChildLayerDismissalGuard } from './use-child-layer-dismissal-guard'

import { OverlayLayerProvider, useOverlayLayer } from './overlay-layer'

const minimumSize = { width: 360, height: 240 }

function Root({
  layer,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root> & { layer?: number }): React.JSX.Element {
  const parentLayer = useOverlayLayer()
  return (
    <OverlayLayerProvider value={layer ?? parentLayer + 20}>
      <DialogPrimitive.Root {...props} />
    </OverlayLayerProvider>
  )
}
function Overlay({
  style,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>): React.JSX.Element {
  const layer = useOverlayLayer()
  return <DialogPrimitive.Overlay {...props} style={{ ...style, zIndex: layer }} />
}

function Content({
  ref,
  style,
  children,
  asChild,
  resizable = false,
  resizeResetKey,
  onInteractOutside,
  onEscapeKeyDown,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  resizable?: boolean
  resizeResetKey?: string
}): React.JSX.Element {
  const layer = useOverlayLayer()
  const {
    contentRef,
    setContentRef,
    onInteractOutside: guardChildDismissal
  } = useChildLayerDismissalGuard(ref)
  const [size, setSize] = React.useState<DialogSize & { resizable: boolean; key?: string }>({
    resizable,
    key: resizeResetKey
  })
  const [dragging, setDragging] = React.useState(false)
  if (size.resizable !== resizable || size.key !== resizeResetKey) {
    setSize({ resizable, key: resizeResetKey })
    setDragging(false)
  }
  const { width, height } = resizable && size.key === resizeResetKey ? size : {}
  const maxWidth = 'calc(100vw - 2rem)'
  const maxHeight = 'var(--windows-content-max-height, calc(100svh - 2rem))'
  const handles = resizable && (
    <DialogResizeHandles
      key={resizeResetKey}
      minimumSize={minimumSize}
      panelRef={contentRef}
      onResize={(axis, value) =>
        setSize((current) => (current[axis] === value ? current : { ...current, [axis]: value }))
      }
      onDraggingChange={setDragging}
    />
  )
  let content = children
  if (resizable) {
    if (asChild && React.isValidElement<{ children?: React.ReactNode }>(children)) {
      content = React.cloneElement(
        children,
        undefined,
        <>
          {children.props.children}
          {handles}
        </>
      )
    } else {
      content = (
        <>
          {children}
          {handles}
        </>
      )
    }
  }
  return (
    <DialogPrimitive.Content
      {...props}
      asChild={asChild}
      ref={setContentRef}
      data-dialog-resizable={resizable ? '' : undefined}
      data-dialog-manual-height={height === undefined ? undefined : ''}
      style={{
        ...style,
        zIndex: layer,
        ...(resizable && {
          minWidth: `min(${minimumSize.width}px, ${maxWidth})`,
          minHeight: `min(${minimumSize.height}px, ${maxHeight})`
        }),
        ...(width !== undefined && { width, maxWidth }),
        ...(height !== undefined && { height, maxHeight }),
        ...(resizable && (dragging || height !== undefined) && { transitionProperty: 'none' })
      }}
      onEscapeKeyDown={(event) => {
        // Guard before caller effects as well as Radix's default dismissal.
        if (event.isComposing) {
          event.preventDefault()
          return
        }
        onEscapeKeyDown?.(event)
      }}
      onInteractOutside={(event) => {
        guardChildDismissal(event)
        onInteractOutside?.(event)
      }}
    >
      {content}
    </DialogPrimitive.Content>
  )
}

// Keep Radix's API and behavior, with composition and child-layer protection at every
// Dialog boundary. Callers still own styles and any stricter dismissal policy.
const Trigger = DialogPrimitive.Trigger
const Close = DialogPrimitive.Close
const Portal = DialogPrimitive.Portal
const Title = DialogPrimitive.Title
const Description = DialogPrimitive.Description

export { Root, Trigger, Close, Portal, Overlay, Title, Description, Content }
