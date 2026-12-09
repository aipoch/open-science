import { createStore, type StoreApi } from 'zustand/vanilla'
import type { ComposerDraft } from '../composer-contract'
import type { ComposerCaretPosition, ComposerDoc } from '../composer/composer-doc'

export type DictationTarget = {
  scope: string
  projectId: string
  draftKey: string
  hasLeft: () => boolean
  exists: () => boolean
  matchesParked: (draft: ComposerDraft) => boolean
  changeDoc: (doc: ComposerDoc, caret?: ComposerCaretPosition) => void
}

export type DictationResult = {
  draftKey: string
  scope: string
  original: ComposerDoc
  caret: ComposerCaretPosition
  version: number
  epoch: object
  text: string
  failed?: boolean
  manualOnly?: boolean
}

// Results that cannot safely modify a draft are offered only in their original composer.
type DictationDelivery = {
  pending: StoreApi<readonly DictationResult[]>
  // The returning controller owns the undo stack. Associate the edit with its exact
  // parked document, not the currently active session or a persistable draft field.
  parkedUndo: WeakMap<ComposerDoc, { before: ComposerDoc; caret: ComposerCaretPosition }>
  epoch(key: string): object
  reset(key: string, deleted?: boolean): void
  take(row: DictationResult): boolean
}

export function createDictationDelivery(): DictationDelivery {
  const pending = createStore<readonly DictationResult[]>(() => [])
  const epochs = new Map<string, object>()
  return {
    pending,
    parkedUndo: new WeakMap(),
    epoch(key: string) {
      if (!epochs.has(key)) epochs.set(key, {})
      return epochs.get(key)!
    },
    reset(key: string, deleted = false) {
      epochs.delete(key)
      if (deleted) pending.setState((rows) => rows.filter((row) => row.draftKey !== key), true)
    },
    take(row: DictationResult) {
      if (!pending.getState().includes(row)) return false
      pending.setState((rows) => rows.filter((entry) => entry !== row), true)
      return true
    }
  }
}
