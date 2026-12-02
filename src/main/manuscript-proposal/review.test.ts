import { describe, expect, it, vi } from 'vitest'

import type { ManagedFileVersionInspectResult } from '../../shared/managed-file-versions'
import type { ManuscriptProposal } from '../../shared/manuscript-proposal'
import { ManuscriptProposalReview, operationIdForProposal } from './review'

const identity = { source: 'artifact' as const, projectId: 'project-1', fileId: 'file-1' }
const proposal: ManuscriptProposal = {
  id: 'proposal-1',
  target: {
    ...identity,
    sessionId: 'session-1',
    path: 'artifact-version:project-1/session-1/file-1/v1',
    name: 'Draft.md'
  },
  origin: { kind: 'agent', messageId: 'message-1' },
  base: { content: '# Source\n', versionId: 'version-1' },
  proposedContent: '# Proposed\n',
  createdAt: 1
}

const head = {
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
  projectId: 'project-1',
  fileId: 'file-1',
  sessionId: 'session-1',
  displayName: 'Draft.md',
  headVersionId: 'version-1',
  selectedVersionId: 'version-1',
  versions: [head],
  selectedVersion: head,
  headVersion: head,
  canEdit: true,
  canDiff: true,
  text: '# Source\n',
  ...overrides
})

describe('ManuscriptProposalReview', () => {
  it('accepts from authoritative proposal content with a deterministic operation id', async () => {
    const saveTextEdit = vi.fn().mockResolvedValue({
      kind: 'created',
      replayed: false,
      version: { ...head, id: 'version-2', versionNumber: 2, basedOnVersionId: head.id },
      headVersionId: 'version-2'
    })
    const accepted = vi.fn().mockResolvedValue(undefined)
    const review = new ManuscriptProposalReview(
      { recoverTextEdit: vi.fn(), inspect: vi.fn().mockResolvedValue(inspect()), saveTextEdit },
      { get: vi.fn().mockResolvedValue(proposal), accept: accepted, reject: vi.fn() }
    )

    const result = await review.accept(identity, proposal.id)

    expect(result.kind).toBe('saved')
    expect(saveTextEdit).toHaveBeenCalledWith({
      ...identity,
      basedOnVersionId: 'version-1',
      expectedHeadVersionId: 'version-1',
      content: '# Proposed\n',
      operationId: operationIdForProposal(proposal)
    })
    expect(accepted).toHaveBeenCalledWith(identity, proposal.id, 'version-2')
  })

  it('returns stale without writing when the head moved', async () => {
    const saveTextEdit = vi.fn()
    const actualHead = { ...head, id: 'version-2', versionNumber: 2 }
    const review = new ManuscriptProposalReview(
      {
        recoverTextEdit: vi.fn(),
        inspect: vi
          .fn()
          .mockResolvedValue(inspect({ headVersionId: actualHead.id, headVersion: actualHead })),
        saveTextEdit
      },
      { get: vi.fn().mockResolvedValue(proposal), accept: vi.fn(), reject: vi.fn() }
    )

    await expect(review.accept(identity, proposal.id)).resolves.toEqual({
      kind: 'stale',
      proposalId: proposal.id,
      actualHead
    })
    expect(saveTextEdit).not.toHaveBeenCalled()
  })

  it('replays a journaled accept even when the current head moved', async () => {
    const recovered = vi.fn().mockResolvedValue({
      kind: 'created',
      replayed: true,
      version: { ...head, id: 'version-2', versionNumber: 2, basedOnVersionId: head.id },
      headVersionId: 'version-2'
    })
    const accepted = vi.fn().mockResolvedValue(undefined)
    const review = new ManuscriptProposalReview(
      {
        recoverTextEdit: recovered,
        inspect: vi.fn().mockResolvedValue(
          inspect({
            headVersionId: 'version-user-edit',
            headVersion: { ...head, id: 'version-user-edit', versionNumber: 2 }
          })
        ),
        saveTextEdit: vi.fn()
      },
      { get: vi.fn().mockResolvedValue(proposal), accept: accepted, reject: vi.fn() }
    )

    await expect(review.accept(identity, proposal.id)).resolves.toMatchObject({
      kind: 'saved',
      result: { replayed: true }
    })
    expect(recovered).toHaveBeenCalledOnce()
    expect(accepted).toHaveBeenCalledWith(identity, proposal.id, 'version-2')
  })

  it('rejects without touching managed versions', async () => {
    const recovered = vi.fn()
    const rejected = vi.fn().mockResolvedValue(true)
    const review = new ManuscriptProposalReview(
      { recoverTextEdit: recovered, inspect: vi.fn(), saveTextEdit: vi.fn() },
      { get: vi.fn().mockResolvedValue(proposal), accept: vi.fn(), reject: rejected }
    )
    await expect(review.reject(identity, proposal.id)).resolves.toEqual({
      kind: 'rejected',
      proposalId: proposal.id
    })
    expect(recovered).not.toHaveBeenCalled()
    expect(rejected).toHaveBeenCalledWith(identity, proposal.id)
  })
})
