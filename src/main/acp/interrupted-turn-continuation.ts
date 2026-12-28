import {
  recoverableConversationPrompt,
  canResendConversationPrompt
} from '../../shared/conversation-recovery'
import { isDeepStrictEqual } from 'node:util'

import type {
  AcpContinueInterruptedTurnRequest,
  AcpPromptRequest,
  AcpRuntimeState
} from '../../shared/acp'
import { prepareAnnotationsForAgent } from '../../shared/annotations'
import {
  getActiveConversationContext,
  resolveActiveConversationActivities,
  resolveActiveConversationMessages
} from '../../shared/conversation-graph'
import { hasDurableRuntimeSessionAdmission } from '../../shared/runtime-session-admission'
import { buildSessionHistoryReplay } from '../../shared/session-history-replay'
import { replayedPromptUpload, taskUploadReference } from './file-reference-resolver'
import { buildSaveAsSkillHistoryReplay } from './save-as-skill-history'
import { sessionPdfContextToFileReferences } from '../../shared/session-pdf-context'
import {
  isHiddenControlMessage,
  sanitizeSessionReferences,
  type PersistedChatSession
} from '../../shared/session-persistence'
import { toRuntimeUploadedAttachment, uploadIdentityKey } from '../../shared/uploads'
import { notebookUserOperation, withNotebookUserOperation } from '../notebook/execution-intent'
import type { TaskNotificationService } from '../notifications/task-notifications'

const INTERRUPTED_TURN_CONTINUATION_PROMPT =
  'Continue the interrupted turn from where it stopped. Do not repeat completed work or completed tool calls unless needed to finish the original request. ' +
  'If any operations were denied permission in this turn, continue only with independent work that is already permitted. ' +
  'Do not retry the denied operations or use another tool or route to perform them. Explain what could not be completed.'
const SAVE_AS_SKILL_PROMPT = `[System] Distill this session into a reusable Skill.

Review the active conversation branch: what was the goal, which agents and tools were used, what were the key steps, and what steering or corrections did the user provide along the way? Capture the reusable pattern, not a verbatim transcript.

If the recorded evidence is missing, incomplete, or omitted, inspect available Session or Notebook history before inferring execution steps. Do not infer a procedure from a completion notice alone. If the evidence cannot be recovered, explain the limitation and stop.

First decide whether the branch contains a settled procedure the user is likely to run again. If it does not, briefly explain why and stop. If it does, load Customize and follow its Skill Creator workflow.`

const buildContinuationPrompt = (
  prompt: PersistedChatSession['messages'][number],
  contextReset: boolean
): string =>
  prompt.turnIntent === 'save-as-skill'
    ? SAVE_AS_SKILL_PROMPT
    : contextReset
      ? INTERRUPTED_TURN_CONTINUATION_PROMPT
      : `${INTERRUPTED_TURN_CONTINUATION_PROMPT}\n\nOriginal user request:\n${prompt.content}`

type InterruptedTurnContinuationRuntime = {
  getState(): AcpRuntimeState
  getLatestUserPrompt(sessionId: string, promptMessageId: string): AcpPromptRequest | undefined
  startContinuation(request: AcpPromptRequest): Promise<void>
}

type InterruptedTurnContinuationDependencies = {
  runtime: InterruptedTurnContinuationRuntime
  loadSession(projectId: string, sessionId: string): Promise<PersistedChatSession | undefined>
  startDispatchAdmittedContinuation?: (
    request: AcpPromptRequest,
    validate: () => Promise<void>
  ) => Promise<unknown>
  notifications?: Pick<TaskNotificationService, 'trackPrompt' | 'untrackPrompt'>
}

const expectedFrameworkForReplayTarget = (
  target: NonNullable<AcpContinueInterruptedTurnRequest['contextReset']>['historyReplayTarget']
): NonNullable<PersistedChatSession['agentFrameworkId']> => {
  const frameworks: Record<typeof target, NonNullable<PersistedChatSession['agentFrameworkId']>> = {
    'claude-code': 'claude-code',
    opencode: 'opencode',
    codebuddy: 'codebuddy',
    pi: 'pi',
    'open-science-agent': 'open-science-agent',
    'codex-response': 'codex',
    'codex-bridge': 'codex'
  }
  return frameworks[target]
}

const requireInterruptedTurn = (
  session: PersistedChatSession,
  request: AcpContinueInterruptedTurnRequest
): NonNullable<PersistedChatSession['messages'][number]> => {
  const prompt = recoverableConversationPrompt(session, request.promptMessageId)
  if (!prompt)
    throw new Error(
      'Resume no longer matches the interrupted turn on the active Conversation Branch.'
    )

  return prompt
}

const resolveProvenanceContext = (
  session: PersistedChatSession,
  request: AcpContinueInterruptedTurnRequest
): NonNullable<AcpPromptRequest['provenanceContext']> => {
  const graph = session.conversationGraph
  if (!graph) return { promptMessageId: request.promptMessageId }

  const provenance = getActiveConversationContext(graph, request.promptMessageId)
  const contextReset = request.contextReset
  if (!contextReset) {
    // A previous Retry may already have replayed history into the attached provider context.
    // Keep the original Message provenance and use the admitted execution Segment for this attempt.
    const current = graph.runtimeSegments.findLast(
      (candidate) => candidate.agentFrameId === provenance.agentFrameId
    )
    if (current && current.endedAt === undefined && current.id !== provenance.runtimeSegmentId) {
      const execution = { ...provenance, runtimeSegmentId: current.id }
      if (hasDurableRuntimeSessionAdmission(session, execution, provenance.runtimeSegmentId))
        return execution
    }
    return provenance
  }

  const segment = graph.runtimeSegments.find(
    (candidate) => candidate.id === contextReset.runtimeSegmentId
  )
  const expectedFramework = expectedFrameworkForReplayTarget(contextReset.historyReplayTarget)
  if (
    !segment ||
    segment.agentFrameId !== provenance.agentFrameId ||
    segment.frameworkId !== expectedFramework ||
    (session.agentFrameworkId && session.agentFrameworkId !== expectedFramework)
  ) {
    throw new Error('Resume Runtime Segment does not match the adopted Agent context.')
  }

  return { ...provenance, runtimeSegmentId: segment.id }
}

const completedRecoveryTools = (session: PersistedChatSession, promptMessageId: string): string => {
  const graph = session.conversationGraph
  const visible = graph
    ? new Set(resolveActiveConversationActivities(graph).activities.map(({ id }) => id))
    : undefined
  const tools = (graph?.activities ?? session.activities ?? [])
    .filter(
      (activity) =>
        activity.promptMessageId === promptMessageId &&
        activity.kind === 'tool' &&
        activity.status === 'completed' &&
        !activity.appOwned &&
        !activity.toolDisposition &&
        (!visible || visible.has(activity.id))
    )
    .slice(-12)
    .map((activity) => (activity.providerToolName ?? activity.title).slice(0, 120))
  return tools.length
    ? `\n\nRecorded completed tool calls for this request: ${JSON.stringify(tools)}. Check the existing results before attempting the same operation again.`
    : ''
}

const buildContinuationRequest = (
  session: PersistedChatSession,
  prompt: PersistedChatSession['messages'][number],
  request: AcpContinueInterruptedTurnRequest,
  livePrompt: AcpPromptRequest | undefined
): AcpPromptRequest => {
  const resendOriginal =
    prompt.turnIntent !== 'save-as-skill' && canResendConversationPrompt(session, prompt)
  const skillIds = prompt.parts?.flatMap((part) => (part.type === 'skill' ? [part.id] : []))
  const referencedArtifacts = (prompt.parts ?? []).reduce<
    NonNullable<AcpPromptRequest['referencedArtifacts']>
  >((references, part) => {
    if (part.type !== 'artifact') return references
    references.push(
      part.source === 'linked-folder'
        ? {
            id: part.id,
            name: part.name,
            source: part.source,
            rootId: part.rootId,
            relativePath: part.relativePath,
            mimeType: part.mimeType
          }
        : {
            id: part.id,
            name: part.name,
            path: part.path,
            source: part.source,
            sourceFileId: part.sourceFileId,
            mimeType: part.mimeType,
            versionId: part.versionId,
            checksum: part.checksum
          }
    )
    return references
  }, [])
  if (prompt.pdfContext) {
    for (const pdfReference of sessionPdfContextToFileReferences(
      session.projectId,
      prompt.pdfContext
    )) {
      if (
        !referencedArtifacts.some(
          (reference) =>
            reference.source !== 'linked-folder' &&
            pdfReference.source !== 'linked-folder' &&
            reference.source === pdfReference.source &&
            reference.versionId === pdfReference.versionId
        )
      ) {
        referencedArtifacts.push(pdfReference)
      }
    }
  }
  const completedTools =
    request.contextReset && prompt.turnIntent !== 'save-as-skill'
      ? completedRecoveryTools(session, prompt.id)
      : ''
  const taskUploads = prompt.uploads?.filter((upload) => upload.taskInput) ?? []
  const taskReferences = taskUploads.map((upload) => taskUploadReference(session.projectId, upload))
  const taskVersionIds = new Set(taskReferences.map((reference) => reference.versionId))
  const preparedAnnotations = prepareAnnotationsForAgent(
    resendOriginal
      ? prompt.content
      : buildContinuationPrompt(prompt, Boolean(request.contextReset)) + completedTools,
    prompt.annotations ?? [],
    livePrompt?.referencedArtifacts?.length ? livePrompt.referencedArtifacts : referencedArtifacts
  )
  // Use the durable selection even when the original request is still in memory. An ordinary
  // file reference or an annotation may name the same Version without pinning it.
  const continuationReferences = [
    ...(preparedAnnotations.referencedArtifacts ?? []).filter(
      (reference) => reference.source !== 'upload' || !taskVersionIds.has(reference.versionId)
    ),
    ...taskReferences
  ]
  const referencedSessions = sanitizeSessionReferences(prompt.parts)
  const provenanceContext = resolveProvenanceContext(session, request)
  const contextReset = request.contextReset
  const replayMessages = contextReset
    ? (session.conversationGraph
        ? resolveActiveConversationMessages(session.conversationGraph)
        : session.messages
      )
        .filter(
          (message) =>
            !isHiddenControlMessage(message) && !(resendOriginal && message.id === prompt.id)
        )
        .map((message) =>
          message.role === 'agent' &&
          message.responseToMessageId === request.promptMessageId &&
          message.status === 'error'
            ? { ...message, status: 'complete' as const }
            : message
        )
    : undefined
  const replayDescriptor = contextReset
    ? {
        target: contextReset.historyReplayTarget,
        contextWindow: contextReset.contextWindow
      }
    : undefined
  const replay =
    contextReset && replayMessages && replayDescriptor
      ? prompt.turnIntent === 'save-as-skill'
        ? buildSaveAsSkillHistoryReplay(
            session,
            replayMessages,
            replayDescriptor,
            contextReset.supportsImageInput
          )
        : buildSessionHistoryReplay(
            replayMessages,
            replayDescriptor,
            session.projectId,
            contextReset.supportsImageInput
          )
      : undefined
  if (contextReset && !replay && !resendOriginal) {
    throw new Error('Interrupted conversation history could not be replayed after context reset.')
  }
  const attachments =
    contextReset && !resendOriginal
      ? undefined
      : livePrompt?.attachments?.length
        ? livePrompt.attachments.filter((upload) => !taskVersionIds.has(upload.versionId))
        : prompt.uploads
            ?.filter((upload) => !upload.taskInput)
            .map((upload) => toRuntimeUploadedAttachment(upload, session.projectId))
  if (replay && !resendOriginal && prompt.uploads?.length) {
    // The interrupted prompt is the last user turn. Earlier occurrences of the same
    // Version must not change the order of its immutable Notebook inputs.
    const latest = new Map(
      replay.historyAttachments.map((upload) => [uploadIdentityKey(upload), upload])
    )
    for (const upload of prompt.uploads) {
      const selected = latest.get(uploadIdentityKey(upload))
      if (selected) Object.assign(selected, { [replayedPromptUpload]: true })
    }
  }
  const retainedPromptImages = contextReset && !resendOriginal ? undefined : prompt.images

  const continuationRequest: AcpPromptRequest = {
    sessionId: request.sessionId,
    text: preparedAnnotations.promptText,
    memoryEnabled: session.memoryEnabled !== false,
    suppressUserMessage: true,
    provenanceContext,
    ...(prompt.turnIntent === 'plan-first' || livePrompt?.turnIntent === 'plan-first'
      ? { turnIntent: 'plan-first' as const }
      : {}),
    ...(prompt.turnIntent === 'save-as-skill'
      ? {}
      : livePrompt?.forcedSkillIds?.length
        ? { forcedSkillIds: livePrompt.forcedSkillIds }
        : skillIds?.length
          ? { forcedSkillIds: skillIds }
          : {}),
    ...(continuationReferences.length ? { referencedArtifacts: continuationReferences } : {}),
    ...(livePrompt?.referencedSessions?.length
      ? { referencedSessions: livePrompt.referencedSessions }
      : referencedSessions.length
        ? { referencedSessions }
        : {}),
    ...((livePrompt?.parts?.length ? livePrompt.parts : prompt.parts)?.length
      ? { parts: livePrompt?.parts?.length ? livePrompt.parts : prompt.parts }
      : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(preparedAnnotations.images?.length ? { currentImages: preparedAnnotations.images } : {}),
    ...(replay?.historyPreamble ? { historyPreamble: replay.historyPreamble } : {}),
    ...(replay?.historyAttachments.length ? { historyAttachments: replay.historyAttachments } : {}),
    ...(resendOriginal && retainedPromptImages?.length
      ? { historyImages: [...(replay?.historyImages ?? []), ...retainedPromptImages] }
      : replay?.historyImages.length
        ? { historyImages: replay.historyImages }
        : retainedPromptImages?.length
          ? { historyImages: retainedPromptImages }
          : {}),
    ...(contextReset ? { contextReset: true } : {})
  }
  const operation = resendOriginal ? notebookUserOperation(request) : undefined
  return operation
    ? withNotebookUserOperation(continuationRequest, {
        ...operation,
        retryNotStartedPrompt: true
      })
    : continuationRequest
}

// Continues one durable interrupted turn through the app-owned prompt path. The renderer supplies
// only identity and a closed replay policy; all hidden provider content is reconstructed in Main.
export const continueInterruptedTurn = async (
  dependencies: InterruptedTurnContinuationDependencies,
  request: AcpContinueInterruptedTurnRequest
): Promise<AcpRuntimeState> => {
  const session = await dependencies.loadSession(request.projectId, request.sessionId)
  if (!session) throw new Error('Interrupted Session could not be loaded.')
  const prompt = requireInterruptedTurn(session, request)
  const livePrompt = dependencies.runtime.getLatestUserPrompt(
    request.sessionId,
    request.promptMessageId
  )
  const snapshot = dependencies.runtime.getState()
  if (
    livePrompt &&
    (snapshot.agentPromptInFlightSessionIds ?? snapshot.promptInFlightSessionIds).includes(
      request.sessionId
    )
  ) {
    return snapshot
  }

  const tracked = dependencies.notifications?.trackPrompt({
    sessionId: request.sessionId,
    text: prompt.content
  })
  try {
    const continuation = buildContinuationRequest(session, prompt, request, livePrompt)
    if (dependencies.startDispatchAdmittedContinuation) {
      await dependencies.startDispatchAdmittedContinuation(continuation, async () => {
        const admittedSession = await dependencies.loadSession(request.projectId, request.sessionId)
        if (!admittedSession) throw new Error('Interrupted Session could not be loaded.')
        const admittedPrompt = requireInterruptedTurn(admittedSession, request)
        const admittedLivePrompt = dependencies.runtime.getLatestUserPrompt(
          request.sessionId,
          request.promptMessageId
        )
        const admittedContinuation = buildContinuationRequest(
          admittedSession,
          admittedPrompt,
          request,
          admittedLivePrompt
        )
        if (!isDeepStrictEqual(admittedContinuation, continuation)) {
          throw new Error('Interrupted Session changed before provider admission.')
        }
      })
    } else {
      await dependencies.runtime.startContinuation(continuation)
    }
  } catch (error) {
    if (tracked) dependencies.notifications?.untrackPrompt(request.sessionId, tracked)
    throw error
  }
  return dependencies.runtime.getState()
}

export type { InterruptedTurnContinuationDependencies, InterruptedTurnContinuationRuntime }
export { SAVE_AS_SKILL_PROMPT }
