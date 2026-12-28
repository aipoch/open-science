import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32
} from 'node:path'

import type { PackageMirror } from '../../shared/mirror'
import { validateCustomAllowedDomain } from '../../shared/notebook-network'
import { defaultSpawn } from './environment-process'
import {
  environmentChildCleanup,
  packageProcessTreeTerminated,
  retainEnvironmentChildCleanup,
  type InstallSpawn
} from '@aipoch/environment'
import type { InstallRequest } from '../../shared/notebook-env'
import { assertProcessTreeSupport, terminateProcessTree } from '../process-tree'
import { buildNotebookKernelEnvironment, PIP_TRANSPORT_ENV_KEYS } from '@aipoch/environment'
import { NotebookFolderPermissionsChangedError } from '../../shared/local-fs'
import type { NotebookProcessSandbox } from './process-sandbox'
import { kernelExecutableReadRoot } from './kernel-executable-read-root'

type PackageProcessSandboxOptions = Readonly<{
  processSandbox: NotebookProcessSandbox
  request: InstallRequest
  runtimeRoot: string
  storageRoot: string
  mirror?: PackageMirror
  interpreter?: Readonly<{ command: string; condaPrefix?: string; library?: string }>
  platform?: NodeJS.Platform
  terminateTree?: typeof terminateProcessTree
}>

const packageMirrorHosts = (mirror: PackageMirror | undefined): string[] => {
  const hosts = [mirror?.condaChannel, mirror?.pypiIndex, mirror?.cranMirror].flatMap((value) => {
    const hasAsciiWhitespaceOrControl = [...(value ?? '')].some((character) => {
      const codePoint = character.codePointAt(0) ?? 0
      return codePoint <= 0x20 || codePoint === 0x7f
    })
    if (!value || hasAsciiWhitespaceOrControl) return []
    try {
      const url = new URL(value)
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
        return []
      }
      const normalized = validateCustomAllowedDomain(url.hostname)
      return normalized.ok ? [normalized.hostname] : []
    } catch {
      return []
    }
  })
  return [...new Set(hosts)]
}

const PACKAGE_ENV_KEYS = [
  'CONDA_PKGS_DIRS',
  'CONDA_ENVS_PATH',
  'MAMBA_ROOT_PREFIX',
  'HOME',
  'USERPROFILE',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'R_USER',
  'R_LIBS_USER',
  'PYTHONNOUSERSITE',
  'CONDA_SSL_VERIFY',
  'SSL_CERT_FILE',
  'REQUESTS_CA_BUNDLE',
  ...PIP_TRANSPORT_ENV_KEYS,
  'CURL_CA_BUNDLE',
  'CONDA_PREFIX',
  'VIRTUAL_ENV',
  'POETRY_VIRTUALENVS_CREATE',
  'UV_PROJECT_ENVIRONMENT',
  'UV_PYTHON_DOWNLOADS',
  'OPEN_SCIENCE_NOTEBOOK_CACHE_DIR',
  'UV_CACHE_DIR',
  'HF_HUB_CACHE',
  'HF_DATASETS_CACHE',
  'HF_XET_CACHE',
  'HF_ASSETS_CACHE',
  'TORCH_HOME',
  'TORCHINDUCTOR_CACHE_DIR',
  'TORCH_EXTENSIONS_DIR',
  'PYTORCH_KERNEL_CACHE_PATH',
  'TRITON_CACHE_DIR',
  'NUMBA_CACHE_DIR',
  'MPLCONFIGDIR',
  'R_USER_CACHE_DIR'
] as const

const PACKAGE_WRITE_PATH_KEYS = [
  'CONDA_PKGS_DIRS',
  'MAMBA_ROOT_PREFIX',
  'OPEN_SCIENCE_NOTEBOOK_CACHE_DIR'
] as const

const packageEnvironment = (
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): NodeJS.ProcessEnv => {
  const env = buildNotebookKernelEnvironment(platform, source)
  const packageSource =
    platform === 'win32'
      ? Object.fromEntries(Object.entries(source).map(([key, value]) => [key.toUpperCase(), value]))
      : source
  for (const key of PACKAGE_ENV_KEYS) {
    if (packageSource[key] !== undefined) env[key] = packageSource[key]
  }
  // Only forward the owner's explicit request to disable user pip configuration.
  const nullDevice = platform === 'win32' ? 'nul' : '/dev/null'
  if (packageSource.PIP_CONFIG_FILE === nullDevice) env.PIP_CONFIG_FILE = nullDevice
  if (pipReportRoot(packageSource.PIP_REPORT, platform)) env.PIP_REPORT = packageSource.PIP_REPORT
  return env
}

const externalEnvironmentRoot = (
  interpreter: PackageProcessSandboxOptions['interpreter'],
  language: InstallRequest['language'],
  platform: NodeJS.Platform
): string | undefined => {
  if (!interpreter) return undefined
  const absolute = platform === 'win32' ? win32.isAbsolute : isAbsolute
  if (interpreter.condaPrefix && absolute(interpreter.condaPrefix)) return interpreter.condaPrefix
  if (!absolute(interpreter.command)) return undefined
  if (language === 'r' && platform === 'win32')
    return kernelExecutableReadRoot(interpreter.command, 'r', platform)
  return dirname(dirname(interpreter.command))
}

const absolutePath = (value: string | undefined, platform = process.platform): string[] =>
  value && (platform === 'win32' ? win32.isAbsolute(value) : isAbsolute(value)) ? [value] : []

const inside = (root: string, candidate: string, platform: NodeJS.Platform): boolean => {
  const path = platform === 'win32' ? win32 : { resolve, sep }
  const normalizedRoot = path.resolve(root)
  const normalizedCandidate = path.resolve(candidate)
  const compare = (value: string): string => (platform === 'win32' ? value.toLowerCase() : value)
  return (
    compare(normalizedCandidate) === compare(normalizedRoot) ||
    compare(normalizedCandidate).startsWith(`${compare(normalizedRoot)}${path.sep}`)
  )
}

const packageWriteRoots = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] => {
  const separator = platform === 'win32' ? win32.delimiter : delimiter
  const cacheRoots = PACKAGE_WRITE_PATH_KEYS.flatMap((key) =>
    (env[key] ?? '')
      .split(separator)
      .map((path) => path.trim())
      .filter((path) => (platform === 'win32' ? win32.isAbsolute(path) : isAbsolute(path)))
      .filter(existsSync)
  )
  // pip writes its installation report outside the environment into an owner-created
  // private temporary directory. Authorize that directory, not the whole OS temp root.
  const reportRoot = pipReportRoot(env.PIP_REPORT, platform)
  return [...cacheRoots, ...(reportRoot ? [reportRoot] : [])]
}

const pipReportRoot = (
  report: string | undefined,
  platform: NodeJS.Platform
): string | undefined => {
  const path = platform === 'win32' ? win32 : { isAbsolute, dirname, basename, resolve }
  if (!report || !path.isAbsolute(report) || path.basename(report) !== 'report.json')
    return undefined
  const root = path.dirname(report)
  const parent = path.resolve(path.dirname(root))
  const temporaryRoot = path.resolve(tmpdir())
  if (
    (platform === 'win32'
      ? parent.toLowerCase() !== temporaryRoot.toLowerCase()
      : parent !== temporaryRoot) ||
    !/^open-science-pip-report-[A-Za-z0-9_-]+$/u.test(path.basename(root))
  )
    return undefined
  try {
    const stat = lstatSync(root)
    return stat.isDirectory() && !stat.isSymbolicLink() ? root : undefined
  } catch {
    return undefined
  }
}

const normalizeDarwinRepodataCachePermissions = (
  env: NodeJS.ProcessEnv,
  runtimeRoot: string,
  platform: NodeJS.Platform
): void => {
  if (platform !== 'darwin') return
  const managedRoot = resolve(runtimeRoot)
  for (const packageRoot of (env.CONDA_PKGS_DIRS ?? '').split(delimiter)) {
    if (!isAbsolute(packageRoot)) continue
    const fromManagedRoot = relative(managedRoot, resolve(packageRoot))
    if (fromManagedRoot.startsWith('..') || isAbsolute(fromManagedRoot)) continue
    // The configured storage path may itself contain a symlink. Resolve that trusted
    // anchor once; links beneath it must never redirect this unsandboxed preparation.
    mkdirSync(managedRoot, { recursive: true })
    const physicalRoot = join(realpathSync(managedRoot), fromManagedRoot)
    const cache = join(physicalRoot, 'cache')
    // Node has no mkdirat: validate each parent before creation and recheck the
    // resulting physical path. Permission changes below are descriptor-bound.
    const ensureDirectory = (path: string): void => {
      try {
        const state = lstatSync(path)
        if (!state.isDirectory() || state.isSymbolicLink() || realpathSync(path) !== path) {
          throw new Error(`Managed Micromamba repodata cache is not a trusted directory: ${path}`)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        ensureDirectory(dirname(path))
        mkdirSync(path, { mode: 0o755 })
        ensureDirectory(path)
      }
    }
    ensureDirectory(cache)
    const fd = openSync(cache, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      const state = fstatSync(fd)
      const current = lstatSync(cache)
      if (
        !state.isDirectory() ||
        state.dev !== current.dev ||
        state.ino !== current.ino ||
        realpathSync(cache) !== cache
      ) {
        throw new Error(`Managed Micromamba repodata cache is not a trusted directory: ${cache}`)
      }
      // Micromamba can leave cache/ setgid. Seatbelt denies clearing that bit even
      // with file-write-mode, so repair it before entering the production sandbox.
      // Operate on the validated descriptor, never on a path that can be replaced.
      if ((state.mode & 0o2000) !== 0) fchmodSync(fd, state.mode & 0o5777)
      const after = lstatSync(cache)
      if (after.dev !== state.dev || after.ino !== state.ino || realpathSync(cache) !== cache) {
        throw new Error(`Managed Micromamba repodata cache changed during preparation: ${cache}`)
      }
    } finally {
      closeSync(fd)
    }
  }
}

/** Routes manage_packages workers through the same network/filesystem boundary as Notebook code. */
export const sandboxedPackageSpawn =
  (options: PackageProcessSandboxOptions, retryStaleGrants = true): InstallSpawn =>
  async (
    command,
    args,
    env,
    onChild,
    onBeforeSpawn,
    captureCondaJson,
    requestedCwd,
    spawnOptions
  ) => {
    spawnOptions?.signal?.throwIfAborted()
    const { processSandbox, request, runtimeRoot } = options
    const platform = options.platform ?? process.platform
    assertProcessTreeSupport(platform)
    const projectedEnv = packageEnvironment(env ?? {}, platform)
    const externalR = request.language === 'r' && Boolean(options.interpreter?.library)
    // External R consent covers one library and the workload cache, never managed environments
    // or inherited Conda/Mamba roots. Keep the default cwd readable without granting writes.
    const cacheWriteRoots = externalR
      ? absolutePath(projectedEnv.OPEN_SCIENCE_NOTEBOOK_CACHE_DIR, platform).filter(existsSync)
      : packageWriteRoots(projectedEnv, platform)
    normalizeDarwinRepodataCachePermissions(projectedEnv, runtimeRoot, platform)
    const workspaceCwd =
      request.workspaceCwd && isAbsolute(request.workspaceCwd) ? request.workspaceCwd : runtimeRoot
    const cwd =
      requestedCwd && isAbsolute(requestedCwd) && inside(workspaceCwd, requestedCwd, platform)
        ? requestedCwd
        : workspaceCwd
    const sandboxed = await processSandbox.wrap({
      executable: command,
      args,
      env: projectedEnv,
      cwd,
      commandText: JSON.stringify([command, ...args]),
      executionReference: randomUUID(),
      sessionId: request.sessionId ?? 'notebook-package-manager',
      projectId: request.projectId ?? 'notebook-package-manager',
      runtime: request.language,
      allowedNetworkHosts: packageMirrorHosts(options.mirror),
      signal: spawnOptions?.signal,
      superviseProcessTree: platform === 'win32',
      // The sandbox owner adds the current GUI grants. Mixing in an earlier snapshot here
      // would turn a revoked grant into a permanent installer requirement.
      filesystem: {
        readOnlyRoots: [
          ...(externalR ? [runtimeRoot] : []),
          ...absolutePath(dirname(command)),
          ...absolutePath(request.workspaceCwd),
          ...(options.interpreter?.library
            ? absolutePath(
                externalEnvironmentRoot(options.interpreter, request.language, platform),
                platform
              )
            : [])
        ],
        readWriteRoots: [
          ...(externalR ? [] : [runtimeRoot]),
          ...absolutePath(
            options.interpreter?.library ??
              externalEnvironmentRoot(options.interpreter, request.language, platform),
            platform
          ),
          ...cacheWriteRoots
        ],
        deniedReadRoots: [],
        deniedWriteRoots: []
      }
    })
    let endExecution: (() => void) | undefined
    let admission: ReturnType<NonNullable<typeof sandboxed.beginSpawn>> | undefined
    let started = false
    let spawnAttempted = false
    let ended = false
    let cleanupAttempted = false
    let processesTerminated = false
    let spawnError: unknown
    try {
      spawnOptions?.signal?.throwIfAborted()
      endExecution = sandboxed.beginExecution?.()
      try {
        admission = sandboxed.beginSpawn?.()
      } catch (error) {
        if (!(error instanceof NotebookFolderPermissionsChangedError) || !retryStaleGrants)
          throw error
        endExecution?.()
        endExecution = undefined
        cleanupAttempted = true
        const proof = await sandboxed.cleanup('spawn-failed', {
          processesTerminated: true,
          processState: 'never-started'
        })
        if (!proof?.processesTerminated || !proof.networkClosed || !proof.temporaryResourcesRemoved)
          throw error
        return sandboxedPackageSpawn(options, false)(
          command,
          args,
          env,
          onChild,
          onBeforeSpawn,
          captureCondaJson,
          requestedCwd,
          spawnOptions
        )
      }
      const result = await defaultSpawn(
        sandboxed.executable,
        [...sandboxed.args],
        sandboxed.env,
        (pid) => {
          started = true
          admission?.started()
          onChild?.(pid)
        },
        () => {
          onBeforeSpawn?.()
          spawnAttempted = !spawnOptions?.signal?.aborted
        },
        captureCondaJson ?? args.includes('--json'),
        cwd,
        spawnOptions,
        sandboxed.requestProcessTreeTermination
          ? async (child) => {
              // Let the native owner restore temporary ACLs before exiting; taskkill skips rollback.
              if (await sandboxed.requestProcessTreeTermination!().catch(() => false)) {
                return { reaped: true }
              }
              await (options.terminateTree ?? terminateProcessTree)(child)
              // A forced host exit cannot prove that its native cleanup completed.
              return { reaped: false }
            }
          : options.terminateTree,
        platform,
        sandboxed.confirmProcessTreeTermination
      )
      await sandboxed.waitForNetworkApprovals?.()
      endExecution?.()
      ended = true
      processesTerminated = result.processesTerminated ?? true
      return { ...result, stderr: sandboxed.annotateStderr(result.stderr) }
    } catch (error) {
      spawnError = error
      if (!spawnAttempted) {
        processesTerminated = true
      } else if (packageProcessTreeTerminated(error)) {
        processesTerminated = true
        if (sandboxed.confirmProcessTreeTermination) {
          await sandboxed.confirmProcessTreeTermination().catch(() => false)
        }
      } else if (!ended && sandboxed.confirmProcessTreeTermination) {
        processesTerminated = await sandboxed.confirmProcessTreeTermination().catch(() => false)
      }
      const childCleanup = environmentChildCleanup(error)
      if (childCleanup && error instanceof Error) {
        const hasLiveChild = childCleanup.hasLiveChild
        const requestNativeTermination = sandboxed.requestProcessTreeTermination
        const processControl =
          platform === 'win32' &&
          hasLiveChild &&
          requestNativeTermination &&
          sandboxed.confirmProcessTreeTermination
            ? {
                // The tracked child is the original supervisor; only its Job can answer this request.
                hasLiveProcess: () => !processesTerminated && hasLiveChild(),
                forceClose: async () => {
                  if (!processesTerminated && (await requestNativeTermination().catch(() => false)))
                    processesTerminated = true
                }
              }
            : undefined
        retainEnvironmentChildCleanup(error, {
          ...childCleanup,
          ...(processControl ? { processControl } : {}),
          release: async () => {
            let failure: unknown
            if (!processesTerminated) {
              if (processControl) await processControl.forceClose()
              else {
                processesTerminated = await childCleanup.release().then(
                  ({ reaped }) => reaped,
                  (error: unknown) => {
                    failure = error
                    return false
                  }
                )
              }
            }
            const cleaned = await sandboxed.cleanup('spawn-failed', {
              processesTerminated,
              ...(sandboxed.confirmProcessTreeTermination
                ? { confirmTermination: sandboxed.confirmProcessTreeTermination }
                : {})
            })
            return {
              ...cleaned,
              reaped: Boolean(
                processesTerminated &&
                cleaned?.processesTerminated &&
                cleaned.networkClosed &&
                cleaned.temporaryResourcesRemoved
              ),
              ...(failure === undefined ? {} : { error: failure })
            }
          }
        })
      }
      throw error
    } finally {
      if (!started) admission?.notStarted()
      if (!ended) endExecution?.()
      if (!cleanupAttempted)
        await Promise.resolve()
          .then(() =>
            sandboxed.cleanup(ended && spawnAttempted ? 'exit' : 'spawn-failed', {
              processesTerminated: !spawnAttempted || processesTerminated,
              ...(!spawnAttempted ? { processState: 'never-started' as const } : {}),
              ...(spawnAttempted && sandboxed.confirmProcessTreeTermination
                ? { confirmTermination: sandboxed.confirmProcessTreeTermination }
                : {})
            })
          )
          .catch((error: unknown) => {
            // Retain the original failure and its owned cleanup capability, including CHILD_UNCONFIRMED.
            if (spawnError === undefined) throw error
          })
    }
  }
