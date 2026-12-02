import { createHash } from 'node:crypto'

import type {
  ManagedFileIdentity,
  ManagedFileVersionInspectResult,
  ManagedFileVersionSaveTextEditRequest,
  SaveTextEditResult
} from '../../shared/managed-file-versions'
import type { PersistedChatSession } from '../../shared/session-persistence'
import type {
  ManuscriptProposal,
  ManuscriptProposalAcceptOutcome,
  ManuscriptProposalRejectOutcome
} from '../../shared/manuscript-proposal'

export type ManuscriptProposalReviewService = Readonly<{
  inspect(
    request: ManagedFileIdentity & { versionId?: string }
  ): Promise<ManagedFileVersionInspectResult>
  saveTextEdit(request: ManagedFileVersionSaveTextEditRequest): Promise<SaveTextEditResult>
  recoverTextEdit(
    request: ManagedFileVersionSaveTextEditRequest
  ): Promise<SaveTextEditResult | undefined>
}>

export type ManuscriptProposalReviewScope = Readonly<{
  projectId: string
  sessionId: string
  proposalId: string
}>

export type ManuscriptProposalSource = Readonly<{
  get(identity: ManagedFileIdentity, proposalId: string): Promise<ManuscriptProposal | undefined>
  reject(identity: ManagedFileIdentity, proposalId: string): Promise<boolean>
  accept(identity: ManagedFileIdentity, proposalId: string, versionId: string): Promise<void>
}>

export const proposalSourceFromSession = (
  session: PersistedChatSession,
  mutate: (next: PersistedChatSession) => Promise<void>
): ManuscriptProposalSource => {
  const find = (proposalId: string): ManuscriptProposal | undefined =>
    session.messages
      .filter((message) => message.role === 'agent')
      .map((message) => message.manuscriptProposal)
      .find((proposal) => proposal?.id === proposalId)
  const resolve = async (
    identity: ManagedFileIdentity,
    proposalId: string,
    outcome: 'accepted' | 'rejected',
    versionId?: string
  ): Promise<boolean> => {
    const proposal = find(proposalId)
    if (!proposal) return false
    if (
      proposal.target.source !== identity.source ||
      proposal.target.projectId !== identity.projectId ||
      proposal.target.fileId !== identity.fileId
    )
      return false
    const existing = session.manuscriptProposalResolutions?.some(
      (resolution) => resolution.proposalId === proposalId
    )
    if (existing) return true
    await mutate({
      ...session,
      manuscriptProposalResolutions: [
        ...(session.manuscriptProposalResolutions ?? []),
        { proposalId, outcome, resolvedAt: Date.now(), ...(versionId ? { versionId } : {}) }
      ],
      updatedAt: Math.max(session.updatedAt + 1, Date.now())
    })
    return true
  }
  return {
    get: async (_identity, proposalId) => find(proposalId),
    reject: (identity, proposalId) => resolve(identity, proposalId, 'rejected'),
    accept: async (identity, proposalId, versionId) => {
      await resolve(identity, proposalId, 'accepted', versionId)
    }
  }
}

const operationIdForProposal = ({ id, target }: ManuscriptProposal): string =>
  `manuscript-proposal-${createHash('sha256')
    .update(JSON.stringify([target.projectId, target.sessionId, target.source, target.fileId, id]))
    .digest('hex')}`

const writeRequest = (
  identity: ManagedFileIdentity,
  proposal: ManuscriptProposal,
  baseVersionId: string
): ManagedFileVersionSaveTextEditRequest => ({
  ...identity,
  basedOnVersionId: baseVersionId,
  expectedHeadVersionId: baseVersionId,
  content: proposal.proposedContent,
  operationId: operationIdForProposal(proposal)
})

export const identityForProposal = (
  proposal: ManuscriptProposal
): ManagedFileIdentity | undefined => {
  if (
    (proposal.target.source !== 'artifact' && proposal.target.source !== 'upload') ||
    !proposal.target.projectId ||
    !proposal.target.fileId ||
    !proposal.base.versionId
  )
    return undefined
  return {
    source: proposal.target.source,
    projectId: proposal.target.projectId,
    fileId: proposal.target.fileId
  }
}

class ManuscriptProposalReview {
  constructor(
    private readonly service: ManuscriptProposalReviewService,
    private readonly proposals: ManuscriptProposalSource
  ) {}

  async accept(
    identity: ManagedFileIdentity,
    proposalId: string
  ): Promise<ManuscriptProposalAcceptOutcome> {
    const proposal = await this.proposals.get(identity, proposalId)
    if (!proposal) return { kind: 'missing', proposalId }
    const targetIdentity = identityForProposal(proposal)
    if (
      !targetIdentity ||
      targetIdentity.source !== identity.source ||
      targetIdentity.projectId !== identity.projectId ||
      targetIdentity.fileId !== identity.fileId
    )
      return { kind: 'invalid-target', proposalId }

    const inspected = await this.service.inspect({
      ...targetIdentity,
      versionId: proposal.base.versionId
    })
    const baseVersionId = proposal.base.versionId
    if (
      !baseVersionId ||
      inspected.sessionId !== proposal.target.sessionId ||
      inspected.displayName !== proposal.target.name ||
      !/\.(md|markdown)$/iu.test(inspected.displayName)
    )
      return { kind: 'invalid-target', proposalId }
    if (inspected.selectedVersionId !== baseVersionId || inspected.text !== proposal.base.content) {
      return inspected.headVersion
        ? { kind: 'stale', proposalId, actualHead: inspected.headVersion }
        : { kind: 'invalid-target', proposalId }
    }

    const request = writeRequest(identity, proposal, baseVersionId)
    // Replay an already-journaled operation before applying the mutable-head check. A publication
    // can succeed while Session resolution is interrupted; a later user edit must not turn that
    // completed operation into a false stale result. recoverTextEdit is recovery-only and cannot
    // create a new journal entry.
    const recovered = await this.service.recoverTextEdit(request)
    const result =
      recovered ??
      (inspected.headVersionId === baseVersionId
        ? await this.service.saveTextEdit(request)
        : undefined)
    if (!result)
      return inspected.headVersion
        ? { kind: 'stale', proposalId, actualHead: inspected.headVersion }
        : { kind: 'invalid-target', proposalId }
    if (result.kind === 'conflict') {
      return { kind: 'stale', proposalId, actualHead: result.actualHead }
    }
    await this.proposals.accept(identity, proposalId, result.version.id)
    return { kind: 'saved', proposalId, result }
  }

  async reject(
    identity: ManagedFileIdentity,
    proposalId: string
  ): Promise<ManuscriptProposalRejectOutcome> {
    const proposal = await this.proposals.get(identity, proposalId)
    if (!proposal) return { kind: 'missing', proposalId }
    const rejected = await this.proposals.reject(identity, proposalId)
    return rejected ? { kind: 'rejected', proposalId } : { kind: 'missing', proposalId }
  }
}

export { ManuscriptProposalReview, operationIdForProposal }
