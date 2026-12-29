import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UserSkillRepository, type BundledSkill, type SkillAuthoringCatalog } from '@aipoch/skills'
import { expect, it, onTestFinished, vi } from 'vitest'
import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import { composeApplicationRuntime } from '../application-runtime'
import { callNotebookRpc, type NotebookMcpEnvironment } from '../notebook/mcp-server'
import type { NotebookExecutionApproval, NotebookRuntimeService } from '../notebook/runtime-service'
import { initDataRoot } from '../storage-root'
import { composeNotebookBridge } from './notebook-bridge'

const releaseLocks = configureTestRuntimeMetadata()

// Keep the production bridge, RPC server and personal Skill storage. Supply only the
// application callbacks used by this session, without launching Electron or an agent.
async function setup(): Promise<{
  env: NotebookMcpEnvironment
  server: Awaited<ReturnType<typeof composeNotebookBridge>>['notebookRpcServer']
  users: UserSkillRepository
  approve: NotebookExecutionApproval
  refresh: ReturnType<typeof vi.fn>
  removeResourceTags: ReturnType<typeof vi.fn>
  requestAppApproval: ReturnType<typeof vi.fn>
  requestUserInput: ReturnType<typeof vi.fn>
  releaseSession: ReturnType<typeof vi.fn>
  loadSessionWithDiagnostics: ReturnType<typeof vi.fn>
}> {
  const root = await mkdtemp(join(tmpdir(), 'notebook-skills-'))
  onTestFinished(async () => {
    await releaseLocks()
    await rm(root, { recursive: true, force: true })
  })
  initDataRoot(root)
  const users = new UserSkillRepository(root)
  const creator: BundledSkill = {
    id: 'skill-creator',
    name: 'skill-creator',
    displayName: 'Skill Creator',
    description: 'Create skills.',
    source: 'featured',
    updatedAt: '',
    sourceDir: join(process.cwd(), 'resources/skills/skill-creator')
  }
  const withHostSkillRead: SkillAuthoringCatalog['withSkillRead'] = (id, read) =>
    id === creator.id ? read(creator) : users.withSkillReadLock(id, read)
  const refresh = vi.fn()
  const removeResourceTags = vi.fn()
  const requestAppApproval = vi.fn().mockResolvedValue(false)
  const setResolver = vi.fn<NotebookRuntimeService['setMcpRpcConnectionResolver']>()
  const releaseSession = vi.fn()
  const setApproval = vi.fn<NotebookRuntimeService['setExecutionApproval']>()
  const requestUserInput = vi.fn().mockResolvedValue({ action: 'answered', answer: 'Weekly' })
  const sessionId = 'codebuddy-session'
  const projectId = 'project'
  const session = {
    id: sessionId,
    projectId,
    title: 'Create a report skill',
    createdAt: 1,
    updatedAt: 1,
    permissionProfile: 'ask'
  }
  const loadSessionWithDiagnostics = vi.fn().mockResolvedValue({ status: 'missing' })

  const app = await composeApplicationRuntime((modules) =>
    composeNotebookBridge({
      modules,
      configRoot: root,
      composition: { phase: vi.fn() },
      runtimeRef: {
        current: {
          getSessionFramework: () => 'codebuddy',
          captureSessionModel: () => undefined,
          captureSessionBackend: () => undefined,
          getSnapshot: () => undefined,
          permissionProfileForApproval: () => undefined,
          isSessionReferenceAllowed: () => true,
          requestUserInput,
          requestAppApproval
        }
      },
      settingsService: {
        listHostSkills: async () => [creator, ...(await users.list())],
        withHostSkillRead,
        publishHostSkill: users.publishPersonalDirectory.bind(users),
        deleteSkill: ({ id }: { id: string }) => users.delete(id),
        captureActiveExplicitAgentBackendTarget: () => undefined,
        getSettingsView: async () => ({ providers: [] })
      },
      requestSkillCatalogRefresh: refresh,
      removeResourceTags,
      sessionRepository: {
        loadProjectWithDiagnostics: async () => ({ isComplete: true, sessions: [session] }),
        loadSessionWithDiagnostics,
        loadSessionSummaries: async () => [{ id: 'archived', projectId: 'other', archivedAt: 2 }]
      },
      sessionPersistenceCoordinator: { findSessionForContinuation: async () => session },
      notebookRpcServerRef: {},
      notebookService: {
        setMcpRpcConnectionResolver: setResolver,
        setExecutionApproval: setApproval,
        setFolderAccessApproval: vi.fn(),
        setRuntimeBindingApproval: vi.fn()
      },
      notebookLocalRpc: {},
      delegatedWork: {},
      completionGateCoordinator: { releaseSession },
      artifactProvenanceRepository: { releaseAllWriteReservations: vi.fn() }
    } as unknown as Parameters<typeof composeNotebookBridge>[0])
  )
  onTestFinished(() => app.dispose())

  const [resolveConnection] = setResolver.mock.calls[0]
  const connection = await resolveConnection({
    sessionId,
    projectId,
    agentFrameId: 'root-frame-' + sessionId,
    executionCwd: root
  })
  const env = { ...connection, sessionId, projectId, workspaceCwd: root }
  return {
    env,
    server: app.interfaces.notebookRpcServer,
    refresh,
    removeResourceTags,
    requestAppApproval,
    requestUserInput,
    users,
    releaseSession,
    loadSessionWithDiagnostics,
    approve: setApproval.mock.calls[0][0]
  }
}

it('lets CodeBuddy publish through the shared Notebook bridge and keeps deletion approval session-bound', async () => {
  const { env, server, refresh, removeResourceTags, requestAppApproval, users, releaseSession } =
    await setup()
  const { sessionId } = env
  const call = (op: string, name: string, params = {}): Promise<unknown> =>
    callNotebookRpc(env, 'skillsCall', { op, name, ...params })

  await expect(callNotebookRpc(env, 'capabilitiesCall')).resolves.toMatchObject({ skills: true })
  await expect(call('read', 'skill-creator')).resolves.toMatchObject({ origin: 'featured' })
  const name = 'weekly-report'
  const content =
    '---\nname: weekly-report\ndescription: Write weekly reports.\n---\nGroup by project.'
  await call('edit', name, { path: 'SKILL.md', content })
  await expect(call('validate', name)).resolves.toMatchObject({ valid: true })
  const id = 'personal-weekly-report'
  await expect(call('publish', name)).resolves.toMatchObject({ id })
  expect(refresh).toHaveBeenCalledTimes(1)

  await expect(call('delete', id)).resolves.toMatchObject({ status: 'declined' })
  expect(requestAppApproval).toHaveBeenCalledWith(expect.objectContaining({ sessionId }))
  await expect(call('read', id)).resolves.toMatchObject({ content, origin: 'personal' })
  requestAppApproval.mockResolvedValueOnce(true)
  await expect(call('delete', id)).resolves.toMatchObject({ status: 'deleted' })
  expect(removeResourceTags).toHaveBeenCalledWith([
    { resourceType: 'catalog.skill', resourceId: id }
  ])
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(await users.list()).toEqual([])
  server.releaseSessionCapabilities(sessionId)
  expect(releaseSession).toHaveBeenCalledWith(sessionId)
})

it('keeps authoring questions and execution approval in the calling session', async () => {
  const { env, requestAppApproval, requestUserInput, approve } = await setup()
  const { sessionId, projectId } = env
  const questions = [
    { question: 'Which report?', options: [{ label: 'Weekly' }, { label: 'Monthly' }] }
  ]
  await expect(callNotebookRpc(env, 'requestUserInput', { questions })).resolves.toMatchObject({
    answer: 'Weekly'
  })
  expect(requestUserInput).toHaveBeenCalledWith(expect.objectContaining({ sessionId }))
  const request = {
    sessionId,
    projectId,
    title: 'Run code',
    rawInput: { code: 'return host.skills.list()' }
  }
  await expect(approve(request)).resolves.toBe(false)
  expect(requestAppApproval).toHaveBeenCalledWith(request)
})

it('prevents session and frame lookups from following an archived cross-project reference', async () => {
  const { env, loadSessionWithDiagnostics } = await setup()
  await expect(callNotebookRpc(env, 'sessionsCall', { op: 'list' })).resolves.toMatchObject({
    sessions: [{ session_id: env.sessionId }]
  })
  await expect(callNotebookRpc(env, 'framesCall', { op: 'list' })).resolves.toMatchObject({
    project_id: env.projectId,
    frames: []
  })
  await expect(
    callNotebookRpc(env, 'sessionsCall', { op: 'inspect', session_id: 'archived' })
  ).rejects.toThrow('Session not found')
  await expect(
    callNotebookRpc(env, 'framesCall', { op: 'list', options: { session_id: 'archived' } })
  ).resolves.toMatchObject({ project_id: env.projectId, frames: [] })
  expect(loadSessionWithDiagnostics.mock.calls.map(([projectId]) => projectId)).toEqual([
    env.projectId,
    env.projectId
  ])
})
