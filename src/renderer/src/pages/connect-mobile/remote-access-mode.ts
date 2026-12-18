import type { TFunction } from 'i18next'
import { useState } from 'react'
import type { RemoteAccessMode, RemoteAccessSnapshot } from '../../../../shared/remote-access'

export const lifecycleLabel = (snapshot: RemoteAccessSnapshot, t: TFunction): string => {
  if (snapshot.lifecycle === 'starting') return t('Starting…')
  if (snapshot.lifecycle === 'stopping') return t('Stopping…')
  if (snapshot.mode === 'off' && !snapshot.enabled && snapshot.lifecycle !== 'running')
    return t('Remote access is off')
  if (!snapshot.enabled || snapshot.lifecycle !== 'running') return t('Needs attention')
  if (snapshot.mode === 'lan') return t('WiFi access is on')
  if (snapshot.mode === 'pinggy') return t('Internet access is on (Pinggy)')
  if (snapshot.mode === 'remoteit') return t('App access is on')
  if (snapshot.mode === 'remoteit-public') return t('Browser access is on')
  return t('Needs attention')
}

// Arrow keys explore the available routes. Activation is explicit because
// changing the selection immediately starts or stops sharing this computer.
export const useModeNavigation = (
  selected: RemoteAccessMode | undefined,
  modes: readonly RemoteAccessMode[]
): ((mode: RemoteAccessMode) => React.HTMLAttributes<HTMLElement>) => {
  const [focused, setFocused] = useState<RemoteAccessMode>()
  const tabStop = focused ?? (selected && modes.includes(selected) ? selected : modes[0])
  return (mode: RemoteAccessMode) => ({
    tabIndex: tabStop === mode ? 0 : -1,
    onFocus: () => setFocused(mode),
    onBlur: () => setFocused(undefined),
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const { key, currentTarget } = event
      if (key === 'Enter' && currentTarget instanceof HTMLInputElement) {
        event.preventDefault()
        currentTarget.click()
        return
      }
      const step =
        key === 'ArrowRight' || key === 'ArrowDown'
          ? 1
          : key === 'ArrowLeft' || key === 'ArrowUp'
            ? -1
            : 0
      if (!step) return
      event.preventDefault()
      const radios = currentTarget
        .closest('[role="radiogroup"]')
        ?.querySelectorAll<HTMLElement>('button[role="radio"]:enabled, input[type="radio"]:enabled')
      if (!radios?.length) return
      const index = Array.from(radios).indexOf(currentTarget)
      radios[(index + step + radios.length) % radios.length].focus()
    }
  })
}
