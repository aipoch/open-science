import { useEffect, useRef, useState } from 'react'
import { TransformComponent, TransformWrapper, useControls } from 'react-zoom-pan-pinch'
import type { ReactZoomPanPinchRef } from 'react-zoom-pan-pinch'

import { ZoomControls } from '@/components/ui/zoom-controls'
import {
  INTERFACE_SCALE_SHORTCUT_EVENT,
  type InterfaceScaleShortcut
} from '../../../../../../shared/interface-scale'

const PDF_KEYBOARD_ZOOM_STEP = 0.25

const prefersReducedMotion = (): boolean =>
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

const PreviewZoomControls = ({
  reduceMotion,
  tooltipClassName
}: {
  reduceMotion: boolean
  tooltipClassName?: string
}): React.JSX.Element => {
  const { zoomIn, zoomOut, setTransform } = useControls()
  return (
    <div
      data-pdf-zoom-controls
      className="absolute bottom-3 right-3 z-10 flex gap-1 rounded-md border border-border-300/50 bg-bg-000/90 p-1 shadow-sm backdrop-blur"
    >
      <ZoomControls
        onZoomIn={() => zoomIn()}
        onZoomOut={() => zoomOut()}
        onReset={() => setTransform(0, 0, 1, reduceMotion ? 0 : undefined)}
        tooltipClassName={tooltipClassName}
      />
    </div>
  )
}

const KeyboardZoomShortcutBridge = ({
  children
}: {
  children: React.ReactNode
}): React.JSX.Element => {
  const surfaceRef = useRef<HTMLDivElement>(null)
  const { zoomIn, zoomOut, setTransform } = useControls()

  useEffect(() => {
    const surface = surfaceRef.current
    if (!surface) return

    const handleShortcut = (event: Event): void => {
      const target = event.target
      if (!(target instanceof Element) || target.closest('[data-pdf-zoom-controls]')) return
      const shortcut = (event as CustomEvent<InterfaceScaleShortcut>).detail
      if (shortcut === 'increase') zoomIn(PDF_KEYBOARD_ZOOM_STEP)
      else if (shortcut === 'decrease') zoomOut(PDF_KEYBOARD_ZOOM_STEP)
      else if (shortcut === 'reset') setTransform(0, 0, 1, 0)
      else return
      event.preventDefault()
    }

    surface.addEventListener(INTERFACE_SCALE_SHORTCUT_EVENT, handleShortcut)
    return () => surface.removeEventListener(INTERFACE_SCALE_SHORTCUT_EVENT, handleShortcut)
  }, [setTransform, zoomIn, zoomOut])

  return (
    <div
      ref={surfaceRef}
      data-pdf-keyboard-zoom-surface
      tabIndex={0}
      className="size-full outline-none"
      onPointerDown={(event) => {
        if (event.button === 0 && event.isPrimary)
          event.currentTarget.focus({ preventScroll: true })
      }}
    >
      {children}
    </div>
  )
}

const ZoomablePreview = ({
  children,
  tooltipClassName,
  panningDisabled = false,
  cursorMode = 'grab',
  viewRef,
  initialTransform,
  onTransformEnd,
  keyboardZoom = false
}: {
  children: React.ReactNode
  tooltipClassName?: string
  panningDisabled?: boolean
  cursorMode?: 'grab' | 'crosshair' | 'grab-when-zoomed'
  viewRef?: React.Ref<ReactZoomPanPinchRef>
  initialTransform?: { scale: number; positionX: number; positionY: number }
  onTransformEnd?: (state: { scale: number; positionX: number; positionY: number }) => void
  keyboardZoom?: boolean
}): React.JSX.Element => {
  const reduceMotion = prefersReducedMotion()
  const [zoomed, setZoomed] = useState((initialTransform?.scale ?? 1) > 1)
  const callback = useRef(onTransformEnd)
  useEffect(() => {
    callback.current = onTransformEnd
  }, [onTransformEnd])
  const pending = useRef<{ scale: number; positionX: number; positionY: number } | undefined>(
    undefined
  )
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const flush = (): void => {
    clearTimeout(timer.current)
    if (pending.current) callback.current?.(pending.current)
    pending.current = undefined
  }
  useEffect(() => () => flush(), [])
  const cursorClass =
    cursorMode === 'crosshair'
      ? 'cursor-crosshair'
      : cursorMode === 'grab-when-zoomed' && !zoomed
        ? 'cursor-default'
        : 'cursor-grab active:cursor-grabbing'

  return (
    <TransformWrapper
      ref={viewRef}
      onInit={(ref) => {
        if (initialTransform)
          ref.setTransform(
            initialTransform.positionX,
            initialTransform.positionY,
            initialTransform.scale,
            0
          )
      }}
      onTransform={({ state }) => {
        if (cursorMode === 'grab-when-zoomed' && zoomed !== state.scale > 1)
          setZoomed(state.scale > 1)
        if (!callback.current) return
        pending.current = {
          scale: state.scale,
          positionX: state.positionX,
          positionY: state.positionY
        }
        clearTimeout(timer.current)
        timer.current = setTimeout(flush, 120)
      }}
      minScale={1}
      maxScale={8}
      centerOnInit={!initialTransform}
      zoomAnimation={{ disabled: reduceMotion }}
      doubleClick={{
        disabled: panningDisabled,
        mode: 'reset',
        animationTime: reduceMotion ? 0 : undefined
      }}
      wheel={{
        step: 0.2,
        activationKeys: (keys) => keys.includes('Control') || keys.includes('Meta')
      }}
      panning={{ velocityDisabled: true, disabled: panningDisabled }}
    >
      <PreviewZoomControls reduceMotion={reduceMotion} tooltipClassName={tooltipClassName} />
      {keyboardZoom ? (
        <KeyboardZoomShortcutBridge>
          <TransformComponent wrapperClass={`!size-full ${cursorClass}`} contentClass="!size-full">
            {children}
          </TransformComponent>
        </KeyboardZoomShortcutBridge>
      ) : (
        <TransformComponent wrapperClass={`!size-full ${cursorClass}`} contentClass="!size-full">
          {children}
        </TransformComponent>
      )}
    </TransformWrapper>
  )
}

export { ZoomablePreview }
