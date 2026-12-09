import { createContext } from 'react'

export const VideoPreviewPresentation = createContext<{
  expanded: boolean
  toggle: () => void
} | null>(null)
