import * as branchSource from '../../../../shared/session-branch-source'
import { useWorkspaceOperationErrors } from './workspace-operation-error'
import { resetSessionConversationIntentsForTests } from '../../stores/session-conversation-intents'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  MAX_COMPOSER_ATTACHMENTS,
  uploadApplicationCommandContracts,
  type FinalizeUploadSessionRequest,
  type UploadedAttachment
} from '../../../../shared/uploads'
import {
  SessionSizeLimitError,
  type PersistedChatSession
} from '../../../../shared/session-persistence'
import {
  createInitialSessionState,
  useSessionStore,
  type ChatMessage
} from '../../stores/session-store'
import {
  branchWorkspaceSessionFromMessage,
  reconcileBranchedAttachments
} from './workspace-runtime-session-branch-owner'
import { resetSessionPersistenceWriteFailuresForTests } from '../session-persistence/session-persistence'

describe('branchWorkspaceSessionFromMessage', () => {
  beforeEach(() => {
    resetSessionPersistenceWriteFailuresForTests()
    resetSessionConversationIntentsForTests()
    useWorkspaceOperationErrors.setState({ errors: {} })
    useSessionStore.setState(createInitialSessionState())
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('persists an unbound branch from replay-pending persisted history', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'first question',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    const answer = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'answer-stream',
      eventId: 'answer-event',
      content: 'first answer'
    })
    useSessionStore.getState().finishRun('source-session')
    useSessionStore.getState().setMemoryEnabled('source-session', false)
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'source-session'
          ? { ...session, pendingHistoryReplay: { kind: 'all' as const } }
          : session
      )
    }))
    let saved!: PersistedChatSession
    vi.stubGlobal('window', {
      api: {
        sessions: {
          saveSession: async (session: PersistedChatSession) => (saved = session),
          setDelegationPolicy: async () => saved
        }
      }
    })
    const creation = branchWorkspaceSessionFromMessage({
      sourceSessionId: 'source-session',
      sourceMessageId: answer?.messageId ?? ''
    })
    const staged = useSessionStore.getState().sessions[0]
    expect(staged.isPending).toBe(true)
    const child = await creation
    expect(child?.sessionId).toBe(staged.id)
    expect(useSessionStore.getState().selectedSessionId).toBe(staged.id)
    expect(saved).toMatchObject({
      id: staged.id,
      conversationGraph: { rootFrameId: staged.conversationGraph?.rootFrameId },
      memoryEnabled: false,
      pendingHistoryReplay: { kind: 'all' }
    })
    expect(saved.providerSessionId).toBeUndefined()
  })

  it.each(['stay', 'switch', 'delete-source', 'archive-source'])(
    'restores only an available source without overriding user navigation: %s',
    async (selectionAction) => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'source-session',
        content: 'question',
        cwd: '/workspace/project',
        projectId: 'project-1'
      })
      const answer = useSessionStore.getState().appendAgentMessageChunk({
        sessionId: 'source-session',
        streamId: 'answer',
        eventId: 'answer',
        content: 'answer'
      })!
      useSessionStore.getState().finishRun('source-session')
      useSessionStore.getState().appendUserMessage({
        sessionId: 'other-session',
        content: 'other question',
        cwd: '/workspace/project',
        projectId: 'project-1'
      })
      useSessionStore.getState().finishRun('other-session')
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map((session) => ({
          ...session,
          updatedAt: session.id === 'source-session' ? 1 : 2
        }))
      }))
      useSessionStore.getState().selectSession('source-session')
      let rejectCreation!: (error: Error) => void
      const failure = new Error('backend offline')
      const saveSession = vi.fn(
        () =>
          new Promise<never>((_, reject) => {
            rejectCreation = reject
          })
      )
      vi.stubGlobal('window', {
        api: {
          sessions: {
            saveSession,
            deleteSession: vi.fn().mockResolvedValue({ status: 'deleted', runtimeDetached: true })
          }
        }
      })
      const pending = branchWorkspaceSessionFromMessage({
        sourceSessionId: 'source-session',
        sourceMessageId: answer.messageId
      })
      const rejection = expect(pending).rejects.toBe(failure)
      await vi.waitFor(() => expect(saveSession).toHaveBeenCalledOnce())
      expect(useSessionStore.getState().selectedSessionId).not.toBe('source-session')
      if (selectionAction === 'switch') useSessionStore.getState().selectSession('other-session')
      if (selectionAction === 'delete-source')
        useSessionStore.getState().deleteSession('source-session')
      if (selectionAction === 'archive-source')
        useSessionStore.setState((state) => ({
          sessions: state.sessions.map((session) =>
            session.id === 'source-session' ? { ...session, archivedAt: 3 } : session
          )
        }))
      rejectCreation(failure)
      await rejection

      expect(
        useSessionStore
          .getState()
          .sessions.map((session) => session.id)
          .sort()
      ).toEqual(
        selectionAction === 'delete-source'
          ? ['other-session']
          : ['other-session', 'source-session']
      )
      expect(useSessionStore.getState().selectedSessionId).toBe(
        selectionAction === 'stay' ? 'source-session' : 'other-session'
      )
    }
  )

  it('reports branch size failures against the durable source Session', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'first question',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    const answer = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'answer-stream',
      eventId: 'answer-event',
      content: 'first answer'
    })
    useSessionStore.getState().finishRun('source-session')
    const onSessionSizeLimit = vi.fn()
    vi.stubGlobal('window', {
      api: {
        sessions: {
          saveSession: vi.fn().mockRejectedValue(new SessionSizeLimitError()),
          deleteSession: vi.fn().mockResolvedValue({ status: 'deleted', runtimeDetached: true })
        }
      }
    })

    await expect(
      branchWorkspaceSessionFromMessage(
        {
          sourceSessionId: 'source-session',
          sourceMessageId: answer?.messageId ?? ''
        },
        onSessionSizeLimit
      )
    ).rejects.toThrow('persistence limit')

    expect(onSessionSizeLimit).toHaveBeenCalledWith('source-session')
  })

  it.each([
    ['policy', 'deleted'],
    ['pdf', 'deleted'],
    ['save', 'deleted'],
    ['policy', 'runtime'],
    ['policy', 'persistence'],
    ['policy', 'rejected']
  ] as const)(
    'B02: reconciles the child after %s fails and deletion returns %s',
    async (failureStage, deletionOutcome) => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'source-session',
        content: 'The sample is blue.',
        cwd: '/workspace/project',
        projectId: 'project-1',
        ...(failureStage === 'pdf'
          ? {
              pdfContext: {
                version: 1 as const,
                bindings: [
                  {
                    version: 1 as const,
                    bindingId: 'source-binding',
                    sourceKind: 'upload-version' as const,
                    sourceFileId: 'file-1',
                    sourceVersionId: 'version-1',
                    sourceSessionId: 'source-session',
                    name: 'paper.pdf',
                    mimeType: 'application/pdf' as const,
                    sizeBytes: 1024,
                    checksum: 'a'.repeat(64),
                    linkedAt: 1
                  }
                ]
              }
            }
          : {})
      })
      const answer = useSessionStore.getState().appendAgentMessageChunk({
        sessionId: 'source-session',
        streamId: 'answer',
        eventId: 'answer',
        content: 'I remember blue.'
      })!
      useSessionStore.getState().finishRun('source-session')
      const disk = new Map<string, PersistedChatSession>()
      const failure = new Error(`${failureStage} initialization failed`)
      vi.spyOn(branchSource, 'createLocalBranchId').mockReturnValue('child-session')
      const saveSession = vi.fn(async (session: PersistedChatSession) => {
        if (failureStage === 'save') throw failure
        disk.set(session.id, structuredClone(session))
        return session
      })
      const deleteSession = vi.fn(async ({ sessionId }: { sessionId: string }) => {
        if (deletionOutcome === 'rejected') throw new Error('Deletion IPC failed')
        if (deletionOutcome === 'runtime')
          return { status: 'failed', reason: 'runtime', runtimeDetached: false }
        if (deletionOutcome === 'persistence')
          return { status: 'failed', reason: 'persistence', runtimeDetached: true }
        disk.delete(sessionId)
        return { status: 'deleted', runtimeDetached: true }
      })
      vi.stubGlobal('window', {
        api: {
          sessions: {
            saveSession,
            deleteSession,
            setDelegationPolicy: vi.fn(async () => {
              if (failureStage === 'policy') throw failure
              return disk.get('child-session')!
            }),
            linkPdfContext: vi.fn().mockRejectedValue(failure)
          }
        }
      })
      await expect(
        branchWorkspaceSessionFromMessage({
          sourceSessionId: 'source-session',
          sourceMessageId: answer.messageId
        })
      ).rejects.toBe(failure)

      expect(saveSession).toHaveBeenCalled()
      expect(saveSession.mock.calls[0][0].messages).toHaveLength(2)
      if (deletionOutcome === 'deleted') {
        expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual([
          'source-session'
        ])
        expect([...disk.keys()]).toEqual([])
      } else {
        expect([...disk.keys()]).toEqual(['child-session'])
        expect(
          useSessionStore.getState().sessions.find((session) => session.id === 'child-session')
        ).toMatchObject({
          status: disk.get('child-session')?.status,
          messages: [expect.anything(), expect.anything()]
        })
        expect(
          useSessionStore.getState().sessions.find((session) => session.id === 'child-session')
            ?.error
        ).toBe(disk.get('child-session')?.error)
        expect(useWorkspaceOperationErrors.getState().errors['child-session']).toBe(failure.message)
      }
      expect(deleteSession).toHaveBeenCalledWith({
        projectId: 'project-1',
        sessionId: 'child-session'
      })
    }
  )

  it('finalizes legacy branch history in bounded requests', async () => {
    const uploads = Array.from({ length: MAX_COMPOSER_ATTACHMENTS + 1 }, (_, index) => ({
      id: `legacy-upload-${index}`,
      sessionId: 'source-session',
      name: `legacy-${index}.txt`,
      originalName: `legacy-${index}.txt`,
      path: `/legacy/uploads/legacy-${index}.txt`,
      mimeType: 'text/plain',
      size: index + 1
    }))
    const messages: ChatMessage[] = [
      {
        id: 'message-1',
        role: 'user',
        content: 'Review the first legacy upload batch',
        status: 'complete',
        eventIds: [],
        uploads: uploads.slice(0, MAX_COMPOSER_ATTACHMENTS),
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'message-2',
        role: 'user',
        content: 'Review one more legacy upload',
        status: 'complete',
        eventIds: [],
        uploads: uploads.slice(MAX_COMPOSER_ATTACHMENTS),
        createdAt: 2,
        updatedAt: 2
      }
    ]
    const finalizeSession = vi.fn(
      async (request: FinalizeUploadSessionRequest): Promise<UploadedAttachment[]> => {
        const [parsed] = uploadApplicationCommandContracts.finalizeSession.args.parse([request])
        return parsed.attachments.map((attachment) => ({
          ...attachment,
          versionId: `version-${attachment.id}`,
          versionNumber: 1,
          path: `upload-version:project-1/source-session/version-${attachment.id}`
        }))
      }
    )
    vi.stubGlobal('window', { api: { uploads: { finalizeSession } } })

    await reconcileBranchedAttachments('source-session', 'child-session', messages, 'project-1')

    expect(finalizeSession).toHaveBeenCalledTimes(2)
    expect(finalizeSession.mock.calls.map(([request]) => request.attachments.length)).toEqual([
      MAX_COMPOSER_ATTACHMENTS,
      1
    ])
  })

  it('relinks the immutable PDF snapshot when branching from a message', async () => {
    const pdfContext = {
      version: 1 as const,
      bindings: [
        {
          version: 1 as const,
          bindingId: 'source-binding',
          sourceKind: 'upload-version' as const,
          sourceFileId: 'file-1',
          sourceVersionId: 'version-1',
          sourceSessionId: 'source-session',
          name: 'paper.pdf',
          mimeType: 'application/pdf' as const,
          sizeBytes: 1024,
          checksum: 'a'.repeat(64),
          linkedAt: 1
        }
      ],
      activeBindingId: 'source-binding',
      readingPosition: { pageNumber: 17, pageCount: 40 }
    }
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Summarize the linked paper',
      cwd: '/workspace/project',
      projectId: 'project-1',
      pdfContext
    })
    const answer = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'answer-stream',
      eventId: 'answer-event',
      content: 'The paper discusses reproducibility.'
    })
    useSessionStore.getState().finishRun('source-session')

    const linkedRuntimeContext = {
      version: 1 as const,
      revision: 1,
      pdfContext: {
        version: 1 as const,
        bindings: [{ ...pdfContext.bindings[0], bindingId: 'child-binding' }]
      }
    }
    let materialized!: PersistedChatSession
    const saveSession = vi.fn(async (session: PersistedChatSession) => {
      materialized = session
      return session
    })
    const setDelegationPolicy = vi.fn(async () => materialized)
    const linkPdfContext = vi.fn().mockResolvedValue(linkedRuntimeContext)
    vi.stubGlobal('window', {
      api: { sessions: { saveSession, setDelegationPolicy, linkPdfContext } }
    })
    const child = await branchWorkspaceSessionFromMessage({
      sourceSessionId: 'source-session',
      sourceMessageId: answer?.messageId ?? ''
    })
    expect(child?.messageId).toBe(answer?.messageId)
    expect(child?.sessionId).toMatch(/^branch-/)
    expect(linkPdfContext).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: child?.sessionId,
      expectedRevision: 0,
      sources: [
        {
          sourceKind: 'upload-version',
          sourceFileId: 'file-1',
          sourceVersionId: 'version-1'
        }
      ]
    })
    expect(
      useSessionStore.getState().sessions.find((session) => session.id === child?.sessionId)
        ?.runtimeContext
    ).toEqual(linkedRuntimeContext)
  })
})
