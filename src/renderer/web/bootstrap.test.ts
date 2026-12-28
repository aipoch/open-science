// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import webHtml from './index.html?raw'

import {
  WEB_EVENT_STREAM_PROTOCOL_VERSION,
  WEB_RPC_CAPABILITY_UPDATE_CLI_V1,
  WEB_RPC_PROTOCOL_VERSION
} from '../../shared/web-rpc-contract'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../shared/web-caller-location'
import {
  WEB_EVENT_CONNECTION_STATE_EVENT,
  WEB_EVENT_CONSUMERS_READY_EVENT,
  WEB_EVENTS_OPEN_EVENT
} from '../../shared/web-event-connection'
import { chooseDownloadStream, type BrowserSaveManagedFileRequest } from './download-destination'

const themeMocks = vi.hoisted(() => ({
  applyTheme: vi.fn(),
  resolveInitialTheme: vi.fn(() => 'light')
}))

vi.mock('@/lib/theme', () => themeMocks)
vi.mock('../src/main', () => ({}))

type SocketEventName = 'open' | 'message' | 'close'
type SocketEvent = { data?: unknown; code?: number }
type SocketListener = (event: SocketEvent) => void

class FakeWebSocket {
  static instances: FakeWebSocket[] = []

  readonly listeners = new Map<SocketEventName, Set<SocketListener>>()
  closed = false

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
  }

  addEventListener(name: SocketEventName, listener: SocketListener): void {
    const listeners = this.listeners.get(name) ?? new Set<SocketListener>()
    listeners.add(listener)
    this.listeners.set(name, listeners)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.emit('close')
  }
  emit(name: SocketEventName, event: SocketEvent = {}): void {
    for (const listener of this.listeners.get(name) ?? []) listener(event)
  }
}

type WebApi = {
  acp: Pick<Window['api']['acp'], 'steerFollowUp'>
  artifacts: Pick<Window['api']['artifacts'], 'openInBrowser'>
  getRuntimeVersions: Window['api']['getRuntimeVersions']
  storage: Window['api']['storage']
  literature: Window['api']['literature']
  localModels: Window['api']['localModels']
  sessions: Window['api']['sessions']
  uploads: Record<'appendTransfer' | 'getTransferStatus', (request: unknown) => Promise<unknown>>
  specialist: Record<
    | 'beginPackageUpload'
    | 'previewPackageUpload'
    | 'abortPackageUpload'
    | 'installPackage'
    | 'cancelPackage',
    (request: unknown) => Promise<unknown>
  >
  settings: { labWaitLogin: () => Promise<unknown> } & Record<
    | 'installClaude'
    | 'codeBuddyAccount'
    | 'installCodeBuddy'
    | 'installCodex'
    | 'installOpencode'
    | 'testImageModel',
    (request: unknown) => Promise<unknown>
  >
  notebook: {
    execute: (request: unknown) => Promise<unknown>
  }
  projects: {
    create: (request: unknown) => Promise<unknown>
    onCreated: (listener: (payload: unknown) => void) => () => void
  }
  saveManagedFile: (request: BrowserSaveManagedFileRequest) => Promise<{ saved: boolean }>
}

const chunkOperations = [
  {
    channel: 'uploads:append-transfer',
    invoke: (api: WebApi) =>
      api.uploads.appendTransfer({
        transferId: 'transfer-1',
        offset: 0,
        chunk: new Uint8Array([1])
      })
  },
  {
    channel: 'uploads:transfer-status',
    invoke: (api: WebApi) => api.uploads.getTransferStatus({ transferId: 'transfer-1' })
  }
]

// Exercise the installed public API: only HTTP completion and event liveness are controlled.
const longRunningOperations = [
  {
    channel: 'local-models:prepare-transcription',
    result: null,
    invoke: (api: WebApi) => api.localModels.prepareTranscription!('0'.repeat(36), 'auto')
  },
  {
    channel: 'acp:steer-follow-up',
    result: { injected: true, transport: 'acp-steering', messageId: 'steering-message' },
    invoke: (api: WebApi) =>
      api.acp.steerFollowUp({
        sessionId: 'session-1',
        text: 'Change the analysis',
        agentTarget: {
          frameworkId: 'open-science-agent',
          providerId: 'test',
          model: 'test',
          reasoningEffort: 'medium'
        }
      })
  },
  {
    channel: 'sessions:import-package',
    result: { projectId: 'project-1', sessionId: 'imported-session' },
    invoke: (api: WebApi) => api.sessions.importPackage({}, '/staged/package.science')
  },
  {
    channel: 'sessions:package-operation',
    result: null,
    invoke: (api: WebApi) =>
      api.sessions.packageOperation({ action: 'retry-import', operationId: 'import-operation' })
  },
  {
    channel: 'settings:test-image-model',
    result: { ok: true },
    invoke: (api: WebApi) =>
      api.settings.testImageModel({
        kind: 'save',
        id: 'draft',
        name: 'Images',
        adapter: 'openai-images',
        models: [{ id: 'image', wireModelId: 'image', presetId: 'openai-images/generic' }]
      })
  },
  {
    channel: 'literature:overview-batch',
    result: {
      id: '00000000-0000-4000-8000-000000000000',
      paused: false,
      rows: [
        {
          request: { itemId: 'paper-1', language: 'en', expectedSourceKey: 'source-1' },
          status: 'succeeded'
        }
      ]
    },
    invoke: (api: WebApi) =>
      api.literature.overviewBatch({
        action: 'advance',
        jobId: '00000000-0000-4000-8000-000000000000'
      })
  },
  {
    channel: 'literature:collect',
    result: { entries: [], savedItemIds: [], failures: [], pdfCount: 0 },
    invoke: (api: WebApi) => api.literature.collect({ kind: 'zotero-preview' })
  },
  {
    channel: 'literature:team',
    result: {
      ok: true,
      data: { journalsSynced: 0, journalsRemoved: 0, stylesSynced: 0, stylesRemoved: 0 }
    },
    invoke: (api: WebApi) => api.literature.team({ action: 'syncTeamResources' })
  },
  {
    channel: 'storage:migrate',
    result: { ok: true, cleanupPending: false },
    invoke: (api: WebApi) => api.storage.migrate('migration-target')
  },
  {
    channel: 'notebook:execute',
    result: { runId: 'run-1', status: 'completed' },
    invoke: (api: WebApi) =>
      api.notebook.execute({
        sessionId: 'session-1',
        workspaceCwd: '/workspace',
        code: 'long_running_analysis()'
      })
  },
  {
    channel: 'specialist:package-upload-begin',
    result: { transferId: 'transfer-1', name: 'expert.zip', receivedBytes: 0, totalBytes: 1024 },
    invoke: (api: WebApi) =>
      api.specialist.beginPackageUpload({
        transferId: 'transfer-1',
        name: 'expert.zip',
        size: 1024
      })
  },
  {
    channel: 'specialist:package-upload-preview',
    result: { candidateToken: 'candidate-1', diagnostics: [], installable: false },
    invoke: (api: WebApi) => api.specialist.previewPackageUpload({ transferId: 'transfer-1' })
  },
  {
    channel: 'specialist:package-upload-abort',
    result: null,
    invoke: (api: WebApi) => api.specialist.abortPackageUpload({ transferId: 'transfer-1' })
  },
  {
    channel: 'specialist:package-install',
    result: { status: 'failed', code: 'candidate-expired' },
    invoke: (api: WebApi) => api.specialist.installPackage({ candidateToken: 'candidate-1' })
  },
  {
    channel: 'specialist:package-cancel',
    result: null,
    invoke: (api: WebApi) => api.specialist.cancelPackage({ candidateToken: 'candidate-1' })
  }
]

const bootstrapPayload = {
  eventStream: {
    protocolVersion: WEB_EVENT_STREAM_PROTOCOL_VERSION,
    streamId: 'stream-1',
    latestSequence: 0
  },
  platform: 'test',
  webCallerLocation: 'local',
  versions: { electron: '1', chrome: '1', node: '1' },
  rpcProtocolVersion: WEB_RPC_PROTOCOL_VERSION,
  rpcChannels: []
}

const eventFrame = (sequence: number, channel: string, payload: unknown): string =>
  JSON.stringify({
    kind: 'event',
    protocolVersion: WEB_EVENT_STREAM_PROTOCOL_VERSION,
    streamId: 'stream-1',
    sequence,
    channel,
    payload
  })

const readyFrame = (latestSequence: number): string =>
  JSON.stringify({
    kind: 'ready',
    protocolVersion: WEB_EVENT_STREAM_PROTOCOL_VERSION,
    streamId: 'stream-1',
    latestSequence
  })

const heartbeatFrame = (latestSequence: number): string =>
  JSON.stringify({
    kind: 'heartbeat',
    protocolVersion: WEB_EVENT_STREAM_PROTOCOL_VERSION,
    streamId: 'stream-1',
    latestSequence
  })

const loadBootstrap = async (): Promise<WebApi> => {
  const bootstrapImport = import('./bootstrap')
  // Cold module transforms on shared CI runners can exceed waitFor's one-second default.
  await vi.waitFor(() => expect((window as unknown as { api?: WebApi }).api).toBeDefined(), {
    timeout: 10_000
  })
  window.dispatchEvent(new Event(WEB_EVENT_CONSUMERS_READY_EVENT))
  await bootstrapImport
  return (window as unknown as { api: WebApi }).api
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetModules()
  FakeWebSocket.instances = []
  document.documentElement.removeAttribute('data-open-science-notebook-network-unavailable')
  document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
  document.body.innerHTML = new DOMParser().parseFromString(webHtml, 'text/html').body.innerHTML
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  sessionStorage.clear()
  sessionStorage.setItem('open-science-web-client', 'web-client-1')
  delete (window as unknown as { api?: unknown }).api
  document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== '/api/bootstrap') throw new Error(`Unexpected fetch: ${String(input)}`)
      return new Response(JSON.stringify(bootstrapPayload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })
  )
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  sessionStorage.clear()
  localStorage.clear()
  document.body.innerHTML = ''
  delete (window as unknown as { api?: unknown }).api
})

describe('Web HTML browser opening', () => {
  it.each([
    ['local', undefined],
    ['local', 2],
    ['remote', undefined],
    ['remote', 2]
  ] as const)(
    'opens %s HTML version %s on the current authenticated origin',
    async (location, versionNumber) => {
      const replace = vi.fn()
      const tab = { opener: window, location: { replace }, close: vi.fn() }
      const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
      const request = vi.mocked(fetch).mockImplementation(async (input, options) => {
        if (String(input) === '/api/bootstrap') {
          return Response.json({ ...bootstrapPayload, webCallerLocation: location })
        }
        expect(open).toHaveBeenCalledOnce()
        expect(tab.opener).toBeNull()
        expect(options).toMatchObject({ method: 'HEAD', credentials: 'same-origin' })
        return new Response(null, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' }
        })
      })
      const api = await loadBootstrap()
      await api.artifacts.openInBrowser({
        projectId: 'project-1',
        artifactId: 'artifact-html-1',
        versionNumber
      })
      const expectedUrl = `${window.location.origin}/api/v1/artifacts/artifact-html-1/content?disposition=inline${versionNumber === undefined ? '' : '&version=2'}`
      expect(open).toHaveBeenCalledWith('about:blank', '_blank')
      expect(String(request.mock.calls.at(-1)?.[0])).toBe(expectedUrl)
      expect(replace).toHaveBeenCalledExactlyOnceWith(expectedUrl)
      expect(tab.close).not.toHaveBeenCalled()
    }
  )

  it('rejects a blocked tab so the preview can offer retry', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    const api = await loadBootstrap()
    await expect(
      api.artifacts.openInBrowser({ projectId: 'project-1', artifactId: 'artifact-html-1' })
    ).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('closes a failed preview tab and allows retry', async () => {
    const replace = vi.fn()
    const close = vi.fn()
    vi.spyOn(window, 'open').mockImplementation(
      () => ({ opener: window, location: { replace }, close }) as unknown as Window
    )
    const api = await loadBootstrap()
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 404 }))
    await expect(
      api.artifacts.openInBrowser({ projectId: 'project-1', artifactId: 'missing-file' })
    ).rejects.toThrow('HTTP 404')
    expect(close).toHaveBeenCalledOnce()
    expect(replace).not.toHaveBeenCalled()
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 200 }))
    await api.artifacts.openInBrowser({ projectId: 'project-1', artifactId: 'artifact-html-1' })
    expect(replace).toHaveBeenCalledOnce()
  })
})

it('surfaces write denial after a download destination was selected', async () => {
  const denied = Object.assign(new Error('File is read-only'), { name: 'NotAllowedError' })
  vi.stubGlobal(
    'showSaveFilePicker',
    vi.fn().mockResolvedValue({
      createWritable: vi.fn().mockRejectedValue(denied)
    })
  )
  await expect(chooseDownloadStream('report.zip')).rejects.toBe(denied)
})

describe('Web bootstrap event connection', () => {
  it('starts on an insecure LAN origin without crypto.randomUUID', async () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      bytes.set(Array.from({ length: bytes.length }, (_, index) => index))
      return bytes
    })
    vi.stubGlobal('crypto', { getRandomValues })

    await loadBootstrap()

    expect(getRandomValues).toHaveBeenCalledOnce()
    expect(new URL(FakeWebSocket.instances[0].url).searchParams.get('client')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/
    )
  })

  it('uses the desktop particle loader before React startup and releases it when replaced', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      arc: vi.fn(),
      beginPath: vi.fn(),
      clearRect: vi.fn(),
      fill: vi.fn(),
      restore: vi.fn(),
      save: vi.fn()
    } as unknown as CanvasRenderingContext2D)
    const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame')
    await loadBootstrap()
    expect(document.querySelector('#open-science-connection-logo canvas')).not.toBeNull()
    expect(document.querySelector('.open-science-connection-name')).toBeNull()
    expect(document.querySelector('.open-science-connection-spinner')).toBeNull()
    document.getElementById('root')!.replaceChildren(document.createElement('main'))
    await vi.waitFor(() => expect(cancelFrame).toHaveBeenCalled())
    expect(document.querySelector('canvas')).toBeNull()
  })

  it('records the caller location returned by bootstrap', async () => {
    await loadBootstrap()

    expect(document.documentElement.getAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)).toBe('local')
  })

  it('starts the existing Web API with ordinary Node runtime versions', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ...bootstrapPayload, versions: { node: '24.21.0' } }))
    )
    const api = await loadBootstrap()
    expect(api.getRuntimeVersions()).toEqual({ node: '24.21.0' })
  })

  it('recognizes an older local protocol-v1 Main from its local-only capability', async () => {
    const olderBootstrap = { ...bootstrapPayload, webCallerLocation: undefined }
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ...olderBootstrap,
              rpcCapabilities: [WEB_RPC_CAPABILITY_UPDATE_CLI_V1]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
      )
    )

    await loadBootstrap()

    expect(document.documentElement.getAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)).toBe('local')
  })

  it('marks Notebook network settings unavailable when the RPC is remote-restricted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ...bootstrapPayload,
              restrictedRpcChannels: ['settings:get-notebook-network-status']
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
      )
    )

    await loadBootstrap()

    expect(
      document.documentElement.hasAttribute('data-open-science-notebook-network-unavailable')
    ).toBe(true)
  })

  // Bootstrap owns this pre-React connection surface, so its copy must use the initialized i18n.
  it('localizes the initial connection message with the initialized locale', async () => {
    localStorage.setItem('open-science-language', 'zh-Hans')

    const bootstrapImport = import('./bootstrap')
    await vi.waitFor(() => expect((window as unknown as { api?: WebApi }).api).toBeDefined())

    expect(document.getElementById('open-science-connection-message')?.textContent).toBe(
      '正在连接远程计算机…'
    )
    window.dispatchEvent(new Event(WEB_EVENT_CONSUMERS_READY_EVENT))
    await bootstrapImport
  })

  it('localizes bootstrap reconnect progress with the initialized locale', async () => {
    localStorage.setItem('open-science-language', 'zh-Hans')
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(
        new Response(JSON.stringify(bootstrapPayload), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      )
    vi.stubGlobal('fetch', fetchMock)

    const bootstrapImport = import('./bootstrap')
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    await vi.waitFor(() =>
      expect(document.getElementById('open-science-connection-message')?.textContent).toBe(
        '正在重新连接远程计算机…（2/8）'
      )
    )
    await vi.advanceTimersByTimeAsync(500)
    await vi.waitFor(() => expect((window as unknown as { api?: WebApi }).api).toBeDefined())
    window.dispatchEvent(new Event(WEB_EVENT_CONSUMERS_READY_EVENT))
    await bootstrapImport
  })

  it('names the rejected bootstrap fields when the host speaks a newer contract', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          ...bootstrapPayload,
          rpcChannels: ['future:a', 'future:b', 'future:c', 'future:d', 'future:e']
        })
      )
    )

    await import('./bootstrap')
    await vi.waitFor(() =>
      expect(document.getElementById('open-science-connection-message')?.textContent).toContain(
        'rpcChannels: Unknown Web RPC channel: future:a; rpcChannels: Unknown Web RPC channel: future:b; rpcChannels: Unknown Web RPC channel: future:c (+2 more)'
      )
    )
  })

  it('localizes bootstrap failure and retry controls with the initialized locale', async () => {
    localStorage.setItem('open-science-language', 'zh-Hans')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 401 }))
    )

    await import('./bootstrap')

    expect(document.getElementById('open-science-connection-state')?.getAttribute('role')).toBe(
      'alert'
    )
    expect(document.getElementById('open-science-connection-message')?.textContent).toBe(
      '访问授权已失效。请从主机上的 Open-Science 重新打开 Web 链接，或返回远程访问入口页面重新配对。'
    )
    expect(document.querySelector('button')?.textContent).toBe('重试')
  })

  it.each([
    { code: 'invalid-command-arguments', message: 'Invalid project request.' },
    {
      code: 'csl-undefined-macro',
      message: 'Undefined macro',
      parameters: { macro: 'author-原名' }
    }
  ])('reconstructs Application Command errors returned by Web RPC: $code', async (error) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/bootstrap') {
          return new Response(
            JSON.stringify({ ...bootstrapPayload, rpcChannels: ['projects:create'] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        if (String(input) === '/rpc/projects%3Acreate') {
          return new Response(
            JSON.stringify({
              protocolVersion: WEB_RPC_PROTOCOL_VERSION,
              ok: false,
              error
            }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          )
        }
        throw new Error(`Unexpected fetch: ${String(input)}`)
      })
    )

    const api = await loadBootstrap()
    await expect(api.projects.create({ name: 42 })).rejects.toMatchObject({
      name: 'ApplicationCommandError',
      ...error
    })
  })

  it.each([
    {
      channel: 'projects:create',
      invoke: (api: WebApi) => api.projects.create({ name: 'Never finishes' })
    },
    {
      channel: 'acp:steer-follow-up',
      invoke: (api: WebApi) =>
        api.acp.steerFollowUp({
          sessionId: 'session-1',
          text: 'Change the analysis',
          agentTarget: {
            frameworkId: 'claude-code',
            providerId: 'test',
            model: 'test',
            reasoningEffort: 'medium'
          }
        })
    },
    ...chunkOperations
  ])('times out $channel after 30 seconds while connected', async ({ channel, invoke }) => {
    let rpcSignal: AbortSignal | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/bootstrap') {
          return Promise.resolve(
            new Response(JSON.stringify({ ...bootstrapPayload, rpcChannels: [channel] }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
          )
        }
        if (String(input) === `/rpc/${encodeURIComponent(channel)}`) {
          rpcSignal = init?.signal ?? undefined
          return new Promise<Response>((_resolve, reject) => {
            rpcSignal?.addEventListener(
              'abort',
              () => reject(rpcSignal?.reason ?? new DOMException('Request aborted', 'AbortError')),
              { once: true }
            )
          })
        }
        throw new Error(`Unexpected fetch: ${String(input)}`)
      })
    )

    const api = await loadBootstrap()
    const socket = FakeWebSocket.instances[0]
    socket.emit('open')
    socket.emit('message', { data: readyFrame(0) })
    const request = invoke(api)
    const outcome = Promise.race([
      request.then(
        () => 'resolved' as const,
        () => 'rejected' as const
      ),
      new Promise<'still-pending'>((resolve) =>
        window.setTimeout(() => resolve('still-pending'), 30_001)
      )
    ])

    await vi.advanceTimersByTimeAsync(20_000)
    socket.emit('message', { data: heartbeatFrame(0) })
    await vi.advanceTimersByTimeAsync(10_001)

    await expect(outcome).resolves.toBe('rejected')
    expect(rpcSignal?.aborted).toBe(true)
    await expect(request).rejects.toMatchObject({
      name: 'TimeoutError',
      message: expect.stringContaining('could not be confirmed')
    })
  })

  it.each(longRunningOperations)(
    'lets $channel finish after 30 seconds while connected',
    async ({ channel, invoke, result }) => {
      let rpcSignal: AbortSignal | undefined
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input) === '/api/bootstrap') {
            return Promise.resolve(
              new Response(JSON.stringify({ ...bootstrapPayload, rpcChannels: [channel] }), {
                status: 200,
                headers: { 'content-type': 'application/json' }
              })
            )
          }
          if (String(input) === `/rpc/${encodeURIComponent(channel)}`) {
            rpcSignal = init?.signal ?? undefined
            return new Promise<Response>((resolve, reject) => {
              const timeout = window.setTimeout(
                () =>
                  resolve(
                    new Response(
                      JSON.stringify({
                        protocolVersion: WEB_RPC_PROTOCOL_VERSION,
                        ok: true,
                        result
                      }),
                      { status: 200, headers: { 'content-type': 'application/json' } }
                    )
                  ),
                60_000
              )
              rpcSignal?.addEventListener(
                'abort',
                () => {
                  window.clearTimeout(timeout)
                  reject(rpcSignal?.reason ?? new DOMException('Request aborted', 'AbortError'))
                },
                { once: true }
              )
            })
          }
          throw new Error(`Unexpected fetch: ${String(input)}`)
        })
      )

      const api = await loadBootstrap()
      const socket = FakeWebSocket.instances[0]
      socket.emit('open')
      socket.emit('message', { data: readyFrame(0) })
      const request = invoke(api)
      let outcome: unknown = 'still-pending'
      void request.then(
        () => {
          outcome = 'resolved'
        },
        (error: unknown) => {
          outcome = error
        }
      )

      await vi.advanceTimersByTimeAsync(20_000)
      socket.emit('message', { data: heartbeatFrame(0) })
      await vi.advanceTimersByTimeAsync(10_001)

      expect(outcome).toBe('still-pending')
      expect(rpcSignal?.aborted ?? false).toBe(false)

      await vi.advanceTimersByTimeAsync(9_999)
      socket.emit('message', { data: heartbeatFrame(0) })
      await vi.advanceTimersByTimeAsync(20_000)

      await expect(request).resolves.toEqual(result)
    }
  )

  it.each([...longRunningOperations, ...chunkOperations])(
    'aborts $channel when its event connection disconnects',
    async ({ channel, invoke }) => {
      let rpcSignal: AbortSignal | undefined
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input) === '/api/bootstrap') {
            return Promise.resolve(
              new Response(JSON.stringify({ ...bootstrapPayload, rpcChannels: [channel] }), {
                status: 200,
                headers: { 'content-type': 'application/json' }
              })
            )
          }
          if (String(input) === `/rpc/${encodeURIComponent(channel)}`) {
            rpcSignal = init?.signal ?? undefined
            return new Promise<Response>((_resolve, reject) => {
              rpcSignal?.addEventListener(
                'abort',
                () =>
                  reject(rpcSignal?.reason ?? new DOMException('Request aborted', 'AbortError')),
                { once: true }
              )
            })
          }
          throw new Error(`Unexpected fetch: ${String(input)}`)
        })
      )

      const api = await loadBootstrap()
      const socket = FakeWebSocket.instances[0]
      socket.emit('open')
      socket.emit('message', { data: readyFrame(0) })
      const request = invoke(api)
      let outcome: unknown = 'still-pending'
      void request.then(
        () => {
          outcome = 'resolved'
        },
        (error: unknown) => {
          outcome = error
        }
      )

      socket.emit('close')
      expect(rpcSignal?.aborted).toBe(true)
      await vi.waitFor(() => expect(outcome).toBeInstanceOf(DOMException))
    }
  )

  it('rejects built-in steering with an unconfirmed outcome when the Web response body is lost', async () => {
    const channel = 'acp:steer-follow-up'
    const bodyLost = new Response('', { status: 200 })
    vi.spyOn(bodyLost, 'text').mockRejectedValue(new Error('response body lost'))
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/bootstrap')
        return new Response(JSON.stringify({ ...bootstrapPayload, rpcChannels: [channel] }))
      if (String(input) === `/rpc/${encodeURIComponent(channel)}`) return bodyLost
      throw new Error(`Unexpected fetch: ${String(input)}`)
    })
    vi.stubGlobal('fetch', fetch)
    const api = await loadBootstrap()
    const socket = FakeWebSocket.instances[0]
    socket.emit('open')
    socket.emit('message', { data: readyFrame(0) })
    await expect(
      api.acp.steerFollowUp({ sessionId: 'session-1', text: 'Change the analysis' })
    ).rejects.toMatchObject({ message: expect.stringContaining('could not be confirmed') })
    expect(fetch.mock.calls.filter(([url]) => String(url).startsWith('/rpc/'))).toHaveLength(1)
  })

  it('does not abort an ordinary mutation when its event connection disconnects', async () => {
    let rpcSignal: AbortSignal | undefined
    let resolveRpc!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/bootstrap') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                ...bootstrapPayload,
                rpcChannels: ['projects:create'],
                rpcCapabilities: ['bounded-payload-v1']
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          )
        }
        if (String(input) === '/rpc/projects%3Acreate') {
          rpcSignal = init?.signal ?? undefined
          return new Promise<Response>((resolve, reject) => {
            resolveRpc = resolve
            rpcSignal?.addEventListener(
              'abort',
              () => reject(rpcSignal?.reason ?? new DOMException('Request aborted', 'AbortError')),
              { once: true }
            )
          })
        }
        throw new Error(`Unexpected fetch: ${String(input)}`)
      })
    )

    const api = await loadBootstrap()
    const socket = FakeWebSocket.instances[0]
    socket.emit('open')
    socket.emit('message', { data: readyFrame(0) })
    const request = api.projects.create({ name: 'Committed once' })

    socket.emit('close')

    expect(rpcSignal?.aborted).toBe(false)
    resolveRpc(
      new Response(
        JSON.stringify({
          protocolVersion: WEB_RPC_PROTOCOL_VERSION,
          ok: true,
          result: { id: 'project-1', name: 'Committed once' }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )
    await expect(request).resolves.toMatchObject({ id: 'project-1' })
  })

  it.each([false, true])(
    'streams to the selected file and releases it (cancel during write: %s)',
    async (cancel) => {
      const controller = new AbortController()
      const abort = vi.fn()
      const close = vi.fn()
      const savedBytes: number[] = []
      const createWritable = vi.fn().mockResolvedValue(
        new WritableStream<Uint8Array>({
          abort,
          close,
          write: (chunk) => {
            savedBytes.push(...chunk)
            if (cancel) controller.abort()
          }
        })
      )
      const showSaveFilePicker = vi.fn().mockResolvedValue({ createWritable })
      vi.stubGlobal('showSaveFilePicker', showSaveFilePicker)
      const resourceResponse = new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new Uint8Array([1, 2, 3]))
            if (!cancel) stream.close()
          }
        })
      )
      const blob = vi.spyOn(resourceResponse, 'blob')
      let released = false
      let acquireRequest: unknown
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if (url === '/api/bootstrap') {
            return new Response(JSON.stringify(bootstrapPayload), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
          }
          if (url === '/rpc/preview-resources%3Aacquire') {
            acquireRequest = JSON.parse(String(init?.body))
            return new Response(
              JSON.stringify({
                protocolVersion: WEB_RPC_PROTOCOL_VERSION,
                ok: true,
                result: { id: 'resource-1', url: '/preview/resource-1', size: 3 }
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          }
          if (url === '/preview/resource-1') return resourceResponse
          if (url === '/rpc/preview-resources%3Arelease') {
            released = true
            return new Response(
              JSON.stringify({
                protocolVersion: WEB_RPC_PROTOCOL_VERSION,
                ok: true,
                result: null
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          }
          throw new Error(`Unexpected fetch: ${url}`)
        })
      )
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
      vi.stubGlobal(
        'URL',
        class extends URL {
          static createObjectURL = vi.fn(() => 'blob:test')
          static revokeObjectURL = vi.fn()
        }
      )

      const api = await loadBootstrap()
      await expect(
        api.saveManagedFile({
          source: 'artifact',
          projectId: 'project-1',
          fileId: 'artifact-1',
          versionId: 'version-3',
          path: 'artifact-version:project-1/session-1/artifact-1/version-3',
          suggestedName: 'report.bin',
          signal: controller.signal
        } as BrowserSaveManagedFileRequest)
      ).resolves.toEqual({ saved: !cancel })
      expect(abort).toHaveBeenCalledTimes(cancel ? 1 : 0)
      expect(close).toHaveBeenCalledTimes(cancel ? 0 : 1)

      expect(showSaveFilePicker).toHaveBeenCalledWith({ suggestedName: 'report.bin' })
      expect(createWritable).toHaveBeenCalledOnce()
      expect(blob).not.toHaveBeenCalled()
      expect(savedBytes).toEqual([1, 2, 3])
      expect(acquireRequest).toEqual({
        protocolVersion: WEB_RPC_PROTOCOL_VERSION,
        args: [
          {
            source: 'artifact',
            projectId: 'project-1',
            fileId: 'artifact-1',
            versionId: 'version-3',
            purpose: 'download'
          }
        ]
      })
      expect(released).toBe(true)
    }
  )

  it('rejects an oversized managed file before Blob fallback fetch and releases it', async () => {
    const previewFetch = vi.fn()
    let released = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/api/bootstrap') {
          return new Response(JSON.stringify(bootstrapPayload), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        }
        if (url === '/rpc/preview-resources%3Aacquire') {
          return new Response(
            JSON.stringify({
              protocolVersion: WEB_RPC_PROTOCOL_VERSION,
              ok: true,
              result: {
                id: 'resource-1',
                url: '/preview/resource-1',
                size: 512 * 1024 * 1024 + 1
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        if (url === '/preview/resource-1') {
          previewFetch()
          return new Response(new Blob(['large file']))
        }
        if (url === '/rpc/preview-resources%3Arelease') {
          released = true
          return new Response(
            JSON.stringify({
              protocolVersion: WEB_RPC_PROTOCOL_VERSION,
              ok: true,
              result: null
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        throw new Error(`Unexpected fetch: ${url}`)
      })
    )
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = vi.fn(() => 'blob:test')
        static revokeObjectURL = vi.fn()
      }
    )

    const api = await loadBootstrap()
    await expect(
      api.saveManagedFile({
        source: 'upload',
        projectId: 'project-1',
        fileId: 'upload-1',
        suggestedName: 'data.bin'
      })
    ).rejects.toMatchObject({ name: 'WebManagedFileSizeLimitError' })

    expect(previewFetch).not.toHaveBeenCalled()
    expect(released).toBe(true)
  })

  it.each(['user', 'timeout'])(
    'releases a stalled managed download on %s cancellation',
    async (cause) => {
      const controller = new AbortController()
      let downloadSignal: AbortSignal | undefined
      let released = false
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if (url === '/api/bootstrap') {
            return Promise.resolve(
              new Response(JSON.stringify(bootstrapPayload), {
                status: 200,
                headers: { 'content-type': 'application/json' }
              })
            )
          }
          if (url === '/rpc/preview-resources%3Aacquire') {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  protocolVersion: WEB_RPC_PROTOCOL_VERSION,
                  ok: true,
                  result: { id: 'resource-1', url: '/preview/resource-1' }
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              )
            )
          }
          if (url === '/preview/resource-1') {
            downloadSignal = init?.signal ?? undefined
            return Promise.resolve({
              ok: true,
              blob: () =>
                new Promise<Blob>((_resolve, reject) => {
                  downloadSignal?.addEventListener(
                    'abort',
                    () =>
                      reject(
                        downloadSignal?.reason ?? new DOMException('Download aborted', 'AbortError')
                      ),
                    { once: true }
                  )
                })
            } as Response)
          }
          if (url === '/rpc/preview-resources%3Arelease') {
            released = true
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  protocolVersion: WEB_RPC_PROTOCOL_VERSION,
                  ok: true,
                  result: null
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              )
            )
          }
          throw new Error(`Unexpected fetch: ${url}`)
        })
      )

      const api = await loadBootstrap()
      const request = api.saveManagedFile({
        signal: controller.signal,
        source: 'artifact',
        projectId: 'project-1',
        fileId: 'artifact-1',
        suggestedName: 'report.pdf'
      })
      const outcome = Promise.race([
        request.then(
          () => 'resolved' as const,
          () => 'rejected' as const
        ),
        new Promise<'still-pending'>((resolve) =>
          window.setTimeout(() => resolve('still-pending'), 300_001)
        )
      ])

      if (cause === 'user') {
        await vi.waitFor(() => expect(downloadSignal).toBeDefined())
        controller.abort()
        await expect(request).resolves.toEqual({ saved: false })
      } else {
        await vi.advanceTimersByTimeAsync(300_001)
        await expect(outcome).resolves.toBe('rejected')
      }
      expect(downloadSignal?.aborted).toBe(true)
      expect(released).toBe(true)
    }
  )

  it('waits for renderer consumers before opening the event stream', async () => {
    const bootstrapImport = import('./bootstrap')
    await vi.waitFor(() => expect((window as unknown as { api?: WebApi }).api).toBeDefined())

    expect(FakeWebSocket.instances).toHaveLength(0)
    window.dispatchEvent(new Event(WEB_EVENT_CONSUMERS_READY_EVENT))
    await bootstrapImport
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('gives the page its own event socket identity when session storage was copied', async () => {
    await loadBootstrap()

    const url = new URL(FakeWebSocket.instances[0].url)
    expect(url.searchParams.get('client')).not.toBe(
      sessionStorage.getItem('open-science-web-client')
    )
    expect(url.pathname).toBe('/events')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client: expect.stringMatching(/^[a-f0-9-]{36}$/),
      eventProtocol: String(WEB_EVENT_STREAM_PROTOCOL_VERSION),
      stream: 'stream-1',
      after: '0',
      liveness: '1'
    })
  })

  it('advertises credential prompts on the interactive socket when local Web can answer them', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({
        ...bootstrapPayload,
        rpcChannels: ['connectors:credential-respond']
      })
    )
    await loadBootstrap()
    const params = new URL(FakeWebSocket.instances[0].url).searchParams
    expect(params.get('liveness')).toBe('1')
    expect(params.get('credentials')).toBe('1')
  })

  it('reconnects with exponential backoff after consecutive closes', async () => {
    await loadBootstrap()

    FakeWebSocket.instances[0].emit('close')
    await vi.advanceTimersByTimeAsync(999)
    expect(FakeWebSocket.instances).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.instances).toHaveLength(2)

    expect(new URL(FakeWebSocket.instances[1].url).searchParams.get('client')).toBe(
      new URL(FakeWebSocket.instances[0].url).searchParams.get('client')
    )
    FakeWebSocket.instances[1].emit('close')
    await vi.advanceTimersByTimeAsync(1_999)
    expect(FakeWebSocket.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.instances).toHaveLength(3)
  })

  it('requires pairing immediately after authorization is revoked and ignores later frames', async () => {
    const phases: string[] = []
    const stateListener = (event: Event): void => {
      phases.push((event as CustomEvent<{ phase: string }>).detail.phase)
    }
    window.addEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
    try {
      const api = await loadBootstrap()
      const listener = vi.fn()
      api.projects.onCreated(listener)
      const socket = FakeWebSocket.instances[0]
      socket.emit('close', { code: 1008 })
      socket.emit('message', { data: eventFrame(1, 'project:created', { id: 'late' }) })
      socket.emit('message', { data: readyFrame(1) })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(phases.at(-1)).toBe('authorization-required')
      expect(FakeWebSocket.instances).toHaveLength(1)
      expect(listener).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
    }
  })

  it('ignores old socket callbacks after a replacement connects', async () => {
    const api = await loadBootstrap()
    const listener = vi.fn()
    api.projects.onCreated(listener)
    const old = FakeWebSocket.instances[0]
    old.emit('close')
    await vi.advanceTimersByTimeAsync(1_000)
    const current = FakeWebSocket.instances[1]
    old.emit('open')
    old.emit('message', { data: eventFrame(1, 'project:created', { id: 'old' }) })
    old.emit('close', { code: 1008 })
    current.emit('message', { data: eventFrame(1, 'project:created', { id: 'current' }) })
    current.emit('message', { data: readyFrame(1) })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(listener.mock.calls).toEqual([[{ id: 'current' }]])
    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(current.closed).toBe(false)
  })

  it('does not apply any more frames after a stream gap requires reload', async () => {
    const api = await loadBootstrap()
    const listener = vi.fn()
    api.projects.onCreated(listener)
    const socket = FakeWebSocket.instances[0]
    socket.emit('message', { data: eventFrame(2, 'project:created', {}) })
    socket.emit('message', { data: eventFrame(1, 'project:created', { id: 'late' }) })
    socket.emit('message', { data: readyFrame(1) })
    expect(socket.closed).toBe(true)
    expect(listener).not.toHaveBeenCalled()
  })

  it.each([
    ['malformed JSON', '{'],
    ['invalid schema', '{}'],
    ['sequence gap', eventFrame(2, 'project:created', {})],
    ['duplicate sequence', eventFrame(0, 'project:created', {})],
    ['changed stream', readyFrame(0).replace('stream-1', 'stream-2')],
    ['heartbeat mismatch', heartbeatFrame(1)],
    ['ready mismatch', readyFrame(1)]
  ])('keeps the recovery gate closed after %s', async (_label, frame) => {
    const phases: string[] = []
    const stateListener = (event: Event): void => {
      phases.push((event as CustomEvent<{ phase: string }>).detail.phase)
    }
    window.addEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
    try {
      await loadBootstrap()
      const socket = FakeWebSocket.instances[0]
      socket.emit('message', { data: frame })
      socket.emit('message', { data: readyFrame(0) })
      expect(phases.at(-1)).toBe('reload-required')
      expect(phases).not.toContain('live')
      expect(socket.closed).toBe(true)
    } finally {
      window.removeEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
    }
  })

  it('does not resume after an event consumer throws', async () => {
    const api = await loadBootstrap()
    const listener = vi.fn(() => {
      throw new Error('consumer failed')
    })
    api.projects.onCreated(listener)
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const socket = FakeWebSocket.instances[0]
      socket.emit('message', { data: eventFrame(1, 'project:created', {}) })
      socket.emit('message', { data: eventFrame(1, 'project:created', {}) })
      expect(socket.closed).toBe(true)
      expect(listener).toHaveBeenCalledOnce()
    } finally {
      errorLog.mockRestore()
    }
  })

  it('stops a live connection when an RPC reports expired authorization', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input) === '/api/bootstrap'
          ? new Response(JSON.stringify({ ...bootstrapPayload, rpcChannels: ['projects:create'] }))
          : new Response('Expired', { status: 401 })
      )
    )
    const phases: string[] = []
    const stateListener = (event: Event): void => {
      phases.push((event as CustomEvent<{ phase: string }>).detail.phase)
    }
    window.addEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
    try {
      const api = await loadBootstrap()
      FakeWebSocket.instances[0].emit('message', { data: readyFrame(0) })
      await expect(api.projects.create({ name: 'Test' })).rejects.toThrow(
        'Access authorization has expired'
      )
      await vi.advanceTimersByTimeAsync(60_000)
      expect(phases.at(-1)).toBe('authorization-required')
      expect(FakeWebSocket.instances).toHaveLength(1)
      expect(FakeWebSocket.instances[0].closed).toBe(true)
    } finally {
      window.removeEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
    }
  })

  it('closes a ready event socket that stops receiving liveness frames', async () => {
    await loadBootstrap()

    const socket = FakeWebSocket.instances[0]
    socket.emit('open')
    socket.emit('message', { data: readyFrame(0) })

    await vi.advanceTimersByTimeAsync(30_001)

    expect(socket.closed).toBe(true)
  })

  it('keeps a ready event socket alive while heartbeat frames continue', async () => {
    await loadBootstrap()

    const socket = FakeWebSocket.instances[0]
    socket.emit('open')
    socket.emit('message', { data: readyFrame(0) })
    await vi.advanceTimersByTimeAsync(20_000)
    socket.emit('message', { data: heartbeatFrame(0) })
    await vi.advanceTimersByTimeAsync(20_000)

    expect(socket.closed).toBe(false)
    await vi.advanceTimersByTimeAsync(10_001)
    expect(socket.closed).toBe(true)
  })

  it('resets reconnect backoff after a socket becomes ready', async () => {
    await loadBootstrap()

    FakeWebSocket.instances[0].emit('close')
    await vi.advanceTimersByTimeAsync(1_000)
    FakeWebSocket.instances[1].emit('open')
    FakeWebSocket.instances[1].emit('message', { data: readyFrame(0) })
    FakeWebSocket.instances[1].emit('close')

    await vi.advanceTimersByTimeAsync(999)
    expect(FakeWebSocket.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.instances).toHaveLength(3)
  })

  it('stops reconnecting and requests a reload after eight consecutive closes', async () => {
    const phases: string[] = []
    const stateListener = (event: Event): void => {
      phases.push((event as CustomEvent<{ phase: string }>).detail.phase)
    }
    window.addEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
    await loadBootstrap()

    const reconnectDelays = [1_000, 2_000, 4_000, 8_000, 10_000, 10_000, 10_000]
    for (const delay of reconnectDelays) {
      FakeWebSocket.instances.at(-1)?.emit('close')
      await vi.advanceTimersByTimeAsync(delay)
    }
    expect(FakeWebSocket.instances).toHaveLength(8)

    FakeWebSocket.instances.at(-1)?.emit('close')
    await vi.advanceTimersByTimeAsync(20_000)

    expect(phases.at(-1)).toBe('reload-required')
    expect(FakeWebSocket.instances).toHaveLength(8)
    window.removeEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
  })

  it('aborts an in-flight snapshot page on disconnect and still sends its release', async () => {
    let readSignal: AbortSignal | undefined
    const released = vi.fn()
    const snapshotId = '38cbf4bf-879b-4295-af03-fb0ee7e00a30'
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/bootstrap')
          return Promise.resolve(
            Response.json({
              ...bootstrapPayload,
              rpcChannels: ['sessions:load-one'],
              rpcCapabilities: ['bounded-payload-v1']
            })
          )
        const body = JSON.parse(String(init?.body))
        if (body.transfer?.kind === 'read') {
          readSignal = init?.signal ?? undefined
          return new Promise<Response>((_resolve, reject) => {
            readSignal?.addEventListener('abort', () => reject(readSignal?.reason), { once: true })
          })
        }
        if (body.transfer?.kind === 'release') released(body.transfer)
        return Promise.resolve(
          Response.json({
            protocolVersion: WEB_RPC_PROTOCOL_VERSION,
            ok: true,
            result: body.transfer ? null : { $payload: { snapshotId, byteLength: 2 } }
          })
        )
      })
    )
    const api = await loadBootstrap()
    const request = api.sessions.loadOne({ projectId: 'p', sessionId: 's' })
    const outcome = expect(request).rejects.toThrow('could not be confirmed')
    await vi.waitFor(() => expect(readSignal).toBeDefined())
    FakeWebSocket.instances[0].emit('close')
    expect(readSignal?.aborted).toBe(true)
    await outcome
    expect(released).toHaveBeenCalledExactlyOnceWith({ kind: 'release', snapshotId })
  })

  it('replays an interrupted large Session update instead of skipping its received cursor', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/bootstrap')
          return Promise.resolve(
            Response.json({
              ...bootstrapPayload,
              rpcChannels: ['sessions:load-one']
            })
          )
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
      })
    )
    await loadBootstrap()
    const socket = FakeWebSocket.instances[0]
    socket.emit('open')
    socket.emit('message', {
      data: eventFrame(1, 'session:updated', {
        kind: 'session-invalidation',
        projectId: 'project-1',
        sessionId: 'session-1',
        revision: 2,
        originClientId: 'other'
      })
    })
    socket.emit('close')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(new URL(FakeWebSocket.instances[1].url).searchParams.get('after')).toBe('0')
  })

  it('keeps replay gated until a large Session update has been applied', async () => {
    let complete!: (response: Response) => void
    const opened = vi.fn()
    const phases: string[] = []
    const phaseListener = (event: Event): void => {
      phases.push((event as CustomEvent<{ phase: string }>).detail.phase)
    }
    window.addEventListener(WEB_EVENTS_OPEN_EVENT, opened)
    window.addEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, phaseListener)
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        if (String(input) === '/api/bootstrap')
          return Promise.resolve(
            Response.json({
              ...bootstrapPayload,
              rpcChannels: ['sessions:load-one']
            })
          )
        return new Promise<Response>((resolve) => {
          complete = resolve
        })
      })
    )
    try {
      await loadBootstrap()
      const socket = FakeWebSocket.instances[0]
      socket.emit('open')
      socket.emit('message', {
        data: eventFrame(1, 'session:updated', {
          kind: 'session-invalidation',
          projectId: 'project-1',
          sessionId: 'session-1',
          revision: 2,
          originClientId: 'other'
        })
      })
      socket.emit('message', { data: readyFrame(1) })
      expect(opened).not.toHaveBeenCalled()
      expect(phases.at(-1)).toBe('replaying')
      complete(
        Response.json({
          protocolVersion: WEB_RPC_PROTOCOL_VERSION,
          ok: true,
          result: { id: 'session-1', projectId: 'project-1', revision: 2 }
        })
      )
      await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce())
      expect(phases.at(-1)).toBe('live')
    } finally {
      window.removeEventListener(WEB_EVENTS_OPEN_EVENT, opened)
      window.removeEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, phaseListener)
    }
  })

  it('signals stores to refresh only after replay reaches the live cursor', async () => {
    const listener = vi.fn()
    window.addEventListener(WEB_EVENTS_OPEN_EVENT, listener)
    await loadBootstrap()

    FakeWebSocket.instances[0].emit('open')
    expect(listener).not.toHaveBeenCalled()
    FakeWebSocket.instances[0].emit('message', { data: readyFrame(0) })
    expect(listener).toHaveBeenCalledTimes(1)
    FakeWebSocket.instances[0].emit('close')
    await vi.advanceTimersByTimeAsync(1_000)
    FakeWebSocket.instances[1].emit('open')
    expect(listener).toHaveBeenCalledTimes(1)
    FakeWebSocket.instances[1].emit('message', { data: readyFrame(0) })
    expect(listener).toHaveBeenCalledTimes(2)
    window.removeEventListener(WEB_EVENTS_OPEN_EVENT, listener)
  })

  it('keeps existing event subscriptions active after reconnecting', async () => {
    const api = await loadBootstrap()
    const listener = vi.fn()
    const unsubscribe = api.projects.onCreated(listener)

    FakeWebSocket.instances[0].emit('close')
    await vi.advanceTimersByTimeAsync(1_000)
    FakeWebSocket.instances[1].emit('message', {
      data: eventFrame(1, 'project:created', { id: 'project-1' })
    })

    expect(listener).toHaveBeenCalledWith({ id: 'project-1' })
    unsubscribe()
    FakeWebSocket.instances[1].emit('message', { data: readyFrame(1) })
    FakeWebSocket.instances[1].emit('close')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(new URL(FakeWebSocket.instances[2].url).searchParams.get('after')).toBe('1')
  })

  it('stops reconnecting and requests a reload when replay cannot satisfy the cursor', async () => {
    const phases: string[] = []
    const stateListener = (event: Event): void => {
      phases.push((event as CustomEvent<{ phase: string }>).detail.phase)
    }
    window.addEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
    await loadBootstrap()

    FakeWebSocket.instances[0].emit('open')
    FakeWebSocket.instances[0].emit('message', {
      data: JSON.stringify({
        kind: 'resync-required',
        protocolVersion: WEB_EVENT_STREAM_PROTOCOL_VERSION,
        streamId: 'stream-1',
        latestSequence: 4,
        reason: 'cursor-expired'
      })
    })
    await vi.advanceTimersByTimeAsync(20_000)

    expect(phases).toContain('reload-required')
    expect(FakeWebSocket.instances).toHaveLength(1)
    window.removeEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
  })

  it('requests one reload immediately when the server signals a newer event protocol', async () => {
    const phases: string[] = []
    const stateListener = (event: Event): void => {
      phases.push((event as CustomEvent<{ phase: string }>).detail.phase)
    }
    window.addEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
    await loadBootstrap()

    FakeWebSocket.instances[0].emit('open')
    FakeWebSocket.instances[0].emit('message', {
      data: JSON.stringify({
        kind: 'resync-required',
        protocolVersion: WEB_EVENT_STREAM_PROTOCOL_VERSION + 1,
        streamId: 'stream-1',
        latestSequence: 4,
        reason: 'stream-changed'
      })
    })
    expect(phases.at(-1)).toBe('reload-required')
    FakeWebSocket.instances[0].emit('close', { code: 1002 })
    await vi.advanceTimersByTimeAsync(20_000)

    expect(phases).toContain('reload-required')
    expect(FakeWebSocket.instances).toHaveLength(1)
    window.removeEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, stateListener)
  })
})

describe('Web reliability regressions', () => {
  const installed = { installId: 'install-1', ok: true }
  it.each([
    ['installClaude', 'settings:install-claude', installed],
    ['installCodeBuddy', 'settings:install-codebuddy', installed],
    ['codeBuddyAccount', 'settings:codebuddy-account', { ok: true, category: 'ok' }],
    ['labWaitLogin', 'settings:lab-wait-login', { state: 'authenticated' }],
    ['installCodex', 'settings:install-codex', installed],
    ['installOpencode', 'settings:install-opencode', installed]
  ] as const)(
    'W02 keeps healthy long %s pending until its business result arrives',
    async (method, channel, businessResult) => {
      let backendCompleted = false
      let outcome: unknown = 'pending'
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input) === '/api/bootstrap') {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  ...bootstrapPayload,
                  rpcChannels: [channel]
                })
              )
            )
          }
          if (String(input) !== `/rpc/${encodeURIComponent(channel)}`)
            throw new Error(String(input))
          return new Promise<Response>((resolve, reject) => {
            // Transport abort does not cancel the backend operation.
            window.setTimeout(() => {
              backendCompleted = true
              resolve(
                new Response(
                  JSON.stringify({
                    protocolVersion: WEB_RPC_PROTOCOL_VERSION,
                    ok: true,
                    result: businessResult
                  })
                )
              )
            }, 60_000)
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true
            })
          })
        })
      )
      const api = await loadBootstrap()
      const socket = FakeWebSocket.instances[0]
      socket.emit('open')
      socket.emit('message', { data: readyFrame(0) })
      const operation =
        method === 'codeBuddyAccount'
          ? api.settings.codeBuddyAccount({ site: 'internal', action: 'login' })
          : method === 'labWaitLogin'
            ? api.settings.labWaitLogin()
            : api.settings[method]({ source: 'managed' })
      const request = operation.then(
        (result) => {
          outcome = result
        },
        (error) => {
          outcome = error
        }
      )
      for (let step = 0; step < 2; step += 1) {
        await vi.advanceTimersByTimeAsync(20_000)
        socket.emit('message', { data: heartbeatFrame(0) })
      }
      const beforeCompletion = outcome
      await vi.advanceTimersByTimeAsync(20_000)
      await request
      expect(socket.closed).toBe(false)
      expect(backendCompleted).toBe(true)
      expect(beforeCompletion).toBe('pending')
      expect(outcome).toEqual(businessResult)
    }
  )

  it.each([
    { status: 200, streaming: true },
    { status: 404, streaming: true },
    { status: 200, streaming: false },
    { status: 404, streaming: false }
  ])(
    'W03 preserves download HTTP $status result (streaming: $streaming) when release fails',
    async ({ status, streaming }) => {
      const bytes: number[] = []
      const close = vi.fn()
      const release = vi.fn(() => Promise.reject(new Error('cleanup network failure')))
      const picker = vi.fn(async () => ({
        createWritable: async () =>
          new WritableStream<Uint8Array>({
            write(chunk) {
              bytes.push(...chunk)
            },
            close
          })
      }))
      const click = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(() => undefined)
      vi.stubGlobal(
        'URL',
        class extends URL {
          static createObjectURL = vi.fn(() => 'blob:download')
          static revokeObjectURL = vi.fn()
        }
      )
      if (streaming) Object.assign(window, { showSaveFilePicker: picker })
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input)
          if (url === '/api/bootstrap') return new Response(JSON.stringify(bootstrapPayload))
          if (url === '/rpc/preview-resources%3Aacquire')
            return new Response(
              JSON.stringify({
                protocolVersion: WEB_RPC_PROTOCOL_VERSION,
                ok: true,
                result: { id: 'resource-1', url: '/preview/resource-1', size: 3 }
              })
            )
          if (url === '/preview/resource-1')
            return new Response(new Uint8Array([1, 2, 3]), { status })
          if (url === '/rpc/preview-resources%3Arelease') return release()
          throw new Error(url)
        })
      )
      try {
        const api = await loadBootstrap()
        const outcome = await api
          .saveManagedFile({ source: 'local', path: '/report.pdf', suggestedName: 'report.pdf' })
          .then(
            (result) => result,
            (error) => error
          )
        expect(release).toHaveBeenCalledOnce()
        if (status === 200) {
          if (streaming) {
            expect(bytes).toEqual([1, 2, 3])
            expect(close).toHaveBeenCalledOnce()
          } else {
            expect(click).toHaveBeenCalledOnce()
          }
          expect(outcome).toEqual({ saved: true })
        } else {
          expect(close).not.toHaveBeenCalled()
          expect(outcome).toMatchObject({ message: 'Download failed: HTTP 404' })
        }
      } finally {
        click.mockRestore()
        delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker
      }
    }
  )

  it.each(['disconnect', 'idle'] as const)(
    'stops waiting for an installation on %s without claiming cancellation',
    async (failure) => {
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input) === '/api/bootstrap')
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  ...bootstrapPayload,
                  rpcChannels: ['settings:install-claude']
                })
              )
            )
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true
            })
          })
        })
      )
      const api = await loadBootstrap()
      const socket = FakeWebSocket.instances[0]
      socket.emit('open')
      socket.emit('message', { data: readyFrame(0) })
      const outcome = api.settings.installClaude({ source: 'managed' }).catch((error) => error)
      if (failure === 'disconnect') socket.close()
      else await vi.advanceTimersByTimeAsync(30_001)
      await expect(outcome).resolves.toMatchObject({
        name: failure === 'disconnect' ? 'NetworkError' : 'TimeoutError',
        message: expect.stringContaining('may still be running')
      })
    }
  )

  it('W04 treats an unqualified 401 as expired authorization rather than a disabled service', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Unauthorized', { status: 401 }))
    )
    await import('./bootstrap')
    const message = document.getElementById('open-science-connection-message')?.textContent
    expect(document.getElementById('open-science-connection-state')?.getAttribute('role')).toBe(
      'alert'
    )
    expect(message).not.toMatch(/remote access is off/i)
    expect(message).toMatch(/authoriz|pair|access.*expired/i)
  })
})
