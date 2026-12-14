import {
  compareHandoffEventOrder,
  type HandoffContinuationSummary,
  type HandoffLifecycleEvent,
  type HandoffLifecycleFailure,
  type HandoffLifecyclePhase,
  type HandoffTarget
} from '../../../../shared/handoff-lifecycle'

export type HandoffTranscriptProjection = {
  id: string
  handoffId: string
  sessionId: string
  originatingTurnId: string
  originatingUserMessageId: string
  // The initial event anchors one mutable lifecycle row in the existing transcript timeline.
  timelineAt: number
  phase: HandoffLifecyclePhase
  target: HandoffTarget
  provenance: Pick<HandoffLifecycleEvent['provenance'], 'attachmentIds' | 'artifactIds'>
  continuation?: HandoffContinuationSummary
  cancelled?: true
  failure?: HandoffLifecycleFailure
}

// Keep one row per user turn, even when it owns several distinct handoffs.
const projectHandoffLifecycle = (
  events: readonly HandoffLifecycleEvent[]
): HandoffTranscriptProjection[] => {
  const turns = new Map<string, { latest: HandoffLifecycleEvent; timelineAt: number }>()
  for (const event of events) {
    const key = JSON.stringify([event.sessionId, event.provenance.originatingTurnId])
    const turn = turns.get(key)
    if (!turn) {
      turns.set(key, { latest: event, timelineAt: event.observedAt })
      continue
    }
    turn.timelineAt = Math.min(turn.timelineAt, event.observedAt)
    const newer =
      event.id === turn.latest.id
        ? event.sequence > turn.latest.sequence
        : compareHandoffEventOrder(event, turn.latest) > 0
    if (newer) turn.latest = event
  }
  return Array.from(turns.values(), ({ latest: event, timelineAt }) => ({
    id: `handoff:${event.sessionId}:${event.provenance.originatingTurnId}`,
    handoffId: event.id,
    sessionId: event.sessionId,
    originatingTurnId: event.provenance.originatingTurnId,
    originatingUserMessageId: event.provenance.originatingUserMessageId,
    timelineAt,
    phase: event.phase,
    target: event.target,
    provenance: {
      attachmentIds: event.provenance.attachmentIds,
      artifactIds: event.provenance.artifactIds
    },
    ...(event.cancelled ? { cancelled: true as const } : {}),
    ...(event.continuation ? { continuation: event.continuation } : {}),
    ...(event.failure ? { failure: event.failure } : {})
  })).sort((left, right) => left.timelineAt - right.timelineAt || left.id.localeCompare(right.id))
}

export { projectHandoffLifecycle }
