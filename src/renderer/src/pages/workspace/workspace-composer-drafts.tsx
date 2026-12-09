import { createContext, useContext, useState, type ReactElement, type ReactNode } from 'react'

import type { ComposerDraft, ComposerSendSnapshot } from './composer-contract'
import { createDictationDelivery } from './dictation/draft-delivery'

type RestoreFailedSend = (
  snapshot: ComposerSendSnapshot,
  preserveOnConflict?: boolean,
  boundDraftKey?: string,
  reportConflict?: boolean
) => boolean

type ComposerDraftOwner = {
  dictation: ReturnType<typeof createDictationDelivery>
  draftsRef: { current: Record<string, ComposerDraft> }
  versionsRef: { current: Record<string, number> }
  deletedDraftKeysRef: { current: Set<string> }
  clearDraftRef: { current?: (draftKey: string, expectedVersion?: number) => boolean }
  restoreFailedSendRef: { current?: RestoreFailedSend }
}

const createDraftOwner = (): ComposerDraftOwner => ({
  dictation: createDictationDelivery(),
  draftsRef: { current: {} as Record<string, ComposerDraft> },
  versionsRef: { current: {} as Record<string, number> },
  deletedDraftKeysRef: { current: new Set<string>() },
  clearDraftRef: {},
  restoreFailedSendRef: {}
})

const ComposerDraftsContext = createContext<ComposerDraftOwner | null>(null)

// Live owner survives route changes. Web refresh snapshots are saved by composer-draft-storage.
export const WorkspaceComposerDraftsProvider = ({
  children
}: {
  children?: ReactNode
}): ReactElement => {
  const parent = useContext(ComposerDraftsContext)
  // Both panes park drafts in the same collection. Live send callbacks belong to their composer.
  const [owner] = useState(() =>
    parent
      ? {
          ...createDraftOwner(),
          draftsRef: parent.draftsRef,
          versionsRef: parent.versionsRef,
          deletedDraftKeysRef: parent.deletedDraftKeysRef,
          dictation: parent.dictation
        }
      : createDraftOwner()
  )
  return <ComposerDraftsContext.Provider value={owner}>{children}</ComposerDraftsContext.Provider>
}

// The context and its hook form one small owner module.
// eslint-disable-next-line react-refresh/only-export-components
export const useWorkspaceComposerDrafts = (): ComposerDraftOwner => {
  const owner = useContext(ComposerDraftsContext)
  const [localOwner] = useState(createDraftOwner)
  return owner ?? localOwner
}
