import { useCallback, useEffect, useRef, useState } from 'react'

const HIDE_DELAY_MS = 3000

export function useVideoControlsVisibility(
  playing: boolean,
  held: boolean,
  onHide?: () => void
): {
  visible: boolean
  reveal: () => void
} {
  const [hidden, setHidden] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const autoHide = playing && !held
  if (!autoHide && hidden) setHidden(false)

  const restartTimer = useCallback(() => {
    window.clearTimeout(timer.current)
    if (autoHide) {
      timer.current = window.setTimeout(() => {
        onHide?.()
        setHidden(true)
      }, HIDE_DELAY_MS)
    }
  }, [autoHide, onHide])

  useEffect(() => {
    restartTimer()
    return () => window.clearTimeout(timer.current)
  }, [restartTimer])

  return {
    visible: !hidden || !autoHide,
    reveal: () => {
      setHidden(false)
      restartTimer()
    }
  }
}
