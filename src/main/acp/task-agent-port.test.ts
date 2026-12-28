import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import type {
  AcpPromptRequest,
  AcpRuntimeState,
  AgentTurnProvenanceContext
} from '../../shared/acp'
import { buildSessionHistoryReplay } from '../../shared/session-history-replay'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { toPersistedUploadedAttachment } from '../../shared/uploads'
import { ImmutableInputAuthority } from '../immutable-input-authority'
import { ManagedFileVersionService } from '../managed-file-versions/service'
import { NotebookExecutionIntent, withNotebookExecutionIntent } from '../notebook/execution-intent'
import { NotebookInputRegistry } from '../notebook/input-registry'
import { getNotebookDataRoot } from '../notebook/repository'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import { SessionProjectionRepository } from '../session-persistence/projection'
import { SessionRepository } from '../session-persistence/repository'
import { initDataRoot } from '../storage-root'
import type { TaskAgentPort } from '../tasks/task-runner'
import { UploadRepository } from '../uploads/repository'
import { stageUploadFixtures } from '../uploads/repository.test-utils'
import { createManagedFileReferenceResolver } from './file-reference-resolver'
import { continueInterruptedTurn } from './interrupted-turn-continuation'
import { AcpPromptContentOwner, type PreparedAcpPromptContent } from './prompt-content-owner'
import {
  freshSessionAttachment,
  materializeSessionAgentConfiguration,
  toAcpSessionAgentTarget,
  type SessionAgentTargetSource
} from './session-agent-target'
import { requiresTaskRunTracing, taskRunTracing } from './task-run-tracing'
import { createAcpTaskAgentPort } from './task-agent-port'

const taskProvenanceContext = (promptMessageId: string): AgentTurnProvenanceContext => ({
  rootFrameId: 'root-frame-1',
  agentFrameId: 'root-frame-1',
  messageBranchId: 'message-branch-1',
  messageBranchAncestry: ['message-branch-1'],
  messageAncestry: [promptMessageId],
  runtimeSegmentId: 'runtime-segment-1',
  promptMessageId
})

describe('ACP Task Agent port', () => {
  it('keeps Task image and text Upload Versions across edits, Session reload, history and Retry', async () => {
    const root = await mkdtemp(join(tmpdir(), 'osci-task-upload-version-'))
    const db = createProjectDbClient(root)
    try {
      initDataRoot(root)
      await migrateApplicationDatabase(db)
      const projectId = 'project-1'
      const sessionId = 'session-1'
      await db.project.create({ data: { id: projectId, name: 'Study' } })
      const getClient = async (): Promise<typeof db> => db
      const uploads = new UploadRepository(root, { getClient })
      const oldText = 'row,value\n1,17\n'
      const newText = 'row,value\n1,103\n'
      const image = (background: string): Promise<Buffer> =>
        sharp({ create: { width: 2, height: 2, channels: 3, background } })
          .png()
          .toBuffer()
      const oldImage = await image('red')
      const newImage = await image('blue')
      const pending = await stageUploadFixtures(uploads, {
        files: [
          {
            name: 'study.txt',
            mimeType: 'text/plain',
            content: Buffer.from(oldText).toString('base64')
          },
          { name: 'study.png', mimeType: 'image/png', content: oldImage.toString('base64') }
        ]
      })
      const [upload, figure] = await uploads.finalizePendingSessionUploads(
        'source-session',
        pending,
        projectId
      )
      const uploadInputs = [upload, figure].map((attachment) => ({
        ...toPersistedUploadedAttachment(attachment),
        versionId: attachment.versionId!,
        taskInput: true as const
      }))
      const versionId = upload.versionId!
      const figureVersionId = figure.versionId!
      const managedFileVersions = new ManagedFileVersionService({ storageRoot: root, getClient })
      const identity = { source: 'upload', projectId, fileId: upload.id } as const
      const update = await managedFileVersions.saveTextEdit({
        ...identity,
        basedOnVersionId: versionId,
        expectedHeadVersionId: versionId,
        operationId: 'edit-for-historical-input',
        content: newText
      })
      if (update.kind !== 'created') throw new Error('Expected a new text Upload Version')
      const imageUpdate = await managedFileVersions.saveBinaryEdit({
        ...identity,
        fileId: figure.id,
        basedOnVersionId: figureVersionId,
        expectedHeadVersionId: figureVersionId,
        operationId: 'edit-image-for-historical-input',
        content: newImage,
        actor: 'user',
        summary: 'Changed to blue',
        opCount: 1
      })
      expect(imageUpdate.kind).toBe('created')
      const owner = new AcpPromptContentOwner({
        uploadRepository: uploads,
        managedFileVersions,
        fileReferenceResolver: createManagedFileReferenceResolver({ managedFileVersions })
      })
      const inputRegistry = new NotebookInputRegistry({
        storageRoot: root,
        inputAuthority: new ImmutableInputAuthority({ storageRoot: root, managedFileVersions })
      })
      const preparedForProvider = vi.fn()
      const preparePrompt = (
        request: AcpPromptRequest,
        requestProjectId = projectId,
        taskImageReferencesOnly = false
      ): Promise<PreparedAcpPromptContent> =>
        owner.prepare({
          appSessionId: request.sessionId,
          projectId: requestProjectId,
          text: request.text,
          historyImages: [],
          historyUploads: request.historyAttachments ?? [],
          currentUploads: request.attachments ?? [],
          references: request.referencedArtifacts ?? [],
          codexSkillInputs: [],
          skillImportEnabled: false,
          taskImageReferencesOnly
        })
      const sendPrompt = vi.fn(async (request: AcpPromptRequest, requestProjectId = projectId) => {
        const prepared = await preparePrompt(request, requestProjectId)
        try {
          const blocks = typeof prepared.content === 'string' ? [] : prepared.content
          if (request.historyAttachments?.length) {
            const link = blocks.find((block) => block.type === 'resource_link')
            expect(link?.type).toBe('resource_link')
            expect(await readFile(new URL(link!.uri), 'utf8')).toBe(oldText)
          } else {
            expect(blocks).toContainEqual({
              type: 'resource',
              resource: expect.objectContaining({ text: oldText })
            })
          }
          const images = blocks.flatMap((block) => (block.type === 'image' ? [block.data] : []))
          expect(images).toHaveLength(1)
          expect(await sharp(Buffer.from(images[0], 'base64')).raw().toBuffer()).toEqual(
            await sharp(oldImage).raw().toBuffer()
          )
          const turnInputs = prepared.turnInputs!
          const staged = await inputRegistry.registerTurn({
            projectId,
            appSessionId: request.sessionId,
            promptMessageId: request.provenanceContext!.promptMessageId,
            ...turnInputs
          })
          expect(staged.map((input) => input.inputFileVersionId)).toEqual(
            uploadInputs.map((input) => input.versionId)
          )
          const notebookRoot = getNotebookDataRoot(root, projectId, sessionId)
          expect(await readFile(join(notebookRoot, staged[0].notebookPath), 'utf8')).toBe(oldText)
          expect(await readFile(join(notebookRoot, staged[1].notebookPath))).toEqual(oldImage)
          preparedForProvider()
        } finally {
          prepared.close()
        }
      })
      const port = createAcpTaskAgentPort(
        {
          getSnapshot: () => ({ sessionIds: [] }),
          resumeSession: vi.fn(),
          resetSessionContext: vi.fn(),
          setPermissionProfile: vi.fn(),
          setMemoryEnabled: vi.fn(),
          sendPrompt,
          sendPromptObserved: vi.fn(),
          cancelPrompt: vi.fn()
        },
        { create: vi.fn() }
      )
      await port.prompt({
        sessionId,
        text: 'Analyze the selected upload.',
        promptMessageId: 'prompt-1',
        provenanceContext: taskProvenanceContext('prompt-1'),
        uploadInputs: { projectId, uploads: uploadInputs }
      })
      expect(sendPrompt).toHaveBeenCalledOnce()

      const textOnly = await preparePrompt(sendPrompt.mock.calls[0][0], projectId, true)
      try {
        expect(textOnly.content).toContainEqual({
          type: 'text',
          text: expect.stringContaining(figureVersionId)
        })
        expect(textOnly.content).not.toContainEqual(expect.objectContaining({ type: 'image' }))
        expect(textOnly.content).not.toContainEqual(
          expect.objectContaining({ type: 'resource_link', mimeType: 'image/png' })
        )
        expect(textOnly.turnInputs?.references).toContainEqual(
          expect.objectContaining({ sourceFileId: figure.id, versionId: figureVersionId })
        )
      } finally {
        textOnly.close()
      }

      const openSessions = (): SessionRepository =>
        new SessionRepository(root, {}, new SessionProjectionRepository(getClient))
      const content = 'Analyze the selected upload.'
      const session: PersistedChatSession = {
        id: sessionId,
        projectId,
        title: 'Study',
        cwd: root,
        status: 'error',
        agentFrameworkId: 'claude-code',
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content,
            status: 'complete',
            eventIds: [],
            uploads: uploadInputs,
            createdAt: 1,
            updatedAt: 2,
            turnOutcome: { kind: 'failed', execution: 'not-started', settledAt: 2 }
          }
        ],
        createdAt: 1,
        updatedAt: 2
      }
      const editedUpload = {
        ...uploadInputs[0],
        versionId: update.version.id,
        versionNumber: update.version.versionNumber,
        sha256: update.version.checksum,
        size: Buffer.byteLength(newText)
      }
      const [originalPrompt] = session.messages
      const upgraded = await uploads.upgradeLegacySessionUploads(
        {
          ...session,
          messages: [
            originalPrompt,
            { ...originalPrompt, id: 'later-prompt', uploads: [editedUpload] }
          ]
        },
        { mode: 'live-save' }
      )
      expect(upgraded.messages.map((message) => message.uploads)).toEqual([
        uploadInputs,
        [editedUpload]
      ])
      const saved = await openSessions().saveSession({
        ...upgraded,
        messages: [upgraded.messages[0]]
      })
      const reopened = openSessions()
      const page = await reopened.loadSessionHistoryPage({ projectId, sessionId })
      expect(page?.session.messages[0].uploads).toEqual(uploadInputs)
      expect(JSON.stringify(page)).not.toContain(oldImage.toString('base64'))

      const restart = async (
        fromLive: boolean,
        retryProjectId = projectId,
        retrySessionId = sessionId
      ): Promise<void> => {
        await continueInterruptedTurn(
          {
            runtime: {
              getState: () => ({ promptInFlightSessionIds: [] }) as unknown as AcpRuntimeState,
              getLatestUserPrompt: () => (fromLive ? sendPrompt.mock.calls[0][0] : undefined),
              startContinuation: (request) => sendPrompt(request, retryProjectId)
            },
            loadSession: (projectId, sessionId) => reopened.loadSession(projectId, sessionId)
          },
          { projectId: retryProjectId, sessionId: retrySessionId, promptMessageId: 'prompt-1' }
        )
      }
      await restart(true)
      await restart(false)
      expect(preparedForProvider).toHaveBeenCalledTimes(3)
      for (const [request] of sendPrompt.mock.calls.slice(1)) {
        expect(request.attachments).toBeUndefined()
        expect(
          request.referencedArtifacts?.map(
            (reference) => reference.source === 'upload' && reference.versionId
          )
        ).toEqual(uploadInputs.map((input) => input.versionId))
      }

      const history = buildSessionHistoryReplay(
        page!.session.messages,
        { target: 'claude-code' },
        projectId,
        true
      )
      expect(history?.historyAttachments).toHaveLength(2)
      await sendPrompt({
        sessionId,
        text: 'Follow up',
        historyAttachments: history?.historyAttachments,
        provenanceContext: taskProvenanceContext('prompt-2')
      })

      const foreignProject = 'foreign-project'
      const foreignSession = 'foreign-session'
      await db.project.create({ data: { id: foreignProject, name: 'Other' } })
      await openSessions().saveSession({
        ...saved,
        id: foreignSession,
        projectId: foreignProject,
        number: undefined,
        revision: undefined,
        conversationGraph: undefined
      })
      await expect(restart(false, foreignProject, foreignSession)).rejects.toThrow(/not found/i)

      const sourceOrigin = { projectId_sessionId: { projectId, sessionId: upload.sessionId } }
      await db.fileOriginSession.update({
        where: sourceOrigin,
        data: {
          state: 'deleting',
          deletionOperationId: 'delete-source',
          retainedReviewIdsJson: '[]'
        }
      })
      await expect(restart(false)).rejects.toThrow(/deleted/i)
      await db.fileOriginSession.update({
        where: sourceOrigin,
        data: { state: 'active', deletionOperationId: null, retainedReviewIdsJson: null }
      })

      const lease = await managedFileVersions.openVersion(identity, versionId)
      const oldPath = lease.path
      await lease.close()
      await rm(oldPath)
      await expect(restart(false)).rejects.toThrow(/unavailable/i)
      expect(preparedForProvider).toHaveBeenCalledTimes(4)

      const followUpId = 'prompt-after-task'
      const followUpText = 'Summarize the study.'
      await reopened.saveSession({
        ...saved,
        messages: [
          ...saved.messages,
          {
            ...originalPrompt,
            id: followUpId,
            content: followUpText,
            uploads: undefined,
            createdAt: 3,
            updatedAt: 4,
            turnOutcome: { kind: 'failed', execution: 'not-started', settledAt: 4 }
          }
        ],
        updatedAt: 4
      })
      const persisted = await reopened.loadSession(projectId, sessionId)
      for (const supportsImageInput of [true, false]) {
        const startContinuation = vi.fn(async (request: AcpPromptRequest) => {
          expect(request.text).toBe(followUpText)
          expect(request.historyAttachments?.map((input) => input.versionId)).toEqual(
            uploadInputs.map((input) => input.versionId)
          )
          const prepared = await preparePrompt(request, projectId, !supportsImageInput)
          try {
            const blocks = typeof prepared.content === 'string' ? [] : prepared.content
            expect(blocks.map((block) => block.type)).toEqual([
              'text',
              supportsImageInput ? 'image' : 'text'
            ])
            if (!supportsImageInput) {
              expect(blocks[1]).toMatchObject({ text: expect.stringContaining(figureVersionId) })
            }
            expect(prepared.historyImageCount).toBe(supportsImageInput ? 1 : 0)
            expect(prepared.turnInputs?.uploads.map((input) => input.versionId)).toEqual([
              figureVersionId
            ])
            const [staged] = await inputRegistry.registerTurn({
              projectId,
              appSessionId: sessionId,
              promptMessageId: followUpId,
              ...prepared.turnInputs!
            })
            const notebookRoot = getNotebookDataRoot(root, projectId, sessionId)
            expect(await readFile(join(notebookRoot, staged.notebookPath))).toEqual(oldImage)
          } finally {
            prepared.close()
          }
        })
        await continueInterruptedTurn(
          {
            runtime: {
              getState: () => ({ promptInFlightSessionIds: [] }) as unknown as AcpRuntimeState,
              getLatestUserPrompt: () => undefined,
              startContinuation
            },
            loadSession: (projectId, sessionId) => reopened.loadSession(projectId, sessionId)
          },
          {
            projectId,
            sessionId,
            promptMessageId: followUpId,
            contextReset: {
              runtimeSegmentId: persisted!.conversationGraph!.runtimeSegments.at(-1)!.id,
              historyReplayTarget: 'claude-code',
              supportsImageInput
            }
          }
        )
        expect(startContinuation).toHaveBeenCalledOnce()
      }
    } finally {
      await db.$disconnect()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('exposes only the Task execution capabilities', () => {
    expectTypeOf<keyof TaskAgentPort>().toEqualTypeOf<
      | 'delegateInteractions'
      | 'withSessionAvailable'
      | 'assertAttachedTracingReady'
      | 'listAttachedSessionIds'
      | 'createSession'
      | 'resumeSession'
      | 'setPermissionProfile'
      | 'setMemoryEnabled'
      | 'prompt'
      | 'cancelPrompt'
      | 'getTaskPermissions'
      | 'respondTaskPermission'
      | 'restoreTaskPermission'
      | 'respondDelegatedPlan'
      | 'questions'
      | 'setContinuationTracker'
    >()
  })

  it('translates only the Task execution contract to ACP session operations', async () => {
    const create = vi.fn(async () => ({
      sessionId: 'session-created',
      cwd: '/workspace/created',
      frameworkId: 'codex' as const,
      backendId: 'codex:shared'
    }))
    const runtime = {
      getSnapshot: vi.fn(() => ({ sessionIds: ['session-attached'] })),
      resumeSession: vi.fn(async () => ({
        sessionId: 'session-resumed',
        cwd: '/workspace/resumed',
        frameworkId: 'opencode' as const,
        backendId: 'opencode:shared',
        contextReset: true
      })),
      resetSessionContext: vi.fn(async () => ({
        sessionId: 'session-stable',
        providerSessionId: 'new-provider-session',
        contextReset: true
      })),
      setPermissionProfile: vi.fn(async () => undefined),
      setMemoryEnabled: vi.fn(),
      sendPrompt: vi.fn(async () => undefined),
      sendPromptObserved: vi.fn(async () => undefined),
      cancelPrompt: vi.fn(async () => undefined)
    }
    const withSessionAvailable = vi.fn()
    const resolveSessionAgentTarget = vi.fn(async (source: SessionAgentTargetSource) =>
      toAcpSessionAgentTarget('opencode', source.agentConfiguration)
    )
    const defaultAgentTarget = {
      frameworkId: 'codex' as const,
      providerId: 'provider-default',
      model: 'model-default',
      reasoningEffort: 'medium' as const
    }
    const resolveDefaultSessionAgentTarget = vi.fn(async () => defaultAgentTarget)
    const port = createAcpTaskAgentPort(
      runtime,
      { create },
      undefined,
      {
        withSessionAvailable: async <Result>(
          projectId: string,
          sessionId: string,
          operation: () => Promise<Result>
        ) => {
          withSessionAvailable(projectId, sessionId, operation)
          return operation()
        }
      },
      resolveSessionAgentTarget,
      resolveDefaultSessionAgentTarget
    )

    const admitted = vi.fn(async () => 'admitted')
    await expect(port.withSessionAvailable('project-1', 'session-stable', admitted)).resolves.toBe(
      'admitted'
    )
    await expect(port.listAttachedSessionIds()).resolves.toEqual(['session-attached'])
    await expect(
      port.createSession({
        projectId: 'project-1',
        permissionProfile: 'auto',
        cwd: '/workspace/external',
        specialistId: 'specialist-1'
      })
    ).resolves.toMatchObject({
      sessionId: 'session-created',
      frameworkId: 'codex',
      backendId: 'codex:shared',
      agentConfiguration: {
        providerId: 'provider-default',
        model: 'model-default',
        reasoningEffort: 'medium'
      }
    })
    await expect(
      port.resumeSession({
        sessionId: 'session-stable',
        cwd: '/workspace/stable',
        projectId: 'project-1',
        permissionProfile: 'ask',
        memoryEnabled: false,
        previousFrameworkId: 'codex',
        previousBackendId: 'codex:shared',
        specialistId: 'specialist-1',
        agentConfiguration: {
          providerId: 'provider-1',
          model: 'model-1',
          reasoningEffort: 'high'
        }
      })
    ).resolves.toMatchObject({
      sessionId: 'session-resumed',
      contextReset: true
    })
    await expect(
      port.resumeSession({
        sessionId: 'session-stable',
        cwd: '/workspace/stable',
        projectId: 'project-1',
        permissionProfile: 'ask',
        providerSessionId: 'previous-provider-session',
        providerContinuityToken: 'previous-provider-continuity',
        resetContext: true
      })
    ).resolves.toMatchObject({
      sessionId: 'session-stable',
      providerSessionId: 'new-provider-session',
      contextReset: true
    })
    expect(runtime.resetSessionContext).toHaveBeenCalledWith({
      sessionId: 'session-stable',
      cwd: '/workspace/stable',
      projectId: 'project-1',
      permissionProfile: 'ask',
      memoryEnabled: true
    })
    await port.setPermissionProfile('session-stable', 'full')
    await port.setMemoryEnabled('session-stable', false)
    await port.prompt({
      sessionId: 'session-stable',
      promptMessageId: 'persisted-prompt',
      provenanceContext: taskProvenanceContext('persisted-prompt'),
      text: 'Continue the research.',
      turnIntent: 'plan-first',
      skillIds: ['literature-review'],
      historyPreamble: 'Previous conversation.',
      contextReset: true,
      resumeFallback: { historyPreamble: 'Fallback conversation.' }
    })
    await port.cancelPrompt('session-stable')

    expect(create).toHaveBeenCalledWith({
      projectId: 'project-1',
      permissionProfile: 'auto',
      cwd: '/workspace/external',
      specialistId: 'specialist-1',
      agentTarget: defaultAgentTarget
    })
    expect(resolveDefaultSessionAgentTarget).toHaveBeenCalledOnce()
    expect(withSessionAvailable).toHaveBeenCalledWith('project-1', 'session-stable', admitted)
    expect(resolveSessionAgentTarget).toHaveBeenCalledWith({
      agentBackendId: 'codex:shared',
      agentModel: undefined,
      agentConfiguration: {
        providerId: 'provider-1',
        model: 'model-1',
        reasoningEffort: 'high'
      }
    })
    expect(runtime.resumeSession).toHaveBeenCalledWith({
      sessionId: 'session-stable',
      cwd: '/workspace/stable',
      projectId: 'project-1',
      permissionProfile: 'ask',
      memoryEnabled: false,
      previousFrameworkId: 'codex',
      previousBackendId: 'codex:shared',
      specialistId: 'specialist-1',
      agentTarget: {
        frameworkId: 'opencode',
        providerId: 'provider-1',
        model: 'model-1',
        reasoningEffort: 'high'
      }
    })
    expect(runtime.setPermissionProfile).toHaveBeenCalledWith({
      sessionId: 'session-stable',
      profile: 'full'
    })
    expect(runtime.setMemoryEnabled).toHaveBeenCalledWith('session-stable', false)
    expect(runtime.sendPrompt).toHaveBeenCalledWith({
      sessionId: 'session-stable',
      text: 'Continue the research.',
      provenanceContext: taskProvenanceContext('persisted-prompt'),
      forcedSkillIds: ['literature-review'],
      turnIntent: 'plan-first',
      historyPreamble: 'Previous conversation.',
      contextReset: true,
      resumeFallback: { historyPreamble: 'Fallback conversation.' }
    })
    expect(runtime.cancelPrompt).toHaveBeenCalledWith({ sessionId: 'session-stable' })
  })

  it('passes fresh attachment through ACP without treating a local branch as a provider id', async () => {
    const sessionId = 'branch-local-test'
    const resumeSession = vi.fn(async () => ({ sessionId, providerSessionId: 'native-thread' }))
    const port = createAcpTaskAgentPort(
      {
        getSnapshot: () => ({ sessionIds: [] }),
        resumeSession,
        resetSessionContext: vi.fn(),
        setPermissionProfile: vi.fn(),
        setMemoryEnabled: vi.fn(),
        sendPrompt: vi.fn(),
        sendPromptObserved: vi.fn(),
        cancelPrompt: vi.fn()
      },
      { create: vi.fn() }
    )
    await expect(
      port.resumeSession({
        sessionId,
        projectId: 'project-1',
        cwd: '/workspace',
        permissionProfile: 'ask',
        freshAttachment: true
      })
    ).resolves.toMatchObject({ sessionId, providerSessionId: 'native-thread' })
    expect(resumeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        [freshSessionAttachment]: true,
        providerSessionId: undefined
      })
    )
  })

  it('materializes legacy Session identity for Task resumes', async () => {
    const runtime = {
      getSnapshot: vi.fn(() => ({ sessionIds: [] })),
      resumeSession: vi.fn(async () => ({ sessionId: 'session-legacy' })),
      resetSessionContext: vi.fn(),
      setPermissionProfile: vi.fn(async () => undefined),
      setMemoryEnabled: vi.fn(),
      sendPrompt: vi.fn(async () => undefined),
      sendPromptObserved: vi.fn(async () => undefined),
      cancelPrompt: vi.fn(async () => undefined)
    }
    const resolveSessionAgentTarget = vi.fn(async (source: SessionAgentTargetSource) =>
      toAcpSessionAgentTarget('opencode', materializeSessionAgentConfiguration(source, 'high'))
    )
    const port = createAcpTaskAgentPort(
      runtime,
      { create: vi.fn() },
      undefined,
      undefined,
      resolveSessionAgentTarget
    )

    await expect(
      port.resumeSession({
        sessionId: 'session-legacy',
        cwd: '/workspace/legacy',
        projectId: 'project-1',
        permissionProfile: 'ask',
        previousFrameworkId: 'opencode',
        previousBackendId: 'opencode:provider-legacy',
        previousModel: 'model-legacy'
      })
    ).resolves.toMatchObject({
      agentConfiguration: {
        providerId: 'provider-legacy',
        model: 'model-legacy',
        reasoningEffort: 'high'
      }
    })
    expect(runtime.resumeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentTarget: {
          frameworkId: 'opencode',
          providerId: 'provider-legacy',
          model: 'model-legacy',
          reasoningEffort: 'high'
        }
      })
    )
  })

  it('keeps Task prompt notification tracking equivalent on success and failure', async () => {
    const prompt = {
      sessionId: 'session-1',
      promptMessageId: 'persisted-prompt',
      provenanceContext: taskProvenanceContext('persisted-prompt'),
      text: 'Research this.',
      skillIds: ['literature-review']
    }
    const sendPrompt = vi.fn(async () => undefined)
    const trackedPrompt = { token: 1 }
    const trackPrompt = vi.fn(() => trackedPrompt)
    const untrackPrompt = vi.fn()
    const port = createAcpTaskAgentPort(
      {
        getSnapshot: () => ({ sessionIds: [] }),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        setPermissionProfile: vi.fn(),
        setMemoryEnabled: vi.fn(),
        sendPrompt,
        sendPromptObserved: sendPrompt,
        cancelPrompt: vi.fn()
      },
      { create: vi.fn() },
      { trackPrompt, untrackPrompt }
    )

    await port.prompt(prompt)

    expect(trackPrompt).toHaveBeenCalledWith({
      sessionId: 'session-1',
      text: 'Research this.',
      provenanceContext: taskProvenanceContext('persisted-prompt'),
      forcedSkillIds: ['literature-review']
    })
    expect(untrackPrompt).not.toHaveBeenCalled()

    const failure = new Error('prompt failed')
    sendPrompt.mockRejectedValueOnce(failure)
    await expect(port.prompt(prompt)).rejects.toBe(failure)
    expect(untrackPrompt).toHaveBeenCalledWith('session-1', trackedPrompt)
  })

  it.each([
    ['tracking', true],
    ['dispatch', true],
    ['tracking', false],
    ['dispatch', false]
  ] as const)(
    'abandons only fresh Task authority after %s failure (fresh: %s)',
    async (failurePoint, fresh) => {
      const intent = new NotebookExecutionIntent({ projectId: 'project', sessionId: 'session' })
      if (fresh) intent.prepareUserExecution()
      const failure = new Error(`Task ${failurePoint} failed`)
      const sendPrompt = vi.fn(async () => {
        throw failure
      })
      const port = createAcpTaskAgentPort(
        {
          captureNotebookTaskIntent: (request) => withNotebookExecutionIntent(request, intent),
          getSnapshot: () => ({ sessionIds: ['session'] }),
          resumeSession: vi.fn(),
          resetSessionContext: vi.fn(),
          setPermissionProfile: vi.fn(),
          setMemoryEnabled: vi.fn(),
          sendPrompt,
          sendPromptObserved: sendPrompt,
          cancelPrompt: vi.fn()
        },
        { create: vi.fn() },
        {
          trackPrompt: () => {
            if (failurePoint === 'tracking') throw failure
            return { token: 1 }
          },
          untrackPrompt: vi.fn()
        }
      )
      await expect(
        port.prompt({
          sessionId: 'session',
          promptMessageId: 'accepted-root',
          provenanceContext: taskProvenanceContext('accepted-root'),
          text: 'Execute the accepted Task.'
        })
      ).rejects.toBe(failure)
      expect(sendPrompt).toHaveBeenCalledTimes(failurePoint === 'dispatch' ? 1 : 0)
      if (fresh) expect(() => intent.assertExecutable()).toThrow('Execution was not started')
      else expect(() => intent.assertExecutable()).not.toThrow()
    }
  )

  it('forwards provider acceptance through the provider-neutral Task prompt observer', async () => {
    const onProviderPromptAccepted = vi.fn()
    const onPromptAdmitted = vi.fn(async () => undefined)
    const sendPrompt = vi.fn(
      async (
        _request,
        onAccepted?: () => void,
        onAdmitted?: () => Promise<AcpPromptRequest['provenanceContext']>,
        reviewOwner?: 'task' | 'renderer'
      ) => {
        expect(reviewOwner).toBe('task')
        await onAdmitted?.()
        onAccepted?.()
      }
    )
    const port = createAcpTaskAgentPort(
      {
        getSnapshot: () => ({ sessionIds: [] }),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        setPermissionProfile: vi.fn(),
        setMemoryEnabled: vi.fn(),
        sendPrompt,
        sendPromptObserved: sendPrompt,
        cancelPrompt: vi.fn()
      },
      { create: vi.fn() }
    )

    await port.prompt(
      {
        sessionId: 'session-1',
        promptMessageId: 'prompt-1',
        provenanceContext: taskProvenanceContext('prompt-1'),
        text: 'Research this.',
        permissionPrompts: 'none',
        otelTraces: true
      },
      { onPromptAdmitted, onProviderPromptAccepted }
    )

    expect(sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ permissionPrompts: 'none', [taskRunTracing]: true }),
      expect.any(Function),
      onPromptAdmitted,
      'task'
    )
    const forwarded = sendPrompt.mock.calls[0][0]
    expect(forwarded).not.toHaveProperty('otelTraces')
    expect(requiresTaskRunTracing(structuredClone(forwarded))).toBe(false)
    expect(onPromptAdmitted).toHaveBeenCalledOnce()
    expect(onProviderPromptAccepted).toHaveBeenCalledOnce()
  })
})
