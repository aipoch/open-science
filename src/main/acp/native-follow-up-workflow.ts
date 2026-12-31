import {
  RequestError,
  type ClientConnection,
  type ContentBlock,
  type SessionNotification
} from '@agentclientprotocol/sdk'
import { randomUUID } from 'node:crypto'

import { createLogger } from '@aipoch/diagnostics/node'

import type {
  AcpRuntimeEventInput,
  AcpSteerFollowUpRefuseReason,
  AcpSteerFollowUpRequest,
  AcpSteerFollowUpResult
} from '../../shared/acp'
import type { FileReference } from '../../shared/artifacts'
import type { NotebookPromptInput } from '../../shared/notebook'
import type { MessagePart } from '../../shared/session-message-contract'
import { sanitizeMessageParts } from '../../shared/session-persistence'
import type { AgentFrameworkId } from '../../shared/settings'
import {
  HARNESS_STEERING_RECEIPT,
  HARNESS_STEERING_TURN,
  HARNESS_STEERING_UNCONFIRMED
} from '../harness-acp/config'
import {
  toPersistedUploadedAttachment,
  uploadIdentityKey,
  usesUploadReferences,
  type PersistedUploadedAttachment,
  type UploadedAttachment
} from '../../shared/uploads'
import type { AcpOpenCodeUsageApi } from './backend-generation-owner'
import type { RuntimeSessionOwner } from '../session-persistence/runtime-session-owner'
import type { AcpConnectionCapabilities } from './connection-resource-owner'
import type { ImageInputCompatibilityPort } from './image-input-compatibility-port'
import {
  ACP_STEERING_METHOD,
  ACP_STEERING_TIMEOUT_MS,
  CODEBUDDY_STEER_METHOD,
  OPENCODE_HTTP_STEER_TIMEOUT_MS,
  buildAcpSteeringParams,
  buildCodeBuddySteerParams,
  buildOpenCodeHttpFollowUpBody,
  contentBlocksToOpenCodeFollowUpParts,
  firstOpenCodeFollowUpText,
  interpretSteerOutcome,
  openCodeHttpFollowUpPath,
  parseCodeBuddySteer,
  parseOpenCodeHttpFollowUp,
  parseSteerOutcome,
  resolveNativeFollowUpRoute,
  steeringPromptFromText,
  type NativeFollowUpTransport,
  type OpenCodeHttpFollowUpPart
} from './native-follow-up'
import {
  appendNotebookInputPrompt,
  appendUploadReferenceManifest
} from './prompt-preparation-owner'
import type { VisionEvidenceSource } from './vision-evidence-repository'

type NativeFollowUpUserMessage = Readonly<{
  sessionId: string
  messageId: string
  text: string
  steeringOrigin: Readonly<{ promptMessageId: string; executionId: string }>
  uploads?: readonly PersistedUploadedAttachment[]
  parts?: readonly MessagePart[]
}>

export const nativeFollowUpMessageEvent = ({
  sessionId,
  messageId,
  text,
  steeringOrigin,
  uploads,
  parts
}: NativeFollowUpUserMessage): Extract<AcpRuntimeEventInput, { kind: 'message' }> => ({
  kind: 'message',
  level: 'info',
  sessionId,
  messageId,
  role: 'user',
  text,
  steering: true,
  promptMessageId: steeringOrigin.promptMessageId,
  promptExecutionId: steeringOrigin.executionId,
  ...(uploads && uploads.length > 0 ? { uploads: [...uploads] } : {}),
  ...(parts && parts.length > 0 ? { parts: [...parts] } : {})
})

type BuiltInSteeringReceipt = {
  providerSessionId: string
  turnToken: string
  message: NativeFollowUpUserMessage
  published: boolean
  settle(published: boolean): void
}

type NativeFollowUpNotebookTurnInputs = Readonly<{
  projectId: string
  sessionId: string
  livePromptMessageId: string
  uploads: readonly UploadedAttachment[]
  references: readonly FileReference[]
}>

type NativeFollowUpPreparedContent = Readonly<{
  prompt: readonly ContentBlock[]
  uploads?: readonly UploadedAttachment[]
  unreadableUploads?: ReadonlyArray<Readonly<{ id: string; versionId?: string }>>
  pdfOcrRequiredUploads?: ReadonlyArray<Readonly<{ id: string; versionId?: string }>>
  notebookTurnInputs?: NativeFollowUpNotebookTurnInputs
  uploadReferences?: readonly UploadedAttachment[]
  close?: () => void
  commitImageBudget?: () => void
}>

type NativeFollowUpPrepareTurnInputs = (request: {
  projectId: string
  appSessionId: string
  promptMessageId: string
  uploads: UploadedAttachment[]
  references: FileReference[]
  appendToTurn?: boolean
  versionDistinctUploadPaths?: boolean
}) => Promise<NativeFollowUpPreparedTurnInputs>

type NativeFollowUpPreparedTurnInputs = {
  inputs: readonly NotebookPromptInput[]
  commit: () => void
  discard?: () => void | Promise<void>
}

type NativeFollowUpLivePrompt = Readonly<{
  turnToken: string
  signal: AbortSignal
  promptMessageId?: string
}>

type SideChatAdvisoryFollowUpResult =
  Readonly<{ injected: true; promptMessageId: string }> | Readonly<{ injected: false }>

type NativeFollowUpWorkflowOptions = Readonly<{
  connection: () => ClientConnection | undefined
  capabilities: () => AcpConnectionCapabilities
  frameworkId: () => AgentFrameworkId
  openCodeUsageApi: () => AcpOpenCodeUsageApi | undefined
  activeProviderSessionId: (appSessionId: string) => string | undefined
  hasLivePrompt: (appSessionId: string) => boolean
  hasPendingPermission: (appSessionId: string) => boolean
  hasPendingSideChatInteraction?: (appSessionId: string) => boolean
  livePrompt?: (appSessionId: string) => NativeFollowUpLivePrompt | undefined
  sessionCwd: (appSessionId: string) => string | undefined
  runtimeSessions: Pick<RuntimeSessionOwner, 'admitSteering' | 'canSteer'> | undefined
  publishUserMessage: (input: NativeFollowUpUserMessage) => void
  prepareFollowUp?: (
    request: AcpSteerFollowUpRequest,
    signal: AbortSignal
  ) => Promise<NativeFollowUpPreparedContent>
  captureOpenCodeInputAppender?: (
    appSessionId: string
  ) => ((paths: readonly string[]) => void) | undefined
  prepareTurnInputs?: NativeFollowUpPrepareTurnInputs
  createMessageId?: () => string
  fetchImpl?: typeof fetch
  followUpTimeoutMs?: number
}>

type NativeFollowUpTurnInputs = Readonly<{
  uploads: readonly UploadedAttachment[]
  references: readonly FileReference[]
}>

type NativeFollowUpMediaInput = Readonly<{
  content: string | ContentBlock[]
  unreadableUploads?: ReadonlyArray<Readonly<{ id: string; versionId?: string }>>
  pdfOcrRequiredUploads?: ReadonlyArray<Readonly<{ id: string; versionId?: string }>>
  turnInputs?: NativeFollowUpTurnInputs
  uploadReferences?: readonly UploadedAttachment[]
  projectId: string
  sessionId: string
  livePromptMessageId?: string
  supportsImageInput: boolean
  imageSources?: ReadonlyArray<VisionEvidenceSource | undefined>
  historyImageCount: number
  signal?: AbortSignal
  imageCompatibility?: Pick<ImageInputCompatibilityPort, 'prepare'>
  close?: () => void
  commitImageBudget?: () => void
}>

const nativeFollowUpPromptBlocks = (content: string | ContentBlock[]): ContentBlock[] => {
  if (typeof content !== 'string') return content
  return content.trim() ? [{ type: 'text', text: content }] : []
}

const finalizeNativeFollowUpPreparedContent = async (
  input: NativeFollowUpMediaInput
): Promise<NativeFollowUpPreparedContent> => {
  let content: string | ContentBlock[]
  try {
    content = input.imageCompatibility
      ? await input.imageCompatibility.prepare({
          content: input.content,
          supportsImageInput: input.supportsImageInput,
          projectId: input.projectId,
          sessionId: input.sessionId,
          imageSources: input.imageSources,
          historyImageCount: input.historyImageCount,
          ...(input.signal ? { signal: input.signal } : {})
        })
      : input.content
  } catch (error) {
    try {
      input.close?.()
    } catch {
      // Media preparation failure remains authoritative over resource cleanup.
    }
    throw error
  }
  return {
    prompt: nativeFollowUpPromptBlocks(content),
    uploads: [...(input.turnInputs?.uploads ?? [])],
    ...(input.unreadableUploads?.length
      ? { unreadableUploads: Object.freeze([...input.unreadableUploads]) }
      : {}),
    ...(input.pdfOcrRequiredUploads?.length
      ? { pdfOcrRequiredUploads: Object.freeze([...input.pdfOcrRequiredUploads]) }
      : {}),
    ...(input.uploadReferences ? { uploadReferences: input.uploadReferences } : {}),
    ...(input.close ? { close: input.close } : {}),
    ...(input.commitImageBudget ? { commitImageBudget: input.commitImageBudget } : {}),
    ...(input.turnInputs && input.livePromptMessageId
      ? {
          notebookTurnInputs: {
            projectId: input.projectId,
            sessionId: input.sessionId,
            livePromptMessageId: input.livePromptMessageId,
            uploads: [...input.turnInputs.uploads],
            references: [...input.turnInputs.references]
          }
        }
      : {})
  }
}

const persistableUploads = (
  attachments: readonly UploadedAttachment[]
): PersistedUploadedAttachment[] =>
  attachments
    .filter((attachment) => Boolean(attachment.versionId))
    .map(toPersistedUploadedAttachment)

// The follow-up Message is published from these uploads, so the durable warning must be part of the
// published snapshot. Match the same logical id and immutable Version as the normal prompt path.
const markUnreadableUploads = (
  uploads: readonly PersistedUploadedAttachment[],
  unreadable: ReadonlyArray<Readonly<{ id: string; versionId?: string }>> | undefined
): PersistedUploadedAttachment[] => {
  if (!unreadable?.length) return [...uploads]
  const identities = new Set(unreadable.map(uploadIdentityKey))
  return uploads.map((upload) =>
    identities.has(uploadIdentityKey(upload))
      ? { ...upload, imageUnreadable: true as const }
      : upload
  )
}

const markPdfOcrRequiredUploads = (
  uploads: readonly PersistedUploadedAttachment[],
  required: ReadonlyArray<Readonly<{ id: string; versionId?: string }>> | undefined
): PersistedUploadedAttachment[] => {
  if (!required?.length) return [...uploads]
  const identities = new Set(required.map(uploadIdentityKey))
  return uploads.map((upload) =>
    identities.has(uploadIdentityKey(upload))
      ? { ...upload, pdfOcrRequired: true as const }
      : upload
  )
}

const log = createLogger('acp')

const refused = (reason: AcpSteerFollowUpRefuseReason): AcpSteerFollowUpResult =>
  Object.freeze({ injected: false, reason })

// Best-effort: discarding unused Notebook working copies never changes a refusal outcome.
const discardTurnInputs = (
  prepared: NativeFollowUpPreparedTurnInputs | undefined,
  sessionId: string
): void => {
  if (!prepared?.discard) return
  const failed = (error: unknown): void => {
    log.info('native follow-up notebook input discard failed', {
      sessionId,
      reason: error instanceof Error ? error.message : String(error)
    })
  }
  try {
    void Promise.resolve(prepared.discard()).catch(failed)
  } catch (error) {
    failed(error)
  }
}

const injected = (transport: NativeFollowUpTransport, messageId: string): AcpSteerFollowUpResult =>
  Object.freeze({ injected: true, transport, messageId })

class AcpNativeFollowUpWorkflow {
  private readonly preparedBySession = new Map<string, Map<string, Set<() => void>>>()
  private readonly builtInReceipts = new Map<string, BuiltInSteeringReceipt>()

  constructor(private readonly options: NativeFollowUpWorkflowOptions) {}

  acceptBuiltInReceipt(sessionId: string, notification: SessionNotification): boolean {
    const { update } = notification
    if (
      update.sessionUpdate !== 'user_message_chunk' ||
      update._meta?.[HARNESS_STEERING_RECEIPT] !== true
    )
      return false
    const id = update.messageId
    if (!id) return true
    const receipt = this.builtInReceipts.get(id)
    if (
      receipt &&
      receipt.providerSessionId === notification.sessionId &&
      receipt.message.sessionId === sessionId
    ) {
      this.builtInReceipts.delete(id)
      try {
        this.options.publishUserMessage(receipt.message)
        receipt.published = true
      } catch {
        log.warn('Could not publish confirmed built-in steering', { sessionId, messageId: id })
      } finally {
        receipt.settle(receipt.published)
      }
    }
    return true
  }

  private releaseBuiltInReceipts(sessionId?: string, turnToken?: string): void {
    for (const [id, receipt] of this.builtInReceipts) {
      if (sessionId !== undefined && receipt.message.sessionId !== sessionId) continue
      if (turnToken !== undefined && receipt.turnToken !== turnToken) continue
      this.builtInReceipts.delete(id)
      receipt.settle(false)
    }
  }

  releaseTurn(sessionId: string, turnToken: string): void {
    this.releaseBuiltInReceipts(sessionId, turnToken)
    const turns = this.preparedBySession.get(sessionId)
    const prepared = turns?.get(turnToken)
    turns?.delete(turnToken)
    if (turns?.size === 0) this.preparedBySession.delete(sessionId)
    for (const close of prepared ?? []) {
      try {
        close()
      } catch (error) {
        log.info('native follow-up resource cleanup failed', {
          sessionId,
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }

  releaseSession(sessionId: string): void {
    this.releaseBuiltInReceipts(sessionId)
    const turns = this.preparedBySession.get(sessionId)
    this.preparedBySession.delete(sessionId)
    for (const close of [...(turns?.values() ?? [])].flatMap((prepared) => [...prepared])) {
      try {
        close()
      } catch (error) {
        log.info('native follow-up resource cleanup failed', {
          sessionId,
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }

  clear(): void {
    this.releaseBuiltInReceipts()
    for (const sessionId of [...this.preparedBySession.keys()]) this.releaseSession(sessionId)
  }

  async steerSideChatAdvisory(
    request: AcpSteerFollowUpRequest
  ): Promise<SideChatAdvisoryFollowUpResult> {
    const live = this.options.livePrompt?.(request.sessionId)
    if (!live?.promptMessageId) return Object.freeze({ injected: false })
    const result = await this.dispatch(request, false, live.turnToken)
    return result.injected
      ? Object.freeze({ injected: true, promptMessageId: live.promptMessageId })
      : Object.freeze({ injected: false })
  }

  async steerFollowUp(
    request: AcpSteerFollowUpRequest,
    isCurrent?: () => boolean
  ): Promise<AcpSteerFollowUpResult> {
    return this.dispatch(request, true, undefined, isCurrent)
  }

  private async dispatch(
    request: AcpSteerFollowUpRequest,
    publishUserMessage: boolean,
    expectedTurnToken?: string,
    isCurrent: () => boolean = () => true
  ): Promise<AcpSteerFollowUpResult> {
    const initialLive = this.options.livePrompt?.(request.sessionId)
    if (!isCurrent()) return refused('prompt-required')
    const frameworkId = this.options.frameworkId()
    const builtIn = frameworkId === 'open-science-agent'
    const { runtimeSessions } = this.options
    if (publishUserMessage && !runtimeSessions) return refused('no-live-turn')
    const parts = sanitizeMessageParts(request.parts)
    const text =
      typeof request.text === 'string' && request.text.trim()
        ? request.text
        : parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('')
    const attachments = request.attachments ?? []
    const forcedSkillIds = request.forcedSkillIds?.length
      ? request.forcedSkillIds
      : [...new Set(parts.filter((part) => part.type === 'skill').map((part) => part.id))]
    const referencedArtifacts = request.referencedArtifacts?.length
      ? request.referencedArtifacts
      : parts.filter((part) => part.type === 'artifact')
    if (builtIn) {
      if (!publishUserMessage) return refused('not-advertised')
      if (!initialLive || initialLive.signal.aborted) return refused('no-live-turn')
      if (
        attachments.length ||
        request.referencedArtifacts?.length ||
        forcedSkillIds.length ||
        request.parts?.some(({ type }) => type !== 'text')
      )
        return refused('attachments')
      if (this.options.hasPendingPermission(request.sessionId)) return refused('prompt-required')
    }
    const openCodeUsageApi = this.options.openCodeUsageApi()
    const route = resolveNativeFollowUpRoute({
      advertisedSteering: this.options.capabilities().steering,
      hasLivePrompt: this.options.hasLivePrompt(request.sessionId),
      frameworkId,
      hasOpenCodeHttp: Boolean(openCodeUsageApi),
      text,
      hasAttachments: attachments.length > 0 || referencedArtifacts.length > 0,
      hasReferences: parts.some(
        (part) =>
          part.type === 'session' || part.type === 'literature' || part.type === 'literature-scope'
      ),
      hasForcedSkills: forcedSkillIds.length > 0
    })
    if (route.transport === 'unsupported') {
      log.info('native follow-up refused', {
        sessionId: request.sessionId,
        reason: route.reason,
        advertisedSteering: this.options.capabilities().steering,
        frameworkId: this.options.frameworkId()
      })
      return refused(route.reason)
    }

    const connection = this.options.connection()
    const providerSessionId = this.options.activeProviderSessionId(request.sessionId)
    if (
      !connection ||
      !providerSessionId ||
      !initialLive?.promptMessageId ||
      !initialLive.turnToken
    ) {
      log.info('native follow-up refused', {
        sessionId: request.sessionId,
        reason: 'no-live-turn',
        transport: route.transport
      })
      return refused('no-live-turn')
    }

    const steeringOrigin = {
      promptMessageId: initialLive.promptMessageId,
      executionId: initialLive.turnToken
    }
    let prompt: readonly ContentBlock[]
    let preparedUploads: readonly UploadedAttachment[] | undefined
    let unreadableUploads: NativeFollowUpPreparedContent['unreadableUploads']
    let pdfOcrRequiredUploads: NativeFollowUpPreparedContent['pdfOcrRequiredUploads']
    let uploadReferences: readonly UploadedAttachment[] | undefined
    let notebookTurnInputs: NativeFollowUpNotebookTurnInputs | undefined
    let preparedTurnInputs: NativeFollowUpPreparedTurnInputs | undefined
    let closePrepared: (() => void) | undefined
    let commitImageBudget: (() => void) | undefined
    const closePreparedNow = (): void => {
      const close = closePrepared
      closePrepared = undefined
      if (!close) return
      try {
        close()
      } catch (error) {
        log.info('native follow-up resource cleanup failed', {
          sessionId: request.sessionId,
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    }
    const discardPreparedTurnInputs = (): void => {
      const prepared = preparedTurnInputs
      preparedTurnInputs = undefined
      discardTurnInputs(prepared, request.sessionId)
    }
    const refusePrepared = (reason: AcpSteerFollowUpRefuseReason): AcpSteerFollowUpResult => {
      discardPreparedTurnInputs()
      closePreparedNow()
      return refused(reason)
    }
    // A failed or timed-out dispatch may still have reached the provider, and the message names the
    // prepared inputs/ paths. Keep the working copies; session deletion reclaims them.
    const unconfirmed = (source: 'model' | 'transport'): AcpSteerFollowUpResult => {
      commitImageBudget?.()
      closePreparedNow()
      log.info('native follow-up delivery unconfirmed', {
        sessionId: request.sessionId,
        transport: route.transport,
        source
      })
      return Object.freeze({ injected: false, reason: 'delivery-unconfirmed', source })
    }
    const rpcFailure = (error: unknown): AcpSteerFollowUpResult => {
      if (error instanceof RequestError) {
        if (error.code === -32601) return refusePrepared('not-advertised')
        if (error.code === -32602) return refusePrepared('dispatch-failed')
      }
      return unconfirmed('transport')
    }
    try {
      if (this.options.prepareFollowUp) {
        const preparation = await this.prepareForLiveTurn(
          (signal) =>
            this.options.prepareFollowUp!(
              { ...request, text, parts, forcedSkillIds, referencedArtifacts },
              signal
            ),
          request.sessionId,
          initialLive,
          (late) => late.close?.()
        )
        if (!preparation) return refusePrepared('no-live-turn')
        const prepared = preparation.value
        prompt = prepared.prompt
        preparedUploads = prepared.uploads
        unreadableUploads = prepared.unreadableUploads
        pdfOcrRequiredUploads = prepared.pdfOcrRequiredUploads
        uploadReferences = prepared.uploadReferences
        notebookTurnInputs = prepared.notebookTurnInputs
        closePrepared = prepared.close
        commitImageBudget = prepared.commitImageBudget
      } else {
        prompt = steeringPromptFromText(text)
      }
    } catch {
      log.info('native follow-up refused', {
        sessionId: request.sessionId,
        reason: 'dispatch-failed',
        transport: route.transport
      })
      return refusePrepared('dispatch-failed')
    }
    const uploads = markPdfOcrRequiredUploads(
      markUnreadableUploads(persistableUploads(preparedUploads ?? attachments), unreadableUploads),
      pdfOcrRequiredUploads
    )
    if (
      (prompt.length === 0 && !uploadReferences?.length) ||
      (publishUserMessage &&
        !text.trim() &&
        !uploads.length &&
        !parts.some((part) => part.type !== 'text' || part.text.trim()))
    ) {
      log.info('native follow-up refused', {
        sessionId: request.sessionId,
        reason: 'empty-text',
        transport: route.transport
      })
      return refusePrepared('empty-text')
    }

    const live = initialLive
    if (!isCurrent() || !this.sameLivePrompt(request.sessionId, live))
      return refusePrepared('no-live-turn')
    if (expectedTurnToken && live?.turnToken !== expectedTurnToken) {
      log.info('native follow-up refused', {
        sessionId: request.sessionId,
        reason: 'no-live-turn',
        transport: route.transport
      })
      return refusePrepared('no-live-turn')
    }
    if (this.options.hasPendingPermission(request.sessionId)) {
      log.info('native follow-up refused', {
        sessionId: request.sessionId,
        reason: 'prompt-required',
        pendingPermission: true,
        transport: route.transport
      })
      return refusePrepared('prompt-required')
    }

    if (notebookTurnInputs && this.options.prepareTurnInputs) {
      try {
        const inputs = notebookTurnInputs
        const prepared = await this.prepareForLiveTurn(
          () =>
            this.options.prepareTurnInputs!({
              projectId: inputs.projectId,
              appSessionId: inputs.sessionId,
              promptMessageId: inputs.livePromptMessageId,
              uploads: [...inputs.uploads],
              references: [...inputs.references],
              ...(usesUploadReferences(frameworkId)
                ? { appendToTurn: true, versionDistinctUploadPaths: true }
                : {})
            }),
          request.sessionId,
          initialLive,
          (late) => discardTurnInputs(late, request.sessionId)
        )
        if (!prepared) return refusePrepared('no-live-turn')
        preparedTurnInputs = prepared.value
        const otherInputs = uploadReferences
          ? prepared.value.inputs.filter(
              (item) =>
                item.sourceKind !== 'upload-version' ||
                !uploadReferences!.some((upload) => upload.versionId === item.inputFileVersionId)
            )
          : prepared.value.inputs
        let preparedPrompt = appendNotebookInputPrompt([...prompt], otherInputs)
        if (uploadReferences)
          preparedPrompt = appendUploadReferenceManifest(
            preparedPrompt,
            uploadReferences,
            prepared.value.inputs,
            0,
            frameworkId === 'opencode'
          )
        prompt =
          typeof preparedPrompt === 'string'
            ? steeringPromptFromText(preparedPrompt)
            : preparedPrompt
      } catch (error) {
        log.info('native follow-up notebook materialization failed', {
          sessionId: notebookTurnInputs.sessionId,
          promptMessageId: notebookTurnInputs.livePromptMessageId,
          reason: error instanceof Error ? error.message : String(error)
        })
        return refusePrepared('dispatch-failed')
      }
      if (!this.sameLivePrompt(request.sessionId, live)) {
        log.info('native follow-up refused', {
          sessionId: request.sessionId,
          reason: 'no-live-turn',
          transport: route.transport
        })
        return refusePrepared('no-live-turn')
      }
    }

    if (publishUserMessage && runtimeSessions) {
      const eligible = await runtimeSessions
        .canSteer(request.sessionId, steeringOrigin.promptMessageId, steeringOrigin.executionId)
        .catch(() => false)
      if (!eligible) return refusePrepared('no-live-turn')
    }
    if (!isCurrent() || !this.sameLivePrompt(request.sessionId, live))
      return refusePrepared('no-live-turn')
    if (uploadReferences && !(notebookTurnInputs && this.options.prepareTurnInputs)) {
      const withManifest = appendUploadReferenceManifest([...prompt], uploadReferences)
      prompt =
        typeof withManifest === 'string' ? steeringPromptFromText(withManifest) : withManifest
    }

    // Preparation can await notebook input materialization. Recheck at the last synchronous
    // dispatch point before submitting built-in steering or an advisory to the provider.
    if (
      this.options.hasPendingPermission(request.sessionId) ||
      (!publishUserMessage && this.options.hasPendingSideChatInteraction?.(request.sessionId))
    )
      return refusePrepared('prompt-required')
    if (
      live.signal.aborted ||
      this.options.activeProviderSessionId(request.sessionId) !== providerSessionId
    )
      return refusePrepared('no-live-turn')
    const appendOpenCodeInputs =
      frameworkId === 'opencode' && preparedTurnInputs?.inputs.length
        ? this.options.captureOpenCodeInputAppender?.(request.sessionId)
        : undefined
    const builtInTurn = builtIn ? live : undefined
    let builtInMessageId: string | undefined
    const transportSignal = this.transportTimeout(route.transport)
    if (builtInTurn) {
      const messageId = this.options.createMessageId?.() ?? `message-${randomUUID()}`
      builtInMessageId = messageId
      const { promise: published, resolve: settle } = Promise.withResolvers<boolean>()
      const receipt: BuiltInSteeringReceipt = {
        providerSessionId,
        turnToken: builtInTurn.turnToken,
        message: {
          sessionId: request.sessionId,
          messageId,
          text,
          steeringOrigin,
          ...(parts.length ? { parts } : {})
        },
        published: false,
        settle
      }
      this.builtInReceipts.set(messageId, receipt)
      let result: unknown
      try {
        const params = buildAcpSteeringParams(providerSessionId, prompt)
        result = await connection.agent.request(ACP_STEERING_METHOD, {
          ...params,
          _meta: {
            ...params._meta,
            [HARNESS_STEERING_TURN]: builtInTurn.turnToken,
            [HARNESS_STEERING_RECEIPT]: messageId
          }
        })
      } catch (error) {
        if (!receipt.published) {
          // The built-in ACP router rejects these before invoking the steering handler.
          if (error instanceof RequestError && (error.code === -32601 || error.code === -32602)) {
            this.builtInReceipts.delete(messageId)
            return refusePrepared(error.code === -32601 ? 'not-advertised' : 'dispatch-failed')
          }
          // An ordered receipt already on its way can still publish before later deltas.
          return unconfirmed('transport')
        }
      }
      if (!receipt.published) {
        if (
          result &&
          typeof result === 'object' &&
          'outcome' in result &&
          result.outcome === HARNESS_STEERING_UNCONFIRMED
        ) {
          this.builtInReceipts.delete(messageId)
          return unconfirmed('model')
        }
        const outcome = parseSteerOutcome(result)
        if (outcome.kind === 'prompt-required') {
          this.builtInReceipts.delete(messageId)
          return refusePrepared('prompt-required')
        }
        // The RPC can settle while earlier Session updates are still in the prompt's queue.
        // Only the ordered receipt may publish the user message.
        if (outcome.kind !== 'injected' || !(await published)) return unconfirmed('transport')
      }
    } else if (route.transport === 'acp-steering') {
      let result: unknown
      try {
        const params = buildAcpSteeringParams(providerSessionId, prompt)
        result = await Promise.race([
          connection.agent.request(ACP_STEERING_METHOD, params, {
            cancellationSignal: transportSignal
          }),
          this.rejectWhenAborted(transportSignal)
        ])
      } catch (error) {
        return rpcFailure(error)
      }
      const outcome = parseSteerOutcome(result)
      if (outcome.kind === 'rejected') return unconfirmed('transport')
      if (outcome.kind === 'started-new-turn' && publishUserMessage) {
        log.info('native follow-up consumed by detached turn', { sessionId: request.sessionId })
        return unconfirmed('transport')
      }
      const dispatched = interpretSteerOutcome(outcome)
      if (dispatched.kind !== 'injected') {
        log.info('native follow-up refused', {
          sessionId: request.sessionId,
          reason: dispatched.reason,
          transport: route.transport
        })
        return refusePrepared(dispatched.reason)
      }
    } else if (route.transport === 'codebuddy-acp-steer') {
      try {
        const result = await Promise.race([
          connection.agent.request(
            CODEBUDDY_STEER_METHOD,
            buildCodeBuddySteerParams(providerSessionId, prompt),
            { cancellationSignal: transportSignal }
          ),
          this.rejectWhenAborted(transportSignal)
        ])
        const steered = parseCodeBuddySteer(result)
        if (steered === undefined) return unconfirmed('transport')
        if (!steered) {
          log.info('native follow-up refused', {
            sessionId: request.sessionId,
            reason: 'prompt-required',
            transport: route.transport
          })
          return refusePrepared('prompt-required')
        }
      } catch (error) {
        return rpcFailure(error)
      }
    } else {
      if (!openCodeUsageApi) {
        log.info('native follow-up refused', {
          sessionId: request.sessionId,
          reason: 'not-advertised',
          transport: route.transport
        })
        return refusePrepared('not-advertised')
      }
      const parts = contentBlocksToOpenCodeFollowUpParts(prompt)
      if (parts.length === 0) {
        log.info('native follow-up refused', {
          sessionId: request.sessionId,
          reason: 'empty-text',
          transport: route.transport
        })
        return refusePrepared('empty-text')
      }
      const outcome = await this.postOpenCodeSteer(
        openCodeUsageApi,
        providerSessionId,
        parts,
        this.options.sessionCwd(request.sessionId),
        transportSignal
      )
      if (outcome === 'unconfirmed') return unconfirmed('transport')
      if (outcome === 'refused') {
        log.info('native follow-up refused', {
          sessionId: request.sessionId,
          reason: 'dispatch-failed',
          transport: route.transport,
          providerSessionId
        })
        return refusePrepared('dispatch-failed')
      }
    }

    commitImageBudget?.()
    const sameLivePrompt = this.sameLivePrompt(request.sessionId, live)
    const commitInputs = (): void => {
      // The provider has accepted the message. Registration cannot start more file work or
      // turn an accepted delivery into a retryable refusal.
      try {
        preparedTurnInputs?.commit()
        if (preparedTurnInputs)
          appendOpenCodeInputs?.(preparedTurnInputs.inputs.map((item) => item.notebookPath))
      } catch (error) {
        log.info('native follow-up notebook registration failed', {
          sessionId: request.sessionId,
          promptMessageId: notebookTurnInputs?.livePromptMessageId,
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    }
    if (sameLivePrompt) commitInputs()

    const messageId =
      builtInMessageId ?? this.options.createMessageId?.() ?? `message-${randomUUID()}`
    if (publishUserMessage && !builtInTurn && runtimeSessions) {
      const message = {
        sessionId: request.sessionId,
        messageId,
        text,
        steeringOrigin,
        ...(uploads.length > 0 ? { uploads } : {}),
        ...(parts.length > 0 ? { parts } : {})
      }
      const current = this.options.livePrompt?.(request.sessionId)
      const admission =
        current && current.turnToken !== steeringOrigin.executionId
          ? 'unconfirmed'
          : runtimeSessions.admitSteering({
              ...nativeFollowUpMessageEvent(message),
              id: `steering:${messageId}`,
              timestamp: Date.now(),
              level: 'info'
            })
      const admitted = admission === 'live' ? admission : await admission
      if (admitted === 'unconfirmed') {
        closePreparedNow()
        log.info('native follow-up persistence unconfirmed', {
          sessionId: request.sessionId,
          messageId
        })
        return { injected: false, reason: 'delivery-unconfirmed', source: 'transport' }
      }
      // A late upload belongs to the original prompt. Only a confirmed admission
      // may make its paths available to the next read on this provider session.
      if (!sameLivePrompt && frameworkId === 'opencode' && preparedTurnInputs?.inputs.length)
        commitInputs()
      if (admitted === 'live') this.options.publishUserMessage(message)
    }
    log.info('native follow-up injected', {
      sessionId: request.sessionId,
      transport: route.transport,
      messageId
    })
    const retainedTurn = this.options.livePrompt?.(request.sessionId)
    if (closePrepared && retainedTurn) {
      const turns = this.preparedBySession.get(request.sessionId) ?? new Map()
      const prepared = turns.get(retainedTurn.turnToken) ?? new Set<() => void>()
      prepared.add(closePrepared)
      turns.set(retainedTurn.turnToken, prepared)
      this.preparedBySession.set(request.sessionId, turns)
      closePrepared = undefined
    }
    closePreparedNow()
    return injected(route.transport, messageId)
  }

  // Only work that has not reached the provider may be abandoned on turn cancellation.
  // Keep observing a late result so its temporary resources are released exactly once.
  private prepareForLiveTurn<T>(
    prepare: (signal: AbortSignal) => Promise<T>,
    sessionId: string,
    live: NativeFollowUpLivePrompt | undefined,
    closeLate?: (value: T) => void
  ): Promise<{ value: T } | undefined> {
    const signal = live?.signal
    if (signal?.aborted) return Promise.resolve(undefined)
    return new Promise((resolve, reject) => {
      let cancelled = false
      const preparation = new AbortController()
      const abort = (): void => {
        cancelled = true
        preparation.abort()
        signal?.removeEventListener('abort', abort)
        resolve(undefined)
      }
      signal?.addEventListener('abort', abort, { once: true })
      // The existing turn resource owner also signals normal completion and session teardown.
      const turns = live ? (this.preparedBySession.get(sessionId) ?? new Map()) : undefined
      const resources = live ? (turns!.get(live.turnToken) ?? new Set<() => void>()) : undefined
      if (live && turns && resources) {
        resources.add(abort)
        turns.set(live.turnToken, resources)
        this.preparedBySession.set(sessionId, turns)
      }
      void (async () => {
        try {
          const value = await prepare(preparation.signal)
          if (!cancelled) {
            resolve({ value })
            return
          }
          try {
            closeLate?.(value)
          } catch {
            // Cancellation remains authoritative over cleanup of an unused preparation.
          }
        } catch (error) {
          if (!cancelled) reject(error)
        } finally {
          signal?.removeEventListener('abort', abort)
          resources?.delete(abort)
          if (live && turns && resources?.size === 0 && turns.get(live.turnToken) === resources) {
            turns.delete(live.turnToken)
            if (turns.size === 0 && this.preparedBySession.get(sessionId) === turns) {
              this.preparedBySession.delete(sessionId)
            }
          }
        }
      })()
    })
  }

  private sameLivePrompt(sessionId: string, live: NativeFollowUpLivePrompt): boolean {
    if (!this.options.hasLivePrompt(sessionId)) return false
    const current = this.options.livePrompt?.(sessionId)
    return current?.turnToken === live.turnToken && current.promptMessageId === live.promptMessageId
  }

  private transportTimeout(transport: NativeFollowUpTransport): AbortSignal {
    return AbortSignal.timeout(
      this.options.followUpTimeoutMs ??
        (transport === 'opencode-http' ? OPENCODE_HTTP_STEER_TIMEOUT_MS : ACP_STEERING_TIMEOUT_MS)
    )
  }

  private rejectWhenAborted(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
      const fail = (): void => {
        reject(Object.assign(new Error('TimeoutError'), { name: 'TimeoutError' }))
      }
      if (signal.aborted) {
        fail()
        return
      }
      signal.addEventListener('abort', fail, { once: true })
    })
  }

  private async postOpenCodeSteer(
    api: AcpOpenCodeUsageApi,
    providerSessionId: string,
    parts: readonly OpenCodeHttpFollowUpPart[],
    cwd: string | undefined,
    signal: AbortSignal
  ): Promise<'injected' | 'refused' | 'unconfirmed'> {
    const fetchImpl = this.options.fetchImpl ?? fetch
    let sent = false
    try {
      const base = api.baseUrl.endsWith('/') ? api.baseUrl : `${api.baseUrl}/`
      const url = new URL(
        openCodeHttpFollowUpPath(providerSessionId, api.version).replace(/^\//, ''),
        base
      )
      if (cwd && api.version !== 2) url.searchParams.set('directory', cwd)
      const body = buildOpenCodeHttpFollowUpBody(parts, api.version)
      const bodyJson = JSON.stringify(body)
      sent = true
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: api.authorization,
          'content-type': 'application/json'
        },
        body: bodyJson,
        signal
      })
      if ([400, 401, 403, 404, 405, 422].includes(response.status)) return 'refused'
      if (api.version === 2 && response.status === 409) return 'refused'
      if (api.version === 2 && response.status === 502) {
        const error: unknown = await response.json()
        if (
          typeof error === 'object' &&
          error !== null &&
          '_tag' in error &&
          error._tag === 'SkillLoadError'
        ) {
          return 'refused'
        }
      }
      if (!response.ok) return 'unconfirmed'
      const result: unknown = await response.json()
      return parseOpenCodeHttpFollowUp(
        result,
        'text' in body ? body.text : firstOpenCodeFollowUpText(parts),
        api.version,
        providerSessionId
      )
        ? 'injected'
        : 'unconfirmed'
    } catch {
      return sent ? 'unconfirmed' : 'refused'
    }
  }
}

export { AcpNativeFollowUpWorkflow, finalizeNativeFollowUpPreparedContent }
export type {
  NativeFollowUpPreparedContent,
  NativeFollowUpUserMessage,
  NativeFollowUpWorkflowOptions,
  SideChatAdvisoryFollowUpResult
}
