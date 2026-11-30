import { describe, expect, it, vi } from 'vitest'

import type { ManagedFileVersionInspectResult } from '../../shared/managed-file-versions'
import type { ManuscriptProposal } from '../../shared/manuscript-proposal'
import type { PersistedChatMessage, PersistedChatSession } from '../../shared/session-persistence'
import type { ApplicationInvocation } from '../application-command-router'
import { createElectronCallerContext } from '../caller-context'
import { createManuscriptProposalCommands } from './commands'

const projectId = 'project-1'
const sessionId = 'session-1'
const proposalId = 'proposal-1'
const identity = { source: 'artifact' as const, projectId, fileId: 'file-1' }

const proposal: ManuscriptProposal = {
  id: proposalId,
  target: {
    ...identity,
    sessionId,
    path: 'artifact-version:project-1/session-1/file-1/v1',
    name: 'Draft.md'
  },
  origin: { kind: 'agent', messageId: 'message-1' },
  base: { content: '# Source\n', versionId: 'version-1' },
  proposedContent: '# Proposed\n',
  createdAt: 1
}

const version = {
  id: 'version-1',
  source: 'artifact' as const,
  fileId: 'file-1',
  versionNumber: 1,
  displayName: 'Draft.md',
  originKind: 'agent_generated' as const,
  basedOnVersionId: null,
  contentType: 'text/markdown',
  sizeBytes: 9,
  checksum: 'checksum',
  createdAt: '2026-11-27T00:00:00.000Z'
}

const inspect = (
  overrides: Partial<ManagedFileVersionInspectResult> = {}
): ManagedFileVersionInspectResult => ({
  source: 'artifact',
  projectId,
  fileId: 'file-1',
  sessionId,
  displayName: 'Draft.md',
  headVersionId: version.id,
  selectedVersionId: version.id,
  versions: [version],
  selectedVersion: version,
  headVersion: version,
  canEdit: true,
  canDiff: true,
  text: '# Source\n',
  ...overrides
})

const message = (): PersistedChatMessage => ({
  id: 'message-1',
  role: 'agent',
  content: 'Here is a proposed revision.',
  status: 'complete',
  eventIds: [],
  createdAt: 1,
  updatedAt: 1,
  manuscriptProposal: proposal
})

const session = (overrides: Partial<PersistedChatSession> = {}): PersistedChatSession => ({
  id: sessionId,
  projectId,
  title: 'Draft review',
  cwd: '/workspace',
  status: 'idle',
  messages: [message()],
  createdAt: 1,
  updatedAt: 1,
  ...overrides
})

type TestDependencies = Parameters<typeof createManuscriptProposalCommands>[0]

const invocation = (): ApplicationInvocation<
  readonly [
    {
      projectId: string
      sessionId: string
      proposalId: string
    }
  ]
> => ({
  callerContext: createElectronCallerContext(7),
  callerLease: {
    leaseId: 'electron:7',
    generation: 1,
    signal: new AbortController().signal,
    isCurrent: () => true
  },
  args: [{ projectId, sessionId, proposalId }]
})

type TestFixture = {
  commands: ReturnType<typeof createManuscriptProposalCommands>
  dependencies: TestDependencies
  loadSessionWithDiagnostics: ReturnType<typeof vi.fn>
  mutateRuntimeSession: ReturnType<typeof vi.fn>
  managedFileVersions: {
    inspect: ReturnType<typeof vi.fn>
    recoverTextEdit: ReturnType<typeof vi.fn>
    saveTextEdit: ReturnType<typeof vi.fn>
  }
  getSession: () => PersistedChatSession
}

const setup = (initial = session()): TestFixture => {
  let current = initial
  const loadSessionWithDiagnostics = vi.fn(
    async (): Promise<{ status: 'found'; session: PersistedChatSession }> => ({
      status: 'found',
      session: current
    })
  )
  const mutateRuntimeSession = vi.fn(
    async (
      _scope: { projectId: string; sessionId: string },
      mutate: (value: PersistedChatSession) => PersistedChatSession
    ): Promise<PersistedChatSession> => {
      current = mutate(current)
      return current
    }
  )
  const managedFileVersions = {
    inspect: vi.fn(async () => inspect()),
    recoverTextEdit: vi.fn(async () => undefined),
    saveTextEdit: vi.fn(async () => ({
      kind: 'created' as const,
      replayed: false,
      version: { ...version, id: 'version-2', versionNumber: 2, basedOnVersionId: version.id },
      headVersionId: 'version-2'
    }))
  }
  const dependencies: TestDependencies = {
    sessionRepository: { loadSessionWithDiagnostics },
    sessionAuthority: { mutateRuntimeSession },
    managedFileVersions,
    withDataRootWrite: (write) => write(),
    onSaved: vi.fn()
  }
  return {
    commands: createManuscriptProposalCommands(dependencies),
    dependencies,
    loadSessionWithDiagnostics,
    mutateRuntimeSession,
    managedFileVersions,
    getSession: () => current
  }
}

describe('createManuscriptProposalCommands', () => {
  it('serializes concurrent decisions and resolves the second accept idempotently', async () => {
    let releaseFirstSave: (() => void) | undefined
    const firstSaveStarted = new Promise<void>((resolve) => {
      releaseFirstSave = resolve
    })
    let releaseFirstOperation: (() => void) | undefined
    const firstOperation = new Promise<void>((resolve) => {
      releaseFirstOperation = resolve
    })
    const fixture = setup()
    fixture.managedFileVersions.saveTextEdit.mockImplementationOnce(async () => {
      releaseFirstSave!()
      await firstOperation
      return {
        kind: 'created' as const,
        replayed: false,
        version: { ...version, id: 'version-2', versionNumber: 2, basedOnVersionId: version.id },
        headVersionId: 'version-2'
      }
    })

    const first = fixture.commands.accept(invocation())
    await firstSaveStarted
    const second = fixture.commands.accept(invocation())
    releaseFirstOperation!()
    await expect(first).resolves.toMatchObject({ kind: 'saved', result: { kind: 'created' } })
    await expect(second).resolves.toEqual({
      kind: 'resolved',
      proposalId,
      outcome: 'accepted',
      versionId: 'version-2'
    })
    expect(fixture.managedFileVersions.saveTextEdit).toHaveBeenCalledOnce()
    expect(fixture.dependencies.onSaved).toHaveBeenCalledOnce()
    expect(fixture.getSession().manuscriptProposalResolutions).toHaveLength(1)
  })

  it('returns an existing resolution without touching the managed version', async () => {
    const fixture = setup(
      session({
        manuscriptProposalResolutions: [
          { proposalId, outcome: 'accepted', resolvedAt: 10, versionId: 'version-2' }
        ]
      })
    )

    await expect(fixture.commands.accept(invocation())).resolves.toEqual({
      kind: 'resolved',
      proposalId,
      outcome: 'accepted',
      versionId: 'version-2'
    })
    expect(fixture.managedFileVersions.inspect).not.toHaveBeenCalled()
    expect(fixture.managedFileVersions.saveTextEdit).not.toHaveBeenCalled()
    expect(fixture.mutateRuntimeSession).not.toHaveBeenCalled()
  })

  it('propagates a stale head without saving or resolving the proposal', async () => {
    const actualHead = { ...version, id: 'version-9', versionNumber: 9 }
    const fixture = setup()
    fixture.managedFileVersions.inspect.mockResolvedValue(
      inspect({ headVersionId: actualHead.id, headVersion: actualHead })
    )

    await expect(fixture.commands.accept(invocation())).resolves.toEqual({
      kind: 'stale',
      proposalId,
      actualHead
    })
    expect(fixture.managedFileVersions.saveTextEdit).not.toHaveBeenCalled()
    expect(fixture.mutateRuntimeSession).not.toHaveBeenCalled()
  })

  it('makes reject idempotent after the first decision', async () => {
    const fixture = setup()

    await expect(fixture.commands.reject(invocation())).resolves.toEqual({
      kind: 'rejected',
      proposalId
    })
    await expect(fixture.commands.reject(invocation())).resolves.toEqual({
      kind: 'resolved',
      proposalId,
      outcome: 'rejected'
    })
    expect(fixture.managedFileVersions.inspect).not.toHaveBeenCalled()
    expect(fixture.managedFileVersions.saveTextEdit).not.toHaveBeenCalled()
    expect(fixture.mutateRuntimeSession).toHaveBeenCalledOnce()
  })
})
