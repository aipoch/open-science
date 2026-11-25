import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef } from 'react'

import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import type { TextAnnotation } from '../../../../../../shared/annotation-contract'
import { useNavigationStore } from '@/stores/navigation-store'
import { useProjectStore } from '@/stores/project-store'
import { useSessionStore, type ChatSession } from '@/stores/session-store'
import { requestComposerFocus } from '../../composer-focus-events'

type ManuscriptFile = Pick<
  PreviewFileItem,
  'path' | 'name' | 'sessionId' | 'managedFileId' | 'selectedVersionId' | 'source'
>
type ManuscriptAskAI = {
  projectId: string
  sessionId: string
  appendQuote: (file: ManuscriptFile, quote: string) => void
}
export const ManuscriptAskAIContext = createContext<ManuscriptAskAI | undefined>(undefined)

export function useManuscriptQuoteOwner(
  storedActiveSession: ChatSession | undefined,
  appendManuscriptQuote: (draftKey: string, annotation: TextAnnotation) => boolean
): ManuscriptAskAI | undefined {
  return useMemo(() => {
    if (!storedActiveSession) return undefined
    const { projectId, id: sessionId } = storedActiveSession
    return {
      projectId,
      sessionId,
      appendQuote: (file: ManuscriptFile, quote: string) => {
        // Navigation and Session mutations can land before React commits the new preview owner.
        const nav = useNavigationStore.getState()
        const state = useSessionStore.getState()
        const project = useProjectStore.getState()
        if (
          !quote.trim() ||
          file.sessionId !== sessionId ||
          nav.view !== 'workspace' ||
          nav.activeProjectId !== projectId ||
          state.selectedSessionId !== sessionId ||
          state.sessions.find((s) => s.id === sessionId) !== storedActiveSession ||
          project.projectDeletionRequests.has(projectId) ||
          project.projects.find((p) => p.id === projectId)?.archivedAt !== undefined
        )
          return
        const annotation: TextAnnotation = {
          id: crypto.randomUUID(),
          kind: 'text',
          target: 'agent',
          quote,
          source: {
            kind: 'project-file',
            quoteOrigin: 'manuscript-editor',
            projectId,
            sessionId,
            path: file.path,
            name: file.name,
            ...(file.managedFileId && file.selectedVersionId && file.source !== 'local'
              ? {
                  fileSource: file.source === 'upload' ? 'upload' : 'artifact',
                  sourceFileId: file.managedFileId,
                  versionId: file.selectedVersionId
                }
              : {})
          }
        }
        if (appendManuscriptQuote(sessionId, annotation)) requestComposerFocus()
      }
    }
  }, [storedActiveSession, appendManuscriptQuote])
}

// A preview tab can outlive its conversation. Revoke its callback on scope change or unmount;
// a selection retained by an old toolbar must never acquire another conversation's draft.
export function useManuscriptAskAI(
  projectId: string | undefined,
  file: ManuscriptFile
): ((quote: string) => void) | undefined {
  const owner = useContext(ManuscriptAskAIContext)
  const binding = useMemo(
    () =>
      owner && owner.projectId === projectId && owner.sessionId === file.sessionId
        ? { owner, file }
        : undefined,
    [owner, projectId, file]
  )
  const live = useRef(binding)
  useLayoutEffect(() => {
    live.current = binding
    return () => {
      live.current = undefined
    }
  }, [binding])
  const appendQuote = useCallback(
    (quote: string) => {
      if (binding && live.current === binding) binding.owner.appendQuote(binding.file, quote)
    },
    [binding]
  )
  return binding ? appendQuote : undefined
}
