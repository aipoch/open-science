import { useContext, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react'
import { LiteratureRowNumbers } from './literature-row-numbers'
import {
  isLiteratureItemSelected,
  type LiteratureSelectionSnapshot,
  type LiteratureSelectionStore
} from './literature-selection'

export const LiteratureSelectionBoundary = ({
  children,
  store
}: Readonly<{
  children: (snapshot: LiteratureSelectionSnapshot) => ReactNode
  store: LiteratureSelectionStore
}>): React.JSX.Element => {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return <>{children(snapshot)}</>
}

const isRowSelectionGesture = (event: MouseEvent<HTMLTableRowElement>): boolean => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    !(event.shiftKey || event.ctrlKey || event.metaKey) ||
    !(event.target instanceof Element) ||
    !event.currentTarget.contains(event.target)
  ) {
    return false
  }
  const control = event.target.closest(
    'button, a, input, textarea, select, label, [role="button"], [role="link"], [role="checkbox"], [role="combobox"], [role="menuitem"], [role="textbox"], [role="switch"], [role="slider"], [role="spinbutton"], [contenteditable]:not([contenteditable="false"])'
  )
  return !control || control.hasAttribute('data-literature-selection-title')
}

export const LiteratureSelectionRow = ({
  children,
  className,
  disabled,
  itemId,
  store
}: Readonly<{
  children: ReactNode
  className: string
  disabled: boolean
  itemId: string
  store: LiteratureSelectionStore
}>): React.JSX.Element => {
  const rowNumbers = useContext(LiteratureRowNumbers)
  return (
    <tr
      className={className}
      onMouseDownCapture={(event) => {
        if (isRowSelectionGesture(event)) event.preventDefault()
      }}
      onClickCapture={(event) => {
        if (!isRowSelectionGesture(event)) return
        event.preventDefault()
        event.stopPropagation()
        if (!disabled) store.toggle(itemId, event.shiftKey ? [...rowNumbers.keys()] : undefined)
      }}
    >
      {children}
    </tr>
  )
}

export const LiteratureSelectionCheckbox = ({
  className,
  disabled,
  itemId,
  label,
  store
}: Readonly<{
  className?: string
  disabled?: boolean
  itemId: string
  label: string
  store: LiteratureSelectionStore
}>): React.JSX.Element => {
  const rowNumbers = useContext(LiteratureRowNumbers)
  const selected = useSyncExternalStore(
    store.subscribe,
    () => isLiteratureItemSelected(store.getSnapshot(), itemId),
    () => isLiteratureItemSelected(store.getSnapshot(), itemId)
  )
  return (
    <input
      type="checkbox"
      data-literature-selection=""
      checked={selected}
      disabled={disabled}
      onMouseDown={(event) => {
        if (event.button === 0 && (event.shiftKey || event.ctrlKey || event.metaKey)) {
          event.preventDefault()
        }
      }}
      onChange={({ nativeEvent }) => {
        const extend = nativeEvent instanceof MouseEvent && nativeEvent.shiftKey
        store.toggle(itemId, extend ? [...rowNumbers.keys()] : undefined)
      }}
      aria-label={label}
      className={className}
    />
  )
}

export const LiteratureSelectPageCheckbox = ({
  className,
  disabled,
  itemIds,
  label,
  store
}: Readonly<{
  className?: string
  disabled?: boolean
  itemIds: readonly string[]
  label: string
  store: LiteratureSelectionStore
}>): React.JSX.Element => {
  const selectedCount = useSyncExternalStore(
    store.subscribe,
    () => {
      const snapshot = store.getSnapshot()
      return itemIds.filter((itemId) => isLiteratureItemSelected(snapshot, itemId)).length
    },
    () => 0
  )
  const allSelected = itemIds.length > 0 && selectedCount === itemIds.length
  const mixed = selectedCount > 0 && !allSelected
  return (
    <input
      ref={(input) => {
        if (input) input.indeterminate = mixed
      }}
      type="checkbox"
      checked={allSelected}
      disabled={disabled}
      onChange={() => {
        if (allSelected) store.clear()
        // In all-matching mode the store tracks exclusions, so remove only this page's IDs.
        else if (store.getSnapshot().allMatchingSelected) store.removeItems(itemIds)
        else store.replace(itemIds)
      }}
      aria-label={label}
      className={className}
    />
  )
}
