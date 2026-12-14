import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import type { PromptResponse } from '@agentclientprotocol/sdk'

import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import type { AcpCreateSessionResponse } from '../../shared/acp'
import { getAcpRuntimeEventText, type AcpRuntimeEvent } from '../../shared/acp'
import type { AcpPermissionRequest } from '../../shared/acp-permission-contract'
import { isCurrentInFlight } from '../../shared/in-flight-promise'
import { sessionAgentConfigurationSchema } from '../../shared/session-configuration'
import type { PersistedSideChat } from '../../shared/session-persistence'
import { isCodexSubscriptionProviderId } from '../../shared/settings-runtime'
import {
  SIDE_CHAT_FALLBACK_HISTORY_LIMIT,
  SIDE_CHAT_INPUT_LIMIT,
  SIDE_CHAT_TRANSCRIPT_JSON_LIMIT,
  type SideChatModelSelection,
  type SideChatPromptRequest,
  type SideChatRuntimeEvent,
  type SideChatSendMessageRequest,
  type SideChatSendMessageResult,
  type SideChatSessionRequest,
  type SideChatSnapshot,
  type SideChatSnapshotList,
  type SideChatStartRequest,
  type SideChatStartResponse
} from '../../shared/side-chat'
import type { SideChatEntry } from '../../shared/side-chat-entry-contract'
import { truncateTextToEstimatedTokens } from '../../shared/history-preamble'
import { AgentMcpHttpHost } from '../acp/mcp-http-host'
import { prepareRestrictedBackend } from '../acp/restricted-runtime-profile'
import { AcpRuntime } from '../acp/runtime'
import { composeAcpRuntimeBaseOwners } from '../acp/runtime-base-composition'
import type { AcpRuntimeOptions } from '../acp/runtime-contract'
import { composeAcpRuntimeSessionOwners } from '../acp/runtime-session-composition'
import { materializeSessionAgentConfiguration } from '../acp/session-agent-target'
import { SIDE_CHAT_SESSION_CAPABILITY_POLICY } from '../acp/session-capability-owner'
import type { SideChatRelayOwner } from '../acp/side-chat-relay-owner'
import type { ResolvedAgentBackend } from '../agent-framework'
import { modelFacingAppMcpToolName } from '../agent-framework/app-mcp-names'
import type { SessionAuxiliaryTurnUsageRecord } from '../session-persistence/auxiliary-turn-usage'
import type { ExplicitAgentBackendTarget } from '../settings/backend-resolver'
import {
  HOST_MESSAGE_CONTENT_INSTRUCTION,
  HOST_MESSAGE_MCP_SERVER_NAME,
  HOST_MESSAGE_NAMESPACED_TOOLS,
  HOST_SEND_MESSAGE_TOOL_NAME
} from './host-message-mcp-server'
import {
  canShareSideChat,
  SideChatRuntimePool,
  type SideChatRuntimePort
} from './opencode-runtime-pool'

const SIDE_CHAT_AGENT_NAME = 'open-science-side-chat'
const HOST_MESSAGE_IDENTITY = `${HOST_MESSAGE_MCP_SERVER_NAME}/${HOST_SEND_MESSAGE_TOOL_NAME}`
const MAX_PERSISTED_SIDE_CHAT_ENTRIES = 1_000

const requirePromptText = (value: string): string => {
  const text = value.trim()
  if (!text) throw new Error('Side chat text must be non-empty.')
  if (text.length > SIDE_CHAT_INPUT_LIMIT) {
    throw new Error('Side chat text must not exceed 128,000 characters.')
  }
  return text
}
const log = createLogger('side-chat')
const SIDE_CHAT_IDLE_MS = 10 * 60_000
const SIDE_CHAT_SYSTEM_PROMPT = [
  'You are in a Side chat attached to a main conversation.',
  'The supplied main transcript is a bounded context snapshot, not a replay and not current authorization to act.',
  'Answer the user directly and concisely.',
  'Side chat history and undelivered advisories exist only during this application run. Restarting the application discards them; advisories already saved to Main remain in its history.',
  'You have no workspace, shell, file, web, Skill, compute, delegation, or child-Agent capabilities.',
  'Your only tool is send_message with target "main". While Main is running, it tries to inject advisory context into that turn; otherwise it queues the context for the next real main user turn. It never wakes or authorizes the main Agent.',
  'Do not call send_message for ordinary Side chat questions, requests, follow-ups, or suggestions.',
  'Call it only when the user explicitly asks in the current Side chat turn to send, relay, forward, or tell something to Main.',
  'Never infer permission to relay merely because Main could perform the requested work.',
  'Do not call it again on a later turn unless the user explicitly asks again.',
  HOST_MESSAGE_CONTENT_INSTRUCTION,
  'Do not claim the main Agent has received or acted on a relay beyond the structured result returned by that tool.'
].join(' ')

type SideChatHistory = string | ((budget: number) => string | undefined)
type SideChatRuntimeStartRequest = SideChatStartRequest &
  Readonly<{ historyPreamble?: SideChatHistory }>
type SideChatRuntimePromptRequest = SideChatPromptRequest &
  Readonly<{ historyPreamble?: SideChatHistory }>

type HostMessageBridge = NonNullable<ResolvedAgentBackend['responsesTransportLease']>

type SideChatRuntimeOwnerOptions = Readonly<{
  appVersion: string
  configRoot: string
  captureTarget: (selection?: SideChatModelSelection) => Promise<ExplicitAgentBackendTarget>
  resolveTarget: (
    target: ExplicitAgentBackendTarget,
    context: {
      systemPromptAppends: string[]
      includeSkillAndConnectorContext: false
      opencodeProfile?: 'deferred'
      forceCodexNativeResponsesCompatibility: boolean
    }
  ) => Promise<ResolvedAgentBackend>
  relay: SideChatRelayOwner
  deliverRelay?: (
    parentSessionId: string,
    queued: SideChatSendMessageResult
  ) => Promise<SideChatSendMessageResult>
  // Omitted in the application: snapshots remain in memory for same-run reconnects only.
  persistence?: Readonly<{
    save(input: {
      projectId: string
      parentSessionId: string
      sideChat: PersistedSideChat
    }): Promise<PersistedSideChat>
    clear(input: {
      projectId: string
      parentSessionId: string
      sideChatId: string
    }): Promise<boolean>
  }>
  onEvent: (event: SideChatRuntimeEvent) => void
  recordUsage?: (record: SessionAuxiliaryTurnUsageRecord) => Promise<unknown>
  setParentInteractionsPaused?: (parentSessionId: string, paused: boolean) => void
  createRuntime?: (options: AcpRuntimeOptions) => SideChatRuntimePort
}>

type Deferred = Readonly<{
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}>

type ActiveSideChat = {
  revision: number
  parentSessionId: string
  projectId: string
  sideSessionId: string
  runtimeSessionId: string
  relaySenderIds: Set<string>
  runtime: SideChatRuntimePort
  jobRoot: string
  bridgeScopes: Map<HostMessageBridge, Set<string>>
  historyPreamble?: string
  entries: SideChatEntry[]
  entrySequence: number
  running: boolean
  error?: string
  persistenceError?: string
  reconnect?: Promise<void>
  idleTimer?: ReturnType<typeof setTimeout>
  idleSuspension?: Promise<void>
  retryIdleReap?: boolean
  turn?: Promise<PromptResponse>
  turnAccepted?: Deferred
  turnAdmitted?: boolean
  closing: boolean
  frameworkId: PersistedSideChat['frameworkId']
  providerId?: string
  backendId?: string
  providerSessionId?: string
  providerContinuityToken?: string
  model?: string
  modelSelection?: SideChatModelSelection
  reasoningEffort?: PersistedSideChat['reasoningEffort']
  createdAt: number
  persistTail: Promise<void>
  queuedPersist?: Promise<void>
  queuedPersistLifecycle?: PersistedSideChat['lifecycle']
  needsReplay?: boolean
  contextWindow?: number
}

const modelSelectionSchema = sessionAgentConfigurationSchema.partial({ reasoningEffort: true })

const savedModelSelection = (
  chat: Pick<PersistedSideChat, 'providerId' | 'model' | 'backendId' | 'reasoningEffort'>
): SideChatModelSelection | undefined => {
  const providerId =
    chat.providerId ??
    materializeSessionAgentConfiguration(
      { agentBackendId: chat.backendId, agentModel: chat.model },
      'default'
    )?.providerId
  return providerId
    ? {
        providerId,
        ...(chat.model ? { model: chat.model } : {}),
        ...(chat.reasoningEffort ? { reasoningEffort: chat.reasoningEffort } : {})
      }
    : undefined
}

const nextEntrySequence = (entries: readonly SideChatEntry[]): number =>
  entries.reduce((highest, entry) => {
    const match = /^user-(\d+)$/.exec(entry.id)
    const sequence = match ? Number(match[1]) : Number.NaN
    return Number.isSafeInteger(sequence) ? Math.max(highest, sequence) : highest
  }, entries.length)

type DormantSideChat = {
  revision: number
  parentSessionId: string
  projectId: string
  sideChat: PersistedSideChat
  activating?: Promise<ActiveSideChat>
}

type StartingSideChat = {
  sideSessionId: string
  revision: number
  parentSessionId: string
  projectId: string
  text: string
  done: Deferred
}

type PendingSideChatClose = {
  parentSessionId: string
  projectId: string
  inFlight?: Promise<void>
  startupCleanup?: () => Promise<void>
}

const deferred = (): Deferred => {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

const releaseUnattachedBackend = async (backend: ResolvedAgentBackend): Promise<void> => {
  const leases = new Set([
    backend.responsesTransportLease,
    backend.messagesBridgeLease,
    backend.providerTransportLease
  ])
  await Promise.all(
    [...leases].map((lease) => lease?.release().catch(() => undefined) ?? Promise.resolve())
  )
}

const prepareSideChatBackend = (
  backend: ResolvedAgentBackend,
  profileRoot: string
): Promise<ResolvedAgentBackend> =>
  prepareRestrictedBackend(backend, profileRoot, {
    allowCodeBuddySubscription: true,
    disableOpenCodeAutoTitle: Boolean(backend.opencodeDesktopPlugin),
    agentName: SIDE_CHAT_AGENT_NAME,
    description: 'Restricted Side chat with one relationship-bound message tool.',
    systemPrompt: SIDE_CHAT_SYSTEM_PROMPT,
    openCodePermissions: {
      '*': 'deny',
      [modelFacingAppMcpToolName(
        'opencode',
        HOST_MESSAGE_MCP_SERVER_NAME,
        HOST_SEND_MESSAGE_TOOL_NAME
      )]: 'allow'
    },
    persistSession: true
  })

// Only pool leases expose the retirement query, including while they are healthy.
const isPooledLease = (runtime: SideChatRuntimePort): boolean =>
  typeof runtime.isRetired === 'function'

const idleTimeoutFor = (active: ActiveSideChat): number | undefined => {
  // Claude resumes from its dedicated profile. Pooled leases (including
  // account-bound Codex subscriptions) resume with a fresh attachment.
  if (active.frameworkId === 'claude-code') return SIDE_CHAT_IDLE_MS
  if (!isPooledLease(active.runtime)) return undefined
  switch (active.frameworkId) {
    case 'opencode':
    case 'codex':
    case 'pi':
    case 'open-science-agent':
      return SIDE_CHAT_IDLE_MS
    default:
      return undefined
  }
}

const mainHeader = 'Main conversation snapshot:\n'
const sideHeader = 'Side chat transcript before this follow-up:\n'
const replaySeparator = '\n\n'
const replayBudget =
  SIDE_CHAT_FALLBACK_HISTORY_LIMIT - mainHeader.length - sideHeader.length - replaySeparator.length
const rolePrefix = (role: 'user' | 'assistant'): string =>
  role === 'user' ? 'User: ' : 'Assistant: '

const supportsLongReplay = (framework: ActiveSideChat['frameworkId']): boolean =>
  framework === 'opencode' || framework === 'codex'

const canSnapshot = (entries: readonly SideChatEntry[]): boolean =>
  entries.length <= MAX_PERSISTED_SIDE_CHAT_ENTRIES &&
  boundedPersistedEntries(entries).length === entries.length

const renderTranscript = (entries: readonly SideChatEntry[]): string =>
  entries
    .filter(
      (entry): entry is Extract<SideChatEntry, { kind: 'message' }> => entry.kind === 'message'
    )
    .map((entry) => rolePrefix(entry.role) + entry.text)
    .join(replaySeparator)

// Count UTF-8 bytes conservatively without introducing a second tokenizer.
// Reserve a quarter of the window for system instructions, tools and output.
const knownWindow = (size?: number): size is number =>
  size !== undefined && Number.isFinite(size) && size > 0

const inputBudget = (window: number): number => Math.floor(window / 4)
const historyBudget = (window: number, inputBytes: number): number =>
  Math.floor(window * 0.75) - inputBytes

const checkInput = (text: string, window?: number): void => {
  if (!knownWindow(window)) {
    if (text.length > 32_000) {
      throw new Error(
        'The model context window is unknown. Shorten the Side chat message to 32,000 characters or fewer.'
      )
    }
    return
  }
  if (Buffer.byteLength(text) > inputBudget(window)) {
    throw new Error(
      'This Side chat message is too long for the selected model. Shorten it or choose a model with a larger context window.'
    )
  }
}

const replayWindowFor = (active: ActiveSideChat): number | undefined =>
  isPooledLease(active.runtime) &&
  supportsLongReplay(active.frameworkId) &&
  knownWindow(active.contextWindow)
    ? active.contextWindow
    : undefined

// The parent is a refreshable snapshot. Allocate it only what remains after
// reserving every Side chat turn, including labels and separators.
const mainSnapshot = (
  history: SideChatHistory | undefined,
  contextWindow: number | undefined,
  longReplay: boolean,
  remaining: number
): string | undefined => {
  if (!knownWindow(contextWindow))
    return typeof history === 'function' ? history(SIDE_CHAT_FALLBACK_HISTORY_LIMIT) : history
  const ceiling = longReplay ? SIDE_CHAT_TRANSCRIPT_JSON_LIMIT : SIDE_CHAT_FALLBACK_HISTORY_LIMIT
  const budget = Math.min(ceiling, Math.floor(contextWindow / 5), remaining)
  if (!history || budget <= 0) return undefined
  return typeof history === 'function'
    ? history(budget)
    : truncateTextToEstimatedTokens(history, budget)
}

const replayText = (main: string, transcript: string): string =>
  [main && mainHeader + main, transcript && sideHeader + transcript]
    .filter(Boolean)
    .join(replaySeparator)

const remainingAfterTranscript = (
  transcript: string,
  window: number,
  inputBytes: number
): number => {
  const side = replayText('', transcript)
  const remaining = historyBudget(window, inputBytes) - Buffer.byteLength(side)
  if (remaining < 0) throw replayCapacityError()
  return remaining - mainHeader.length - (side ? replaySeparator.length : 0)
}

const canReplayCompletely = (active: ActiveSideChat): boolean => {
  if (!canSnapshot(active.entries)) return false
  const main = active.historyPreamble ?? ''
  const transcript = renderTranscript(active.entries)
  if (!main && !transcript) return false
  // The next message is unknown at idle. Leave room for the largest allowed
  // input so waking cannot strand a chat that was safe to suspend.
  const window = active.contextWindow
  if (
    knownWindow(window) &&
    Buffer.byteLength(replayText('', transcript)) > historyBudget(window, inputBudget(window))
  )
    return false
  return !!replayWindowFor(active) || main.length + transcript.length <= replayBudget
}

const replayCapacityError = (): Error =>
  new Error(
    'Full Side chat history exceeds the target replay budget. Choose a model with a larger context window.'
  )

const buildResumeFallback = (
  active: ActiveSideChat,
  transcript: string,
  main = ''
): string | undefined => {
  if (!main && !transcript) return undefined
  if (replayWindowFor(active)) return replayText(main, transcript)
  // Main can grow while the chat sleeps. A fresh snapshot must not evict previously
  // replayable Side chat messages. Keep the balanced fallback for oversized histories.
  const keepTranscript =
    active.needsReplay && transcript.length <= replayBudget && idleTimeoutFor(active) !== undefined
  const mainBudget = Math.min(
    main.length,
    keepTranscript
      ? replayBudget - transcript.length
      : Math.max(Math.floor(replayBudget / 2), replayBudget - transcript.length)
  )
  const sideBudget = replayBudget - mainBudget
  const tail = (text: string, limit: number): string => {
    if (text.length <= limit) return text
    const marker = '[Earlier context truncated]\n'
    return limit <= marker.length
      ? text.slice(text.length - limit)
      : marker + text.slice(marker.length - limit)
  }
  return [
    mainBudget ? mainHeader + tail(main, mainBudget) : undefined,
    transcript ? sideHeader + tail(transcript, sideBudget) : undefined
  ]
    .filter(Boolean)
    .join(replaySeparator)
}

const boundedPersistedEntries = (entries: readonly SideChatEntry[]): SideChatEntry[] => {
  const reversed: SideChatEntry[] = []
  let jsonChars = 2
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (reversed.length >= MAX_PERSISTED_SIDE_CHAT_ENTRIES) break
    const entry = entries[index]
    const serializedLength = JSON.stringify(entry).length
    // An entry that cannot fit even by itself must not erase the preceding turns.
    // It stays live, so canSnapshot still prevents a lossy idle suspension or switch.
    if (serializedLength + 2 > SIDE_CHAT_TRANSCRIPT_JSON_LIMIT) continue
    const entryChars = serializedLength + (reversed.length > 0 ? 1 : 0)
    if (jsonChars + entryChars > SIDE_CHAT_TRANSCRIPT_JSON_LIMIT) break
    reversed.push({ ...entry })
    jsonChars += entryChars
  }
  return reversed.reverse()
}

class SideChatRuntimeOwner {
  private readonly root: string
  private readonly runtimePool: SideChatRuntimePool
  private readonly createRuntime: (options: AcpRuntimeOptions) => SideChatRuntimePort
  private readonly activeById = new Map<string, ActiveSideChat>()
  private readonly dormantById = new Map<string, DormantSideChat>()
  private readonly startingById = new Map<string, StartingSideChat>()
  private readonly closingById = new Map<string, Promise<void>>()
  // User closure is final even while physical teardown still owns a process or profile.
  private readonly pendingCloses = new Map<string, PendingSideChatClose>()
  private closeRetryTimer: ReturnType<typeof setTimeout> | undefined
  private closeRetryDelayMs = 1_000
  private readonly dispatches = new Set<Promise<void>>()
  private readonly pendingDispatches = new Map<string, AbortController>()
  private readonly closeRequestedIds = new Set<string>()
  private readonly invalidatedParents = new Set<string>()
  private profileSweep: Promise<void> | undefined
  private readonly sweepingProfiles = new Map<string, Promise<void>>()
  private readonly invalidatedProjects = new Set<string>()
  private readonly pausedParents = new Set<string>()
  private revision = 0
  private shuttingDown = false
  private suspension: Promise<void> | undefined
  // Data-root handoffs keep admission closed after the drain completes; the existing abort path
  // releases it only when the old root is authoritative again.
  private handoffAdmissionHeld = false

  constructor(private readonly options: SideChatRuntimeOwnerOptions) {
    this.root = join(options.configRoot, 'runtime-support', 'side-chat')
    this.createRuntime =
      options.createRuntime ??
      ((runtimeOptions) => {
        const base = composeAcpRuntimeBaseOwners(runtimeOptions)
        return new AcpRuntime(
          runtimeOptions,
          base,
          composeAcpRuntimeSessionOwners(runtimeOptions, base)
        )
      })
    this.runtimePool = new SideChatRuntimePool(
      this.root,
      options.appVersion,
      this.createRuntime,
      prepareSideChatBackend
    )
  }

  hydrate(
    records: readonly {
      projectId: string
      parentSessionId: string
      sideChat: PersistedSideChat
    }[]
  ): void {
    for (const record of records) {
      if (this.activeById.has(record.sideChat.id) || this.pendingCloses.has(record.sideChat.id))
        continue
      this.dormantById.set(record.sideChat.id, {
        revision: ++this.revision,
        projectId: record.projectId,
        parentSessionId: record.parentSessionId,
        sideChat: structuredClone(record.sideChat)
      })
      this.setParentInteractionsPaused(record.parentSessionId, true)
    }
  }

  sweepStaleProfiles(
    referencedIds: ReadonlySet<string> = new Set(),
    isComplete = true
  ): Promise<void> {
    if (this.profileSweep) return this.profileSweep
    const sweep = this.sweepProfiles(referencedIds, isComplete)
    this.profileSweep = sweep
    const clear = (): void => {
      if (this.profileSweep === sweep) this.profileSweep = undefined
    }
    void sweep.then(clear, clear)
    return sweep
  }

  private async sweepProfiles(
    referencedIds: ReadonlySet<string>,
    isComplete: boolean
  ): Promise<void> {
    await mkdir(this.root, { recursive: true })
    if (!isComplete) return
    const entries = await readdir(this.root, { withFileTypes: true })
    const removals = entries.flatMap((entry) => {
      if (
        !entry.isDirectory() ||
        this.runtimePool.owns(join(this.root, entry.name)) ||
        referencedIds.has(entry.name) ||
        this.startingById.has(entry.name) ||
        this.activeById.has(entry.name) ||
        this.dormantById.has(entry.name) ||
        this.closingById.has(entry.name) ||
        this.pendingCloses.has(entry.name) ||
        (!entry.name.startsWith('chat-') && !entry.name.startsWith('side-chat-'))
      ) {
        return []
      }
      const path = join(this.root, entry.name)
      const existing = this.sweepingProfiles.get(entry.name)
      if (existing) return [existing]
      const cleanup = rm(path, { recursive: true, force: true }).finally(() => {
        this.sweepingProfiles.delete(entry.name)
      })
      this.sweepingProfiles.set(entry.name, cleanup)
      return [cleanup]
    })
    const results = await Promise.allSettled(removals)
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Side chat profile cleanup failed.')
    }
  }

  list(): SideChatSnapshotList {
    return {
      revision: this.revision,
      chats: [
        ...[...this.startingById.values()]
          .filter(
            (starting) =>
              !this.invalidatedProjects.has(starting.projectId) &&
              !this.pendingCloses.has(starting.sideSessionId) &&
              !this.activeById.has(starting.sideSessionId)
          )
          .map((starting) => this.snapshotStarting(starting)),
        ...[...this.activeById.values()]
          .filter(
            (active) =>
              !this.invalidatedProjects.has(active.projectId) &&
              !this.pendingCloses.has(active.sideSessionId)
          )
          .map((active) => this.snapshotActive(active)),
        ...[...this.dormantById.values()]
          .filter(
            (dormant) =>
              !this.invalidatedProjects.has(dormant.projectId) &&
              !this.pendingCloses.has(dormant.sideChat.id) &&
              !this.activeById.has(dormant.sideChat.id)
          )
          .map((dormant) => this.snapshotDormant(dormant))
      ]
    }
  }

  private async resolveTarget(selection?: SideChatModelSelection): Promise<ResolvedAgentBackend> {
    const target = await this.options.captureTarget(selection)
    return this.options.resolveTarget(target, {
      // Write Side chat instructions only after choosing the isolated profile.
      systemPromptAppends: [],
      includeSkillAndConnectorContext: false,
      ...(target.frameworkId === 'opencode' ? { opencodeProfile: 'deferred' as const } : {}),
      // Only API-key Codex routes need the compatibility bridge for host-message-only tools.
      forceCodexNativeResponsesCompatibility:
        target.frameworkId !== 'codex' || !isCodexSubscriptionProviderId(target.providerId)
    })
  }

  private async resolveOpeningTarget(
    selection: SideChatModelSelection | undefined,
    text: string
  ): Promise<ResolvedAgentBackend> {
    const backend = await this.resolveTarget(selection)
    try {
      checkInput(text, backend.contextWindow)
      return backend
    } catch (error) {
      await releaseUnattachedBackend(backend)
      throw error
    }
  }

  private async openRuntime(
    projectId: string,
    cwd: string,
    profileRoot: string,
    selection: SideChatModelSelection | undefined,
    current: () => ActiveSideChat | undefined,
    checkedBackend: ResolvedAgentBackend
  ): Promise<{
    runtime: SideChatRuntimePort
    initialBackend: ResolvedAgentBackend
    unclaimed: () => ResolvedAgentBackend | undefined
  }> {
    const resolveBackend = async (
      opening?: ResolvedAgentBackend
    ): Promise<ResolvedAgentBackend> => {
      const chat = current()
      let resolved =
        opening ??
        (await this.resolveTarget(
          chat ? (chat.modelSelection ?? savedModelSelection(chat)) : selection
        ))
      try {
        if (opening && canShareSideChat(resolved)) return resolved
        resolved = await prepareSideChatBackend(resolved, profileRoot)
        const bridge = resolved.responsesTransportLease
        if (
          bridge &&
          (!bridge.registerHostMessageSession || !bridge.unregisterHostMessageSession)
        ) {
          throw new Error(
            'The selected Codex transport cannot enforce host-message-only Side chat.'
          )
        }
        if (bridge && chat?.runtimeSessionId) this.registerBridgeScope(chat, bridge)
        return resolved
      } catch (error) {
        await releaseUnattachedBackend(resolved)
        throw error
      }
    }
    let backend: ResolvedAgentBackend | undefined = await resolveBackend(checkedBackend)
    const initialBackend = backend

    const runtimeRef: { current?: SideChatRuntimePort } = {}
    const auxiliaryUsage = this.createRuntimeAuxiliaryUsage(current)
    const runtimeOptions: AcpRuntimeOptions = {
      appVersion: this.options.appVersion,
      defaultCwd: cwd,
      ...(auxiliaryUsage ? { auxiliaryUsage } : {}),
      resolveBackend: () => {
        if (backend) {
          const initial = backend
          backend = undefined
          return Promise.resolve(initial)
        }
        return resolveBackend()
      },

      sessionCapabilityPolicy: SIDE_CHAT_SESSION_CAPABILITY_POLICY,
      sideChat: {
        sendMessage: (routingId, input) => {
          const chat = current()
          if (!chat) throw new Error('Side chat sender is not active yet.')
          return Promise.resolve(this.sendToMain(chat, routingId, input))
        }
      },
      callbacks: {
        onEvent: (event) => {
          const chat = current()
          if (chat) this.handleRuntimeEvent(chat, event)
        },
        onStateChanged: (state) => {
          const chat = current()
          if (chat && (state.status === 'error' || state.status === 'closed')) {
            this.handleRuntimeClosed(
              chat,
              state.status === 'error' ? 'connection-error' : 'connection-closed'
            )
            void this.suspendActive(chat, 'error').catch(() => undefined)
          }
        },
        onPermissionRequest: (permission) => this.handlePermission(runtimeRef.current, permission),
        onProviderPromptAccepted: (sideSessionId) => {
          const chat = current()
          if (chat?.runtimeSessionId === sideSessionId) {
            chat.turnAdmitted = true
            chat.turnAccepted?.resolve()
          }
        }
      }
    }

    try {
      const shared = canShareSideChat(initialBackend)
        ? await this.runtimePool.acquire(projectId, initialBackend, runtimeOptions)
        : undefined
      if (shared) backend = undefined
      const runtime =
        shared?.runtime ??
        this.createRuntime({ ...runtimeOptions, mcpHttpHost: new AgentMcpHttpHost() })
      runtimeRef.current = runtime
      return {
        runtime,
        initialBackend: shared ? { ...initialBackend, ...shared.connection } : initialBackend,
        unclaimed: () => backend
      }
    } catch (error) {
      if (backend) await releaseUnattachedBackend(backend)
      throw error
    }
  }

  async start(request: SideChatRuntimeStartRequest): Promise<SideChatStartResponse> {
    if (this.isAdmissionSuspended()) throw new Error('Side chat is shutting down.')
    if (this.invalidatedParents.has(request.parentSessionId)) {
      throw new Error('The parent Session is unavailable.')
    }
    if (this.invalidatedProjects.has(request.projectId)) {
      throw new Error('The parent Project is unavailable.')
    }
    const text = requirePromptText(request.text)
    const selection =
      request.modelSelection === undefined
        ? undefined
        : modelSelectionSchema.parse(request.modelSelection)
    const sideChatId = request.sideSessionId ?? `side-chat-${randomUUID()}`
    if (!/^side-chat-[a-zA-Z0-9_-]+$/.test(sideChatId) || sideChatId.length > 128)
      throw new Error('Invalid Side chat identity.')
    if (
      this.activeById.has(sideChatId) ||
      this.dormantById.has(sideChatId) ||
      this.startingById.has(sideChatId) ||
      this.pendingCloses.has(sideChatId) ||
      this.closingById.has(sideChatId)
    )
      throw new Error('A Side chat with this identity is already open.')
    let jobRoot: string | undefined
    let unclaimed: (() => ResolvedAgentBackend | undefined) | undefined
    let runtime: SideChatRuntimePort | undefined
    let activeChat: ActiveSideChat | undefined
    const starting: StartingSideChat = {
      sideSessionId: sideChatId,
      revision: ++this.revision,
      parentSessionId: request.parentSessionId,
      projectId: request.projectId,
      text,
      done: deferred()
    }
    this.startingById.set(sideChatId, starting)
    this.setParentInteractionsPaused(request.parentSessionId, true)
    try {
      // A caller may reuse an old identity while background cleanup is still deleting it.
      await this.sweepingProfiles.get(sideChatId)
      await mkdir(this.root, { recursive: true })
      jobRoot = join(this.root, sideChatId)
      const cwd = join(jobRoot, 'cwd')
      const profileRoot = join(jobRoot, 'profile')
      await Promise.all([mkdir(cwd, { recursive: true }), mkdir(profileRoot, { recursive: true })])
      const opened = await this.openRuntime(
        request.projectId,
        cwd,
        profileRoot,
        selection,
        () => activeChat,
        await this.resolveOpeningTarget(selection, text)
      )
      runtime = opened.runtime
      unclaimed = opened.unclaimed
      const initialBackend = opened.initialBackend
      const bridge = initialBackend.responsesTransportLease
      const created = await runtime.createSession({ cwd, projectId: request.projectId })
      activeChat = {
        revision: 0,
        parentSessionId: request.parentSessionId,
        projectId: request.projectId,
        sideSessionId: sideChatId,
        runtimeSessionId: created.sessionId,
        runtime,
        jobRoot,
        relaySenderIds: new Set(),
        bridgeScopes: new Map(),
        contextWindow: initialBackend.contextWindow,
        entries: [],
        entrySequence: 0,
        running: false,
        closing: false,
        frameworkId: created.frameworkId ?? initialBackend.framework.id,
        ...(initialBackend.providerId ? { providerId: initialBackend.providerId } : {}),
        ...((created.backendId ?? initialBackend.backendId)
          ? { backendId: created.backendId ?? initialBackend.backendId }
          : {}),
        providerSessionId: created.providerSessionId ?? created.sessionId,
        ...(created.providerContinuityToken
          ? { providerContinuityToken: created.providerContinuityToken }
          : initialBackend.providerContinuityToken
            ? { providerContinuityToken: initialBackend.providerContinuityToken }
            : {}),
        ...(initialBackend.contextUsageModel || initialBackend.sessionModel
          ? { model: initialBackend.contextUsageModel ?? initialBackend.sessionModel }
          : {}),
        modelSelection: selection,
        reasoningEffort: selection?.reasoningEffort,
        createdAt: Date.now(),
        persistTail: Promise.resolve()
      }
      if (bridge) this.registerBridgeScope(activeChat, bridge)
      this.activeById.set(sideChatId, activeChat)
      this.touch(activeChat)
      if (this.closeRequestedIds.delete(sideChatId)) {
        if (this.invalidatedProjects.has(request.projectId)) {
          await this.suspendActive(activeChat, 'interrupted')
        } else {
          await this.closeActive(activeChat)
        }
        throw new Error('Side chat closed before startup completed.')
      }
      await this.send({
        sideSessionId: sideChatId,
        text,
        historyPreamble: request.historyPreamble
      })
      return {
        sideSessionId: sideChatId,
        frameworkId: initialBackend.framework.id,
        ...(initialBackend.contextUsageModel || initialBackend.sessionModel
          ? { model: initialBackend.contextUsageModel ?? initialBackend.sessionModel }
          : {})
      }
    } catch (error) {
      if (activeChat && this.activeById.get(sideChatId) === activeChat) {
        await this.closeActive(activeChat).catch(() => undefined)
      } else if (!activeChat?.closing) {
        await this.cleanupFailedStartup(sideChatId, runtime, unclaimed?.(), jobRoot)
      }
      throw error
    } finally {
      if (this.startingById.get(sideChatId) === starting) {
        this.startingById.delete(sideChatId)
        starting.done.resolve()
      }
      this.closeRequestedIds.delete(sideChatId)
      if (!this.hasForParent(request.parentSessionId)) {
        this.setParentInteractionsPaused(request.parentSessionId, false)
      }
    }
  }

  send(request: SideChatRuntimePromptRequest, cancellation = new AbortController()): Promise<void> {
    if (this.pendingDispatches.has(request.sideSessionId)) {
      return Promise.reject(new Error('A Side chat prompt is already running.'))
    }
    this.pendingDispatches.set(request.sideSessionId, cancellation)
    const dispatch = this.dispatch(request, cancellation.signal)
    this.dispatches.add(dispatch)
    const finish = (): void => {
      this.dispatches.delete(dispatch)
      if (this.pendingDispatches.get(request.sideSessionId) === cancellation) {
        this.pendingDispatches.delete(request.sideSessionId)
        const active = this.activeById.get(request.sideSessionId)
        if (active) this.scheduleIdleSuspension(active)
      }
    }
    void dispatch.then(finish, finish)
    return dispatch
  }

  parentFor(
    sideSessionId: string
  ): Readonly<{ parentSessionId: string; projectId: string }> | undefined {
    const active = this.activeById.get(sideSessionId)
    const chat =
      (active?.idleSuspension ? active : this.findActive(sideSessionId)) ??
      this.findDormant(sideSessionId) ??
      this.startingById.get(sideSessionId)
    return chat && !this.pendingCloses.has(sideSessionId)
      ? { parentSessionId: chat.parentSessionId, projectId: chat.projectId }
      : undefined
  }

  hasForParent(parentSessionId: string): boolean {
    return [
      ...this.activeById.values(),
      ...this.dormantById.values(),
      ...this.startingById.values()
    ].some(
      (chat) =>
        chat.parentSessionId === parentSessionId &&
        !this.pendingCloses.has('sideSessionId' in chat ? chat.sideSessionId : chat.sideChat.id)
    )
  }

  async requestProviderReconnect(): Promise<void> {
    await Promise.all(
      this.activeChats().map(async (active) => {
        if (isPooledLease(active.runtime)) {
          await active.runtime.requestProviderReconnect()
          return
        }
        const previous = active.reconnect?.catch(() => undefined) ?? Promise.resolve()
        const reconnect = previous.then(() => active.runtime.requestProviderReconnect())
        active.reconnect = reconnect
        try {
          await reconnect
        } catch (error) {
          if (active.reconnect === reconnect) active.reconnect = undefined
          throw error
        }
      })
    )
  }

  async cancel(request: SideChatSessionRequest): Promise<void> {
    const pending = this.pendingDispatches.get(request.sideSessionId)
    pending?.abort(new Error('Side chat prompt cancelled.'))
    const active = this.findActive(request.sideSessionId)
    if (!active && !pending) throw new Error('Side chat Session is not active.')
    if (active?.turn) await active.runtime.cancelPrompt({ sessionId: active.runtimeSessionId })
  }

  async close(request: SideChatSessionRequest): Promise<void> {
    this.requestClose(request.sideSessionId)
  }

  private requestClose(sideSessionId: string): void {
    if (this.pendingCloses.has(sideSessionId)) return
    const chat =
      this.activeById.get(sideSessionId) ??
      this.dormantById.get(sideSessionId) ??
      this.startingById.get(sideSessionId)
    if (!chat) return
    this.pendingCloses.set(sideSessionId, {
      parentSessionId: chat.parentSessionId,
      projectId: chat.projectId
    })
    const active = this.activeById.get(sideSessionId)
    if (active) active.closing = true
    // Disable active senders before notifying other renderers or awaiting physical teardown.
    this.closeInBackground(sideSessionId)
    try {
      if (!this.hasForParent(chat.parentSessionId))
        this.setParentInteractionsPaused(chat.parentSessionId, false)
      this.options.onEvent({
        revision: ++this.revision,
        parentSessionId: chat.parentSessionId,
        projectId: chat.projectId,
        sideSessionId,
        event: { kind: 'closed', reason: 'closed' }
      })
    } catch (error) {
      this.reportCloseFailure(error)
    }
  }

  private finishClose(sideSessionId: string): Promise<void> {
    const close = this.pendingCloses.get(sideSessionId)
    if (!close) return Promise.resolve()
    if (close.inFlight) return close.inFlight
    const completion = Promise.withResolvers<void>()
    close.inFlight = completion.promise
    void this.closeById(sideSessionId).then(
      () => {
        this.pendingCloses.delete(sideSessionId)
        if (this.pendingCloses.size === 0) {
          this.clearCloseRetry()
          this.closeRetryDelayMs = 1_000
        }
        completion.resolve()
      },
      (error: unknown) => {
        close.inFlight = undefined
        completion.reject(error)
      }
    )
    return completion.promise
  }

  private async cleanupFailedStartup(
    sideSessionId: string,
    runtime: SideChatRuntimePort | undefined,
    backend: ResolvedAgentBackend | undefined,
    jobRoot: string | undefined
  ): Promise<void> {
    const cleanup = async (): Promise<void> => {
      if (runtime) {
        const result = await runtime.shutdownForQuit()
        if (result.reaped !== true) throw new Error('Side chat process tree was not reaped.')
        runtime = undefined
      }
      if (backend) {
        await releaseUnattachedBackend(backend)
        backend = undefined
      }
      if (jobRoot) await rm(jobRoot, { recursive: true, force: true })
    }
    const pending = this.pendingCloses.get(sideSessionId)
    if (pending) {
      // closeById is waiting for this startup to settle. Transfer its local handles without
      // waiting on the enclosing close attempt, which would deadlock on starting.done/activating.
      pending.startupCleanup = cleanup
      return
    }
    try {
      await cleanup()
    } catch (error) {
      // A close may arrive while startup's first cleanup attempt is already running.
      const pending = this.pendingCloses.get(sideSessionId)
      if (pending) pending.startupCleanup = cleanup
      this.reportCloseFailure(error)
    }
  }

  private async finishStartupClose(sideSessionId: string): Promise<void> {
    const close = this.pendingCloses.get(sideSessionId)
    if (!close?.startupCleanup) return
    await close.startupCleanup()
    close.startupCleanup = undefined
  }

  private closeInBackground(sideSessionId: string): void {
    void this.finishClose(sideSessionId).catch((error) => {
      this.reportCloseFailure(error)
      this.scheduleCloseRetry()
    })
  }

  private reportCloseFailure(error: unknown): void {
    try {
      log.warn('Side chat cleanup retained for retry', diagnosticErrorFields(error))
    } catch {
      // Diagnostics must never discard cleanup ownership or interrupt a retry.
    }
  }

  private scheduleCloseRetry(): void {
    if (
      this.closeRetryTimer ||
      this.shuttingDown ||
      this.suspension ||
      this.pendingCloses.size === 0
    )
      return
    this.closeRetryTimer = setTimeout(() => {
      this.closeRetryTimer = undefined
      for (const [sideSessionId, close] of this.pendingCloses) {
        if (!close.inFlight) this.closeInBackground(sideSessionId)
      }
    }, this.closeRetryDelayMs)
    this.closeRetryTimer.unref()
    this.closeRetryDelayMs = Math.min(this.closeRetryDelayMs * 2, 30_000)
  }

  private clearCloseRetry(): void {
    if (this.closeRetryTimer) clearTimeout(this.closeRetryTimer)
    this.closeRetryTimer = undefined
  }

  async closeActiveForParent(parentSessionId: string): Promise<void> {
    const ids = new Set([
      ...[...this.pendingCloses]
        .filter(([, close]) => close.parentSessionId === parentSessionId)
        .map(([id]) => id),
      ...[...this.activeById.values()]
        .filter((chat) => chat.parentSessionId === parentSessionId)
        .map((chat) => chat.sideSessionId),
      ...[...this.startingById.values()]
        .filter((chat) => chat.parentSessionId === parentSessionId)
        .map((chat) => chat.sideSessionId),
      ...[...this.dormantById.values()]
        .filter((chat) => chat.parentSessionId === parentSessionId)
        .map((chat) => chat.sideChat.id)
    ])
    const results = await Promise.allSettled(
      [...ids].map((id) => (this.pendingCloses.has(id) ? this.finishClose(id) : this.closeById(id)))
    )
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  private async closeById(sideSessionId: string): Promise<void> {
    const starting = this.startingById.get(sideSessionId)
    const activating = this.dormantById.get(sideSessionId)?.activating
    if (starting || activating) this.closeRequestedIds.add(sideSessionId)
    await this.finishStartupClose(sideSessionId)
    const active = this.activeById.get(sideSessionId)
    if (active) await this.closeActive(active)
    const dormant = this.dormantById.get(sideSessionId)
    if (dormant && !dormant.activating) await this.closeDormant(dormant)
    if (starting) {
      await starting.done.promise
      await this.finishStartupClose(sideSessionId)
      const started = this.activeById.get(sideSessionId)
      if (started) await this.closeActive(started)
    }
    if (activating) {
      await activating.catch(() => undefined)
      await this.finishStartupClose(sideSessionId)
      const activated = this.activeById.get(sideSessionId)
      if (activated) await this.closeActive(activated)
      const stillDormant = this.dormantById.get(sideSessionId)
      if (stillDormant) await this.closeDormant(stillDormant)
      this.closeRequestedIds.delete(sideSessionId)
    }
  }

  async closeForParent(parentSessionId: string): Promise<void> {
    for (const chat of [
      ...this.activeById.values(),
      ...this.dormantById.values(),
      ...this.startingById.values()
    ]) {
      if (chat.parentSessionId === parentSessionId)
        this.requestClose('sideSessionId' in chat ? chat.sideSessionId : chat.sideChat.id)
    }
  }

  async invalidateParents(parentSessionIds: readonly string[]): Promise<void> {
    const parentSessionIdsToInvalidate = parentSessionIds.filter((parentSessionId) => {
      const dormant = [...this.dormantById.values()].filter(
        (chat) => chat.parentSessionId === parentSessionId
      )
      return (
        dormant.length === 0 ||
        dormant.some((chat) => !this.invalidatedProjects.has(chat.projectId))
      )
    })
    for (const parentSessionId of parentSessionIdsToInvalidate) {
      this.invalidatedParents.add(parentSessionId)
    }
    const results = await Promise.allSettled(
      parentSessionIdsToInvalidate.map(async (parentSessionId) => {
        try {
          await this.closeActiveForParent(parentSessionId)
        } finally {
          this.options.relay.releaseParent(parentSessionId)
        }
      })
    )
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  async invalidateProject(projectId: string): Promise<void> {
    this.invalidatedProjects.add(projectId)
    const starting = [...this.startingById.values()].filter(
      (candidate) => candidate.projectId === projectId
    )
    const activating = [...this.dormantById.values()].filter(
      (candidate) => candidate.projectId === projectId && candidate.activating
    )
    for (const candidate of [...starting, ...activating]) {
      this.closeRequestedIds.add(
        'sideSessionId' in candidate ? candidate.sideSessionId : candidate.sideChat.id
      )
    }
    const operations = [
      ...[...this.pendingCloses]
        .filter(([, close]) => close.projectId === projectId)
        .map(([id]) => this.finishClose(id)),
      ...[...this.activeById.values()]
        .filter(
          (active) =>
            active.projectId === projectId && !this.pendingCloses.has(active.sideSessionId)
        )
        .map((active) => this.suspendActive(active, 'interrupted')),
      ...starting.map((candidate) => candidate.done.promise),
      ...activating.map((candidate) =>
        candidate.activating!.then(
          () => undefined,
          () => undefined
        )
      )
    ]
    const results = await Promise.allSettled(operations)
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (failures.length > 0) {
      throw new AggregateError(failures, `Side chat Project invalidation failed: ${projectId}`)
    }
  }

  restoreProject(projectId: string): void {
    if (!this.invalidatedProjects.delete(projectId)) return
    for (const dormant of this.dormantById.values()) {
      if (dormant.projectId !== projectId || this.pendingCloses.has(dormant.sideChat.id)) continue
      dormant.revision = ++this.revision
      this.closeRequestedIds.delete(dormant.sideChat.id)
      this.setParentInteractionsPaused(dormant.parentSessionId, true)
    }
  }

  async completeProjectDeletion(projectId: string): Promise<void> {
    const dormantChats = [...this.dormantById.values()].filter(
      (dormant) => dormant.projectId === projectId
    )
    const cleanupResults = await Promise.allSettled(
      dormantChats.map((dormant) =>
        rm(join(this.root, dormant.sideChat.id), { recursive: true, force: true })
      )
    )
    const cleanupFailures = cleanupResults.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (cleanupFailures.length > 0) {
      throw new AggregateError(cleanupFailures, `Side chat Project cleanup failed: ${projectId}`)
    }

    for (const dormant of dormantChats) {
      this.options.relay.releaseParent(dormant.parentSessionId)
      this.dormantById.delete(dormant.sideChat.id)
      this.closeRequestedIds.delete(dormant.sideChat.id)
      this.setParentInteractionsPaused(dormant.parentSessionId, false)
    }
  }

  suspendAll(options: { holdAdmission?: boolean } = {}): Promise<void> {
    if (options.holdAdmission) this.handoffAdmissionHeld = true
    if (this.suspension) return this.suspension
    this.clearCloseRetry()
    const suspension = this.drainActive()
    this.suspension = suspension
    const clear = (): void => {
      if (this.suspension === suspension) this.suspension = undefined
      this.scheduleCloseRetry()
    }
    void suspension.then(clear, () => {
      clear()
      this.handoffAdmissionHeld = false
    })
    return suspension
  }

  resumeAfterHandoff(): void {
    if (!this.shuttingDown) this.handoffAdmissionHeld = false
  }

  shutdown(): Promise<void> {
    this.shuttingDown = true
    return this.suspendAll()
  }

  private async drainActive(): Promise<void> {
    const failures: unknown[] = []
    const settle = async (operations: readonly Promise<unknown>[]): Promise<void> => {
      const results = await Promise.allSettled(operations)
      for (const result of results) {
        if (result.status === 'rejected') failures.push(result.reason)
      }
    }
    // A data-root handoff must not leave an old owner's cleanup touching a replacement runtime.
    // Cleanup is best effort; a failed removal must not prevent provider process teardown.
    await this.profileSweep?.catch(() => undefined)
    await settle(this.runtimePool.retryCleanup())
    const dispatches = [...this.dispatches]
    const starting = [...this.startingById.values()]
    const activating = [...this.dormantById.values()]
      .map((dormant) => dormant.activating)
      .filter((activation): activation is Promise<ActiveSideChat> => Boolean(activation))
    for (const chat of starting) this.closeRequestedIds.add(chat.sideSessionId)
    const initialActive = new Set(
      [...this.activeById.values()].filter(
        (active) => !this.pendingCloses.has(active.sideSessionId)
      )
    )
    await settle([
      ...[...this.pendingCloses.keys()].map((id) => this.finishClose(id)),
      ...[...initialActive].map((active) => this.suspendActive(active))
    ])
    await Promise.allSettled(dispatches)
    await Promise.all(activating.map((activation) => activation.catch(() => undefined)))
    await settle(starting.map((chat) => chat.done.promise))
    await settle(
      [...this.activeById.values()]
        .filter(
          (active) => !initialActive.has(active) && !this.pendingCloses.has(active.sideSessionId)
        )
        .map((active) => this.suspendActive(active))
    )
    await settle([...this.closingById.values()])
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        'Side chat shutdown did not finish cleaning up every runtime.'
      )
    }
  }

  private isIdle(active: ActiveSideChat): boolean {
    return (
      !active.closing &&
      !active.turn &&
      !active.running &&
      !active.error &&
      !this.pendingDispatches.has(active.sideSessionId)
    )
  }

  private scheduleIdleSuspension(active: ActiveSideChat): void {
    const timeout = idleTimeoutFor(active)
    if (timeout === undefined || !this.isIdle(active)) return
    clearTimeout(active.idleTimer)
    active.idleTimer = setTimeout(() => {
      active.idleTimer = undefined
      if (
        this.isAdmissionSuspended() ||
        this.activeById.get(active.sideSessionId) !== active ||
        !this.isIdle(active) ||
        active.persistenceError ||
        // Automatic suspension must never shorten either the replay or the visible history.
        !canReplayCompletely(active)
      )
        return
      active.idleSuspension = this.suspendActive(active, 'open')
        .catch((error) => {
          log.warn('Side chat idle suspension failed', diagnosticErrorFields(error))
        })
        .finally(() => {
          active.idleSuspension = undefined
        })
    }, timeout)
    active.idleTimer.unref()
  }

  private async dispatch(
    request: SideChatRuntimePromptRequest,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const text = requirePromptText(request.text)
    const selection =
      request.modelSelection === undefined
        ? undefined
        : modelSelectionSchema.parse(request.modelSelection)
    // A send can arrive after lease release starts but before the dormant record exists.
    const suspension = this.activeById.get(request.sideSessionId)?.idleSuspension
    if (suspension) {
      await suspension
      signal.throwIfAborted()
    }
    const active = await this.ensureActive(request.sideSessionId, signal, text, selection)
    signal.throwIfAborted()
    this.assertDispatchActive(active)
    if (active.turn || active.running) throw new Error('A Side chat prompt is already running.')
    await this.flushQueuedPersistence(active)
    signal.throwIfAborted()
    this.assertDispatchActive(active)
    checkInput(text, active.contextWindow)
    const transcript = renderTranscript(active.entries)
    const remaining = knownWindow(active.contextWindow)
      ? remainingAfterTranscript(transcript, active.contextWindow, Buffer.byteLength(text))
      : SIDE_CHAT_FALLBACK_HISTORY_LIMIT
    const main = mainSnapshot(
      request.historyPreamble ?? active.historyPreamble,
      active.contextWindow,
      !!replayWindowFor(active),
      remaining
    )
    let needsReplay = active.needsReplay === true
    while (active.reconnect) {
      const reconnect = active.reconnect
      await reconnect
      signal.throwIfAborted()
      this.assertDispatchActive(active)
      if (active.reconnect !== reconnect) continue
      const resumed = await active.runtime.resumeSession({
        sessionId: active.runtimeSessionId,
        ...(active.providerSessionId ? { providerSessionId: active.providerSessionId } : {}),
        ...(active.providerContinuityToken
          ? { providerContinuityToken: active.providerContinuityToken }
          : {}),
        cwd: join(active.jobRoot, 'cwd'),
        projectId: active.projectId,
        previousFrameworkId: active.frameworkId,
        ...(active.backendId ? { previousBackendId: active.backendId } : {})
      })
      signal.throwIfAborted()
      this.assertDispatchActive(active)
      this.applyProviderIdentity(active, resumed)
      this.syncBridgeScopes(active)
      if (active.reconnect === reconnect) active.reconnect = undefined
      if (resumed.contextReset) {
        needsReplay = true
        active.needsReplay = true
      }
      await this.persistActive(active, 'open')
      signal.throwIfAborted()
      this.assertDispatchActive(active)
    }
    const resumeFallback = buildResumeFallback(active, transcript, main)
    const historyPreamble = needsReplay
      ? resumeFallback
      : request.historyPreamble !== undefined
        ? main
        : undefined
    if (request.historyPreamble !== undefined) active.historyPreamble = main
    active.entrySequence += 1
    active.entries.push({
      id: `user-${active.entrySequence}`,
      kind: 'message',
      role: 'user',
      text
    })
    active.running = true
    active.error = undefined
    this.touch(active)
    try {
      await this.persistActive(active, 'open')
      signal.throwIfAborted()
    } catch (error) {
      active.entries.pop()
      active.entrySequence -= 1
      active.running = false
      active.error = signal.aborted
        ? undefined
        : error instanceof Error
          ? error.message
          : 'Side chat could not be saved.'
      active.needsReplay = needsReplay
      this.touch(active)
      if (signal.aborted) this.queuePersist(active, 'open')
      throw error
    }
    signal.throwIfAborted()
    this.assertDispatchActive(active)
    const accepted = deferred()
    active.turnAccepted = accepted
    active.turnAdmitted = false
    const turn = active.runtime.sendPrompt({
      sessionId: active.runtimeSessionId,
      text,
      ...(historyPreamble ? { historyPreamble } : {}),
      ...(resumeFallback ? { resumeFallback: { historyPreamble: resumeFallback } } : {})
    })
    active.turn = turn
    const userEntryId = `user-${active.entrySequence}`
    const removeUnadmittedEntry = (): void => {
      if (active.turnAdmitted) return
      active.entries = active.entries.filter((entry) => entry.id !== userEntryId)
    }
    const finish = (): void => {
      if (this.activeById.get(active.sideSessionId) === active && active.turn === turn) {
        active.turn = undefined
        active.turnAccepted = undefined
        this.scheduleIdleSuspension(active)
      }
    }
    void turn.then(
      () => {
        removeUnadmittedEntry()
        accepted.reject(new Error('Side chat prompt ended before provider admission.'))
        if (active.closing || this.activeById.get(active.sideSessionId) !== active) return
        if (active.running) {
          active.running = false
          this.touch(active)
          this.queuePersist(active, 'open')
        }
        finish()
      },
      (error) => {
        removeUnadmittedEntry()
        accepted.reject(error)
        if (active.closing || this.activeById.get(active.sideSessionId) !== active) return
        active.running = false
        active.error = error instanceof Error ? error.message : 'Side chat failed.'
        this.touch(active)
        this.queuePersist(active, 'error')
        finish()
      }
    )
    await accepted.promise
    if (needsReplay) active.needsReplay = false
  }

  private async ensureActive(
    sideSessionId: string,
    signal: AbortSignal,
    text: string,
    selection?: SideChatModelSelection
  ): Promise<ActiveSideChat> {
    const active = this.findActive(sideSessionId)
    const chat = active ?? this.findDormant(sideSessionId)?.sideChat
    if (!chat) throw new Error('Side chat Session is not active.')
    const current = active?.modelSelection ?? savedModelSelection(chat)
    const switching =
      selection &&
      (selection.providerId !== current?.providerId ||
        selection.model !== current?.model ||
        (selection.reasoningEffort ?? 'default') !== (current?.reasoningEffort ?? 'default'))
    const retired = active?.runtime.isRetired?.() === true
    if (active) {
      this.assertDispatchActive(active)
      if (active.turn || active.running) throw new Error('A Side chat prompt is already running.')
      clearTimeout(active.idleTimer)
      if (!active.retryIdleReap && !retired && !switching) return active
    }

    // Resolve once, before releasing a live lease. A rejected switch must leave
    // the old provider session and its relay routes intact.
    const requiresFullReplay =
      switching || (supportsLongReplay(chat.frameworkId) && (!active || retired))
    if (requiresFullReplay && !canSnapshot(chat.entries)) {
      throw new Error('The Side chat exceeds the snapshot limit and cannot be restored in full.')
    }
    const checked = await this.resolveOpeningTarget(selection ?? current, text)
    let claimed = false
    try {
      signal.throwIfAborted()
      if (active) this.assertDispatchActive(active)
      const transcript = renderTranscript(chat.entries)
      if (knownWindow(checked.contextWindow)) {
        remainingAfterTranscript(transcript, checked.contextWindow, Buffer.byteLength(text))
      }
      const longReplay =
        knownWindow(checked.contextWindow) &&
        supportsLongReplay(checked.framework.id) &&
        canShareSideChat(checked)
      if (requiresFullReplay && !longReplay && transcript.length > replayBudget)
        throw replayCapacityError()
      if (active) {
        await this.suspendActive(active)
        signal.throwIfAborted()
      }
      const dormant = this.findDormant(sideSessionId)
      if (!dormant) throw new Error('Side chat Session is not active.')
      if (!dormant.activating) {
        dormant.activating = this.activateDormant(dormant, selection, () => {
          claimed = true
          return checked
        }).finally(() => {
          dormant.activating = undefined
        })
      }
      return await dormant.activating
    } finally {
      if (!claimed) await releaseUnattachedBackend(checked)
    }
  }

  private async activateDormant(
    dormant: DormantSideChat,
    selection: SideChatModelSelection | undefined,
    takeCheckedBackend: () => ResolvedAgentBackend
  ): Promise<ActiveSideChat> {
    if (this.isAdmissionSuspended()) throw new Error('Side chat is shutting down.')
    const sideChat = dormant.sideChat
    const selectedModel = selection ?? savedModelSelection(sideChat)
    const jobRoot = join(this.root, sideChat.id)
    const cwd = join(jobRoot, 'cwd')
    const profileRoot = join(jobRoot, 'profile')
    await Promise.all([mkdir(cwd, { recursive: true }), mkdir(profileRoot, { recursive: true })])

    let unclaimed: (() => ResolvedAgentBackend | undefined) | undefined
    let runtime: SideChatRuntimePort | undefined
    let activeChat: ActiveSideChat | undefined
    try {
      const opened = await this.openRuntime(
        dormant.projectId,
        cwd,
        profileRoot,
        selectedModel,
        () => activeChat,
        takeCheckedBackend()
      )
      runtime = opened.runtime
      unclaimed = opened.unclaimed
      const initialBackend = opened.initialBackend
      const bridge = initialBackend.responsesTransportLease
      activeChat = {
        revision: dormant.revision,
        parentSessionId: dormant.parentSessionId,
        projectId: dormant.projectId,
        sideSessionId: sideChat.id,
        runtimeSessionId: sideChat.id,
        runtime,
        jobRoot,
        relaySenderIds: new Set(),
        bridgeScopes: new Map(),
        historyPreamble: sideChat.historyPreamble,
        contextWindow: initialBackend.contextWindow,
        entries: sideChat.entries.map((entry) => ({ ...entry })),
        entrySequence: nextEntrySequence(sideChat.entries),
        running: false,
        closing: false,
        frameworkId: sideChat.frameworkId,
        ...(sideChat.providerId ? { providerId: sideChat.providerId } : {}),
        ...(sideChat.backendId ? { backendId: sideChat.backendId } : {}),
        ...(sideChat.providerSessionId ? { providerSessionId: sideChat.providerSessionId } : {}),
        ...(sideChat.providerContinuityToken
          ? { providerContinuityToken: sideChat.providerContinuityToken }
          : {}),
        ...(sideChat.model ? { model: sideChat.model } : {}),
        ...(sideChat.reasoningEffort ? { reasoningEffort: sideChat.reasoningEffort } : {}),
        modelSelection: savedModelSelection(sideChat),
        createdAt: sideChat.createdAt,
        persistTail: Promise.resolve()
      }
      if (bridge) this.registerBridgeScope(activeChat, bridge)
      const resumed = await runtime.resumeSession({
        sessionId: sideChat.id,
        ...(sideChat.providerSessionId ? { providerSessionId: sideChat.providerSessionId } : {}),
        ...(sideChat.providerContinuityToken
          ? { providerContinuityToken: sideChat.providerContinuityToken }
          : {}),
        cwd,
        projectId: dormant.projectId,
        previousFrameworkId: sideChat.frameworkId,
        ...(sideChat.backendId ? { previousBackendId: sideChat.backendId } : {})
      })
      this.applyProviderIdentity(activeChat, resumed, initialBackend)
      activeChat.modelSelection = selectedModel
      activeChat.reasoningEffort = selection ? selection.reasoningEffort : sideChat.reasoningEffort
      this.syncBridgeScopes(activeChat)
      if (resumed.contextReset) activeChat.needsReplay = true
      this.dormantById.delete(dormant.sideChat.id)
      this.activeById.set(dormant.sideChat.id, activeChat)
      this.touch(activeChat)
      if (this.closeRequestedIds.delete(dormant.sideChat.id)) {
        if (this.invalidatedProjects.has(dormant.projectId)) {
          await this.suspendActive(activeChat, 'interrupted')
        } else {
          await this.closeActive(activeChat)
        }
        throw new Error('Side chat closed while reconnecting.')
      }
      await this.persistActive(activeChat, 'open')
      return activeChat
    } catch (error) {
      if (activeChat?.closing) throw error
      if (activeChat) {
        if (this.activeById.get(dormant.sideChat.id) === activeChat) {
          this.activeById.delete(dormant.sideChat.id)
        }
        this.unregisterBridgeScopes(activeChat)
        this.releaseRelaySenders(activeChat)
      }
      await this.cleanupFailedStartup(
        sideChat.id,
        runtime,
        unclaimed?.(),
        // A recoverable resume keeps its provider history. Explicit close removes the profile
        // through closeDormant only after this retained runtime has been reaped.
        undefined
      )
      const retryableSideChat: PersistedSideChat = activeChat
        ? {
            ...sideChat,
            lifecycle: 'error',
            frameworkId: activeChat.frameworkId,
            ...(activeChat.providerId ? { providerId: activeChat.providerId } : {}),
            ...(activeChat.backendId ? { backendId: activeChat.backendId } : {}),
            ...(activeChat.providerSessionId
              ? { providerSessionId: activeChat.providerSessionId }
              : {}),
            ...(activeChat.providerContinuityToken
              ? { providerContinuityToken: activeChat.providerContinuityToken }
              : {}),
            model: activeChat.modelSelection ? activeChat.modelSelection.model : activeChat.model,
            reasoningEffort: activeChat.reasoningEffort,
            entries: boundedPersistedEntries(activeChat.entries),
            updatedAt: Math.max(sideChat.updatedAt + 1, Date.now())
          }
        : {
            ...sideChat,
            lifecycle: 'error',
            updatedAt: Math.max(sideChat.updatedAt + 1, Date.now())
          }
      const failed = await this.options.persistence
        ?.save({
          projectId: dormant.projectId,
          parentSessionId: dormant.parentSessionId,
          sideChat: retryableSideChat
        })
        .catch(() => undefined)
      dormant.sideChat = failed ?? retryableSideChat
      dormant.revision = ++this.revision
      this.dormantById.set(dormant.sideChat.id, dormant)
      throw error
    }
  }

  private isAdmissionSuspended(): boolean {
    return this.shuttingDown || Boolean(this.suspension) || this.handoffAdmissionHeld
  }

  private assertDispatchActive(active: ActiveSideChat): void {
    if (
      this.isAdmissionSuspended() ||
      active.closing ||
      this.activeById.get(active.sideSessionId) !== active
    ) {
      throw new Error('Side chat is shutting down.')
    }
  }

  private applyProviderIdentity(
    active: ActiveSideChat,
    response: AcpCreateSessionResponse,
    backend?: ResolvedAgentBackend
  ): void {
    active.runtimeSessionId = response.sessionId
    active.frameworkId = response.frameworkId ?? backend?.framework.id ?? active.frameworkId
    active.providerId = backend?.providerId ?? active.providerId
    active.backendId = response.backendId ?? backend?.backendId ?? active.backendId
    active.providerSessionId = response.providerSessionId ?? active.providerSessionId
    active.providerContinuityToken =
      response.providerContinuityToken ??
      backend?.providerContinuityToken ??
      active.providerContinuityToken
    active.model = backend?.contextUsageModel ?? backend?.sessionModel ?? active.model
  }

  private persistActive(
    active: ActiveSideChat,
    lifecycle: PersistedSideChat['lifecycle']
  ): Promise<PersistedSideChat> {
    const updatedAt = Math.max(active.createdAt, Date.now())
    const model = active.modelSelection ? active.modelSelection.model : active.model
    const projection: PersistedSideChat = {
      version: 1,
      id: active.sideSessionId,
      lifecycle,
      frameworkId: active.frameworkId,
      ...(active.providerId ? { providerId: active.providerId } : {}),
      ...(active.backendId ? { backendId: active.backendId } : {}),
      ...(active.providerSessionId ? { providerSessionId: active.providerSessionId } : {}),
      ...(active.providerContinuityToken
        ? { providerContinuityToken: active.providerContinuityToken }
        : {}),
      ...(model ? { model } : {}),
      ...(active.reasoningEffort ? { reasoningEffort: active.reasoningEffort } : {}),
      historyPreamble: active.historyPreamble ?? '',
      entries: boundedPersistedEntries(active.entries),
      createdAt: active.createdAt,
      updatedAt
    }
    const persistence = this.options.persistence
    if (!persistence) return Promise.resolve(projection)
    let persisted: PersistedSideChat | undefined
    const write = active.persistTail
      .catch(() => undefined)
      .then(async () => {
        persisted = await persistence.save({
          projectId: active.projectId,
          parentSessionId: active.parentSessionId,
          sideChat: projection
        })
      })
    active.persistTail = write
    return write.then(() => {
      if (active.persistenceError) {
        active.persistenceError = undefined
        this.publishPersistenceState(active)
      }
      return persisted!
    })
  }

  private registerBridgeScope(active: ActiveSideChat, bridge: HostMessageBridge): void {
    const providerSessionId = active.providerSessionId ?? active.runtimeSessionId
    const registered = active.bridgeScopes.get(bridge) ?? new Set<string>()
    if (registered.has(providerSessionId)) return
    bridge.registerHostMessageSession?.(
      providerSessionId,
      HOST_MESSAGE_NAMESPACED_TOOLS.map((tool) => ({ ...tool })),
      { failClosedUnknownKeys: true }
    )
    registered.add(providerSessionId)
    active.bridgeScopes.set(bridge, registered)
  }

  private syncBridgeScopes(active: ActiveSideChat): void {
    const providerSessionId = active.providerSessionId ?? active.runtimeSessionId
    for (const [bridge, registered] of active.bridgeScopes) {
      for (const staleSessionId of [...registered]) {
        if (staleSessionId === providerSessionId) continue
        bridge.unregisterHostMessageSession?.(staleSessionId)
        registered.delete(staleSessionId)
      }
      this.registerBridgeScope(active, bridge)
    }
  }

  private unregisterBridgeScopes(active: ActiveSideChat): void {
    for (const [bridge, runtimeSessionIds] of active.bridgeScopes) {
      for (const runtimeSessionId of runtimeSessionIds) {
        bridge.unregisterHostMessageSession?.(runtimeSessionId)
      }
    }
    active.bridgeScopes.clear()
  }

  private queuePersist(active: ActiveSideChat, lifecycle: PersistedSideChat['lifecycle']): void {
    if (!this.options.persistence) return
    active.queuedPersistLifecycle =
      lifecycle === 'error' || active.queuedPersistLifecycle === 'error' ? 'error' : lifecycle
    if (active.queuedPersist) return
    const queued = Promise.resolve().then(async () => {
      while (active.queuedPersistLifecycle) {
        const nextLifecycle = active.queuedPersistLifecycle
        active.queuedPersistLifecycle = undefined
        await this.persistActive(active, nextLifecycle)
      }
    })
    active.queuedPersist = queued
    void queued
      .catch((error) => {
        if (active.closing) return
        active.persistenceError =
          error instanceof Error ? error.message : 'Side chat could not be saved.'
        this.publishPersistenceState(active)
      })
      .finally(() => {
        if (active.queuedPersist === queued) active.queuedPersist = undefined
        if (active.queuedPersistLifecycle && !active.closing) {
          this.queuePersist(active, active.queuedPersistLifecycle)
        }
      })
  }

  private async flushQueuedPersistence(active: ActiveSideChat): Promise<void> {
    while (active.queuedPersist) {
      await active.queuedPersist.catch(() => undefined)
    }
  }

  private sendToMain(
    active: ActiveSideChat,
    routingId: string,
    request: SideChatSendMessageRequest
  ): Promise<SideChatSendMessageResult> {
    if (active.closing || this.activeById.get(active.sideSessionId) !== active) {
      throw new Error('Side chat sender is no longer active.')
    }
    if (!active.relaySenderIds.has(routingId)) {
      this.options.relay.bind({
        sideSessionId: routingId,
        sideChatId: active.sideSessionId,
        parentSessionId: active.parentSessionId,
        projectId: active.projectId
      })
      active.relaySenderIds.add(routingId)
    }
    return this.options.relay
      .send({ sideSessionId: routingId, ...request })
      .then((queued) =>
        this.options.deliverRelay
          ? this.options.deliverRelay(active.parentSessionId, queued)
          : queued
      )
  }

  private releaseRelaySenders(active: ActiveSideChat): void {
    for (const routingId of active.relaySenderIds) this.options.relay.releaseSide(routingId)
    active.relaySenderIds.clear()
  }

  private handlePermission(
    runtime: SideChatRuntimePort | undefined,
    request: AcpPermissionRequest
  ): void {
    const allow =
      request.mcpIdentity === HOST_MESSAGE_IDENTITY
        ? (request.options.find((option) => option.kind === 'allow_once') ??
          request.options.find((option) => option.kind === 'allow_always'))
        : undefined
    void runtime
      ?.respondToPermission({
        requestId: request.requestId,
        ...(allow ? { optionId: allow.optionId } : { cancelled: true })
      })
      .then((accepted) => {
        log.info('host message permission resolved', {
          toolCallId: request.toolCallId,
          sessionId: request.sessionId,
          decision: allow ? 'allowed' : 'cancelled',
          accepted
        })
      })
      .catch((error) => {
        log.warn('host message permission response failed', {
          toolCallId: request.toolCallId,
          sessionId: request.sessionId,
          ...diagnosticErrorFields(error)
        })
      })
  }

  private createRuntimeAuxiliaryUsage(
    active: () => ActiveSideChat | undefined
  ): AcpRuntimeOptions['auxiliaryUsage'] {
    const recordUsage = this.options.recordUsage
    if (!recordUsage) return undefined

    const resolveActive = (runtimeSessionId: string): ActiveSideChat | undefined => {
      const current = active()
      if (
        !current ||
        current.closing ||
        current.runtimeSessionId !== runtimeSessionId ||
        this.activeById.get(current.sideSessionId) !== current
      ) {
        return undefined
      }
      return current
    }

    return {
      projectIdForSession: async (runtimeSessionId) => resolveActive(runtimeSessionId)?.projectId,
      record: async (record) => {
        const current = resolveActive(record.sessionId)
        if (!current) return
        await recordUsage({
          ...record,
          projectId: current.projectId,
          sessionId: current.parentSessionId
        })
      }
    }
  }

  private handleRuntimeEvent(active: ActiveSideChat, event: AcpRuntimeEvent): void {
    if (active.closing || this.activeById.get(active.sideSessionId) !== active) return
    if (event.kind === 'message' && event.role === 'assistant') {
      const text = getAcpRuntimeEventText(event)
      if (text) {
        const id = event.messageId ?? event.id
        const existing = active.entries.find(
          (entry) => entry.kind === 'message' && entry.role === 'assistant' && entry.id === id
        )
        if (existing?.kind === 'message') {
          const index = active.entries.indexOf(existing)
          active.entries[index] = { ...existing, text: existing.text + text }
        } else {
          active.entries.push({ id, kind: 'message', role: 'assistant', text })
        }
      }
    } else if (event.kind === 'tool' && event.toolCallId) {
      const tool = {
        id: event.toolCallId,
        kind: 'tool' as const,
        title: event.title ?? event.providerToolName ?? 'Tool',
        ...(event.status ? { status: event.status } : {})
      }
      const existing = active.entries.findIndex(
        (entry) => entry.kind === 'tool' && entry.id === event.toolCallId
      )
      if (existing >= 0) active.entries[existing] = tool
      else active.entries.push(tool)
    } else if (event.kind === 'error') {
      active.running = false
      active.error = event.text ?? event.title ?? 'Side chat failed.'
    } else if (event.kind === 'stop') {
      active.running = false
      if (event.turnUsage && this.options.recordUsage) {
        active.persistTail = active.persistTail
          .catch(() => undefined)
          .then(() =>
            this.options.recordUsage!({
              projectId: active.projectId,
              sessionId: active.parentSessionId,
              eventId: `${active.sideSessionId}:user-${active.entrySequence}`,
              source: 'side-chat',
              frameworkId: active.frameworkId,
              ...(active.providerId ? { providerId: active.providerId } : {}),
              ...(active.model ? { model: active.model } : {}),
              completedAtMs: event.timestamp,
              usage: event.turnUsage!
            })
          )
          .then(
            () => undefined,
            (error) => {
              log.warn('Side chat Usage persistence failed', diagnosticErrorFields(error))
            }
          )
      }
    }
    const revision = this.touch(active)
    this.queuePersist(active, event.kind === 'error' ? 'error' : 'open')
    this.options.onEvent({
      revision,
      parentSessionId: active.parentSessionId,
      projectId: active.projectId,
      sideSessionId: active.sideSessionId,
      event
    })
  }

  private handleRuntimeClosed(
    active: ActiveSideChat,
    reason: 'closed' | 'connection-error' | 'connection-closed'
  ): void {
    if (active.closing || this.activeById.get(active.sideSessionId) !== active) return
    this.emitRuntimeClosed(active, reason)
  }

  private emitRuntimeClosed(
    active: ActiveSideChat,
    reason: 'closed' | 'connection-error' | 'connection-closed'
  ): void {
    this.options.onEvent({
      revision: this.touch(active),
      parentSessionId: active.parentSessionId,
      projectId: active.projectId,
      sideSessionId: active.sideSessionId,
      event: { kind: 'closed', reason }
    })
  }

  private findActive(sideSessionId: string): ActiveSideChat | undefined {
    for (const active of this.activeById.values()) {
      if (
        active.sideSessionId === sideSessionId &&
        !active.closing &&
        !this.pendingCloses.has(sideSessionId)
      )
        return active
    }
    return undefined
  }

  private findDormant(sideSessionId: string): DormantSideChat | undefined {
    if (this.pendingCloses.has(sideSessionId)) return undefined
    for (const dormant of this.dormantById.values()) {
      if (dormant.sideChat.id === sideSessionId) return dormant
    }
    return undefined
  }

  private activeChats(): ActiveSideChat[] {
    return [...this.activeById.values()].filter((active) => !active.closing)
  }

  private touch(chat: ActiveSideChat | StartingSideChat): number {
    chat.revision = ++this.revision
    return chat.revision
  }

  private setParentInteractionsPaused(parentSessionId: string, paused: boolean): void {
    if (paused) {
      if (this.pausedParents.has(parentSessionId)) return
      this.pausedParents.add(parentSessionId)
    } else if (!this.pausedParents.delete(parentSessionId)) {
      return
    }
    this.options.setParentInteractionsPaused?.(parentSessionId, paused)
  }

  private snapshotStarting(starting: StartingSideChat): SideChatSnapshot {
    return {
      revision: starting.revision,
      sideSessionId: starting.sideSessionId,
      parentSessionId: starting.parentSessionId,
      projectId: starting.projectId,
      entries: [{ id: 'user-1', kind: 'message', role: 'user', text: starting.text }],
      running: true
    }
  }

  private publishPersistenceState(active: ActiveSideChat): void {
    if (active.closing || this.activeById.get(active.sideSessionId) !== active) return
    this.options.onEvent({
      revision: this.touch(active),
      parentSessionId: active.parentSessionId,
      projectId: active.projectId,
      sideSessionId: active.sideSessionId,
      event: { kind: 'persistence', error: active.persistenceError }
    })
  }

  private snapshotActive(active: ActiveSideChat): SideChatSnapshot {
    return {
      revision: active.revision,
      parentSessionId: active.parentSessionId,
      projectId: active.projectId,
      sideSessionId: active.sideSessionId,
      modelSelection: active.modelSelection ?? savedModelSelection(active),
      entries: active.entries.map((entry) => ({ ...entry })),
      running: active.running,
      ...(active.error ? { error: active.error } : {}),
      ...(active.persistenceError ? { persistenceError: active.persistenceError } : {})
    }
  }

  private snapshotDormant(dormant: DormantSideChat): SideChatSnapshot {
    const lifecycle = dormant.sideChat.lifecycle
    return {
      revision: dormant.revision,
      parentSessionId: dormant.parentSessionId,
      projectId: dormant.projectId,
      sideSessionId: dormant.sideChat.id,
      modelSelection: savedModelSelection(dormant.sideChat),
      entries: dormant.sideChat.entries.map((entry) => ({ ...entry })),
      running: false,
      ...(lifecycle === 'interrupted'
        ? { notice: 'interrupted' as const }
        : lifecycle === 'error'
          ? { notice: 'connection-ended' as const }
          : {})
    }
  }

  private async closeActive(active: ActiveSideChat, notify = true): Promise<void> {
    clearTimeout(active.idleTimer)
    const existing = this.closingById.get(active.sideSessionId)
    if (existing) {
      await existing
      if (this.activeById.get(active.sideSessionId) === active)
        return this.closeActive(active, notify)
      const dormant = this.dormantById.get(active.sideSessionId)
      if (dormant) await this.closeDormant(dormant)
      return
    }
    if (this.activeById.get(active.sideSessionId) !== active) return
    active.closing = true
    this.touch(active)
    const closing = this.destroyActive(active)
    this.closingById.set(active.sideSessionId, closing)
    try {
      await closing
      this.activeById.delete(active.sideSessionId)
      if (!this.hasForParent(active.parentSessionId))
        this.setParentInteractionsPaused(active.parentSessionId, false)
      if (notify && !this.pendingCloses.has(active.sideSessionId))
        this.emitRuntimeClosed(active, 'closed')
    } catch (error) {
      // Keep the runtime unavailable for prompts and owned by the existing teardown retry path.
      active.running = false
      active.error = error instanceof Error ? error.message : 'Side chat could not be closed.'
      this.touch(active)
      throw error
    } finally {
      if (isCurrentInFlight(this.closingById.get(active.sideSessionId), closing)) {
        this.closingById.delete(active.sideSessionId)
      }
    }
  }

  private async suspendActive(
    active: ActiveSideChat,
    lifecycle: PersistedSideChat['lifecycle'] = active.turn || active.running
      ? 'interrupted'
      : 'open'
  ): Promise<void> {
    const existing = this.closingById.get(active.sideSessionId)
    if (existing) return existing
    if (this.activeById.get(active.sideSessionId) !== active) return
    const closing = this.suspendActiveRuntime(active, lifecycle)
    this.closingById.set(active.sideSessionId, closing)
    try {
      await closing
    } finally {
      if (this.closingById.get(active.sideSessionId) === closing) {
        this.closingById.delete(active.sideSessionId)
      }
    }
  }

  private async suspendActiveRuntime(
    active: ActiveSideChat,
    lifecycle: PersistedSideChat['lifecycle']
  ): Promise<void> {
    clearTimeout(active.idleTimer)
    active.closing = true
    active.turnAccepted?.reject(new Error('Side chat runtime stopped.'))
    if (active.turn) {
      await active.runtime
        .cancelPrompt({ sessionId: active.runtimeSessionId })
        .catch(() => undefined)
    }
    active.running = false
    await this.flushQueuedPersistence(active)
    let persistError: unknown
    let persisted: PersistedSideChat
    const model = active.modelSelection ? active.modelSelection.model : active.model
    try {
      persisted = await this.persistActive(active, lifecycle)
    } catch (error) {
      persistError = error
      persisted = {
        version: 1,
        id: active.sideSessionId,
        lifecycle: 'error',
        frameworkId: active.frameworkId,
        ...(active.providerId ? { providerId: active.providerId } : {}),
        ...(active.backendId ? { backendId: active.backendId } : {}),
        ...(active.providerSessionId ? { providerSessionId: active.providerSessionId } : {}),
        ...(active.providerContinuityToken
          ? { providerContinuityToken: active.providerContinuityToken }
          : {}),
        ...(model ? { model } : {}),
        ...(active.reasoningEffort ? { reasoningEffort: active.reasoningEffort } : {}),
        historyPreamble: active.historyPreamble ?? '',
        entries: boundedPersistedEntries(active.entries),
        createdAt: active.createdAt,
        updatedAt: Math.max(active.createdAt, Date.now())
      }
    }
    const failures: unknown[] = persistError ? [persistError] : []
    let reapError: unknown
    try {
      const result = await active.runtime.shutdownForQuit()
      if (result.reaped !== true) throw new Error('Side chat process tree was not reaped.')
    } catch (error) {
      // The pooled lease is already detached. Its retired process stays owned by
      // runtimePool.retryCleanup(), so an idle chat can still wake on a fresh lease.
      if (active.idleSuspension && isPooledLease(active.runtime)) reapError = error
      else if (
        (active.idleSuspension || active.retryIdleReap) &&
        !this.pendingCloses.has(active.sideSessionId)
      ) {
        // A dedicated worker still owns the durable profile. Keep it visible,
        // but require confirmed cleanup before resuming from that profile.
        active.retryIdleReap = true
        active.closing = false
        throw error
      } else failures.push(error)
    }
    for (const cleanup of [
      () => this.releaseRelaySenders(active),
      () => this.unregisterBridgeScopes(active)
    ]) {
      try {
        cleanup()
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > (persistError ? 1 : 0)) {
      // Retain the closing runtime for another teardown; never reconnect it or report it reaped.
      throw new AggregateError(failures, 'Side chat runtime cleanup failed.')
    }
    this.activeById.delete(active.sideSessionId)
    const dormant: DormantSideChat = {
      revision: ++this.revision,
      parentSessionId: active.parentSessionId,
      projectId: active.projectId,
      sideChat: persisted
    }
    this.dormantById.set(active.sideSessionId, dormant)
    if (reapError) throw reapError
    if (persistError) throw persistError
  }

  private async destroyActive(active: ActiveSideChat): Promise<void> {
    await this.flushQueuedPersistence(active)
    await active.persistTail.catch(() => undefined)
    active.turnAccepted?.reject(new Error('Side chat closed.'))
    this.releaseRelaySenders(active)
    if (active.turn) {
      await active.runtime
        .cancelPrompt({ sessionId: active.runtimeSessionId })
        .catch(() => undefined)
    }
    await active.runtime
      .deleteSession({ sessionId: active.runtimeSessionId })
      .catch(() => undefined)
    const result = await active.runtime.shutdownForQuit()
    if (result.reaped !== true) throw new Error('Side chat process tree was not reaped.')
    this.unregisterBridgeScopes(active)
    if (
      !this.invalidatedParents.has(active.parentSessionId) &&
      !this.invalidatedProjects.has(active.projectId)
    ) {
      await this.options.persistence?.clear({
        projectId: active.projectId,
        parentSessionId: active.parentSessionId,
        sideChatId: active.sideSessionId
      })
    }
    await rm(active.jobRoot, { recursive: true, force: true })
  }

  private async closeDormant(dormant: DormantSideChat): Promise<void> {
    const existing = this.closingById.get(dormant.sideChat.id)
    if (existing) return existing
    dormant.revision = ++this.revision
    const closing = (async (): Promise<void> => {
      if (
        !this.invalidatedParents.has(dormant.parentSessionId) &&
        !this.invalidatedProjects.has(dormant.projectId)
      ) {
        await this.options.persistence?.clear({
          projectId: dormant.projectId,
          parentSessionId: dormant.parentSessionId,
          sideChatId: dormant.sideChat.id
        })
      }
      await rm(join(this.root, dormant.sideChat.id), { recursive: true, force: true })
      this.dormantById.delete(dormant.sideChat.id)
      if (!this.hasForParent(dormant.parentSessionId))
        this.setParentInteractionsPaused(dormant.parentSessionId, false)
      if (!this.pendingCloses.has(dormant.sideChat.id))
        this.options.onEvent({
          revision: dormant.revision,
          parentSessionId: dormant.parentSessionId,
          projectId: dormant.projectId,
          sideSessionId: dormant.sideChat.id,
          event: { kind: 'closed', reason: 'closed' }
        })
    })()
    this.closingById.set(dormant.sideChat.id, closing)
    try {
      await closing
    } finally {
      if (isCurrentInFlight(this.closingById.get(dormant.sideChat.id), closing)) {
        this.closingById.delete(dormant.sideChat.id)
      }
    }
  }
}

export { prepareSideChatBackend, SIDE_CHAT_SYSTEM_PROMPT, SideChatRuntimeOwner }
export type { SideChatRuntimeOwnerOptions, SideChatRuntimePort, SideChatRuntimeStartRequest }
