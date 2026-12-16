/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { OpenScienceApiError } from './index.mjs'
import { verifyServiceConfigRoot } from './runtime-control.mjs'
import {
  assertServiceVersion,
  authenticatedBackendVersion,
  observeCliInstallation
} from './upgrade-diagnostics.mjs'

const cliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url))

export const prepareBuiltinBrowser = async (client, target, options) => {
  const origin = URL.parse(client.baseUrl)
  if (
    !client.configRoot ||
    origin?.protocol !== 'http:' ||
    origin.hostname !== '127.0.0.1' ||
    origin.username ||
    origin.password
  ) {
    throw new OpenScienceApiError(
      'Opening a built-in browser requires a local Profile connection.',
      {
        code: 'browser_unavailable'
      }
    )
  }
  const health = await client.health(options)
  try {
    await verifyServiceConfigRoot(client.configRoot, health.configRoot)
  } catch {
    throw new OpenScienceApiError('The running service could not confirm this Profile.', {
      code: 'service_identity_unverified'
    })
  }
  let handoff
  try {
    handoff = await client.request('/api/v1/builtin-browser', {
      ...options,
      method: 'POST',
      body: target
    })
  } catch (error) {
    if (error?.status === 404 && (!error.code || error.code === 'not_found')) {
      throw new OpenScienceApiError(
        'The running service does not support built-in browser opening.',
        {
          code: 'unsupported_capability'
        }
      )
    }
    throw error
  }
  const url = typeof handoff?.url === 'string' ? URL.parse(handoff.url) : null
  if (
    !url ||
    url.origin !== origin.origin ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== '/browser-login' ||
    url.searchParams.size !== 1 ||
    !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('ticket') ?? '') ||
    typeof handoff.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(handoff.expiresAt))
  ) {
    throw new OpenScienceApiError('The service returned an invalid browser handoff.', {
      code: 'browser_unavailable'
    })
  }
  return { status: 'host_open_required', url: url.href, expiresAt: handoff.expiresAt }
}

export const authenticatedSessionUrl = async (client, request, options) => {
  const url = new URL('/', client.baseUrl)
  if (
    !client.configRoot ||
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.username ||
    url.password ||
    !client.token
  ) {
    throw new OpenScienceApiError('Opening a Session requires a local Profile connection.', {
      code: 'browser_unavailable'
    })
  }
  const health = await client.health(options)
  try {
    await verifyServiceConfigRoot(client.configRoot, health.configRoot)
  } catch {
    throw new OpenScienceApiError('The running service could not confirm this Profile.', {
      code: 'service_identity_unverified'
    })
  }
  const installation = options?.installation ?? (await observeCliInstallation())
  const profile = client.configRoot
  const backendVersion = authenticatedBackendVersion(health)
  assertServiceVersion({ profile, backendVersion, installation })
  const missingCapability = () => {
    const message =
      'The selected service does not provide the Session browser capability. Check the selected installation and restart the matching backend when safe.'
    return Object.assign(new Error(message), {
      code: 'session_browser_capability_missing',
      details: {
        code: 'session_browser_capability_missing',
        category: 'deployment',
        profile,
        message,
        requiresUser: true,
        retryable: false,
        next: [{ action: 'get_service_status' }],
        backendVersion,
        installationVersion: installation.version
      }
    })
  }
  if (health.rpcProtocolVersion !== undefined && health.rpcProtocolVersion !== 1)
    throw missingCapability()
  let target
  try {
    target = await client.getSessionUrl(request, options)
  } catch (error) {
    if (error?.status === 404 && (!error.code || error.code === 'not_found'))
      throw missingCapability()
    throw error
  }
  if (target.projectId !== request.projectId || target.sessionId !== request.sessionId)
    throw new OpenScienceApiError('The service returned a different Project or Session.', {
      code: 'state_conflict'
    })
  url.searchParams.set('token', client.token)
  url.searchParams.set('project', target.projectId)
  url.searchParams.set('session', target.sessionId)
  options?.signal?.throwIfAborted()
  return url
}

export const openBrowser = (url) => {
  const [command, args] =
    process.platform === 'win32'
      ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]]
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 8_000, windowsHide: true }, (error) => resolve(!error))
  })
}

export const providerTerminalAction = (
  profile,
  draft,
  providerId,
  { protocol, endpoint },
  handoffId
) => {
  const argv = [
    cliPath,
    'provider',
    'setup',
    providerId,
    '--protocol',
    protocol,
    // The draft has no secrets. Encoding avoids shell interpretation of model names and URLs.
    '--draft',
    Buffer.from(
      JSON.stringify({ ...draft, expectedEndpoint: endpoint, handoffId }),
      'utf8'
    ).toString('base64url'),
    '--profile',
    profile
  ]
  const windows = process.platform === 'win32'
  const quote = (arg) =>
    `'${windows ? arg.replace(/['\u2018\u2019]/g, '$&$&') : arg.replaceAll("'", "'\\''")}'`
  return {
    action: 'enter_provider_credential',
    owner: 'user',
    executable: process.execPath,
    argv,
    shell: windows ? 'powershell' : 'posix',
    command: `${windows ? '& ' : ''}${[process.execPath, ...argv].map(quote).join(' ')}`,
    target: { profile, ...draft, providerId, protocol, endpoint },
    verify: { action: 'list_providers', arguments: { framework: draft.framework } },
    ...(handoffId ? { handoffId } : {})
  }
}

export const computeHostKeyRecovery = (
  code,
  { sshAlias, username, port, providerId } = {},
  { afterVerification }
) => {
  if (code !== 'host_key_unknown' && code !== 'host_key_changed') return undefined
  const instructions = [
    ...(code === 'host_key_changed'
      ? ['Confirm the key rotation with the server administrator before updating known_hosts.']
      : []),
    'Get the expected SHA-256 fingerprint for the offered key type from a trusted server console or administrator.',
    'Compare it with the fingerprint shown by SSH in your terminal for the same address or alias and port. Confirm trust only if they match.'
  ]
  // Only build a copyable command from known, shell-safe target fields. Retain the alias so
  // OpenSSH uses the same Host entry, including HostKeyAlias and UserKnownHostsFile.
  const ssh = [
    '-o',
    'StrictHostKeyChecking=ask',
    '-o',
    'PreferredAuthentications=none',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none'
  ]
  const knownTarget =
    typeof sshAlias === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u.test(sshAlias) &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535 &&
    (username === undefined ||
      (typeof username === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,255}$/u.test(username)))
  const terminal = knownTarget
    ? {
        executable: 'ssh',
        argv: [...ssh, '-p', String(port), ...(username ? ['-l', username] : []), sshAlias]
      }
    : undefined
  if (!terminal && providerId)
    instructions.push(
      'Find the matching host in list_compute_hosts and use its SSH alias and effective port.'
    )
  if (terminal)
    instructions.push(
      'This SSH command checks the host key without trying password authentication. Permission denied afterward is expected.'
    )
  instructions.push(
    afterVerification.newHandoff
      ? 'After the user confirms trust, request a new handoff with fresh handoffId and operationId. For an existing host, re-read its current revision.'
      : 'After the user confirms trust, test the same Compute Host again.'
  )
  return {
    code,
    action: 'verify_ssh_host_key',
    owner: 'user',
    requiresUser: true,
    retryable: false,
    message: instructions.join(' '),
    ...(terminal ? { terminal } : {}),
    ...(!terminal && providerId ? { discovery: { action: 'list_compute_hosts', providerId } } : {}),
    afterVerification
  }
}

export const setupAction = ({ code, argv }, profile, framework, keylessKiloAvailable) => {
  const runtime = code.startsWith('runtime_')
  const prepare = runtime && framework
  const login =
    framework === 'codex' && argv?.[0] === 'codex' && argv[1] === 'login' && argv[2] === '--force'
  const choose = !runtime && code === 'provider_missing' && !login
  const action = prepare
    ? 'prepare_runtime'
    : login
      ? 'provider_login'
      : choose
        ? 'choose_provider'
        : runtime
          ? 'list_runtimes'
          : 'list_providers'
  return {
    code,
    action,
    owner: login || choose ? 'user' : 'agent',
    requiresUser: Boolean(login || choose),
    retryable: false,
    message: prepare
      ? 'Prepare this selected Agent runtime through Open-Science.'
      : login
        ? 'Report Codex sign-in in Open-Science Settings > Model. For an authorized sign-in, use the installed command or the same-profile Web handoff if needed. The user completes consent.'
        : choose
          ? 'List the available providers and ask the user which provider and model to use.'
          : runtime
            ? 'List the available runtimes and report what needs setup. The manual location is Settings > Agent.'
            : 'Use list_providers to inspect the selected provider and model. The manual location is Settings > Model.',
    ...(prepare ? { arguments: { framework } } : {}),
    ...(!runtime && !login ? { discovery: { capability: 'list_providers' } } : {}),
    ...(choose && framework && keylessKiloAvailable
      ? {
          options: [
            {
              label: 'Kilo Gateway (free, no API key)',
              capability: 'configure_provider',
              arguments: { provider: 'kilo-free', framework }
            }
          ]
        }
      : {}),
    ...(login
      ? {
          executable: process.execPath,
          argv: [cliPath, 'codex', 'login', '--force', ...(profile ? ['--profile', profile] : [])],
          web: { capability: 'open_setup' }
        }
      : {}),
    verify: { capability: 'get_setup_status', ...(profile ? { profile } : {}) }
  }
}

export const projectSubmissionReceipt = (receipt, profile) => {
  if (receipt.status === 'pending') {
    return {
      ...receipt,
      next: [{ action: 'wait_submission', requestId: receipt.requestId }]
    }
  }
  if (receipt.status !== 'failed' || receipt.error?.code !== 'provider_auth_required')
    return receipt
  const { code } = receipt.error
  return {
    ...receipt,
    error: {
      code,
      message:
        'The model provider requires authentication. Inspect the selected provider and ask the user to reauthenticate, then recheck setup. This request did not start a Run and will not be replayed.',
      owner: 'user',
      requiresUser: true,
      retryable: false,
      next: [
        {
          ...setupAction({ code }, profile),
          owner: 'user',
          requiresUser: true
        }
      ]
    }
  }
}
