import { z } from 'zod'

import type {
  ManuscriptProposal,
  ManuscriptProposalAcceptOutcome,
  ManuscriptProposalRejectOutcome,
  ManuscriptProposalReviewRequest
} from '../../shared/manuscript-proposal'
import type {
  PersistedChatSession,
  ManuscriptProposalResolution
} from '../../shared/session-persistence'
import type { ManagedFileVersionService } from '../managed-file-versions/service'
import type { ApplicationInvocation } from '../application-command-router'
import { requireDesktopCaller } from '../caller-context'
import { identityForProposal, ManuscriptProposalReview, proposalSourceFromSession } from './review'

const requestSchema = z
  .object({
    projectId: z.string().min(1).max(256),
    sessionId: z.string().min(1).max(256),
    proposalId: z.string().min(1).max(256)
  })
  .strict()

export type ManuscriptProposalCommands = Readonly<{
  accept(
    invocation: ApplicationInvocation<readonly [ManuscriptProposalReviewRequest]>
  ): Promise<ManuscriptProposalAcceptOutcome>
  reject(
    invocation: ApplicationInvocation<readonly [ManuscriptProposalReviewRequest]>
  ): Promise<ManuscriptProposalRejectOutcome>
}>

type SessionRepository = Readonly<{
  loadSessionWithDiagnostics(
    projectId: string,
    sessionId: string,
    options?: { mode?: 'repair' | 'read-only'; preserveRuntimeState?: boolean }
  ): Promise<
    | { status: 'found'; session: PersistedChatSession }
    | { status: 'missing' }
    | { status: 'unreadable' }
  >
}>

type SessionAuthority = Readonly<{
  mutateRuntimeSession(
    scope: { projectId: string; sessionId: string },
    mutate: (session: PersistedChatSession) => PersistedChatSession
  ): Promise<PersistedChatSession>
}>

const findProposal = (
  session: PersistedChatSession,
  proposalId: string
): ManuscriptProposal | undefined =>
  session.messages
    .filter((message) => message.role === 'agent')
    .map((message) => message.manuscriptProposal)
    .find((proposal): proposal is ManuscriptProposal => proposal?.id === proposalId)

const resolutionFrom = (
  session: PersistedChatSession,
  proposalId: string
): ManuscriptProposalResolution | undefined =>
  session.manuscriptProposalResolutions?.find((resolution) => resolution.proposalId === proposalId)

const resolveSession = (
  session: PersistedChatSession,
  proposalId: string,
  outcome: 'accepted' | 'rejected',
  versionId: string | undefined
): PersistedChatSession => {
  if (resolutionFrom(session, proposalId)) return session
  return {
    ...session,
    manuscriptProposalResolutions: [
      ...(session.manuscriptProposalResolutions ?? []),
      {
        proposalId,
        outcome,
        resolvedAt: Date.now(),
        ...(versionId ? { versionId } : {})
      }
    ],
    updatedAt: Math.max(session.updatedAt + 1, Date.now())
  }
}

export const createManuscriptProposalCommands = (dependencies: {
  sessionRepository: SessionRepository
  sessionAuthority: SessionAuthority
  managedFileVersions: Pick<
    ManagedFileVersionService,
    'inspect' | 'saveTextEdit' | 'recoverTextEdit'
  >
  withDataRootWrite<Result>(write: () => Promise<Result>): Promise<Result>
  onSaved?(identity: { source: 'artifact' | 'upload'; projectId: string; fileId: string }): void
}): ManuscriptProposalCommands => {
  const load = async (
    request: ManuscriptProposalReviewRequest
  ): Promise<PersistedChatSession | undefined> => {
    const loaded = await dependencies.sessionRepository.loadSessionWithDiagnostics(
      request.projectId,
      request.sessionId,
      { mode: 'read-only', preserveRuntimeState: true }
    )
    if (loaded.status === 'unreadable')
      throw new Error('Manuscript proposal session could not be read.')
    if (loaded.status !== 'found') return undefined
    return loaded.session
  }

  const makeReview = (
    session: PersistedChatSession,
    request: ManuscriptProposalReviewRequest
  ): ManuscriptProposalReview => {
    const source = proposalSourceFromSession(session, async (next) => {
      await dependencies.sessionAuthority.mutateRuntimeSession(
        { projectId: request.projectId, sessionId: request.sessionId },
        (latest) => {
          const resolution = next.manuscriptProposalResolutions?.find(
            (candidate) => candidate.proposalId === request.proposalId
          )
          return resolution
            ? resolveSession(latest, request.proposalId, resolution.outcome, resolution.versionId)
            : latest
        }
      )
    })
    return new ManuscriptProposalReview(dependencies.managedFileVersions, source)
  }

  // Read the latest Session inside the queue so simultaneous decisions observe the winner.
  const pending = new Map<string, Promise<unknown>>()
  const serialize = async <T>(
    request: ManuscriptProposalReviewRequest,
    action: () => Promise<T>
  ): Promise<T> => {
    const key = JSON.stringify([request.projectId, request.sessionId, request.proposalId])
    const previous = pending.get(key) ?? Promise.resolve()
    const operation = previous
      .catch(() => undefined)
      .then(() => dependencies.withDataRootWrite(action))
    pending.set(key, operation)
    try {
      return await operation
    } finally {
      if (pending.get(key) === operation) pending.delete(key)
    }
  }
  return {
    accept: async (invocation) => {
      requireDesktopCaller(invocation.callerContext)
      const request = requestSchema.parse(invocation.args[0])
      return serialize<ManuscriptProposalAcceptOutcome>(request, async () => {
        const session = await load(request)
        const existing = session && resolutionFrom(session, request.proposalId)
        if (existing)
          return {
            kind: 'resolved' as const,
            proposalId: existing.proposalId,
            outcome: existing.outcome,
            versionId: existing.versionId
          }
        if (session?.archivedAt || session?.packageOrigin)
          throw new Error('This Session is read-only.')
        const proposal = session ? findProposal(session, request.proposalId) : undefined
        if (!session || !proposal) return { kind: 'missing', proposalId: request.proposalId }
        if (
          proposal.target.sessionId !== request.sessionId ||
          proposal.target.projectId !== request.projectId
        )
          return { kind: 'invalid-target', proposalId: request.proposalId }
        const identity = identityForProposal(proposal)
        if (!identity) return { kind: 'invalid-target', proposalId: request.proposalId }
        const outcome = await makeReview(session, request).accept(identity, request.proposalId)
        if (
          outcome.kind === 'saved' &&
          outcome.result.kind === 'created' &&
          !outcome.result.replayed
        )
          dependencies.onSaved?.(identity)
        return outcome
      })
    },
    reject: async (invocation) => {
      requireDesktopCaller(invocation.callerContext)
      const request = requestSchema.parse(invocation.args[0])
      return serialize<ManuscriptProposalRejectOutcome>(request, async () => {
        const session = await load(request)
        const existing = session && resolutionFrom(session, request.proposalId)
        if (existing)
          return {
            kind: 'resolved' as const,
            proposalId: existing.proposalId,
            outcome: existing.outcome,
            versionId: existing.versionId
          }
        if (session?.archivedAt || session?.packageOrigin)
          throw new Error('This Session is read-only.')
        const proposal = session ? findProposal(session, request.proposalId) : undefined
        if (!session || !proposal) return { kind: 'missing', proposalId: request.proposalId }
        if (
          proposal.target.sessionId !== request.sessionId ||
          proposal.target.projectId !== request.projectId
        )
          return { kind: 'missing', proposalId: request.proposalId }
        const identity = identityForProposal(proposal)
        if (!identity) return { kind: 'missing', proposalId: request.proposalId }
        return makeReview(session, request).reject(identity, request.proposalId)
      })
    }
  }
}
