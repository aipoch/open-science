import type { PersistedChatSession, PersistedRuntimeSessionAdmission } from './session-persistence'

type RuntimeSessionPath = Pick<
  PersistedRuntimeSessionAdmission,
  'rootFrameId' | 'agentFrameId' | 'messageBranchId' | 'runtimeSegmentId'
>

// Execution follows the active frame's latest segment, even for prompts authored on older ones.
export const activeRuntimeSessionPath = (
  graph: PersistedChatSession['conversationGraph']
): RuntimeSessionPath | undefined => {
  const frame = graph?.frames.find(({ id }) => id === graph.activeFrameId)
  const segment = graph?.runtimeSegments.findLast(({ agentFrameId }) => agentFrameId === frame?.id)
  if (!graph || !frame || !segment) return undefined
  return {
    rootFrameId: graph.rootFrameId,
    agentFrameId: frame.id,
    messageBranchId: frame.activeBranchId,
    runtimeSegmentId: segment.id
  }
}

// The Session's Main-owned admission proves that this execution path may retain a prompt from an
// older Segment. Execution ids differ across legitimate continuations, so match the durable path.
export const hasDurableRuntimeSessionAdmission = (
  session: PersistedChatSession,
  context: RuntimeSessionPath & Pick<PersistedRuntimeSessionAdmission, 'promptMessageId'>,
  promptRuntimeSegmentId: string
): boolean =>
  session.runtimeTranscriptOwner === 'main' &&
  session.runtimeSessionAdmissions?.some(
    (admission) =>
      admission.rootFrameId === context.rootFrameId &&
      admission.agentFrameId === context.agentFrameId &&
      admission.messageBranchId === context.messageBranchId &&
      admission.runtimeSegmentId === context.runtimeSegmentId &&
      admission.promptMessageId === context.promptMessageId &&
      admission.promptRuntimeSegmentId === promptRuntimeSegmentId
  ) === true
