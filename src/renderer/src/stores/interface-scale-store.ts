import { create } from 'zustand'

import {
  applyInterfaceScale,
  INTERFACE_SCALE_STORAGE_KEY,
  persistInterfaceScale,
  resolveInterfaceScale,
  type InterfaceScale
} from '@/lib/interface-scale'
import {
  INTERFACE_SCALE_SHORTCUT_EVENT,
  resolveInterfaceScaleShortcut
} from '../../../shared/interface-scale'

type InterfaceScaleStore = {
  scale: InterfaceScale
  setScale: (scale: InterfaceScale) => void
}

const initialScale = resolveInterfaceScale()

export const useInterfaceScaleStore = create<InterfaceScaleStore>((set) => {
  const applyPreference = (scale: InterfaceScale): void => {
    void applyInterfaceScale(scale)
    set({ scale })
  }

  const onStorage = (event: StorageEvent): void => {
    if (
      event.storageArea !== localStorage ||
      (event.key !== null && event.key !== INTERFACE_SCALE_STORAGE_KEY)
    )
      return

    applyPreference(resolveInterfaceScale())
  }

  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
  const removeInterfaceScaleShortcut =
    typeof window !== 'undefined'
      ? window.api?.window?.onInterfaceScaleShortcut?.((scale) => {
          applyPreference(scale)
          persistInterfaceScale(scale)
        })
      : undefined
  const removeShortcut =
    typeof window !== 'undefined'
      ? window.api?.window?.onInterfaceScaleShortcutIntent?.((shortcut) => {
          const target = document.activeElement
          const event = new CustomEvent(INTERFACE_SCALE_SHORTCUT_EVENT, {
            bubbles: true,
            cancelable: true,
            detail: shortcut
          })
          if (target instanceof HTMLElement) target.dispatchEvent(event)
          if (event.defaultPrevented) return

          const next = resolveInterfaceScaleShortcut(resolveInterfaceScale(), shortcut)
          applyPreference(next)
          persistInterfaceScale(next)
        })
      : undefined
  if (typeof window !== 'undefined')
    void window.api?.window?.announceInterfaceScaleShortcutReady?.()
  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      window.removeEventListener('storage', onStorage)
      removeInterfaceScaleShortcut?.()
      removeShortcut?.()
    })
  }

  return {
    scale: initialScale,
    setScale: (scale) => {
      applyPreference(scale)
      persistInterfaceScale(scale)
    }
  }
})
