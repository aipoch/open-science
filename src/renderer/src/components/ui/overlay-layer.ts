import * as React from 'react'
import {
  registerBlockingOverlay,
  subscribeBlockingOverlays,
  hasActiveInlineModalInside,
  hasOpenRegisteredBlockingOverlay,
  type BlockingOverlayEntry
} from '@/lib/global-observer-skip'

// Portals retain this React scope even when mounted under document.body.
// Each modal advances by 20; its menus/tooltips use the intermediate +10 layer.
const OverlayLayerContext = React.createContext(40)
export const OverlayLayerProvider = OverlayLayerContext.Provider
export const useOverlayLayer = (): number => React.useContext(OverlayLayerContext)

// Lifecycle decisions stay above workspace portals, with the quit confirmation last.
export const desktopRecoveryLayer = 220
export const closeConfirmationLayer = 240

export {
  registerBlockingOverlay,
  subscribeBlockingOverlays,
  hasActiveInlineModalInside,
  hasOpenRegisteredBlockingOverlay,
  type BlockingOverlayEntry
}

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? React.useLayoutEffect : React.useEffect

export const useBlockingOverlaySurface = (
  ref: React.RefObject<HTMLElement | null>,
  active: boolean,
  options?: { inlineModal?: boolean }
): void => {
  const inlineModal = Boolean(options?.inlineModal)
  useIsomorphicLayoutEffect(() => {
    if (!active) return
    return registerBlockingOverlay({ element: ref.current, inlineModal })
  }, [ref, active, inlineModal])
}
