import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import type { AcpPromptRequest, AgentTurnProvenanceContext } from '../../shared/acp'
import { createUploadVersionReference } from '../../shared/uploads'
import { ImmutableInputAuthority } from '../immutable-input-authority'
import { ManagedFileVersionService } from '../managed-file-versions/service'
import { NotebookExecutionIntent, withNotebookExecutionIntent } from '../notebook/execution-intent'
import { NotebookInputRegistry } from '../notebook/input-registry'
import { getNotebookDataRoot } from '../notebook/repository'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import type { TaskAgentPort } from '../tasks/task-runner'
import { UploadRepository } from '../uploads/repository'
import { stageUploadFixtures } from '../uploads/repository.test-utils'
import { createManagedFileReferenceResolver } from './file-reference-resolver'
import { AcpPromptContentOwner } from './prompt-content-owner'
import {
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
  it('keeps the requested historical Upload bytes in the prompt and Notebook inputs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'osci-task-upload-version-'))
    const db = createProjectDbClient(root)
    try {
      await migrateApplicationDatabase(db)
      const projectId = 'project-1'
      const sessionId = 'session-1'
      await db.project.create({ data: { id: projectId, name: 'Study' } })
      const getClient = async (): Promise<typeof db> => db
      const uploads = new UploadRepository(root, { getClient })
      const oldText = 'row,value\n1,17\n'
      const newText = 'row,value\n1,103\n'
      const [pending] = await stageUploadFixtures(uploads, {
        files: [
          {
            name: 'study.txt',
            mimeType: 'text/plain',
            content: Buffer.from(oldText).toString('base64')
          }
        ]
      })
      const [upload] = await uploads.finalizePendingSessionUploads(sessionId, [pending], projectId)
      const versionId = upload.versionId!
      const managedFileVersions = new ManagedFileVersionService({ storageRoot: root, getClient })
      const identity = { source: 'upload', projectId, fileId: upload.id } as const
      const update = await managedFileVersions.saveTextEdit({
        ...identity,
        basedOnVersionId: versionId,
        expectedHeadVersionId: versionId,
        operationId: 'edit-for-historical-input',
        content: newText
      })
      expect(update.kind).toBe('created')
      const head = await managedFileVersions.openLatest(identity)
      try {
        expect(Buffer.from(await head.readRange(0, head.size)).toString()).toBe(newText)
      } finally {
        await head.close()
      }
      const owner = new AcpPromptContentOwner({
        fileReferenceResolver: createManagedFileReferenceResolver({ managedFileVersions })
      })
      const inputRegistry = new NotebookInputRegistry({
        storageRoot: root,
        inputAuthority: new ImmutableInputAuthority({ storageRoot: root, managedFileVersions })
      })
      const sendPrompt = vi.fn(async (request: AcpPromptRequest) => {
        const prepared = await owner.prepare({
          appSessionId: request.sessionId,
          projectId,
          text: request.text,
          historyImages: [],
          historyUploads: [],
          currentUploads: [],
          references: request.referencedArtifacts ?? [],
          codexSkillInputs: [],
          skillImportEnabled: false
        })
        try {
          expect(prepared.content).toContainEqual({
            type: 'resource',
            resource: expect.objectContaining({ text: oldText })
          })
          const turnInputs = prepared.turnInputs!
          expect(turnInputs.references).toEqual([
            expect.objectContaining({ versionId, checksum: upload.checksum })
          ])
          const [input] = await inputRegistry.registerTurn({
            projectId,
            appSessionId: request.sessionId,
            promptMessageId: request.provenanceContext!.promptMessageId,
            ...turnInputs
          })
          const stagedPath = join(
            getNotebookDataRoot(root, projectId, sessionId),
            input.notebookPath
          )
          expect(await readFile(stagedPath, 'utf8')).toBe(oldText)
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
        uploadReferences: [
          {
            id: `upload:${upload.id}`,
            source: 'upload',
            sourceFileId: upload.id,
            versionId,
            name: upload.name,
            mimeType: upload.mimeType,
            path: createUploadVersionReference(versionId, {
              projectId,
              sessionId,
              fileId: upload.id
            })
          }
        ]
      })
      expect(sendPrompt).toHaveBeenCalledOnce()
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
