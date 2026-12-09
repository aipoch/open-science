/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { candidateConfigRoots, findServiceState, readWebToken } from './config-root.mjs'
import { requestServiceLifetime, verifyServiceConfigRoot } from './runtime-control.mjs'
import { authenticatedBackendVersion } from './upgrade-diagnostics.mjs'

export const hasHostNodeShim = (nodeOptions = '') =>
  /(?:^|[\\/\s="'])(?:genie-safe-delete|safe-delete-bulk-guard|node-safe-delete-shim)\.cjs(?=["'\s]|$)|[\\/]sandbox-center-runtime-kit[\\/]shim[\\/]node-language-shim\.cjs(?=["'\s]|$)/i.test(
    nodeOptions
  )

export const requireStandaloneStartupHandoff = ({ configRoot, operation = 'start' } = {}) => {
  // A WorkBuddy/CodeBuddy tool subprocess can outlive its task but keep the task's sandbox hooks.
  // Preserve those protections and hand off before launching a persistent backend or stopping one.
  if (
    process.env.CODEBUDDY_SANDBOX_BROKER_TOOL_CALL_ID ||
    process.env.CODEBUDDY_SAFE_DELETE_BULK_GUARD ||
    hasHostNodeShim(process.env.NODE_OPTIONS)
  ) {
    const command = ['start', 'restart', 'stop'].includes(operation) ? operation : 'start'
    const cliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url))
    const argv = [
      cliPath,
      command,
      ...(command === 'stop' ? [] : ['--no-open']),
      ...(configRoot ? ['--profile', configRoot] : [])
    ]
    throw Object.assign(
      new Error(
        'This WorkBuddy or CodeBuddy command runs in a task sandbox. Use the host-managed Core MCP or run the command in your own terminal for the same Profile.'
      ),
      {
        code: 'host_service_start_requires_handoff',
        next: [{ action: 'reload_mcp_groups', owner: 'host' }],
        handoff: {
          action: 'run_terminal',
          owner: 'user',
          executable: process.execPath,
          argv
        }
      }
    )
  }
}

const isAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

const serviceInstance = (state) => ({
  pid: state.pid,
  port: state.port,
  ...(typeof state.generation === 'string' ? { generation: state.generation } : {}),
  ...(typeof state.startedAt === 'string' ? { startedAt: state.startedAt } : {}),
  ...(typeof state.appVersion === 'string' ? { appVersion: state.appVersion } : {})
})

const serviceIdentity = (state) => ({
  pid: state.pid,
  port: state.port,
  ...(typeof state.generation === 'string' ? { generation: state.generation } : {})
})

const sameServiceInstance = (observed, current) =>
  observed?.pid === current.pid &&
  observed?.port === current.port &&
  (observed?.generation === undefined ||
    current.generation === undefined ||
    observed.generation === current.generation)

const checkHealth = async (state, { fetch = globalThis.fetch, signal } = {}) => {
  if (!fetch) throw new Error('A Fetch implementation is required.')
  const token = await readWebToken(state.configRoot)
  const response = await fetch(`http://127.0.0.1:${state.port}/api/bootstrap`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(1500)])
      : AbortSignal.timeout(1500),
    redirect: 'error'
  })
  if (!response.ok) throw new Error(`Service health check failed (HTTP ${response.status}).`)
  const bootstrap = await response.json()
  if (bootstrap?.configRoot) await verifyServiceConfigRoot(state.configRoot, bootstrap.configRoot)
  return bootstrap
}

const hasUnreadableOwnerRecord = async (configRoot) => {
  if (!configRoot) return false
  try {
    JSON.parse(await readFile(join(configRoot, 'runtime-owner.json'), 'utf8'))
  } catch (error) {
    return error?.code !== 'ENOENT'
  }
  try {
    await requestServiceLifetime(configRoot, 'status', async () => Response.json({}))
  } catch (error) {
    return error instanceof Error && error.message === 'The local service owner record is invalid.'
  }
  return false
}

const profileReadFailure = (profile, instance, message) => ({
  status: 'unconfirmed',
  profile,
  instance,
  lifetime: 'unknown',
  reason: 'profile_read_failed',
  message,
  next: [{ action: 'check_profile' }]
})

export const getServiceStatus = async ({ configRoot, fetch, signal } = {}) => {
  const state = await findServiceState({ override: configRoot })
  for (const root of state ? [state.configRoot] : candidateConfigRoots({ override: configRoot })) {
    if (await hasUnreadableOwnerRecord(root))
      return profileReadFailure(
        root,
        null,
        'The selected Profile owner record could not be read. Check its contents before retrying.'
      )
  }
  if (!state)
    return {
      status: 'stopped',
      profile: configRoot,
      instance: null,
      next: [{ action: 'start_service' }]
    }

  const instance = serviceInstance(state)
  if (!isAlive(state.pid))
    return {
      status: 'stopped',
      profile: state.configRoot,
      instance,
      reason: 'process_not_running',
      next: [{ action: 'start_service' }]
    }

  try {
    const bootstrap = await checkHealth(state, { fetch, signal })
    let owner
    try {
      owner = await requestServiceLifetime(state.configRoot, 'status', fetch, signal)
    } catch {
      if (await hasUnreadableOwnerRecord(state.configRoot))
        return profileReadFailure(
          state.configRoot,
          instance,
          'The Profile owner record could not be read. Check its contents before restarting the service.'
        )
    }
    signal?.throwIfAborted()
    const lifetime = owner?.lifetime
    const lifetimeMatches =
      lifetime &&
      owner.pid === instance.pid &&
      (instance.generation === undefined || instance.generation === lifetime.generation)
    const version = bootstrap?.configRoot ? authenticatedBackendVersion(bootstrap) : null
    const capabilities = Array.isArray(bootstrap?.taskCapabilities)
      ? bootstrap.taskCapabilities.filter((name) => typeof name === 'string')
      : undefined
    return {
      status: 'running',
      profile: state.configRoot,
      instance,
      lifetime: lifetimeMatches
        ? {
            version: lifetime.version,
            generation: lifetime.generation,
            apps: lifetime.apps,
            explicit: lifetime.explicit,
            stopping: lifetime.stopping
          }
        : 'unknown',
      ...(version ? { version, authenticatedVersion: version } : {}),
      ...(lifetimeMatches
        ? {
            verifiedInstance: {
              pid: owner.pid,
              port: instance.port,
              generation: lifetime.generation
            }
          }
        : {}),
      ...(lifetimeMatches && typeof owner.restartAdmission === 'string'
        ? { restartAdmission: owner.restartAdmission }
        : {}),
      ...(lifetimeMatches && (owner.launch === 'cli' || owner.launch === 'desktop')
        ? { launch: owner.launch }
        : {}),
      ...(capabilities ? { taskCapabilities: capabilities } : {}),
      ...(bootstrap?.configRoot && capabilities ? { authenticatedCapabilities: capabilities } : {}),
      ...(bootstrap?.configRoot && typeof bootstrap.platform === 'string'
        ? { platform: bootstrap.platform }
        : {})
    }
  } catch (error) {
    return {
      status: 'unconfirmed',
      profile: state.configRoot,
      instance,
      lifetime: 'unknown',
      reason: 'process_unreachable',
      message: error instanceof Error ? error.message : String(error),
      next: [{ action: 'get_service_status' }]
    }
  }
}

export const startService = async ({ signal, start } = {}) => {
  if (typeof start !== 'function') {
    throw Object.assign(new Error('Explicit service startup is unavailable in this entry point.'), {
      code: 'unsupported_capability'
    })
  }
  const result = await start(signal)
  const profile = typeof result === 'string' ? result : result?.configRoot
  if (typeof profile !== 'string' || !profile)
    throw new Error('Explicit startup did not return a service Profile.')
  return {
    status: 'running',
    profile,
    started: typeof result === 'object' ? result.started !== false : true,
    ...(typeof result === 'object' && result?.state
      ? { instance: serviceInstance(result.state) }
      : {}),
    next: [{ action: 'get_service_status' }]
  }
}

export const stopService = async ({
  configRoot,
  mode,
  instance,
  requireIdle,
  signal,
  stop
} = {}) => {
  requireStandaloneStartupHandoff({ configRoot, operation: 'stop' })
  if (mode !== 'normal' && mode !== 'force')
    throw Object.assign(new Error('Stop mode must be normal or force.'), {
      code: 'invalid_request'
    })
  if (
    !instance ||
    !Number.isInteger(instance.pid) ||
    instance.pid <= 0 ||
    !Number.isInteger(instance.port) ||
    instance.port <= 0
  )
    throw Object.assign(new Error('A current service instance (PID and port) is required.'), {
      code: 'invalid_request'
    })
  if (mode === 'force' && !instance.generation)
    throw Object.assign(new Error('Force stop requires the observed service generation.'), {
      code: 'invalid_request'
    })
  const state = await findServiceState({ override: configRoot })
  if (!state || !isAlive(state.pid)) return { status: 'already-stopped', mode, instance: null }
  if (typeof stop !== 'function')
    throw Object.assign(
      new Error('Explicit service shutdown is unavailable in this entry point.'),
      {
        code: 'unsupported_capability'
      }
    )
  const current = serviceIdentity(state)
  if (!sameServiceInstance(instance, current))
    throw Object.assign(new Error('The observed service instance is no longer current.'), {
      code: 'state_conflict',
      status: 409
    })
  return stop({
    mode,
    instance:
      (requireIdle || mode === 'force') && instance.generation
        ? { ...current, generation: instance.generation }
        : current,
    requireIdle: requireIdle === true,
    signal
  })
}
