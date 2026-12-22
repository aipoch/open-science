import type { PersistedChatSession } from './session-persistence'

// A branch created without a prompt owns an app ID before it has a provider thread.
// Legacy branches can use their original provider ID as the app ID.
const localBranchPrefix = 'branch-local-'
export const createLocalBranchId = (): string => localBranchPrefix + crypto.randomUUID()
export const isLocalBranchId = (id: string): boolean => id.startsWith(localBranchPrefix)
export const isLocalSessionBranch = (session: PersistedChatSession): boolean =>
  Boolean(session.branchSource && isLocalBranchId(session.id))

export const hasPendingBranchReplay = (session: PersistedChatSession): boolean =>
  session.pendingHistoryReplay?.kind === 'all' &&
  Boolean(session.forkOrigin || isLocalSessionBranch(session))

export const needsFreshBranchAttachment = (session: PersistedChatSession): boolean =>
  !session.providerSessionId && hasPendingBranchReplay(session)

export const createSessionBranchSource = (
  source: Pick<PersistedChatSession, 'id' | 'conversationGraph'>,
  headMessageId?: string
): NonNullable<PersistedChatSession['branchSource']> => {
  const graph = source.conversationGraph
  const frame = graph?.frames.find((candidate) => candidate.id === graph.activeFrameId)
  const branch = graph?.branches.find((candidate) => candidate.id === frame?.activeBranchId)

  return {
    sessionId: source.id,
    ...(frame ? { agentFrameId: frame.id } : {}),
    ...(branch ? { messageBranchId: branch.id } : {}),
    ...((headMessageId ?? branch?.headMessageId)
      ? { headMessageId: headMessageId ?? branch?.headMessageId }
      : {})
  }
}
