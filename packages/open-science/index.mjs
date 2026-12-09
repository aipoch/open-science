/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { findServiceState, readWebToken } from './config-root.mjs'
import { requestServiceLifetime } from './runtime-control.mjs'

const defaultSleep = (milliseconds) =>
  new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds))

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
// Allow headless rendering to complete before the first response body byte.
const FILM_EXPORT_TIMEOUT_MS = 48 * 60 * 60 * 1_000
const PACKAGE_REQUEST_TIMEOUT_MS = 60 * 60 * 1_000
const DEFAULT_EVENT_IDLE_TIMEOUT_MS = 30_000
const EVENT_RECONNECT_DELAY_MS = 100
const MAX_BUFFERED_EVENTS = 1_024
const TASK_EVENT_STREAM_PROTOCOL_VERSION = 1
const NORMAL_EVENT_STREAM_CLOSE_CODES = new Set([1000])
const FAILED_EVENT_STREAM_CLOSE_CODES = new Set([1002, 1003, 1007, 1008, 1009])

export class OpenScienceApiError extends Error {
  constructor(message, { code = 'request_failed', status, correlationId } = {}) {
    super(message)
    this.name = 'OpenScienceApiError'
    this.code = code
    this.status = status
    if (correlationId) this.correlationId = correlationId
  }
}

const resolveRequestTimeout = (defaultTimeoutMs, timeoutMs) => {
  const resolved = timeoutMs ?? defaultTimeoutMs
  if (!Number.isFinite(resolved) || resolved <= 0) {
    throw new TypeError('timeoutMs must be a positive number.')
  }
  return resolved
}

const beforeDeadline = (options, deadline) => {
  if (deadline === undefined) return options
  const remaining = deadline - Date.now()
  if (remaining <= 0)
    throw new OpenScienceApiError('Open-Science operation timed out.', { code: 'timeout' })
  return { ...options, timeoutMs: Math.min(options?.timeoutMs ?? remaining, remaining) }
}

const createRequestLifecycle = ({ defaultTimeoutMs, signal, timeoutMs }) => {
  signal?.throwIfAborted()
  const resolvedTimeoutMs = resolveRequestTimeout(defaultTimeoutMs, timeoutMs)
  const timeoutController = new AbortController()
  const timeoutError = new OpenScienceApiError(
    `Open-Science request timed out after ${resolvedTimeoutMs} milliseconds.`,
    { code: 'timeout' }
  )
  let timeout = setTimeout(() => timeoutController.abort(timeoutError), resolvedTimeoutMs)
  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal
  let finalized = false

  return {
    signal: requestSignal,
    refresh() {
      if (finalized || timeoutController.signal.aborted) return
      clearTimeout(timeout)
      timeout = setTimeout(() => timeoutController.abort(timeoutError), resolvedTimeoutMs)
    },
    finalize() {
      if (finalized) return
      finalized = true
      clearTimeout(timeout)
    },
    normalizeError(error) {
      if (signal?.aborted) return signal.reason
      if (timeoutController.signal.aborted) return timeoutError
      return error
    }
  }
}

const withRequestTimeout = async (options, operation) => {
  const lifecycle = createRequestLifecycle(options)
  try {
    return await operation(lifecycle.signal)
  } catch (error) {
    throw lifecycle.normalizeError(error)
  } finally {
    lifecycle.finalize()
  }
}

const wrapResponseBodyLifecycle = (response, lifecycle) => {
  if (!response.body) {
    lifecycle.finalize()
    return response
  }
  const reader = response.body.getReader()
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) {
          lifecycle.finalize()
          controller.close()
        } else {
          lifecycle.refresh()
          controller.enqueue(chunk.value)
        }
      } catch (error) {
        lifecycle.finalize()
        controller.error(lifecycle.normalizeError(error))
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason)
      } finally {
        lifecycle.finalize()
      }
    }
  })
  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  })
  Object.defineProperties(wrapped, {
    redirected: { value: response.redirected },
    type: { value: response.type },
    url: { value: response.url }
  })
  return wrapped
}

const sleepWithSignal = async (sleep, milliseconds, signal) => {
  signal?.throwIfAborted()
  if (!signal) {
    await sleep(milliseconds)
    return
  }
  await new Promise((resolve, reject) => {
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      callback(value)
    }
    const abort = () => finish(reject, signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve()
      .then(() => sleep(milliseconds))
      .then(
        () => finish(resolve),
        (error) => finish(reject, error)
      )
  })
}

// Read-only Literature commands use Web RPC; map a missing channel on older services.
const callLiteratureRpc = async (client, channel, args, options) => {
  try {
    return await client.callRpc(channel, args, options)
  } catch (error) {
    if (error instanceof OpenScienceApiError && error.code === 'method_not_found') {
      throw new OpenScienceApiError(
        'This Open-Science service does not support Literature commands. Update the service.',
        { code: 'unsupported_capability', status: error.status }
      )
    }
    if (error instanceof OpenScienceApiError && error.code === 'invalid-command-arguments') {
      throw new OpenScienceApiError(error.message, {
        code: 'invalid_request',
        status: error.status
      })
    }
    throw error
  }
}

// Matches the Literature UI batch size for Project and lifecycle updates.
const LITERATURE_BATCH_SIZE = 200

const literatureBatches = (itemIds) => {
  const unique = [...new Set(itemIds)]
  const batches = []
  for (let offset = 0; offset < unique.length; offset += LITERATURE_BATCH_SIZE)
    batches.push(unique.slice(offset, offset + LITERATURE_BATCH_SIZE))
  return batches
}

export class OpenScienceClient {
  constructor({
    baseUrl,
    token,
    fetch: fetchImpl = globalThis.fetch,
    sleep = defaultSleep,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
  }) {
    if (!baseUrl) throw new Error('Open-Science baseUrl is required.')
    if (!token) throw new Error('Open-Science token is required.')
    if (!fetchImpl) throw new Error('A Fetch implementation is required.')
    resolveRequestTimeout(requestTimeoutMs)
    this.baseUrl = baseUrl.replace(/\/$/, '')
    this.token = token
    this.fetch = fetchImpl
    this.sleep = sleep
    this.requestTimeoutMs = requestTimeoutMs
  }

  async health(options = {}) {
    return withRequestTimeout(
      {
        defaultTimeoutMs: this.requestTimeoutMs,
        signal: options.signal,
        timeoutMs: options.timeoutMs
      },
      async (signal) => {
        const response = await this.fetch(`${this.baseUrl}/api/bootstrap`, {
          headers: { authorization: `Bearer ${this.token}`, accept: 'application/json' },
          signal
        })
        if (!response.ok) {
          throw new OpenScienceApiError('Open-Science is not running.', {
            code: 'daemon_unavailable',
            status: response.status
          })
        }
        return await response.json()
      }
    )
  }

  bootstrap(request, options) {
    return this.request('/api/v1/bootstrap', { ...options, method: 'POST', body: request })
  }

  installCli(options) {
    return this.request('/api/v1/cli/install', { ...options, method: 'POST' })
  }

  doctor(options) {
    return this.request('/api/v1/doctor', { ...options, method: 'GET' })
  }

  prepareNotebookEnvironment(language, options) {
    return this.request('/api/v1/notebook-environment', {
      ...options,
      method: 'POST',
      body: { language }
    })
  }

  startNotebookProtectionOperation(operationId, options) {
    return this.request(
      `/api/v1/notebook-network-protection/operations/${encodeURIComponent(operationId)}`,
      {
        ...options,
        method: 'PUT',
        body: { confirm: true }
      }
    )
  }

  getNotebookProtectionOperation(operationId, options) {
    return this.request(
      `/api/v1/notebook-network-protection/operations/${encodeURIComponent(operationId)}`,
      {
        ...options,
        method: 'GET'
      }
    )
  }

  listNotebookRuntimes(language, options) {
    return this.request(`/api/v1/notebook-runtimes?${new URLSearchParams({ language })}`, {
      ...options,
      method: 'GET'
    })
  }

  registerNotebookInterpreter({ language, path }, options) {
    return this.request('/api/v1/notebook-runtimes', {
      ...options,
      method: 'POST',
      body: { action: 'register', language, path }
    })
  }

  enableNotebookRuntime({ language, runtimeId }, options) {
    return this.request('/api/v1/notebook-runtimes', {
      ...options,
      method: 'POST',
      body: { action: 'enable', language, runtimeId }
    })
  }

  executeNotebook(requestId, input, options) {
    return this.request(`/api/v1/notebook-executions/${encodeURIComponent(requestId)}`, {
      ...options,
      method: 'PUT',
      body: input
    })
  }

  getNotebookRun(requestId, { projectId, sessionId, branchId } = {}, options) {
    const query = new URLSearchParams({ projectId, sessionId, branchId })
    return this.request(
      `/api/v1/notebook-runs/${encodeURIComponent(requestId)}?${query.toString()}`,
      { ...options, method: 'GET' }
    )
  }

  startNotebookEnvironmentOperation({ language, operationId, action }, options) {
    return this.request(
      `/api/v1/notebook-environment/operations/${encodeURIComponent(operationId)}`,
      {
        ...options,
        method: 'PUT',
        body: { language, action }
      }
    )
  }

  getNotebookEnvironmentOperation(target, options) {
    return this.#notebookEnvironmentOperationRequest('GET', target, options)
  }

  cancelNotebookEnvironmentOperation(target, options) {
    return this.#notebookEnvironmentOperationRequest('DELETE', target, options)
  }

  #notebookEnvironmentOperationRequest(method, { language, operationId }, options) {
    return this.request(
      `/api/v1/notebook-environment/operations/${encodeURIComponent(operationId)}?${new URLSearchParams({ language })}`,
      { ...options, method }
    )
  }

  listRuntimes(options) {
    return this.request('/api/v1/runtimes', { ...options, method: 'GET' })
  }

  listComputeHosts(request = {}, options) {
    const query = new URLSearchParams()
    if (request.cursor !== undefined) query.set('cursor', request.cursor)
    if (request.limit !== undefined) query.set('limit', String(request.limit))
    const suffix = query.toString() ? `?${query.toString()}` : ''
    return this.request(`/api/v1/compute/hosts${suffix}`, { ...options, method: 'GET' })
  }

  saveComputeHost(request, options) {
    return this.request('/api/v1/compute/hosts', { ...options, method: 'PUT', body: request })
  }

  testComputeHost(providerId, options) {
    return this.request(`/api/v1/compute/hosts/${encodeURIComponent(providerId)}/test`, {
      ...options,
      method: 'POST'
    })
  }

  removeComputeHost(providerId, options) {
    return this.request(`/api/v1/compute/hosts/${encodeURIComponent(providerId)}`, {
      ...options,
      method: 'DELETE'
    })
  }

  setComputeHostPassword(request, options) {
    return this.request('/api/v1/compute/hosts/password-handoff', {
      ...options,
      method: 'POST',
      body: request
    })
  }

  getComputeHostPasswordHandoff(handoffId, options) {
    return this.request(`/api/v1/compute/hosts/password-handoff/${encodeURIComponent(handoffId)}`, {
      ...options,
      method: 'GET'
    })
  }

  submitComputeHostPassword(handoffId, password, options) {
    return this.request(
      `/api/v1/compute/hosts/password-handoff/${encodeURIComponent(handoffId)}/password`,
      {
        ...options,
        method: 'POST',
        body: password === undefined ? { handoffId } : { handoffId, password }
      }
    )
  }

  listConnectors(options) {
    return this.request(`/api/v1/connectors`, { ...options, method: 'GET' })
  }

  getConnector(id, options) {
    return this.request(`/api/v1/connectors/${encodeURIComponent(id)}`, {
      ...options,
      method: 'GET'
    })
  }

  setConnectorEnabled(id, enabled, options) {
    return this.request(`/api/v1/connectors/${encodeURIComponent(id)}/enabled`, {
      ...options,
      method: 'PUT',
      body: { enabled }
    })
  }

  addConnector(request, options) {
    return this.request(`/api/v1/connectors`, { ...options, method: 'POST', body: request })
  }

  updateConnector(id, request, options) {
    return this.request(`/api/v1/connectors/${encodeURIComponent(id)}`, {
      ...options,
      method: 'PATCH',
      body: request
    })
  }

  removeConnector(id, options) {
    return this.request(`/api/v1/connectors/${encodeURIComponent(id)}`, {
      ...options,
      method: 'DELETE'
    })
  }

  testConnector(id, options) {
    return this.request(`/api/v1/connectors/${encodeURIComponent(id)}/test`, {
      ...options,
      method: 'POST'
    })
  }

  listCredentials(options) {
    return this.request(`/api/v1/credentials`, { ...options, method: 'GET' })
  }

  createCredential(request, options) {
    return this.request(`/api/v1/credentials`, { ...options, method: 'POST', body: request })
  }

  updateCredential(id, request, options) {
    return this.request(`/api/v1/credentials/${encodeURIComponent(id)}`, {
      ...options,
      method: 'PATCH',
      body: request
    })
  }

  listProjects({ includeArchived, ...options } = {}) {
    const query = includeArchived === true ? '?includeArchived=true' : ''
    return this.request(`/api/v1/projects${query}`, options)
  }

  listProjectFiles(
    { projectId, collection = { kind: 'all' }, search, cursor, limit = 20 },
    options
  ) {
    const path = `/api/v1/projects/${encodeURIComponent(projectId)}/files`
    if (search?.excludedSessionIds?.length)
      return this.request(path, {
        ...options,
        method: 'POST',
        body: { collection, search, cursor, limit }
      })
    const query = new URLSearchParams({
      collection: collection.kind,
      limit: String(limit)
    })
    if (collection.kind === 'sessionArtifacts') query.set('sessionId', collection.sessionId)
    if (search?.filenameContains !== undefined)
      query.set('filenameContains', search.filenameContains)
    if (cursor !== undefined) query.set('cursor', cursor)
    return this.request(`${path}?${query.toString()}`, options)
  }

  readProjectFile(request, options) {
    return this.request(`/api/v1/projects/${encodeURIComponent(request.projectId)}/files/read`, {
      ...options,
      method: 'POST',
      body: {
        source: request.source,
        sourceFileId: request.sourceFileId,
        sourceVersionId: request.sourceVersionId,
        ...(request.offset === undefined ? {} : { offset: request.offset }),
        ...(request.limit === undefined ? {} : { limit: request.limit })
      }
    })
  }

  createProject({ name, description, agentContext }, options) {
    return this.request('/api/v1/projects', {
      ...options,
      method: 'POST',
      body: {
        name,
        ...(description === undefined ? {} : { description }),
        ...(agentContext === undefined ? {} : { agentContext })
      }
    })
  }

  updateProject(projectId, request, options) {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
      ...options,
      method: 'PATCH',
      body: request
    })
  }

  updateProjectArchive(projectId, request, options) {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/archive`, {
      ...options,
      method: 'PATCH',
      body: request
    })
  }

  getProjectSessionDefaults(projectId, options) {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/session-defaults`,
      options
    )
  }

  updateProjectSessionDefaults(projectId, request, options) {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/session-defaults`, {
      ...options,
      method: 'PATCH',
      body: request
    })
  }

  listSessions(projectId, { includeArchived, ...options } = {}) {
    const query = new URLSearchParams()
    if (projectId) query.set('project', projectId)
    if (includeArchived === true) query.set('includeArchived', 'true')
    const suffix = query.toString() ? `?${query.toString()}` : ''
    return this.request(`/api/v1/sessions${suffix}`, options)
  }

  updateSessionArchive(sessionId, request, options) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/archive`, {
      ...options,
      method: 'PATCH',
      body: request
    })
  }

  getSession(sessionId, options) {
    return this.#readSessionResource(sessionId, '', options)
  }

  getSessionUrl({ projectId, sessionId }, options) {
    const query = new URLSearchParams({ projectId })
    return this.request(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/url?${query.toString()}`,
      options
    )
  }

  uploadProjectFile(projectId, request, options) {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/files/upload`, {
      ...options,
      method: 'POST',
      body: request
    })
  }

  getProjectFileUpload(requestId, options) {
    return this.request(`/api/v1/project-file-uploads/${encodeURIComponent(requestId)}`, options)
  }

  listSessionBranches(request, options) {
    return this.#readSessionHistoryPage('branches', request, options)
  }

  listSessionHistory(request, options) {
    return this.#readSessionHistoryPage('history', request, options)
  }

  listNotebookRuns({ sessionId, ...fields }, options) {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) query.set(key, value)
    }
    return this.request(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/notebook-runs?${query}`,
      options
    )
  }

  getNotebookRunDetail({ sessionId, runId, ...fields }, options) {
    const query = new URLSearchParams(fields)
    return this.request(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/notebook-runs/${encodeURIComponent(runId)}?${query}`,
      options
    )
  }

  readNotebookRunOutput({ sessionId, runId, ...fields }, options) {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) query.set(key, value)
    }
    return this.request(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/notebook-runs/${encodeURIComponent(runId)}/output?${query}`,
      options
    )
  }

  getNotebookResources({ projectId, sessionId, operationId }, options) {
    const query = operationId ? `?operationId=${encodeURIComponent(operationId)}` : ''
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/notebook-resources${query}`,
      options
    )
  }

  releaseNotebookResources({ projectId, sessionId, revision, confirmation }, options) {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/notebook-resources`,
      {
        ...options,
        method: 'POST',
        body: {
          revision,
          ...(confirmation === undefined ? {} : { confirmation })
        }
      }
    )
  }

  switchSessionBranch({ sessionId, ...request }, options) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/branch`, {
      ...options,
      method: 'PATCH',
      body: request
    })
  }

  async #readSessionHistoryPage(resource, { sessionId, projectId, ...fields }, options) {
    const query = new URLSearchParams({ projectId })
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) query.set(key, value)
    }
    const data = await this.request(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/${resource}?${query}`,
      options
    )
    if (
      data?.projectId !== projectId ||
      data.sessionId !== sessionId ||
      (resource === 'history' && data.branchId !== fields.branchId)
    ) {
      throw new OpenScienceApiError('The page does not match the requested Session scope.', {
        code: 'session_project_mismatch',
        status: 409
      })
    }
    return data
  }

  getSessionConfiguration(sessionId, options) {
    return this.#readSessionResource(sessionId, '/config', options)
  }

  async #readSessionResource(sessionId, suffix, { projectId, ...options } = {}) {
    const query = projectId === undefined ? '' : `?project=${encodeURIComponent(projectId)}`
    const data = await this.request(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}${suffix}${query}`,
      options
    )
    // Legacy servers may ignore the Project query. Never confirm an unverified association.
    if (projectId !== undefined && data?.projectId !== projectId) {
      throw new OpenScienceApiError('Session does not belong to this Project.', {
        code: 'session_project_mismatch',
        status: 409
      })
    }
    return data
  }

  // Web RPC seam: authenticated loopback dispatch of one application command channel.
  // The CLI reaches headless-only commands (Session package export/import) this way.
  async callRpc(channel, args, options = {}) {
    return withRequestTimeout(
      {
        defaultTimeoutMs: this.requestTimeoutMs,
        signal: options.signal,
        timeoutMs: options.timeoutMs
      },
      async (signal) => {
        const response = await this.fetch(`${this.baseUrl}/rpc/${encodeURIComponent(channel)}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.token}`,
            accept: 'application/json',
            'content-type': 'application/json'
          },
          body: JSON.stringify({ protocolVersion: 1, args }),
          signal
        })
        const payload = await response.json().catch(() => undefined)
        if (!response.ok || payload?.ok !== true) {
          throw new OpenScienceApiError(
            payload?.error?.message ?? `Open-Science Web RPC request failed (${response.status}).`,
            {
              code: payload?.error?.code,
              status: response.status,
              correlationId: response.headers.get('x-correlation-id')
            }
          )
        }
        return payload.result
      }
    )
  }

  forkSession(projectId, sessionId, options) {
    return this.callRpc('sessions:fork', [{ projectId, sessionId }], {
      ...options,
      timeoutMs: options?.timeoutMs ?? PACKAGE_REQUEST_TIMEOUT_MS
    })
  }

  startAgentPackageFork(projectId, sessionId, correlationId, options) {
    return this.callRpc(
      'sessions:package-operation',
      [{ action: 'agent-fork', session: { projectId, sessionId }, correlationId }],
      options
    )
  }

  exportSessionPackage(projectId, sessionId, destinationPath, options) {
    return this.callRpc('sessions:export-package', [{ projectId, sessionId }, destinationPath], {
      ...options,
      timeoutMs: options?.timeoutMs ?? PACKAGE_REQUEST_TIMEOUT_MS
    })
  }

  startAgentPackageExport(projectId, sessionId, destinationPath, correlationId, options) {
    return this.callRpc(
      'sessions:package-operation',
      [
        {
          action: 'agent-export',
          session: { projectId, sessionId },
          destinationPath,
          correlationId
        }
      ],
      options
    )
  }

  async getPackageOperation({ operationId, correlationId, ...options } = {}) {
    if (operationId || correlationId) {
      try {
        return await this.callRpc(
          'sessions:package-operation',
          [{ action: 'lookup-agent-operation', operationId, correlationId }],
          options
        )
      } catch (error) {
        if (error?.status !== 400 || error.code !== 'invalid-command-arguments') throw error
        // Older backends can only expose their current snapshot.
      }
    }
    return this.callRpc('sessions:package-operation', [{ action: 'snapshot' }], options)
  }

  retryPackageCleanup(operationId, options) {
    return this.callRpc(
      'sessions:package-operation',
      [{ action: 'retry-cleanup', operationId }],
      options
    )
  }

  respondExportReview(request, options) {
    return this.callRpc(
      'sessions:package-operation',
      [{ ...request, action: 'respond-export-review' }],
      options
    )
  }

  startAgentPackageImport(sourcePath, target, correlationId, options) {
    return this.callRpc(
      'sessions:package-operation',
      [{ action: 'agent-import', sourcePath, target, correlationId }],
      options
    )
  }

  checkAgentPackageSource(sourcePath, options) {
    return this.request('/api/v1/session-package/import-readiness', {
      ...options,
      method: 'POST',
      body: { sourcePath }
    })
  }

  importSessionPackage(target, sourcePath, options, rpcOptions) {
    if (options?.nonInteractive !== true)
      throw new TypeError('Non-interactive Session import requires explicit confirmation.')
    return this.callRpc('sessions:import-package', [target, sourcePath, { nonInteractive: true }], {
      ...rpcOptions,
      timeoutMs: rpcOptions?.timeoutMs ?? PACKAGE_REQUEST_TIMEOUT_MS
    })
  }

  updateSessionConfiguration(sessionId, request, options) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/config`, {
      ...options,
      method: 'PATCH',
      body: request
    })
  }

  getAgentRouting(options) {
    return this.request('/api/v1/settings/agent-routing', options)
  }

  updateAgentRouting(request, options) {
    return this.request('/api/v1/settings/agent-routing', {
      ...options,
      method: 'PATCH',
      body: request
    })
  }

  getSessionPlan(sessionId, options) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/plan`, options)
  }

  listInteractions(scope, options) {
    const query = new URLSearchParams(scope)
    return this.request(`/api/v1/interactions?${query}`, options)
  }

  getInteraction(interactionId, scope, options) {
    const query = new URLSearchParams(scope)
    return this.request(
      `/api/v1/interactions/${encodeURIComponent(interactionId)}?${query}`,
      options
    )
  }

  setRunInteractionMode(runId, request, options) {
    return this.request(`/api/v1/runs/${encodeURIComponent(runId)}/interaction-mode`, {
      ...options,
      method: 'PUT',
      body: request
    })
  }

  respondPermission(interactionId, scope, response, options) {
    const query = new URLSearchParams(scope)
    return this.request(
      `/api/v1/interactions/${encodeURIComponent(interactionId)}/permission?${query}`,
      { ...options, method: 'POST', body: response }
    )
  }

  answerQuestion(interactionId, scope, response, options) {
    const query = new URLSearchParams(scope)
    return this.request(
      `/api/v1/interactions/${encodeURIComponent(interactionId)}/answer?${query}`,
      {
        ...options,
        method: 'POST',
        body: response
      }
    )
  }

  async respondSessionPlan(sessionId, response, options) {
    const bootstrap = await this.health(options)
    if (!bootstrap.taskCapabilities?.includes('task-interactions')) {
      throw new OpenScienceApiError(
        'Update the service to respond to Plan reviews through a local Task connection.',
        { code: 'unsupported_capability' }
      )
    }
    return this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/plan/respond`, {
      ...options,
      method: 'POST',
      body: response
    })
  }

  async submitRun(requestId, request, options) {
    const deadline = Date.now() + resolveRequestTimeout(this.requestTimeoutMs, options?.timeoutMs)
    const bootstrap = await this.health(beforeDeadline(options, deadline))
    if (!bootstrap.taskCapabilities?.includes('durable-submissions')) {
      throw new OpenScienceApiError(
        'This server does not support durable submission receipts. Update the server before submitting.',
        { code: 'unsupported_capability' }
      )
    }
    if (
      request.otelTraces !== undefined &&
      !bootstrap.taskCapabilities.includes('run-otel-traces')
    ) {
      throw new OpenScienceApiError(
        'This server does not support per-Run OpenTelemetry tracing. Update the server before submitting.',
        { code: 'unsupported_capability' }
      )
    }
    if (
      request.permissionPrompts === 'none' &&
      !bootstrap.taskCapabilities.includes('permission-prompts-none')
    ) {
      throw new OpenScienceApiError(
        'This Open-Science server does not support unattended permission handling. Update the server before starting this run.',
        { code: 'unsupported_capability' }
      )
    }
    if (
      request.interactionMode === 'delegate' &&
      !bootstrap.taskCapabilities.includes('task-delegation')
    ) {
      throw new OpenScienceApiError(
        'This server does not support task delegation on this connection.',
        { code: 'unsupported_capability' }
      )
    }
    if (
      request.notebookRuntime !== undefined &&
      !bootstrap.taskCapabilities.includes('notebook-runtime-selection')
    ) {
      throw new OpenScienceApiError(
        'This server does not support selecting a Notebook runtime for a Task on this connection.',
        { code: 'unsupported_capability' }
      )
    }
    if (request.uploadVersionIds !== undefined) this.#assertRunUploadInputs(bootstrap)
    return this.#putSubmission(
      'run-submissions',
      requestId,
      request,
      beforeDeadline(options, deadline)
    )
  }

  async continueNotebook(requestId, request, options) {
    const deadline = Date.now() + resolveRequestTimeout(this.requestTimeoutMs, options?.timeoutMs)
    const bootstrap = await this.health(beforeDeadline(options, deadline))
    if (!bootstrap.taskCapabilities?.includes('notebook-continuation')) {
      throw new OpenScienceApiError(
        'This service does not support Notebook continuation through a local Task connection.',
        { code: 'unsupported_capability' }
      )
    }
    return this.#putSubmission(
      'notebook-continuations',
      requestId,
      request,
      beforeDeadline(options, deadline)
    )
  }

  async #putSubmission(endpoint, requestId, request, options) {
    try {
      return await this.request(`/api/v1/${endpoint}/${encodeURIComponent(requestId)}`, {
        ...options,
        method: 'PUT',
        body: request
      })
    } catch (error) {
      if (error && typeof error === 'object') {
        error.requestId = requestId
        if (error.status === undefined || error.status >= 500) {
          error.completionStatus = 'submission-unconfirmed'
        }
      }
      throw error
    }
  }

  getSubmission(requestId, options) {
    return this.request(`/api/v1/run-submissions/${encodeURIComponent(requestId)}`, options)
  }

  async waitForSubmission(
    requestId,
    { pollIntervalMs = 250, timeoutMs, signal, returnReceipt = false } = {}
  ) {
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
      throw new TypeError('timeoutMs must be a positive number.')
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0)
      throw new TypeError('pollIntervalMs must be a positive number.')
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs
    try {
      for (;;) {
        signal?.throwIfAborted()
        const remaining = deadline === undefined ? this.requestTimeoutMs : deadline - Date.now()
        if (remaining <= 0)
          throw new OpenScienceApiError(`Timed out waiting for submission ${requestId}.`, {
            code: 'timeout'
          })
        const options = { signal, timeoutMs: Math.min(this.requestTimeoutMs, remaining) }
        const receipt = await this.getSubmission(requestId, options)
        if (receipt.requestId !== requestId)
          throw new OpenScienceApiError('Submission identity mismatch.', {
            code: 'invalid_response'
          })
        if (receipt.status === 'accepted' && receipt.runId) {
          if (returnReceipt) return receipt
          return await this.getRun(receipt.runId, beforeDeadline(options, deadline))
        }
        if (receipt.status === 'failed' || receipt.status === 'interrupted') {
          if (returnReceipt) return receipt
          throw new OpenScienceApiError(receipt.error?.message ?? 'Submission failed.', {
            code: receipt.error?.code ?? 'submission_failed'
          })
        }
        if (receipt.status !== 'pending')
          throw new OpenScienceApiError('Unknown submission status.', { code: 'invalid_response' })
        const sleepOptions = beforeDeadline({ timeoutMs: pollIntervalMs }, deadline)
        await sleepWithSignal(this.sleep, sleepOptions.timeoutMs, signal)
      }
    } catch (error) {
      if (error && typeof error === 'object') error.requestId = requestId
      throw error
    }
  }

  #assertRunUploadInputs(bootstrap) {
    if (!bootstrap.taskCapabilities?.includes('run-upload-inputs'))
      throw new OpenScienceApiError(
        'This server cannot attach exact upload versions to a Run on this connection. Update or use the local service before submitting.',
        { code: 'unsupported_capability' }
      )
  }

  async startRun(request, options) {
    const deadline = Date.now() + resolveRequestTimeout(this.requestTimeoutMs, options?.timeoutMs)
    if (request.otelTraces !== undefined && !options?.requestId) {
      throw new OpenScienceApiError(
        'Per-Run tracing requires a local durable submission with a requestId.',
        { code: 'invalid_request' }
      )
    }
    if (
      !options?.requestId &&
      (request.permissionPrompts === 'none' ||
        request.interactionMode === 'delegate' ||
        request.notebookRuntime !== undefined ||
        request.uploadVersionIds !== undefined)
    ) {
      const bootstrap = await this.health(beforeDeadline(options, deadline))
      if (request.uploadVersionIds !== undefined) this.#assertRunUploadInputs(bootstrap)
      if (
        request.permissionPrompts === 'none' &&
        !bootstrap.taskCapabilities?.includes('permission-prompts-none')
      ) {
        throw new OpenScienceApiError(
          'This Open-Science server does not support unattended permission handling. Update the server before starting this run.',
          { code: 'unsupported_capability' }
        )
      }
      if (
        request.interactionMode === 'delegate' &&
        !bootstrap.taskCapabilities?.includes('task-delegation')
      ) {
        throw new OpenScienceApiError(
          'This server does not support task delegation on this connection.',
          { code: 'unsupported_capability' }
        )
      }
      if (
        request.notebookRuntime !== undefined &&
        !bootstrap.taskCapabilities?.includes('notebook-runtime-selection')
      ) {
        throw new OpenScienceApiError(
          'This server does not support selecting a Notebook runtime for a Task on this connection.',
          { code: 'unsupported_capability' }
        )
      }
    }
    if (options?.requestId) {
      try {
        await this.submitRun(options.requestId, request, beforeDeadline(options, deadline))
        return await this.waitForSubmission(options.requestId, beforeDeadline(options, deadline))
      } catch (error) {
        if (error && typeof error === 'object') error.requestId = options.requestId
        throw error
      }
    }
    return this.request('/api/v1/runs', {
      ...beforeDeadline(options, deadline),
      method: 'POST',
      body: request
    })
  }

  getRun(runId, options) {
    return this.request(`/api/v1/runs/${encodeURIComponent(runId)}`, options)
  }

  cancelRun(runId, options) {
    return this.request(`/api/v1/runs/${encodeURIComponent(runId)}/cancel`, {
      ...options,
      method: 'POST'
    })
  }

  async waitForRun(
    runId,
    { pollIntervalMs = 250, returnOnAttention = false, signal, timeoutMs } = {}
  ) {
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new TypeError('timeoutMs must be a positive number.')
    }
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new TypeError('pollIntervalMs must be a positive number.')
    }
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs
    for (;;) {
      signal?.throwIfAborted()
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new OpenScienceApiError(`Timed out waiting for run ${runId}.`, { code: 'timeout' })
      }
      const remainingMs = deadline === undefined ? undefined : Math.max(1, deadline - Date.now())
      let run
      try {
        run = await this.getRun(runId, {
          signal,
          timeoutMs: Math.min(this.requestTimeoutMs, remainingMs ?? this.requestTimeoutMs)
        })
      } catch (error) {
        signal?.throwIfAborted()
        if (deadline !== undefined && Date.now() >= deadline) {
          throw new OpenScienceApiError(`Timed out waiting for run ${runId}.`, { code: 'timeout' })
        }
        throw error
      }
      if (['completed', 'failed', 'cancelled'].includes(run.status)) return run
      if (run.status !== 'running')
        throw new OpenScienceApiError('Unknown Run status.', { code: 'invalid_response' })
      if (returnOnAttention && (run.attention || run.execution?.status === 'waiting_for_user'))
        return run
      const sleepMs =
        deadline === undefined
          ? pollIntervalMs
          : Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()))
      await sleepWithSignal(this.sleep, sleepMs, signal)
    }
  }

  listArtifacts(sessionId, options) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/artifacts`, options)
  }

  searchLiterature({ query, projectId, offset, limit } = {}, options) {
    return callLiteratureRpc(
      this,
      'literature:search',
      [
        {
          scope: 'library',
          ...(query === undefined ? {} : { query }),
          ...(projectId === undefined ? {} : { projectId }),
          ...(offset === undefined ? {} : { offset }),
          ...(limit === undefined ? {} : { limit })
        }
      ],
      options
    )
  }

  async getLiteratureItem(itemId, options) {
    const item = await callLiteratureRpc(this, 'literature:get', [itemId], options)
    if (!item) {
      throw new OpenScienceApiError(`Literature item not found: ${itemId}`, {
        code: 'literature_item_not_found',
        status: 404
      })
    }
    return item
  }

  async listCitationStyles(options) {
    const result = await callLiteratureRpc(
      this,
      'literature:citation-styles',
      [{ kind: 'list' }],
      options
    )
    return result.styles
  }

  async formatReferences({ itemIds, styleId, locale }, options) {
    try {
      return await callLiteratureRpc(
        this,
        'literature:format-references',
        [{ itemIds, styleId, locale }],
        options
      )
    } catch (error) {
      // The service redacts formatter failures, so identify a missing item only after a failure.
      if (!(error instanceof OpenScienceApiError) || error.code !== 'command-failed') throw error
      for (const itemId of new Set(itemIds)) await this.getLiteratureItem(itemId, options)
      throw error
    }
  }

  searchLiteratureSource(request, options) {
    return callLiteratureRpc(this, 'literature:search-source', [request], options)
  }

  getReferenceMetadata(identifier, options) {
    return callLiteratureRpc(this, 'literature:lookup-metadata', [identifier], options)
  }

  async importLiterature(
    {
      mode,
      content,
      items,
      selectedItemIndexes,
      duplicatePolicy,
      onTrashedMatch,
      collectionId,
      projectId
    },
    options
  ) {
    if (mode !== 'preview' && mode !== 'commit')
      throw new TypeError('Literature import mode must be preview or commit.')
    if (mode === 'preview' && (duplicatePolicy || onTrashedMatch || collectionId || projectId))
      throw new TypeError('Import destinations and duplicate policy require commit mode.')
    const result = await callLiteratureRpc(
      this,
      'literature:import-records',
      [
        {
          mode,
          ...(content === undefined ? { items } : { content }),
          ...(selectedItemIndexes ? { selectedItemIndexes } : {}),
          ...(duplicatePolicy ? { duplicatePolicy } : {}),
          ...(onTrashedMatch ? { onTrashedMatch } : {}),
          ...(collectionId ? { collectionId } : {})
        }
      ],
      options
    ).catch((error) => {
      if (
        error instanceof OpenScienceApiError &&
        error.code === 'command-failed' &&
        error.message === '[literature-import:trashed-match]'
      )
        throw new OpenScienceApiError(error.message, {
          code: 'literature_import_trashed_match',
          status: error.status
        })
      throw error
    })
    const itemIds = result.imported?.itemIds ?? []
    if (projectId && itemIds.length) {
      try {
        await this.setProjectLiterature(projectId, itemIds, true, options)
      } catch (error) {
        // Records are already committed; retrying the import would not repair the Project link.
        const linkError = new OpenScienceApiError(
          `Imported ${itemIds.length} Literature item(s) but could not link them to the Project. Retry the Project link with item IDs: ${itemIds.join(', ')}`,
          { code: 'literature_project_link_failed', status: error?.status }
        )
        linkError.itemIds = itemIds
        throw linkError
      }
    }
    return result
  }

  async createLiteratureItem(identifier, options) {
    const item = await this.getReferenceMetadata(identifier, options)
    return callLiteratureRpc(this, 'literature:transact', [{ kind: 'create-item', item }], options)
  }

  async setProjectLiterature(projectId, itemIds, included, options) {
    for (const batch of literatureBatches(itemIds))
      await callLiteratureRpc(
        this,
        'literature:transact',
        [{ kind: 'set-project-items', projectId, itemIds: batch, included, source: 'library' }],
        options
      )
    return { projectId, itemIds: [...new Set(itemIds)], included }
  }

  createLiteratureCollection({ name, description, parentId }, options) {
    return callLiteratureRpc(
      this,
      'literature:transact',
      [
        {
          kind: 'create-collection',
          name,
          ...(description === undefined ? {} : { description }),
          ...(parentId === undefined ? {} : { parentId })
        }
      ],
      options
    )
  }

  async setCollectionLiterature(collectionId, itemIds, included, options) {
    for (const itemId of new Set(itemIds))
      await callLiteratureRpc(
        this,
        'literature:transact',
        [{ kind: 'set-collection-item', collectionId, itemId, included }],
        options
      )
    return { collectionId, itemIds: [...new Set(itemIds)], included }
  }

  async setLiteratureReadingStatus(itemIds, readingStatus, options) {
    for (const batch of literatureBatches(itemIds))
      await callLiteratureRpc(
        this,
        'literature:transact',
        [{ kind: 'set-reading-status', itemIds: batch, readingStatus }],
        options
      )
    return { itemIds: [...new Set(itemIds)], readingStatus }
  }

  async setLiteratureLifecycle(itemIds, state, options) {
    for (const batch of literatureBatches(itemIds))
      await callLiteratureRpc(
        this,
        'literature:transact',
        [{ kind: 'set-item-lifecycle', itemIds: batch, state }],
        options
      )
    return { itemIds: [...new Set(itemIds)], state }
  }

  generateSessionFilm(scope, options) {
    return this.#sessionFilm('generate', scope, options)
  }

  getSessionFilm(scope, options) {
    return this.#sessionFilm('status', scope, options)
  }

  cancelSessionFilm(scope, options) {
    return this.#sessionFilm('cancel', scope, options)
  }

  exportSessionFilm(scope, options) {
    return this.#sessionFilm('export', scope, options)
  }

  async #sessionFilm(action, { sessionId, ...body }, options) {
    const path = `/api/v1/sessions/${encodeURIComponent(sessionId)}/film/${action}`
    try {
      if (action === 'export') {
        return await this.#downloadResponse(
          path,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
          },
          { timeoutMs: FILM_EXPORT_TIMEOUT_MS, ...options }
        )
      }
      return await this.request(path, { ...options, method: 'POST', body })
    } catch (error) {
      if (
        error instanceof OpenScienceApiError &&
        error.code === 'not_found' &&
        error.status === 404
      )
        throw new OpenScienceApiError(
          'Update the Open-Science service to use Session Film commands.',
          {
            code: 'unsupported_capability',
            status: 404
          }
        )
      throw error
    }
  }

  downloadArtifact(artifactId, options) {
    return this.#downloadResponse(
      `/api/v1/artifacts/${encodeURIComponent(artifactId)}/content`,
      {},
      options
    )
  }

  async #downloadResponse(path, init, { signal, timeoutMs } = {}) {
    const lifecycle = createRequestLifecycle({
      defaultTimeoutMs: this.requestTimeoutMs,
      signal,
      timeoutMs
    })
    try {
      const response = await this.fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: { ...init.headers, authorization: `Bearer ${this.token}` },
        signal: lifecycle.signal
      })
      if (!response.ok) {
        await this.throwResponseError(response)
      }
      return wrapResponseBodyLifecycle(response, lifecycle)
    } catch (error) {
      lifecycle.finalize()
      throw lifecycle.normalizeError(error)
    }
  }

  events({
    idleTimeoutMs = DEFAULT_EVENT_IDLE_TIMEOUT_MS,
    signal,
    WebSocket: WebSocketImpl = globalThis.WebSocket
  } = {}) {
    if (!WebSocketImpl) throw new Error('A WebSocket implementation is required.')
    signal?.throwIfAborted()
    resolveRequestTimeout(DEFAULT_EVENT_IDLE_TIMEOUT_MS, idleTimeoutMs)
    const clientId = `sdk-${globalThis.crypto.randomUUID()}`
    const queue = []
    const waiters = []
    let finished = false
    let failure
    let socket
    let resolveReady
    let rejectReady
    let readySettled = false
    let streamId
    let lastSequence = 0
    let idleTimer
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    // Iteration without awaiting `ready` still receives the same terminal error through `next()`;
    // keep the parallel readiness promise from becoming an unhandled rejection in that usage.
    void ready.catch(() => undefined)

    const flush = () => {
      while (waiters.length && queue.length) waiters.shift().resolve(queue.shift())
      if (!finished || !waiters.length) return
      for (const waiter of waiters.splice(0)) {
        if (failure) waiter.reject(failure)
        else waiter.resolve(undefined)
      }
    }
    const settleReady = (error) => {
      if (readySettled) return
      readySettled = true
      if (error) rejectReady(error)
      else resolveReady()
    }
    const finish = ({ error, closeSocket = false, discardQueue = false } = {}) => {
      if (finished) return
      finished = true
      failure = error
      clearTimeout(idleTimer)
      if (discardQueue) queue.splice(0)
      if (!readySettled) {
        settleReady(
          error ??
            new OpenScienceApiError('Open-Science event stream closed before it was ready.', {
              code: 'event_stream_failed'
            })
        )
      }
      signal?.removeEventListener('abort', abort)
      if (closeSocket) socket?.close()
      flush()
    }
    const fail = (message, code) => {
      finish({
        error: new OpenScienceApiError(message, { code }),
        closeSocket: true,
        discardQueue: true
      })
    }
    const armIdleTimeout = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(
        () =>
          fail(
            `Open-Science event stream timed out after ${idleTimeoutMs} milliseconds.`,
            'timeout'
          ),
        idleTimeoutMs
      )
    }
    const enqueue = (event) => {
      if (queue.length >= MAX_BUFFERED_EVENTS) {
        fail(
          'Open-Science event stream exceeded its buffered event limit.',
          'event_stream_overflow'
        )
        return
      }
      queue.push(event)
      flush()
    }
    const scheduleReconnect = () => {
      void sleepWithSignal(this.sleep, EVENT_RECONNECT_DELAY_MS, signal).then(
        () => {
          if (!finished) connect()
        },
        (error) => {
          if (!finished) finish({ error, discardQueue: true })
        }
      )
    }
    const connect = () => {
      const endpoint = new URL('/api/v1/events', this.baseUrl)
      endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:'
      endpoint.searchParams.set('token', this.token)
      endpoint.searchParams.set('client', clientId)
      endpoint.searchParams.set('liveness', '1')
      endpoint.searchParams.set('eventProtocol', String(TASK_EVENT_STREAM_PROTOCOL_VERSION))
      if (streamId !== undefined) {
        endpoint.searchParams.set('stream', streamId)
        endpoint.searchParams.set('after', String(lastSequence))
      }
      const current = new WebSocketImpl(endpoint)
      socket = current
      let connectionOpened = false
      current.addEventListener('message', (event) => {
        if (finished || socket !== current) return
        armIdleTimeout()
        let parsed
        try {
          parsed = JSON.parse(String(event.data))
        } catch {
          fail(
            'Open-Science event stream returned an invalid message.',
            'event_stream_invalid_message'
          )
          return
        }
        if (parsed?.type === 'connection.heartbeat') return
        if (parsed?.type === 'stream.ready') {
          if (
            parsed.data?.protocolVersion !== TASK_EVENT_STREAM_PROTOCOL_VERSION ||
            typeof parsed.data?.streamId !== 'string' ||
            !Number.isSafeInteger(parsed.data?.latestSequence)
          ) {
            fail(
              'Open-Science event stream returned an invalid message.',
              'event_stream_invalid_message'
            )
            return
          }
          streamId = parsed.data.streamId
          lastSequence = parsed.data.latestSequence
          return
        }
        if (parsed?.type === 'stream.resync-required') {
          if (
            parsed.data?.protocolVersion !== TASK_EVENT_STREAM_PROTOCOL_VERSION ||
            typeof parsed.data?.streamId !== 'string' ||
            !Number.isSafeInteger(parsed.data?.latestSequence)
          ) {
            fail(
              'Open-Science event stream returned an invalid message.',
              'event_stream_invalid_message'
            )
            return
          }
          streamId = parsed.data.streamId
          lastSequence = parsed.data.latestSequence
          enqueue(parsed)
          return
        }
        if (Number.isSafeInteger(parsed?.sequence)) {
          if (parsed.sequence <= lastSequence) return
          lastSequence = parsed.sequence
        }
        enqueue(parsed)
      })
      current.addEventListener('open', () => {
        if (finished || socket !== current) return
        connectionOpened = true
        armIdleTimeout()
        settleReady()
      })
      current.addEventListener('error', () => {
        if (finished || socket !== current) return
        if (!readySettled) {
          fail('Open-Science event stream failed.', 'event_stream_failed')
        } else {
          current.close()
        }
      })
      current.addEventListener('close', (event) => {
        if (finished || socket !== current) return
        if (!connectionOpened && !readySettled) {
          finish({
            error: new OpenScienceApiError(
              'Open-Science event stream closed before it was ready.',
              { code: 'event_stream_failed' }
            ),
            discardQueue: true
          })
          return
        }
        if (NORMAL_EVENT_STREAM_CLOSE_CODES.has(event.code)) {
          finish()
          return
        }
        if (FAILED_EVENT_STREAM_CLOSE_CODES.has(event.code)) {
          finish({
            error: new OpenScienceApiError(
              event.code === 1008
                ? 'Open-Science event stream access was revoked.'
                : 'Open-Science event stream closed permanently.',
              { code: 'event_stream_failed' }
            ),
            discardQueue: true
          })
          return
        }
        scheduleReconnect()
      })
    }
    const abort = () => {
      if (!readySettled) {
        finish({ error: signal.reason, closeSocket: true, discardQueue: true })
      } else {
        finish({ closeSocket: true })
      }
    }
    signal?.addEventListener('abort', abort, { once: true })
    armIdleTimeout()
    connect()

    return {
      ready,
      [Symbol.asyncIterator]() {
        return this
      },
      async next() {
        if (queue.length) return { value: queue.shift(), done: false }
        if (finished) {
          if (failure) throw failure
          return { value: undefined, done: true }
        }
        const value = await new Promise((resolve, reject) => waiters.push({ resolve, reject }))
        return value === undefined ? { value: undefined, done: true } : { value, done: false }
      },
      async return() {
        finish({ closeSocket: true })
        return { value: undefined, done: true }
      }
    }
  }

  async request(path, { method = 'GET', body, idempotencyKey, signal, timeoutMs } = {}) {
    const headers = {
      authorization: `Bearer ${this.token}`,
      accept: 'application/json'
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey
    return withRequestTimeout(
      { defaultTimeoutMs: this.requestTimeoutMs, signal, timeoutMs },
      async (requestSignal) => {
        const response = await this.fetch(`${this.baseUrl}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: requestSignal
        })
        if (!response.ok) await this.throwResponseError(response)
        const payload = await response.json()
        return payload.data
      }
    )
  }

  async throwResponseError(response) {
    let error
    try {
      error = (await response.json()).error
    } catch {
      error = undefined
    }
    throw new OpenScienceApiError(
      error?.message ?? `Open-Science request failed (${response.status}).`,
      {
        code: error?.code,
        status: response.status,
        correlationId: response.headers.get('x-correlation-id')
      }
    )
  }
}

export const connectToOpenScience = async ({
  configRoot,
  env,
  fetch,
  requestTimeoutMs,
  signal,
  validateService
} = {}) => {
  let client
  let connectedBootstrap
  let lastError
  await findServiceState({
    override: configRoot,
    env,
    accept: async (state) => {
      signal?.throwIfAborted()
      try {
        const candidate = new OpenScienceClient({
          baseUrl: `http://127.0.0.1:${state.port}`,
          token: await readWebToken(state.configRoot),
          fetch,
          requestTimeoutMs
        })
        const bootstrap = await candidate.health({ signal })
        connectedBootstrap = bootstrap
        candidate.configRoot = state.configRoot
        try {
          const owner = await requestServiceLifetime(state.configRoot, 'status', fetch, signal)
          if (owner?.pid && owner.lifetime?.generation)
            candidate.serviceInstance = {
              pid: owner.pid,
              port: state.port,
              generation: owner.lifetime.generation
            }
        } catch {
          // Read-only MCP evidence is optional; an unverifiable owner must not block the SDK call.
        }
        client = candidate
        return true
      } catch (error) {
        signal?.throwIfAborted()
        // A stale candidate must not hide an earlier authorization or configuration failure.
        const transportCode = error?.cause?.code ?? error?.code
        if (transportCode !== 'ECONNREFUSED') lastError = error
        return false
      }
    }
  })
  if (!client) {
    if (lastError) throw lastError
    throw new OpenScienceApiError(
      'Open-Science is not running. Open the App or start the local service with "open-science start".',
      {
        code: 'daemon_unavailable'
      }
    )
  }
  await validateService?.(connectedBootstrap, client.configRoot)
  return client
}
