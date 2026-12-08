/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readMcpGroupStatus } from './agent-mcp-readiness.mjs'
import { verifyServiceConfigRoot } from './runtime-control.mjs'

const cliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const packageRoot = dirname(cliPath)
const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-([\da-z.-]+))?(?:\+[\da-z.-]+)?$/i
const validVersion = (value) =>
  typeof value === 'string' && versionPattern.test(value) ? value : null

export const readCliInstallation = async () => {
  const development =
    basename(packageRoot) === 'open-science' &&
    basename(dirname(packageRoot)) === 'packages' &&
    existsSync(join(packageRoot, '../../src/main/node-entry.ts'))
  const manifestPath = join(development ? join(packageRoot, '../..') : packageRoot, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const version = validVersion(manifest.version)
  if (manifest.name !== (development ? 'open-science' : '@aipoch/open-science') || !version)
    throw new Error(`Invalid Open-Science CLI metadata: ${manifestPath}`)
  const modules = dirname(dirname(packageRoot))
  const npm = basename(dirname(packageRoot)) === '@aipoch' && basename(modules) === 'node_modules'
  const kind = development
    ? 'development'
    : npm
      ? packageRoot.split(sep).includes('_npx')
        ? 'npx-cache'
        : 'npm'
      : 'standalone'
  return {
    version,
    development,
    kind,
    cliPath,
    nodePath: process.execPath,
    packageRoot,
    ...(kind === 'npm'
      ? {
          prefix:
            basename(dirname(modules)) === 'lib' ? dirname(dirname(modules)) : dirname(modules)
        }
      : {})
  }
}

export const observeCliInstallation = () =>
  readCliInstallation().catch(() => ({
    kind: 'unknown',
    version: null,
    cliPath,
    nodePath: process.execPath
  }))

export const authenticatedBackendVersion = (bootstrap) =>
  validVersion(bootstrap?.appVersion) ?? validVersion(bootstrap?.version)

export const compareVersions = (local, running) => {
  const left = versionPattern.exec(local ?? '')
  const right = versionPattern.exec(running ?? '')
  if (!left || !right) return 'unknown'
  const order = (a, b) => (a === b ? 0 : a < b ? -1 : 1)
  let comparison =
    [1, 2, 3].map((index) => order(BigInt(left[index]), BigInt(right[index]))).find(Boolean) ?? 0
  if (!comparison && left[4] !== right[4]) {
    if (!left[4] || !right[4]) comparison = left[4] ? -1 : 1
    else {
      const a = left[4].split('.')
      const b = right[4].split('.')
      for (let index = 0; index < Math.max(a.length, b.length); index++) {
        if (a[index] === b[index]) continue
        if (a[index] === undefined || b[index] === undefined) {
          comparison = a[index] === undefined ? -1 : 1
        } else {
          const numericA = /^\d+$/.test(a[index])
          const numericB = /^\d+$/.test(b[index])
          comparison =
            numericA && numericB
              ? order(BigInt(a[index]), BigInt(b[index]))
              : numericA !== numericB
                ? numericA
                  ? -1
                  : 1
                : order(a[index], b[index])
        }
        break
      }
    }
  }
  return comparison > 0 ? 'backend_older' : comparison < 0 ? 'backend_newer' : 'matching'
}

const versionAction = (compatibility, profile, installation) => {
  if (compatibility === 'backend_older')
    return {
      action: 'restart_service',
      profile,
      executable: installation.nodePath,
      argv: [installation.cliPath, 'restart', ...(profile ? ['--profile', profile] : []), '--json']
    }
  if (compatibility === 'backend_newer')
    return { action: 'update_client', profile, cliPath: installation.cliPath }
}

const missingFor = (requirements, available) => {
  if (!Array.isArray(requirements) || !Array.isArray(available)) return undefined
  const missing = [...new Set(requirements.filter((name) => !available.includes(name)))]
  return missing.length ? missing : []
}

const missingForBackend = (requirements, backend) => {
  const applicable =
    (backend?.platform ?? 'win32') === 'win32'
      ? requirements
      : requirements?.filter((name) => name !== 'notebook-network-protection-setup')
  return missingFor(applicable, backend?.capabilities ?? backend?.authenticatedCapabilities)
}

const registryLatest = async (signal, fetch = globalThis.fetch) => {
  try {
    const deadline = AbortSignal.timeout(3_000)
    const response = await fetch('https://registry.npmjs.org/@aipoch%2fopen-science/latest', {
      headers: { accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      redirect: 'error'
    })
    if (!response.ok) return { status: 'unavailable' }
    const latest = validVersion((await response.json())?.version)
    if (latest) return { status: 'available', latest }
  } catch {
    signal?.throwIfAborted()
  }
  return { status: 'unavailable' }
}

export const describeUpgradeStatus = async ({
  service,
  installation,
  capabilityDigests,
  capabilityRequirements,
  checkUpdates,
  signal,
  registryFetch
}) => {
  installation ??= await observeCliInstallation()
  const { status, profile } = service
  const running = status === 'running'
  const backend = {
    status,
    version: running ? (service.authenticatedVersion ?? null) : null,
    instance: running && service.verifiedInstance ? service.verifiedInstance : null,
    capabilities: running ? (service.authenticatedCapabilities ?? null) : null,
    platform: running ? service.platform : undefined
  }
  if (running && service.restartAdmission) backend.restartAdmission = service.restartAdmission
  const compatibility = compareVersions(installation.version, backend.version)
  const [readiness, registry] = await Promise.all([
    readMcpGroupStatus({
      configRoot: profile,
      version: installation.version,
      capabilityDigests,
      missingCapabilities: Object.fromEntries(
        Object.entries(capabilityRequirements ?? {}).flatMap(([group, requirements]) => {
          const missing = missingForBackend(requirements, backend)
          return missing?.length ? [[group, missing]] : []
        })
      ),
      serviceInstance: backend.instance
    }),
    checkUpdates ? registryLatest(signal, registryFetch) : { status: 'unchecked' }
  ])
  const next = []
  const recovery = versionAction(compatibility, profile, installation)
  if (recovery) next.push(recovery)
  if (installation.kind === 'npx-cache')
    next.push({ action: 'check_mcp_launcher_version', profile, cliPath: installation.cliPath })
  const mcp = Object.fromEntries(
    Object.entries(readiness.groups).map(([group, observed]) => [
      group,
      {
        ...observed,
        ...(observed.next
          ? {
              next: observed.next.map((hint) => ({
                ...hint,
                command: installation.nodePath,
                args: [installation.cliPath, ...hint.args]
              }))
            }
          : {})
      }
    ])
  )
  return {
    profile,
    installation,
    backend,
    mcp: { ...readiness, groups: mcp },
    compatibility,
    registry,
    next
  }
}

export const assertServiceVersion = ({
  profile,
  backendVersion,
  installation,
  loadedVersion,
  requiredCapabilities,
  backendCapabilities,
  backendPlatform
}) => {
  const compatibility = compareVersions(installation.version, backendVersion)
  const loadedCompatibility = compareVersions(loadedVersion, backendVersion)
  const missingCapabilities =
    missingForBackend(requiredCapabilities, {
      capabilities: backendCapabilities,
      platform: backendPlatform
    }) ?? []
  const action = versionAction(compatibility, profile, installation)
  const reconnect = loadedCompatibility !== 'matching' && loadedCompatibility !== 'unknown'
  if (!action && !reconnect && !missingCapabilities.length) return
  const capabilityAction = {
    action: 'update_backend',
    profile,
    cliPath: installation.cliPath
  }
  const message = action
    ? `Running Open-Science backend ${backendVersion} differs from the selected installation ${installation.version}. ${compatibility === 'backend_older' ? 'Check this Profile and restart the backend when safe.' : 'Update the host’s CLI/MCP installation.'}`
    : reconnect
      ? `This MCP process loaded Open-Science ${loadedVersion}, but the running backend is ${backendVersion}. Reload the three Open-Science MCP servers in this host.`
      : `The running Open-Science backend does not advertise the capabilities required by this MCP group. Update the backend, then reload the group.`
  throw Object.assign(new Error(message), {
    code:
      missingCapabilities.length && !action && !reconnect
        ? 'service_capability_missing'
        : 'service_version_mismatch',
    details: {
      code:
        missingCapabilities.length && !action && !reconnect
          ? 'service_capability_missing'
          : 'service_version_mismatch',
      category: 'deployment',
      message,
      profile,
      requiresUser: true,
      retryable: false,
      next: [
        ...(action ? [action] : []),
        ...(reconnect ? [{ action: 'reload_mcp_groups', owner: 'host', profile }] : []),
        ...(missingCapabilities.length ? [capabilityAction] : [])
      ],
      backendVersion,
      installationVersion: installation.version,
      ...(missingCapabilities.length ? { missingCapabilities } : {}),
      ...(loadedVersion ? { loadedVersion } : {})
    }
  })
}

export const validateConnectedService = async (
  bootstrap,
  profile,
  loadedVersion,
  requiredCapabilities
) => {
  if (!bootstrap?.configRoot) return
  await verifyServiceConfigRoot(profile, bootstrap.configRoot)
  assertServiceVersion({
    profile,
    backendVersion: authenticatedBackendVersion(bootstrap),
    installation: await observeCliInstallation(),
    loadedVersion,
    requiredCapabilities,
    backendCapabilities: bootstrap.taskCapabilities,
    backendPlatform: bootstrap.platform
  })
}
