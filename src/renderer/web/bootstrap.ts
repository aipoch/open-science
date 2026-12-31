import { createSessionEventHydrator } from '../../shared/session-event-hydrator'
import { createRuntimePayloadClient } from '../../shared/runtime-payload-client'
import {
  RUNTIME_PAYLOAD_CAPABILITY,
  RUNTIME_PAYLOAD_CHANNELS,
  type RuntimePayloadOptions
} from '../../shared/runtime-payload-transfer'
import {
  configureComposerDraftStorage,
  preserveComposerDraftsForRecovery
} from '@/pages/workspace/composer-draft-storage'
import { createElement } from 'react'
import type { z } from 'zod'
import type { AcpSteerFollowUpRequest } from '../../shared/acp'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { OpenScienceLogoLoader } from '@/components/OpenScienceLogoLoader'
import {
  unwrapApplicationCommandOutcome,
  isApplicationCommandErrorCode
} from '../../shared/application-command-contract'
import {
  WEB_EVENT_STREAM_PROTOCOL_VERSION,
  WEB_RPC_CAPABILITY_UPDATE_CLI_V1,
  WEB_RPC_PROTOCOL_VERSION,
  webRpcBootstrapSchema,
  webRpcEventMessageSchema,
  webRpcResponseSchema
} from '../../shared/web-rpc-contract'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../shared/web-caller-location'
import { isDictationChannel } from '../../shared/local-models'
import {
  WEB_EVENT_CONNECTION_STATE_EVENT,
  WEB_EVENT_CONSUMERS_READY_EVENT,
  WEB_EVENTS_OPEN_EVENT,
  WEB_EVENT_SURFACE_ATTRIBUTE,
  type WebEventConnectionPhase
} from '../../shared/web-event-connection'
import {
  type BrowserSaveManagedFileRequest,
  chooseDirectoryDownloadStream,
  chooseDownloadStream,
  downloadBlob,
  WEB_BLOB_DOWNLOAD_MAX_BYTES,
  webManagedFileSizeLimitError
} from './download-destination'
import type { OpenArtifactInBrowserRequest } from '../../shared/artifacts'
import type { AcquireManagedPreviewRequest } from '../../shared/preview-resources'
import { installWebRendererContracts } from './api-installer'
import { i18next, initI18n, prepareI18nLocale } from '@/i18n'
import { applyHtmlLang, resolveInitialLocale } from '@/lib/locale-preference'
import { applyTheme, resolveInitialTheme } from '@/lib/theme'

// Apply the saved theme before the (async) web API install and the app import below, so the page
// doesn't paint in light mode and then flip to dark. The Electron renderer does the same at the top
// of main.tsx; the web build reaches main.tsx only after an async round trip, so it must apply here.
applyTheme(resolveInitialTheme())

// Language, for the same reason. Detection reads the *browser's* language list, which describes the
// person reading the page — the backend host's OS locale may be something else entirely.
const initialLocale = resolveInitialLocale()
const t = i18next.t.bind(i18next)
applyHtmlLang(initialLocale)
document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')

const authorizationExpiredMessage = (): string =>
  t(
    'Access authorization has expired. Reopen the Web link from Open-Science on the host computer, or return to the remote access entry page to pair again.'
  )

class AuthorizationExpiredError extends Error {}

type Listener = (payload: unknown) => void

const BOOTSTRAP_ATTEMPTS = 8
const BOOTSTRAP_TIMEOUT_MS = 8_000
const WEB_RPC_TIMEOUT_MS = 30_000
const WEB_DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const EVENT_CONNECTION_ATTEMPTS = 8
const EVENT_CONNECTION_IDLE_TIMEOUT_MS = 30_000
const DOMAIN_OWNED_WEB_RPC_CHANNELS = new Set([
  'local-models:prepare-transcription',
  'local-models:transcribe',
  'research-video:start',
  'preview-resources:export-research-video',
  'settings:test-image-model',
  'literature:overview-batch',
  'literature:collect',
  'literature:team',
  'storage:migrate',
  'notebook:execute',
  'notebook:run-cell',
  'specialist:package-upload-begin',
  'specialist:package-upload-preview',
  'specialist:package-upload-abort',
  'specialist:package-install',
  'specialist:package-cancel',
  'settings:install-claude',
  'settings:install-codebuddy',
  'settings:codebuddy-account',
  'settings:lab-wait-login',
  'settings:install-codex',
  'settings:install-opencode',
  'settings:inspect-skill-marketplace-source',
  'settings:install-skill-marketplace',
  'sessions:import-package'
])

// LAN access uses HTTP. Browsers keep getRandomValues available there but hide randomUUID.
if (!crypto.randomUUID) {
  Object.defineProperty(crypto, 'randomUUID', {
    value: (): `${string}-${string}-${string}-${string}-${string}` => {
      const bytes = crypto.getRandomValues(new Uint8Array(16))
      bytes[6] = (bytes[6] & 0x0f) | 0x40
      bytes[8] = (bytes[8] & 0x3f) | 0x80
      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    }
  })
}

// Duplicated tabs inherit sessionStorage, but must acquire independent host leases.
const clientId = crypto.randomUUID()
document.documentElement.dataset.browserClient = clientId
// Keep the dictation operation scoped to this page, independently of transport reconnects.
let dictationPage: string | undefined

const listeners = new Map<string, Set<Listener>>()
let eventConnectionController = new AbortController()

const connectionMessage = (): HTMLElement | null =>
  document.getElementById('open-science-connection-message')

const setConnectionMessage = (message: string): void => {
  const element = connectionMessage()
  if (element) element.textContent = message
}

// Reuse the desktop animation and its continuous timeline before the application root mounts.
// React replaces this HTML during startup; release the small temporary root and its observers then.
const connectionLogo = document.getElementById('open-science-connection-logo')
if (connectionLogo) {
  const logoRoot = createRoot(connectionLogo)
  flushSync(() => logoRoot.render(createElement(OpenScienceLogoLoader)))
  const replacementObserver = new MutationObserver(() => {
    if (connectionLogo.isConnected) return
    replacementObserver.disconnect()
    logoRoot.unmount()
  })
  replacementObserver.observe(document.getElementById('root') ?? document.body, {
    childList: true,
    subtree: true
  })
}

const wait = (delayMs: number): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, delayMs))

const withRequestTimeout = async <T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
  externalSignal?: AbortSignal
): Promise<T> => {
  const controller = new AbortController()
  const timeout = window.setTimeout(
    () =>
      controller.abort(
        new DOMException(`Request timed out after ${timeoutMs} milliseconds.`, 'TimeoutError')
      ),
    timeoutMs
  )
  try {
    return await operation(
      externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal
    )
  } finally {
    window.clearTimeout(timeout)
  }
}

const responseError = (response: Response, body: string, fallback: string): Error => {
  if (response.status === 401) {
    requireAuthorization()
    return new AuthorizationExpiredError(authorizationExpiredMessage())
  }
  try {
    const payload = JSON.parse(body) as {
      error?: string | { message?: string }
      message?: string
    }
    const message =
      typeof payload.error === 'string'
        ? payload.error
        : (payload.error?.message ?? payload.message)
    if (message) return new Error(message)
  } catch {
    // Some reverse proxies return a plain-text error page. Fall through to a readable fallback.
  }
  return new Error(body.trim() || fallback)
}

const fetchBootstrap = async (): Promise<unknown> => {
  let lastError: unknown
  for (let attempt = 1; attempt <= BOOTSTRAP_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      setConnectionMessage(
        t('Reconnecting to remote computer… ({{attempt}}/{{maxAttempts}})', {
          attempt,
          maxAttempts: BOOTSTRAP_ATTEMPTS
        })
      )
      await wait(Math.min(500 * 2 ** (attempt - 2), 5_000))
    }
    try {
      return await withRequestTimeout(BOOTSTRAP_TIMEOUT_MS, async (signal) => {
        const response = await fetch('/api/bootstrap', {
          cache: 'no-store',
          signal
        })
        if (!response.ok) {
          throw responseError(
            response,
            await response.text(),
            `Open-Science returned HTTP ${response.status}.`
          )
        }
        return await response.json()
      })
    } catch (error) {
      if (error instanceof AuthorizationExpiredError) throw error
      lastError = error
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('Unable to initialize Open-Science Remote.')
}

const showConnectionFailure = (error: unknown): void => {
  const state = document.getElementById('open-science-connection-state')
  const detail = error instanceof Error ? error.message : String(error)
  if (!state) return
  state.classList.add('connection-failed')
  state.setAttribute('role', 'alert')
  const message = connectionMessage()
  if (message) {
    message.textContent =
      error instanceof AuthorizationExpiredError
        ? detail
        : t('This computer did not finish responding. {{detail}}', { detail })
  }
  const retry = document.createElement('button')
  retry.type = 'button'
  retry.textContent = t('Try again')
  retry.style.cssText =
    'margin-top:18px;border:1px solid #737373;border-radius:8px;background:var(--connection-background);color:var(--connection-foreground);padding:9px 14px;font:inherit;cursor:pointer'
  retry.addEventListener('click', () => window.location.reload())
  state.querySelector('.open-science-connection-panel')?.append(retry)
}

const reviveBinary = (_key: string, value: unknown): unknown => {
  if (
    value &&
    typeof value === 'object' &&
    '$binary' in value &&
    typeof (value as { $binary?: unknown }).$binary === 'string'
  ) {
    const raw = atob((value as { $binary: string }).$binary)
    return Uint8Array.from(raw, (character) => character.charCodeAt(0))
  }
  return value
}

const encodeBinary = (_key: string, value: unknown): unknown => {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    const bytes =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return { $binary: btoa(binary) }
  }
  return value
}

const invokeRaw = async (
  channel: string,
  args: readonly unknown[],
  payloadOptions?: RuntimePayloadOptions
): Promise<unknown> => {
  const request = async (signal?: AbortSignal): Promise<{ response: Response; body: string }> => {
    const response = await fetch(`/rpc/${encodeURIComponent(channel)}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(isDictationChannel(channel) && {
          'x-open-science-dictation-page': (dictationPage ??= crypto.randomUUID())
        }),
        'x-open-science-client': clientId
      },
      body: JSON.stringify(
        { protocolVersion: WEB_RPC_PROTOCOL_VERSION, args, ...payloadOptions },
        encodeBinary
      ),
      signal
    })
    return { response, body: await response.text() }
  }
  // These operations own their completion/cancellation. Connection liveness, not a generic
  // wall clock, bounds their transport while the business owner is legitimately working.
  const connectionSignal = eventConnectionController.signal
  const steeringFramework =
    channel === 'acp:steer-follow-up'
      ? (args[0] as AcpSteerFollowUpRequest | undefined)?.agentTarget?.frameworkId
      : undefined
  const waitsForBuiltInSteering =
    channel === 'acp:steer-follow-up' &&
    (steeringFramework === undefined || steeringFramework === 'open-science-agent')
  // Retrying a failed catalog download can wait for project selection after the download.
  const waitsForPackageRetry =
    channel === 'sessions:package-operation' &&
    (args[0] as { action?: string } | undefined)?.action === 'retry-import'
  const { response, body } = await (
    waitsForBuiltInSteering || waitsForPackageRetry || DOMAIN_OWNED_WEB_RPC_CHANNELS.has(channel)
      ? request(connectionSignal)
      : withRequestTimeout(
          WEB_RPC_TIMEOUT_MS,
          request,
          channel === 'uploads:append-transfer' ||
            channel === 'uploads:transfer-status' ||
            (payloadOptions !== undefined &&
              (payloadOptions.transfer
                ? payloadOptions.transfer.kind !== 'release'
                : RUNTIME_PAYLOAD_CHANNELS.has(channel)))
            ? connectionSignal
            : undefined
        )
  ).catch((error: unknown) => {
    // Aborting fetch does not confirm that the business operation was canceled or failed.
    throw new DOMException(
      t(
        'The operation result could not be confirmed. It may still be running. Reconnect and check its status before trying again.'
      ),
      error instanceof Error || error instanceof DOMException ? error.name : 'NetworkError'
    )
  })
  let payload
  try {
    payload = webRpcResponseSchema.parse(JSON.parse(body, reviveBinary))
  } catch {
    if (!response.ok) throw responseError(response, body, `RPC ${channel} failed`)
    throw new Error(
      'Open-Science returned an invalid response. Try reconnecting to the remote computer.'
    )
  }
  if (!payload.ok) {
    if (isApplicationCommandErrorCode(payload.error.code)) {
      return unwrapApplicationCommandOutcome(payload)
    }
    throw responseError(response, body, payload.error.message)
  }
  if (!response.ok) throw responseError(response, body, `RPC ${channel} failed`)
  return payload.result
}

let supportsPayload = false
const payloadClient = createRuntimePayloadClient({
  onSavePayload: (identity, byteLength) =>
    window.api?.diagnostics?.reportRendererFailure({
      source: 'handled-error',
      surface: 'workspace',
      errorCategory: 'unknown',
      sendAttempt: { ...identity, phase: 'save-payload', result: 'completed', byteLength }
    }),
  invoke: invokeRaw,
  encode: (value) => JSON.stringify(value, encodeBinary),
  decode: (value) => JSON.parse(value, reviveBinary),
  signal: () => eventConnectionController.signal
})
const invoke = async (channel: string, args: unknown[]): Promise<unknown> =>
  rewritePreviewUrls(
    await (supportsPayload && !isDictationChannel(channel)
      ? payloadClient.invoke(channel, args)
      : invokeRaw(channel, args))
  )

const rewritePreviewUrls = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(rewritePreviewUrls)
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) result[key] = rewritePreviewUrls(child)
    return result
  }
  if (typeof value === 'string' && value.startsWith('open-science-preview://')) {
    const url = new URL(value)
    return `/preview/${encodeURIComponent(url.hostname)}${url.pathname}${url.search}`
  }
  return value
}

type EventCursor = {
  streamId: string
  latestSequence: number
}

let eventCursor: EventCursor
let eventReconnectAttempt = 0
let eventRecoveryRequired = false
let activeEventSocket: WebSocket | undefined

const publishEventConnectionPhase = (phase: WebEventConnectionPhase): void => {
  window.dispatchEvent(
    new CustomEvent(WEB_EVENT_CONNECTION_STATE_EVENT, {
      detail: { phase }
    })
  )
}

const requireAuthorization = (): void => {
  preserveComposerDraftsForRecovery()
  eventRecoveryRequired = true
  eventConnectionController.abort(new AuthorizationExpiredError(authorizationExpiredMessage()))
  publishEventConnectionPhase('authorization-required')
  activeEventSocket?.close(1000, 'Authorization required')
}

const requireEventReload = (socket: WebSocket): void => {
  if (eventRecoveryRequired) return
  eventRecoveryRequired = true
  publishEventConnectionPhase('reload-required')
  socket.close(1000, 'Event stream resynchronization required')
}

const connectEvents = (): void => {
  if (eventRecoveryRequired) return
  if (eventConnectionController.signal.aborted) {
    eventConnectionController = new AbortController()
  }
  const connectionLease = eventConnectionController
  let receivedSequence = eventCursor.latestSequence
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const url = new URL(`${protocol}//${location.host}/events`)
  url.searchParams.set('client', clientId)
  url.searchParams.set('eventProtocol', String(WEB_EVENT_STREAM_PROTOCOL_VERSION))
  url.searchParams.set('stream', eventCursor.streamId)
  url.searchParams.set('after', String(eventCursor.latestSequence))
  url.searchParams.set('liveness', '1')
  if (window.api.settings?.respondConnectorCredentialRequest)
    url.searchParams.set('credentials', '1')
  const socket = new WebSocket(url.toString())
  activeEventSocket = socket
  let closed = false
  const isCurrent = (): boolean => !closed && eventConnectionController === connectionLease
  const expireConnection = (): void => {
    if (eventConnectionController === connectionLease && !connectionLease.signal.aborted) {
      connectionLease.abort(new DOMException('Event stream liveness timed out.', 'TimeoutError'))
    }
    socket.close(4000, 'Event stream liveness timeout')
  }
  let idleTimeout = window.setTimeout(expireConnection, EVENT_CONNECTION_IDLE_TIMEOUT_MS)
  const armIdleTimeout = (): void => {
    window.clearTimeout(idleTimeout)
    idleTimeout = window.setTimeout(expireConnection, EVENT_CONNECTION_IDLE_TIMEOUT_MS)
  }

  const sessionEvents = createSessionEventHydrator({
    load: (request) => invoke('sessions:load-one', [request]),
    deliver: (event) => {
      for (const listener of listeners.get(event.channel) ?? []) listener(event.payload)
    },
    onFailure: () => requireEventReload(socket)
  })
  socket.addEventListener('close', () => sessionEvents.dispose())
  socket.addEventListener('open', () => {
    if (!isCurrent() || eventRecoveryRequired || connectionLease.signal.aborted) return
    armIdleTimeout()
    publishEventConnectionPhase('replaying')
  })
  socket.addEventListener('message', (event) => {
    if (!isCurrent() || eventRecoveryRequired || connectionLease.signal.aborted) return
    armIdleTimeout()
    let decoded: unknown
    try {
      decoded = JSON.parse(String(event.data), reviveBinary)
    } catch {
      requireEventReload(socket)
      return
    }
    const parsed = webRpcEventMessageSchema.safeParse(decoded)
    if (!parsed.success) {
      requireEventReload(socket)
      return
    }
    const message = parsed.data
    if (message.kind === 'resync-required') {
      requireEventReload(socket)
      return
    }
    if (message.streamId !== eventCursor.streamId) {
      requireEventReload(socket)
      return
    }
    if (message.kind === 'event') {
      if (message.sequence !== receivedSequence + 1) {
        requireEventReload(socket)
        return
      }
      try {
        sessionEvents.receive(
          { channel: message.channel, payload: message.payload },
          new TextEncoder().encode(String(event.data)).length,
          () => {
            eventCursor.latestSequence = message.sequence
          }
        )
      } catch (error) {
        console.error('Failed to apply a Web event frame.', error)
        requireEventReload(socket)
        return
      }
      receivedSequence = message.sequence
      return
    }
    if (message.kind === 'heartbeat') {
      if (message.latestSequence !== receivedSequence) requireEventReload(socket)
      return
    }
    if (message.latestSequence !== receivedSequence) {
      requireEventReload(socket)
      return
    }
    sessionEvents.whenIdle(() => {
      if (!isCurrent() || eventRecoveryRequired || connectionLease.signal.aborted) return
      eventReconnectAttempt = 0
      // Apply large Session snapshots before the recovery gate enables interaction.
      flushSync(() => publishEventConnectionPhase('live'))
      window.dispatchEvent(new Event(WEB_EVENTS_OPEN_EVENT))
    })
  })
  socket.addEventListener('close', (event) => {
    if (!isCurrent()) return
    closed = true
    window.clearTimeout(idleTimeout)
    if (event.code === 1008) {
      requireAuthorization()
      return
    }
    if (eventConnectionController === connectionLease && !connectionLease.signal.aborted) {
      connectionLease.abort(new DOMException('Event stream disconnected.', 'NetworkError'))
    }
    if (eventRecoveryRequired) return
    eventReconnectAttempt += 1
    if (eventReconnectAttempt >= EVENT_CONNECTION_ATTEMPTS) {
      requireEventReload(socket)
      return
    }
    publishEventConnectionPhase('reconnecting')
    const delay = Math.min(1_000 * 2 ** (eventReconnectAttempt - 1), 10_000)
    window.setTimeout(connectEvents, delay)
  })
}

const subscribe = (channel: string, listener: Listener): (() => void) => {
  const channelListeners = listeners.get(channel) ?? new Set<Listener>()
  channelListeners.add(listener)
  listeners.set(channel, channelListeners)
  return () => {
    channelListeners.delete(listener)
    if (channelListeners.size === 0) listeners.delete(channel)
  }
}

const MAX_BOOTSTRAP_ISSUES = 3

// A stale Web bundle fails on one issue per unknown channel, so only the first few are listed.
const describeBootstrapIssues = (issues: readonly z.core.$ZodIssue[]): string => {
  const shown = issues
    .slice(0, MAX_BOOTSTRAP_ISSUES)
    .map((issue) => (issue.path.length ? `${issue.path.join('.')}: ` : '') + issue.message)
  const hidden = issues.length - shown.length
  return shown.join('; ') + (hidden > 0 ? ` (+${hidden} more)` : '')
}

const installWebApi = async (): Promise<EventCursor> => {
  const parsedBootstrap = webRpcBootstrapSchema.safeParse(await fetchBootstrap())
  if (!parsedBootstrap.success) {
    throw new Error(
      `Incompatible Open-Science Web RPC protocol. Expected version ${WEB_RPC_PROTOCOL_VERSION}. ` +
        describeBootstrapIssues(parsedBootstrap.error.issues)
    )
  }
  const bootstrap = parsedBootstrap.data
  supportsPayload = bootstrap.rpcCapabilities?.includes(RUNTIME_PAYLOAD_CAPABILITY) ?? false
  configureComposerDraftStorage(bootstrap.draftScope)
  const callerLocation =
    bootstrap.webCallerLocation ??
    (bootstrap.rpcCapabilities?.includes(WEB_RPC_CAPABILITY_UPDATE_CLI_V1) ? 'local' : 'remote')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, callerLocation)
  const api: Record<string, unknown> = { platform: bootstrap.platform }
  const availableRpcChannels = new Set(bootstrap.rpcChannels)
  const restrictedRpcChannels = new Set(bootstrap.restrictedRpcChannels ?? [])
  document.documentElement.toggleAttribute(
    'data-open-science-notebook-network-unavailable',
    restrictedRpcChannels.has('settings:get-notebook-network-status')
  )

  installWebRendererContracts(api, {
    remote: callerLocation === 'remote',
    availableRpcChannels,
    restrictedRpcChannels,
    invoke,
    subscribe,
    nativeAdapters: {
      'artifacts.openInBrowser': async ({
        artifactId,
        versionNumber
      }: OpenArtifactInBrowserRequest) => {
        const url = new URL(
          `/api/v1/artifacts/${encodeURIComponent(artifactId)}/content`,
          location.origin
        )
        url.searchParams.set('disposition', 'inline')
        if (versionNumber !== undefined) url.searchParams.set('version', String(versionNumber))
        // Open during the click gesture, then use the same origin's existing authentication cookie.
        const tab = window.open('about:blank', '_blank')
        if (!tab) throw new Error(t('Could not open this file.'))
        try {
          tab.opener = null
          await withRequestTimeout(WEB_RPC_TIMEOUT_MS, async (signal) => {
            const response = await fetch(url, {
              method: 'HEAD',
              credentials: 'same-origin',
              signal
            })
            if (!response.ok) {
              throw responseError(
                response,
                await response.text(),
                `Open-Science returned HTTP ${response.status}.`
              )
            }
          })
          tab.location.replace(url.toString())
        } catch (error) {
          tab.close()
          throw error
        }
      },
      getRuntimeVersions: () => bootstrap.versions,
      saveBlobFile: (request: { suggestedName: string; mimeType: string; data: ArrayBuffer }) => {
        downloadBlob(new Blob([request.data], { type: request.mimeType }), request.suggestedName)
        return Promise.resolve({ saved: true })
      },
      saveManagedFile: async (request: BrowserSaveManagedFileRequest) => {
        if (request.signal?.aborted) return { saved: false }
        const writable = request.browserDownload
          ? undefined
          : request.directory
            ? await chooseDirectoryDownloadStream(request.directory, request.suggestedName)
            : await chooseDownloadStream(request.suggestedName)
        if (writable === null) return { saved: false }

        let resource: { id: string; url: string; size: number } | undefined
        try {
          request.signal?.throwIfAborted()
          let previewRequest: AcquireManagedPreviewRequest
          switch (request.source) {
            case 'artifact':
            case 'upload':
              previewRequest = {
                source: request.source,
                projectId: request.projectId,
                fileId: request.fileId,
                ...(request.versionId ? { versionId: request.versionId } : {})
              }
              break
            case 'compute-output':
            case 'notebook-input':
            case 'literature':
            case 'local':
              previewRequest = { source: request.source, path: request.path }
              break
          }
          const acquiredResource = (await invoke('preview-resources:acquire', [
            { ...previewRequest, purpose: 'download' }
          ])) as { id: string; url: string; size: number }
          resource = acquiredResource
          request.signal?.throwIfAborted()
          if (!writable && acquiredResource.size > WEB_BLOB_DOWNLOAD_MAX_BYTES) {
            throw webManagedFileSizeLimitError()
          }
          await withRequestTimeout(
            WEB_DOWNLOAD_TIMEOUT_MS,
            async (signal) => {
              const response = await fetch(acquiredResource.url, {
                signal,
                ...(request.compactResearchFilm && {
                  headers: { 'X-Open-Science-Film-Download': 'flac' }
                })
              })
              if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`)
              if (writable) {
                if (!response.body)
                  throw new Error('Download failed: response body is unavailable.')
                await response.body.pipeTo(writable, { signal })
                return
              }
              const blob = await response.blob()
              signal.throwIfAborted()
              downloadBlob(blob, request.suggestedName)
            },
            request.signal
          )
          return { saved: true }
        } catch (error) {
          if (writable) await writable.abort(error).catch(() => undefined)
          if (request.signal?.aborted) return { saved: false }
          throw error
        } finally {
          if (resource) {
            await invoke('preview-resources:release', [{ resourceId: resource.id }]).catch(
              (error: unknown) => {
                console.error('Failed to release downloaded preview resource', error)
              }
            )
          }
        }
      },
      'window.close': () => {
        window.close()
        return Promise.resolve()
      }
    }
  })

  ;(window as unknown as { api: unknown }).api = api
  return {
    streamId: bootstrap.eventStream.streamId,
    latestSequence: bootstrap.eventStream.latestSequence
  }
}

const eventConsumersReady = new Promise<void>((resolve) => {
  window.addEventListener(WEB_EVENT_CONSUMERS_READY_EVENT, () => resolve(), {
    once: true
  })
})

try {
  await prepareI18nLocale(initialLocale)
  initI18n(initialLocale)
  setConnectionMessage(t('Connecting to remote computer…'))
  eventCursor = await installWebApi()
  await import('../src/main')
  await eventConsumersReady
  publishEventConnectionPhase('connecting')
  connectEvents()
} catch (error) {
  if (!i18next.isInitialized) initI18n('en')
  showConnectionFailure(error)
}
