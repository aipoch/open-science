import { useEffect, useRef } from 'react'
import { useWorkspaceTabs } from '@/stores/workspace-tabs-store'
import { Alert } from '@/components/ui/alert'
import { Compass, GitBranch, Play } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { openPackageGuide } from '@/lib/package-attachments/package-attachment-actions'
import {
  importedAttachmentGroup,
  usePackageAttachments
} from '@/lib/package-attachments/use-package-attachments'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import type { ChatSession } from '@/stores/session-store-contract'
import { ResearchVideoButton } from '@/components/research-video-button'
import { sessionForkAvailable, forkSession } from '@/lib/session-fork'
import { sessionExportLocked, usePackageOperationStore } from '@/stores/package-operation-store'
import { SessionDiscussionButton } from './SessionDiscussionButton'
import { createSessionReplayItem } from './workspace-session-actions'

export function ImportedSessionControls({ session }: { session: ChatSession }): React.JSX.Element {
  const { t } = useTranslation()
  const { groups, pending, awaitingImport, error, refresh } = usePackageAttachments(
    session.projectId
  )
  const group = importedAttachmentGroup(groups, session.projectId, session.id)
  const loading = pending || awaitingImport
  const guide = usePackageOperationStore((state) => state.pendingGuide)
  useEffect(() => {
    if (
      loading ||
      error ||
      !guide ||
      guide.projectId !== session.projectId ||
      guide.sessionId !== session.id
    )
      return
    if (usePackageOperationStore.getState().pendingGuide !== guide) return
    const current = guide.isCurrent()
    if (!current && guide.collapseRequest)
      useWorkspaceTabs.getState().clearPanelRequest(guide.collapseRequest)
    usePackageOperationStore.setState({ pendingGuide: undefined })
    if (current && group) guide.open()
  }, [guide, group, loading, error, session.projectId, session.id])
  const guideOwner = useRef({ version: 0 })
  useEffect(() => {
    if (!guide || guide.projectId !== session.projectId || guide.sessionId !== session.id) return
    const owner = guideOwner.current
    const version = ++owner.version
    return () => {
      // StrictMode replays the subscription before this microtask. Only a real departure abandons it.
      queueMicrotask(() => {
        if (owner.version !== version || usePackageOperationStore.getState().pendingGuide !== guide)
          return
        if (guide.collapseRequest)
          useWorkspaceTabs.getState().clearPanelRequest(guide.collapseRequest)
        usePackageOperationStore.setState({ pendingGuide: undefined })
      })
    }
  }, [guide, session.projectId, session.id])
  if (loading) {
    return (
      <span role="status" className="py-1 text-xs text-muted-foreground">
        {t('Loading…')}
      </span>
    )
  }
  if (error && !group) {
    return (
      <Alert
        variant="inline"
        level="warning"
        title={t('Could not load package attachments')}
        actions={{ primary: { label: t('Retry'), onClick: refresh } }}
      />
    )
  }
  if (!group) {
    return (
      <div className="@container/attachments w-full">
        <ImportedSessionActions session={session} isActive />
      </div>
    )
  }
  return (
    <Button
      variant="secondary"
      size="sm"
      className="rounded-full px-4 text-xs"
      onClick={() => openPackageGuide(session.projectId, session.id)}
    >
      <Compass className="size-4" aria-hidden="true" />
      {t('Session package guide')}
    </Button>
  )
}

export function ImportedSessionActions({
  session,
  isActive
}: {
  session: ChatSession
  isActive: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const operation = usePackageOperationStore((state) => state.operation)
  const { projectId, id: sessionId, conversationGraph } = session
  const branchId = conversationGraph?.frames.find(
    (frame) => frame.id === conversationGraph.rootFrameId
  )?.activeBranchId
  return sessionExportLocked(operation, session) ? (
    <p
      role="status"
      className="rounded-xl bg-bg-200 px-3 py-3 text-center text-xs text-muted-foreground"
    >
      {operation?.kind === 'fork'
        ? t('Temporarily read-only during fork')
        : t('Temporarily read-only during export')}
    </p>
  ) : (
    <div className="grid w-full grid-cols-2 gap-1.5 rounded-xl bg-bg-200 p-1.5 @min-[560px]/attachments:flex @min-[560px]/attachments:items-center [&_button]:h-auto [&_button]:min-h-9 [&_button]:min-w-0 [&_button]:rounded-lg [&_button]:border-0 [&_button]:px-2 [&_button]:text-xs [&_button]:whitespace-normal [&_button]:shadow-none [&_button]:[overflow-wrap:anywhere] [&_button[data-variant=outline]]:bg-transparent [&_button[data-variant=outline]:hover]:bg-foreground/5">
      {isActive && <SessionDiscussionButton projectId={projectId} sessionId={sessionId} />}
      <Button
        variant="outline"
        size="sm"
        onClick={() =>
          usePreviewWorkbenchStore
            .getState()
            .upsertAndActivateItem(createSessionReplayItem(projectId, sessionId, session.title))
        }
      >
        <Play className="size-4" aria-hidden="true" />
        {t('View replay')}
      </Button>
      <ResearchVideoButton
        pollWhenIdle={isActive}
        preferSavedFilm
        projectId={projectId}
        sessionId={sessionId}
        branchId={branchId}
      />
      {sessionForkAvailable() && (
        <Button
          size="sm"
          className="font-semibold @min-[560px]/attachments:ms-auto"
          onClick={() => void forkSession(session)}
        >
          <GitBranch className="size-4" aria-hidden="true" />
          {t('Fork to continue')}
        </Button>
      )}
    </div>
  )
}
