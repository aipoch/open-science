import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ClaudeInstallEvent } from '../../shared/settings'
import type { ConnectorSettingsModule } from './connector-settings'
import type { ClaudeDetectDeps } from './claude-detect'
import { CODEBUDDY_VERSION } from './codebuddy-install'
import type { CodexDetectDeps } from './codex-detect'
import type { OpencodeDetectDeps } from './opencode-detect'
import * as desktopProbe from '../agent-framework/opencode-desktop-probe'
import type { ProviderPreflightAccess } from './agent-runtime-manager'
import type { SkillCatalogModule } from '../skills/catalog'

vi.mock('../acp/agent-process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../acp/agent-process')>()),
  isClaudeAgentAcpAvailable: () => true,
  resolveClaudeAgentAcpEntry: () => '/fixture/claude-acp'
}))

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(`cipher:${plaintext}`, 'utf8'),
    decryptString: (buffer: Buffer) => buffer.toString('utf8').slice('cipher:'.length)
  },
  app: { getPath: () => '/home', getAppPath: () => '/no-such-app-root', isPackaged: false }
}))

vi.mock('./environment-check', async (importActual) => ({
  ...(await importActual<typeof import('./environment-check')>()),
  runEnvironmentCheck: vi.fn(async ({ agentFrameworkId, frameworks }) => ({
    checkedAt: 1,
    platform: 'linux',
    architecture: 'arm64',
    checks: [],
    ready: true,
    canAutoInstall: true,
    agentFrameworkId,
    runtime: frameworks.find((framework: { id: string }) => framework.id === agentFrameworkId)
      ?.runtime ?? {
      found: false
    }
  }))
}))

const { runInstallWithFallbackSpy } = vi.hoisted(() => ({
  runInstallWithFallbackSpy: vi.fn()
}))

vi.mock('./claude-install', async (importActual) => ({
  ...(await importActual<typeof import('./claude-install')>()),
  runInstallWithFallback: runInstallWithFallbackSpy
}))

const { AgentRuntimeManager } = await import('./agent-runtime-manager')
const piRuntime = await import('../agent-framework/pi-runtime')
const { SettingsRepository } = await import('./repository')
const { getAppClaudeConfigDir } = await import('./provider-env')
const { connectorSkillSourceDir } = await import('../connectors/provision')
const { installManagedClaude, managedClaudeDir } = await import('./managed-claude')
const { managedOpencodeDir } = await import('./managed-opencode')
const { managedCodeBuddyDir, verifyCodeBuddyVersion } = await import('./managed-codebuddy')

type Repository = InstanceType<typeof SettingsRepository>
type ManagerOptions = ConstructorParameters<typeof AgentRuntimeManager>[0]

type RuntimeInventory = {
  claude: Map<string, string | undefined>
  opencode: Map<string, string | undefined>
  codexAdapter: Map<string, string | undefined>
  codexNative: Map<string, string | undefined>
}

const createInventory = (): RuntimeInventory => ({
  claude: new Map(),
  opencode: new Map(),
  codexAdapter: new Map(),
  codexNative: new Map()
})

const buildManagedClaudeTgz = (content: Buffer): Buffer => {
  const header = Buffer.alloc(512)
  header.write('package/claude', 0, 'utf8')
  header.write('0000755\0', 100, 'ascii')
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
  header.write('00000000000\0', 136, 'ascii')
  header.write('0', 156, 'ascii')
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')
  header.fill(0x20, 148, 156)
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512)
  return gzipSync(Buffer.concat([header, content, padding, Buffer.alloc(1024)]))
}

const sha512 = (data: Buffer): string =>
  `sha512-${createHash('sha512').update(data).digest('base64')}`

const descendantProbeSource = (pidFile: string): string =>
  [
    "const { spawn } = require('node:child_process')",
    "const { writeFileSync } = require('node:fs')",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))`,
    'setInterval(() => {}, 1000)'
  ].join('\n')

const killFixtureProcess = (pid: number | undefined): void => {
  if (!pid) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // The production teardown should already have reaped it.
  }
}

const createClaudeDeps = (inventory: RuntimeInventory): ClaudeDetectDeps => ({
  env: {},
  homePath: '/home',
  platform: 'linux',
  isExecutable: (path) => Promise.resolve(inventory.claude.has(path)),
  getVersion: (path) => Promise.resolve(inventory.claude.get(path)),
  resolveNpmBinDirs: () => Promise.resolve([])
})

const createOpencodeDeps = (inventory: RuntimeInventory): OpencodeDetectDeps => ({
  env: {},
  homePath: '/home',
  platform: 'linux',
  isExecutable: (path) => Promise.resolve(inventory.opencode.has(path)),
  getVersion: (path) => Promise.resolve(inventory.opencode.get(path)),
  resolveNpmBinDirs: () => Promise.resolve([])
})

const createCodexDeps = (
  inventory: RuntimeInventory,
  managedAdapterPath: string,
  managedCodexPath: string
): CodexDetectDeps => ({
  env: {},
  homePath: '/home',
  platform: 'linux',
  isRunnable: (path) => Promise.resolve(inventory.codexAdapter.has(path)),
  getAdapterVersion: (path) => Promise.resolve(inventory.codexAdapter.get(path)),
  getCodexVersion: (path) => Promise.resolve(inventory.codexNative.get(path)),
  smokeInitialize: () => Promise.resolve(true),
  resolveNpmBinDirs: () => Promise.resolve([]),
  managedAdapterPath,
  managedCodexPath
})

describe('AgentRuntimeManager', () => {
  it
    .skipIf(process.platform === 'win32')
    .each([
      'shared status',
      'shared status input',
      'shared login',
      'isolated login',
      'subscription'
    ] as const)('releases real Claude %s processes before returning', async (scenario) => {
    const { ClaudeSharedAuthController } = await import('./claude-shared-auth')
    const { ClaudeIsolatedAuthController } = await import('./claude-isolated-auth')
    const executable = join(storageRoot, 'resource-cli.mjs')
    const pidFile = join(storageRoot, 'resource-pids.json')
    const login = scenario.endsWith('login')
    let pids: number[] = []
    let pending: Promise<unknown> | undefined
    let cancel: (() => void) | undefined
    try {
      await writeFile(
        executable,
        "import { spawn } from 'node:child_process';\n" +
          "import { writeFileSync } from 'node:fs';\n" +
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });\n" +
          `writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]));\n` +
          (login
            ? 'setInterval(() => {}, 1000);\n'
            : scenario === 'shared status input'
              ? 'child.unref(); process.stdin.on("end", () => process.exit(3)); process.stdin.resume(); setTimeout(() => { console.log(JSON.stringify({ loggedIn: true })); process.exit(0) }, 50);\n'
              : 'child.unref(); console.log(JSON.stringify({ loggedIn: true }));\n')
      )
      if (scenario === 'subscription') {
        const settings = {
          ...(await repository.getSettings()),
          claude: { resolvedPath: executable, version: '2.1.309' }
        }
        pending = manager.runClaudeSubscriptionProbe({ type: 'claude-shared', key: '' }, settings)
      } else if (scenario === 'isolated login') {
        const ctrl = new ClaudeIsolatedAuthController({
          claudePath: executable,
          configDir: storageRoot,
          store: {
            loadToken: async () => undefined,
            saveToken: async () => {},
            clearToken: async () => {},
            isEncryptionAvailable: () => true
          }
        })
        cancel = () => ctrl.cancelLogin()
        pending = ctrl.loginIsolatedBrowser()
      } else {
        const ctrl = new ClaudeSharedAuthController({
          claudePath: executable,
          configDir: storageRoot
        })
        cancel = () => ctrl.cancelLogin()
        pending = login ? ctrl.loginShared() : ctrl.getStatus()
      }
      if (login) {
        await vi.waitFor(
          async () => {
            pids = JSON.parse(await readFile(pidFile, 'utf8'))
          },
          { timeout: 5000 }
        )
      } else {
        await pending
        pids = JSON.parse(await readFile(pidFile, 'utf8'))
      }
      if (login) cancel!()
      expect(await pending).toMatchObject(
        login
          ? { cancelled: true }
          : scenario === 'subscription'
            ? { ok: true }
            : { authenticated: true }
      )
      for (const pid of pids)
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    } finally {
      cancel?.()
      await pending
      if (!pids.length) {
        try {
          pids = JSON.parse(await readFile(pidFile, 'utf8'))
        } catch {
          /* No spawn. */
        }
      }
      for (const pid of pids) killFixtureProcess(pid)
    }
  })

  it.each(['detectCodex', 'bootstrapCodex', 'checkEnvironment'] as const)(
    'upgrades the installed adapter before %s starts its nested process',
    async (operation) => {
      const { ensureManagedCodexContextUsage, managedCodexBinary } = await import('./managed-codex')
      await mkdir(dirname(managedAdapterPath), { recursive: true })
      await writeFile(
        managedAdapterPath,
        await readFile(
          new URL('./fixtures/codex-acp-1.6.2-error-handler.txt', import.meta.url),
          'utf8'
        )
      )
      await ensureManagedCodexContextUsage(managedAdapterPath)
      const current = await readFile(managedAdapterPath, 'utf8')
      await writeFile(
        join(dirname(managedAdapterPath), 'package.json'),
        JSON.stringify({ type: 'module' })
      )
      await writeFile(
        managedAdapterPath,
        current.replaceAll('env: spawnEnv, windowsHide: true }', 'env: spawnEnv }') +
          '\nif (process.argv.includes("--version")) { console.log("codex-acp 2.6.0"); process.exit(0) }'
      )
      inventory.opencode.set(managedAdapterPath, 'codex-acp 2.6.0')
      inventory.opencode.set(managedCodexBinary(storageRoot), 'codex-cli 0.166.0')
      const nestedSpawn = vi.fn<(...args: unknown[]) => { pid: number }>(() => ({ pid: 1 }))
      const smokeInitialize = vi.fn(async (adapterPath: string) => {
        const source = await readFile(adapterPath, 'utf8')
        const startup = source.slice(source.indexOf('function startCodexConnection('))
        const body = startup.slice(0, startup.indexOf('\n}') + 2)
        const start = Function(
          'spawn',
          'process',
          'createRequire',
          'importMetaUrl',
          `${body.replace('import.meta.url', 'importMetaUrl')}; return startCodexConnection;`
        )(
          nestedSpawn,
          { platform: 'win32', execPath: 'node.exe', env: {} },
          () => ({ resolve: () => 'bundled.js' }),
          'file:///adapter.js'
        )
        start('C:\\Program Files\\Codex\\codex.exe', {})
        return true
      })
      vi.spyOn(await import('./codex-detect'), 'runAcpInitializeSmoke').mockReturnValue(
        smokeInitialize
      )
      manager = createManager({ codexDetectDeps: undefined })
      if (operation === 'bootstrapCodex') {
        await repository.setCodexInfo({
          resolvedPath: managedAdapterPath,
          version: '2.6.0',
          nativePath: managedCodexBinary(storageRoot),
          nativeVersion: '0.166.0'
        })
        await manager.bootstrapCodex(vi.fn())
      } else {
        await manager[operation]()
      }
      expect(smokeInitialize).toHaveBeenCalledOnce()
      expect(nestedSpawn).toHaveBeenCalledOnce()
      expect(nestedSpawn.mock.calls[0]?.[2]).toMatchObject({ windowsHide: true })
    }
  )

  it.each(['0.153.4', '0.157.0', '0.166.0-alpha.1', undefined])(
    'rejects a cached native CLI %s before starting a session',
    async (nativeVersion) => {
      await mkdir(dirname(managedAdapterPath), { recursive: true })
      await writeFile(managedAdapterPath, '#!/usr/bin/env node\n')
      await chmod(managedAdapterPath, 0o755)
      inventory.codexAdapter.set(managedAdapterPath, 'codex-acp 2.6.0')
      inventory.codexNative.set(managedCodexPath, nativeVersion)
      await repository.setCodexInfo({
        resolvedPath: managedAdapterPath,
        version: '2.6.0',
        nativePath: managedCodexPath,
        nativeVersion: '0.166.0'
      })
      await repository.setAgentFramework('codex')
      const providers: ProviderPreflightAccess = {
        resolveProviderApiEndpoints: vi.fn().mockReturnValue(undefined),
        resolveActiveModel: vi.fn().mockReturnValue(undefined),
        isProviderKeyUsable: vi.fn().mockResolvedValue(false)
      }
      await expect(manager.getPreflight(providers)).resolves.toMatchObject({
        codexReady: false,
        agentReady: false
      })
      await expect(
        manager.resolveCodexExecutable(managedAdapterPath, managedCodexPath)
      ).rejects.toThrow('Update Codex CLI to 0.166.0 or later')
    }
  )

  it('keeps an obsolete discovered CLI visible for repair without making it ready', async () => {
    inventory.codexAdapter.set(managedAdapterPath, 'codex-acp 2.6.0')
    inventory.codexNative.set(managedCodexPath, 'codex-cli 0.153.4')
    await manager.detectCodex()
    expect((await repository.getSettings()).codex).toMatchObject({
      resolvedPath: managedAdapterPath,
      nativePath: managedCodexPath,
      nativeVersion: '0.153.4'
    })
    const providers: ProviderPreflightAccess = {
      resolveProviderApiEndpoints: vi.fn().mockReturnValue(undefined),
      resolveActiveModel: vi.fn().mockReturnValue(undefined),
      isProviderKeyUsable: vi.fn().mockResolvedValue(false)
    }
    await expect(manager.getPreflight(providers)).resolves.toMatchObject({ codexReady: false })
  })

  it('bootstraps a missing Codex runtime once and persists a usable selection', async () => {
    const install = vi.fn(async () => {
      inventory.codexAdapter.set(managedAdapterPath, '2.6.0')
      inventory.codexNative.set(managedCodexPath, '0.166.0')
      return {
        result: { installId: 'bootstrap', ok: true },
        adapterPath: managedAdapterPath,
        adapterVersion: '2.6.0',
        codexPath: managedCodexPath,
        codexVersion: '0.166.0'
      }
    })
    manager = createManager({ installManagedCodexImpl: install })
    await manager.bootstrapCodex(vi.fn())
    await manager.bootstrapCodex(vi.fn())
    expect(install).toHaveBeenCalledTimes(1)
    expect(await new SettingsRepository(storageRoot).getSettings()).toMatchObject({
      agentFrameworkId: 'codex',
      codex: { nativePath: managedCodexPath, resolvedPath: managedAdapterPath }
    })
  })

  it('repairs a cached pair that reports versions but cannot initialize ACP', async () => {
    inventory.codexAdapter.set(managedAdapterPath, '2.6.0')
    inventory.codexNative.set(managedCodexPath, '0.166.0')
    await repository.setCodexInfo({
      resolvedPath: managedAdapterPath,
      version: '2.6.0',
      nativePath: managedCodexPath,
      nativeVersion: '0.166.0'
    })
    let repaired = false
    const smokeInitialize = vi.fn(async () => repaired)
    const install = vi.fn(async () => {
      repaired = true
      return {
        result: { installId: 'repair', ok: true },
        adapterPath: managedAdapterPath,
        adapterVersion: '2.6.0',
        codexPath: managedCodexPath,
        codexVersion: '0.166.0'
      }
    })
    manager = createManager({
      codexDetectDeps: {
        ...createCodexDeps(inventory, managedAdapterPath, managedCodexPath),
        smokeInitialize
      },
      installManagedCodexImpl: install
    })
    await manager.bootstrapCodex(vi.fn())
    await manager.bootstrapCodex(vi.fn())
    expect(install).toHaveBeenCalledOnce()
    expect(smokeInitialize).toHaveBeenCalledWith(
      managedAdapterPath,
      { codexPath: managedCodexPath },
      expect.any(AbortSignal)
    )
  })

  it('refuses to change an existing framework during bootstrap', async () => {
    await repository.setAgentFramework('opencode')
    await expect(manager.bootstrapCodex(vi.fn())).rejects.toMatchObject({
      code: 'configuration_conflict'
    })
    expect((await repository.getSettings()).agentFrameworkId).toBe('opencode')
  })
  let storageRoot: string
  let repository: Repository
  let inventory: RuntimeInventory
  let managedAdapterPath: string
  let managedCodexPath: string
  let manager: InstanceType<typeof AgentRuntimeManager>

  it('queries a shared npm directory once per environment check and detects each executable', async () => {
    const resolveNpmBinDirs = vi.fn(async () => ['/custom/bin'])
    const deps = { ...createOpencodeDeps(inventory), resolveNpmBinDirs }
    manager = createManager({
      opencodeDetectDeps: deps,
      codebuddyDetectDeps: { ...deps, probe: async () => true },
      codexDetectDeps: {
        ...createCodexDeps(inventory, managedAdapterPath, managedCodexPath),
        managedAdapterPath: undefined,
        resolveNpmBinDirs
      }
    })
    await manager.checkEnvironment()
    expect(resolveNpmBinDirs).toHaveBeenCalledTimes(1)

    inventory.opencode.set('/custom/bin/opencode', '1.19.4')
    inventory.opencode.set('/custom/bin/codebuddy', CODEBUDDY_VERSION)
    await manager.checkEnvironment()
    expect(resolveNpmBinDirs).toHaveBeenCalledTimes(2)
    expect(await repository.getSettings()).toMatchObject({
      opencodePath: '/custom/bin/opencode',
      codebuddyPath: '/custom/bin/codebuddy'
    })
  })

  it('shares concurrent npm availability checks and rechecks failures and expired successes', async () => {
    const first = Promise.withResolvers<{ available: boolean }>()
    const probe = vi
      .spyOn(await import('./claude-install'), 'detectNpmAvailable')
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ available: false })
      .mockResolvedValue({ available: true })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    const reads = [manager.isNpmAvailable(), manager.isNpmAvailable()]
    first.resolve({ available: true })
    expect(await Promise.all(reads)).toEqual([true, true])
    expect(await manager.isNpmAvailable()).toBe(true)
    expect(probe).toHaveBeenCalledTimes(1)

    clock.mockReturnValue(2100)
    expect(await manager.isNpmAvailable()).toBe(false)
    expect(await manager.isNpmAvailable()).toBe(true)
    expect(probe).toHaveBeenCalledTimes(3)
  })

  it.runIf(process.env.OPENCODE_DESKTOP_TEST_PATH)(
    'verifies installed desktop routing through a real ACP turn',
    async () => {
      const executable = process.env.OPENCODE_DESKTOP_TEST_PATH!
      const runtime = createManager({ allocateOpenCodeUsagePort: undefined })
      const version = execFileSync(executable, ['--version'], {
        encoding: 'utf8',
        timeout: 5000
      }).trim()
      expect(await runtime.supportsOpenCodeDesktop(executable, version)).toBe(true)
    },
    20000
  )

  it('coalesces desktop probes and invalidates results on replacement or a shim target change', async () => {
    const executable = join(storageRoot, 'opencode')
    await writeFile(executable, 'first')
    const probe = vi.spyOn(desktopProbe, 'probeOpenCodeDesktop').mockResolvedValue(true)
    const check = (): Promise<boolean> => manager.supportsOpenCodeDesktop(executable, 'first')
    expect(await Promise.all([check(), check()])).toEqual([true, true])
    expect(probe).toHaveBeenCalledTimes(1)
    await writeFile(executable, 'replacement')
    probe.mockResolvedValueOnce(false)
    expect(await check()).toBe(false)
    expect(await manager.supportsOpenCodeDesktop(executable, 'next')).toBe(true)
    expect(probe).toHaveBeenCalledTimes(3)
  })

  it('cancels and awaits a desktop probe when the runtime shuts down', async () => {
    const executable = join(storageRoot, 'opencode')
    await writeFile(executable, 'first')
    const entered = Promise.withResolvers<AbortSignal>()
    const drain = Promise.withResolvers<boolean>()
    vi.spyOn(desktopProbe, 'probeOpenCodeDesktop').mockImplementation((_path, _port, signal) => {
      entered.resolve(signal)
      return drain.promise
    })
    const pending = manager.supportsOpenCodeDesktop(executable, 'first')
    const signal = await entered.promise
    const stopped = vi.fn()
    const shutdown = manager.dispose().then(stopped)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(signal.aborted).toBe(true)
    expect(stopped).not.toHaveBeenCalled()
    drain.resolve(false)
    await shutdown
    expect(await pending).toBe(false)
  })

  it('falls back on a desktop probe error and retries after the cooldown', async () => {
    const executable = join(storageRoot, 'opencode')
    await writeFile(executable, 'first')
    const probe = vi
      .spyOn(desktopProbe, 'probeOpenCodeDesktop')
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue(true)
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const check = (): Promise<boolean> => manager.supportsOpenCodeDesktop(executable, 'first')
    expect(await check()).toBe(false)
    expect(await check()).toBe(false)
    expect(probe).toHaveBeenCalledOnce()
    clock.mockReturnValue(60001)
    expect(await check()).toBe(true)
  })

  it('reuses a recent OpenCode launch probe until the executable changes or the window expires', async () => {
    const executable = join(storageRoot, 'opencode')
    await writeFile(executable, 'first')
    const probe = vi.fn(async () => '1.2.3')
    const runtime = createManager({
      opencodeDetectDeps: { ...createOpencodeDeps(inventory), probeVersion: probe }
    })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    probe.mockImplementationOnce(async () => {
      clock.mockReturnValue(3100)
      return '1.2.3'
    })
    try {
      expect(await runtime.probeOpencodeVersion(executable)).toBe('1.2.3')
      expect(await runtime.probeOpencodeVersion(executable)).toBe('1.2.3')
      expect(probe).toHaveBeenCalledTimes(1)

      await writeFile(executable, 'replacement')
      probe.mockRejectedValueOnce(new Error('launch failed')).mockResolvedValue('2.0.1')
      await expect(runtime.probeOpencodeVersion(executable)).rejects.toThrow('launch failed')
      expect(await runtime.probeOpencodeVersion(executable)).toBe('2.0.1')
      clock.mockReturnValue(5200)
      expect(await runtime.probeOpencodeVersion(executable)).toBe('2.0.1')
      expect(probe).toHaveBeenCalledTimes(4)
    } finally {
      clock.mockRestore()
    }
  })

  it('preserves a failed configured OpenCode version probe for diagnostics', async () => {
    const failure = Object.assign(new Error('version process failed'), { code: 23 })
    const probeManager = createManager({
      opencodeDetectDeps: {
        ...createOpencodeDeps(inventory),
        getVersion: async () => {
          throw failure
        }
      }
    })
    await expect(probeManager.probeOpencodeVersion('/runtime/opencode')).rejects.toBe(failure)
  })

  const makeTreeWritable = async (root: string): Promise<void> => {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    await chmod(root, 0o755).catch(() => undefined)
    await Promise.all(
      entries.map((entry) =>
        entry.isDirectory()
          ? makeTreeWritable(join(root, entry.name))
          : chmod(join(root, entry.name), 0o644).catch(() => undefined)
      )
    )
  }

  it('prepares missing authentication runtime without switching the built-in Agent selection', async () => {
    await repository.setAgentFramework('open-science-agent')
    const install = vi.fn(async () => {
      await mkdir(dirname(managedAdapterPath), { recursive: true })
      await writeFile(
        managedAdapterPath,
        await readFile(
          new URL('./fixtures/codex-acp-1.6.2-error-handler.txt', import.meta.url),
          'utf8'
        )
      )
      await chmod(managedAdapterPath, 0o755)
      inventory.codexAdapter.set(managedAdapterPath, 'codex-acp 2.6.0')
      inventory.codexNative.set(managedCodexPath, 'codex-cli 0.166.0')
      return {
        result: { installId: 'auth', ok: true },
        adapterPath: managedAdapterPath,
        adapterVersion: '2.6.0',
        codexPath: managedCodexPath,
        codexVersion: '0.166.0'
      }
    })
    manager = createManager({ installManagedCodexImpl: install })
    await expect(manager.prepareCodexAuthenticationRuntime()).resolves.toBe(managedAdapterPath)
    expect(install).toHaveBeenCalledOnce()
    expect((await repository.getSettings()).agentFrameworkId).toBe('open-science-agent')
    await manager.prepareCodexAuthenticationRuntime()
    expect(install).toHaveBeenCalledOnce()
  })

  const createManager = (
    overrides: Partial<ManagerOptions> = {}
  ): InstanceType<typeof AgentRuntimeManager> => {
    const skills = {
      materializeSkills: vi.fn().mockResolvedValue(undefined),
      listHostSkills: vi.fn().mockResolvedValue([])
    } as unknown as SkillCatalogModule
    const connectors = {
      getConnectors: vi.fn().mockResolvedValue(undefined),
      enabledConnectorIds: vi.fn().mockReturnValue([]),
      materializedCustomSkillNames: vi.fn().mockReturnValue([]),
      connectorSkillNames: vi.fn().mockReturnValue([])
    } as unknown as ConnectorSettingsModule

    return new AgentRuntimeManager({
      repository,
      configRoot: storageRoot,
      userClaudeDir: join(storageRoot, 'user-claude'),
      installManagedClaudeAcpImpl: vi.fn(async () => undefined),
      skills,
      connectors,
      allocateSettingsIdSequence: vi.fn().mockReturnValue(1),
      detectDeps: createClaudeDeps(inventory),
      opencodeDetectDeps: createOpencodeDeps(inventory),
      codexDetectDeps: createCodexDeps(inventory, managedAdapterPath, managedCodexPath),
      allocateOpenCodeUsagePort: () => Promise.resolve(42_424),
      installManagedClaudeImpl: async ({ installId }) => ({
        result: { installId, ok: false, error: 'not configured' }
      }),
      installManagedOpencodeImpl: async ({ installId }) => ({
        result: { installId, ok: false, error: 'not configured' }
      }),
      installManagedCodeBuddyImpl: async ({ installId }) => ({
        result: { installId, ok: false, error: 'not configured' }
      }),
      installManagedCodexImpl: async ({ installId }) => ({
        result: { installId, ok: false, error: 'not configured' }
      }),
      probeRegistry: async () => 10,
      resolveCodexProxyEnvironment: () => Promise.resolve(undefined),
      ...overrides
    })
  }

  beforeEach(async () => {
    runInstallWithFallbackSpy.mockReset()
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-runtime-manager-'))
    repository = new SettingsRepository(storageRoot)
    inventory = createInventory()
    managedAdapterPath = join(storageRoot, 'codex-managed', 'adapter', 'dist', 'index.js')
    managedCodexPath = join(storageRoot, 'codex-managed', 'codex', 'bin', 'codex')
    manager = createManager()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await makeTreeWritable(storageRoot)
    await rm(storageRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  describe('managed Pi initialization', () => {
    beforeEach(async () => {
      await mkdir(piRuntime.managedPiRoot(storageRoot))
      vi.spyOn(piRuntime, 'resolvePiExecutable').mockResolvedValue(
        piRuntime.piAdapterPath({ configRoot: storageRoot })
      )
      vi.spyOn(piRuntime, 'assertPiAdapter').mockImplementation(() => undefined)
    })

    it('shares a cold probe and rechecks integrity on each warm launch', async () => {
      const path = piRuntime.piAdapterPath({ configRoot: storageRoot })
      const requests = Array.from({ length: 6 }, () => manager.resolvePiExecutable())
      expect(await Promise.all(requests)).toEqual(Array(6).fill(path))
      await manager.resolvePiExecutable()
      await manager.resolvePiExecutable()
      expect(piRuntime.resolvePiExecutable).toHaveBeenCalledOnce()
      expect(piRuntime.assertPiAdapter).toHaveBeenCalledTimes(2)
      expect(piRuntime.assertPiAdapter).toHaveBeenCalledWith(path, { configRoot: storageRoot })

      vi.mocked(piRuntime.assertPiAdapter).mockImplementationOnce(() => {
        throw new Error('integrity check failed')
      })
      await expect(manager.resolvePiExecutable()).rejects.toThrow('integrity check failed')
      await expect(manager.resolvePiExecutable()).resolves.toBe(path)
      expect(piRuntime.resolvePiExecutable).toHaveBeenCalledTimes(2)
    })

    it('rejects all waiters on failure and retries on the next call', async () => {
      vi.mocked(piRuntime.resolvePiExecutable).mockRejectedValueOnce(new Error('failed probe'))
      const calls = [manager.resolvePiExecutable(), manager.resolvePiExecutable()]
      await Promise.all(calls.map((call) => expect(call).rejects.toThrow('failed probe')))
      await manager.resolvePiExecutable()
      expect(piRuntime.resolvePiExecutable).toHaveBeenCalledTimes(2)
    })

    it('rejects stale results for every waiter without evicting a replacement installation', async () => {
      const old = Promise.withResolvers<string>()
      vi.mocked(piRuntime.resolvePiExecutable).mockReturnValueOnce(old.promise)
      const calls = [manager.resolvePiExecutable(), manager.resolvePiExecutable()]
      const root = piRuntime.managedPiRoot(storageRoot)
      await rename(root, join(storageRoot, 'previous-pi'))
      await mkdir(root)
      const path = await manager.resolvePiExecutable()
      old.resolve(path)
      await Promise.all(calls.map((call) => expect(call).rejects.toThrow('installation changed')))
      await expect(manager.resolvePiExecutable()).resolves.toBe(path)
      expect(piRuntime.resolvePiExecutable).toHaveBeenCalledTimes(2)
    })

    it('invalidates a successful probe when reinstalling or uninstalling Pi', async () => {
      manager = createManager({
        installManagedPiImpl: async ({ installId }) => ({ installId, ok: true })
      })
      await manager.resolvePiExecutable()
      await expect(manager.installPi({ source: 'managed' }, vi.fn())).resolves.toMatchObject({
        ok: true
      })
      await manager.resolvePiExecutable()
      expect(piRuntime.resolvePiExecutable).toHaveBeenCalledTimes(2)
      await manager.uninstallPi()
      await expect(manager.resolvePiExecutable()).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('refreshes Pi for explicit diagnostics and discards a failed readiness result', async () => {
      await repository.setAgentFramework('pi')
      await manager.resolvePiExecutable()
      vi.mocked(piRuntime.resolvePiExecutable).mockRejectedValueOnce(new Error('broken SDK'))
      await expect(manager.checkEnvironment()).resolves.toMatchObject({ runtime: { found: false } })
      await manager.resolvePiExecutable()
      expect(piRuntime.resolvePiExecutable).toHaveBeenCalledTimes(3)
    })

    it('drains even superseded probes on shutdown and stops accepting launches', async () => {
      const pending = Promise.withResolvers<string>()
      vi.mocked(piRuntime.resolvePiExecutable).mockReturnValueOnce(pending.promise)
      const stale = expect(manager.resolvePiExecutable()).rejects.toThrow('installation changed')
      const root = piRuntime.managedPiRoot(storageRoot)
      await rename(root, join(storageRoot, 'previous-pi'))
      await mkdir(root)
      const path = await manager.resolvePiExecutable()
      const stopped = vi.fn()
      const shutdown = manager.dispose().then(stopped)
      await expect(manager.resolvePiExecutable()).rejects.toMatchObject({ name: 'AbortError' })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(stopped).not.toHaveBeenCalled()
      pending.resolve(path)
      await Promise.all([stale, shutdown])
      expect(stopped).toHaveBeenCalledOnce()
    })
  })

  it.each(['2.1.117', '2.1.0', undefined, 'unknown', '2.1.118-beta'])(
    'rejects cached Claude CLI %s before starting an incompatible ACP session',
    async (version) => {
      const executable = join(storageRoot, 'claude')
      await writeFile(executable, '')
      await chmod(executable, 0o755)
      inventory.claude.set(executable, version)
      await expect(manager.resolveClaudeExecutable(executable)).rejects.toThrow(
        'Update Claude Code to 2.1.118 or later'
      )
    }
  )

  it('rechecks a cached Claude executable after an external downgrade', async () => {
    const executable = join(storageRoot, 'claude')
    await writeFile(executable, '')
    await chmod(executable, 0o755)
    inventory.claude.set(executable, '2.1.118')
    await expect(manager.resolveClaudeExecutable(executable)).resolves.toBe(executable)
    inventory.claude.set(executable, '2.1.117')
    await expect(manager.resolveClaudeExecutable(executable)).rejects.toThrow(
      'Update Claude Code to 2.1.118 or later'
    )
  })

  it('rejects an old newly detected Claude CLI and accepts it after an in-place update', async () => {
    const executable = '/detected/claude'
    inventory.claude.set(executable, '2.1.117')
    manager = createManager({
      detectDeps: { ...createClaudeDeps(inventory), env: { PATH: '/detected' } }
    })
    await expect(manager.resolveClaudeExecutable(undefined)).rejects.toThrow(
      'Update Claude Code to 2.1.118 or later'
    )
    inventory.claude.set(executable, '2.1.118')
    await expect(manager.resolveClaudeExecutable(undefined)).resolves.toBe(executable)
  })

  it('persists successful detection for all three runtime storage shapes', async () => {
    // The injected detector platform is Linux, so keep these virtual inventory paths POSIX on every
    // host. Using the host path helpers makes the Windows keys disagree with the detector probes.
    const claudePath = posix.join('/detected', 'claude')
    const opencodePath = posix.join('/detected', 'opencode')
    inventory.claude.set(claudePath, '2.1.0')
    inventory.opencode.set(opencodePath, '1.19.0')
    inventory.codexAdapter.set(managedAdapterPath, 'codex-acp 2.6.0')
    inventory.codexNative.set(managedCodexPath, 'codex-cli 0.166.0')
    manager = createManager({
      detectDeps: { ...createClaudeDeps(inventory), env: { PATH: posix.dirname(claudePath) } },
      opencodeDetectDeps: {
        ...createOpencodeDeps(inventory),
        env: { PATH: posix.dirname(opencodePath) }
      }
    })

    await manager.detectClaude()
    await manager.detectOpencode()
    await manager.detectCodex()

    expect(await repository.getSettings()).toMatchObject({
      claude: { resolvedPath: claudePath, version: '2.1.0' },
      opencodePath,
      opencodeVersion: '1.19.0',
      codex: {
        resolvedPath: managedAdapterPath,
        version: '2.6.0',
        nativePath: managedCodexPath,
        nativeVersion: '0.166.0'
      }
    })
  })

  it('keeps the install cancellation signal through successful post-install discovery', async () => {
    const claudePath = '/usr/local/bin/claude'
    const opencodePath = '/usr/local/bin/opencode'
    inventory.claude.set(claudePath, '2.1.0')
    inventory.opencode.set(opencodePath, '1.19.0')
    inventory.codexAdapter.set(managedAdapterPath, 'codex-acp 2.6.0')
    inventory.codexNative.set(managedCodexPath, 'codex-cli 0.166.0')
    const claudeDeps = createClaudeDeps(inventory)
    const opencodeDeps = createOpencodeDeps(inventory)
    const codexDeps = createCodexDeps(inventory, managedAdapterPath, managedCodexPath)
    const claudeGetVersion = vi.spyOn(claudeDeps, 'getVersion')
    const opencodeGetVersion = vi.spyOn(opencodeDeps, 'getVersion')
    const codexGetAdapterVersion = vi.spyOn(codexDeps, 'getAdapterVersion')
    runInstallWithFallbackSpy.mockImplementation(async ({ installId }) => ({
      installId,
      ok: true
    }))
    manager = createManager({
      detectDeps: claudeDeps,
      opencodeDetectDeps: opencodeDeps,
      codexDetectDeps: codexDeps
    })

    await manager.installClaude({ source: 'npm' }, vi.fn())
    await manager.installOpencode({ source: 'npm' }, vi.fn())
    await manager.installCodex({ source: 'npm' }, vi.fn())

    expect(claudeGetVersion).toHaveBeenCalledWith(claudePath, expect.any(AbortSignal))
    expect(opencodeGetVersion).toHaveBeenCalledWith(opencodePath, expect.any(AbortSignal))
    expect(codexGetAdapterVersion).toHaveBeenCalledWith(managedAdapterPath, expect.any(AbortSignal))
  })

  it('aborts and drains standalone detection before disposal completes', async () => {
    const claudePath = '/usr/local/bin/claude'
    inventory.claude.set(claudePath, '2.1.0')
    const entered = Promise.withResolvers<AbortSignal | undefined>()
    const releaseCleanup = Promise.withResolvers<void>()
    const detectDeps = createClaudeDeps(inventory)
    detectDeps.getVersion = async (_path, signal) => {
      entered.resolve(signal)
      await releaseCleanup.promise
      signal?.throwIfAborted()
      return '2.1.0'
    }
    manager = createManager({ detectDeps })

    const callerAbort = new AbortController()
    const detection = manager.detectClaude(callerAbort.signal)
    const observedSignal = await entered.promise
    let disposeSettled = false
    const disposal = manager.dispose().then(() => {
      disposeSettled = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const waitedForCleanup = !disposeSettled
    releaseCleanup.resolve()
    const detectionOutcome = await detection.then(
      () => 'resolved',
      (error: unknown) => (error as Error).name
    )
    await disposal

    expect(observedSignal?.aborted).toBe(true)
    expect(callerAbort.signal.aborted).toBe(false)
    expect(waitedForCleanup).toBe(true)
    expect(detectionOutcome).toBe('AbortError')
  })

  it.each([
    ['getPreflight', 'shutdown'],
    ['getPreflight', 'caller'],
    ['checkEnvironment', 'shutdown']
  ] as const)(
    'aborts and drains all %s runtime probes after %s cancellation',
    async (operation, cancellation) => {
      const claudePath = join(storageRoot, 'claude')
      const opencodePath = join(storageRoot, 'opencode')
      await repository.setClaudeInfo({ resolvedPath: claudePath, version: 'old' })
      await repository.setOpencodeInfo(opencodePath, 'old')
      const claudeEntered = Promise.withResolvers<AbortSignal | undefined>()
      const opencodeEntered = Promise.withResolvers<AbortSignal | undefined>()
      const releaseClaude = Promise.withResolvers<void>()
      const releaseOpencode = Promise.withResolvers<void>()
      manager = createManager({
        detectDeps: {
          ...createClaudeDeps(inventory),
          getVersion: async (_path, signal) => {
            claudeEntered.resolve(signal)
            await releaseClaude.promise
            signal?.throwIfAborted()
            return '2.1.0'
          }
        },
        opencodeDetectDeps: {
          ...createOpencodeDeps(inventory),
          getVersion: async (_path, signal) => {
            opencodeEntered.resolve(signal)
            await releaseOpencode.promise
            // Even a probe that resolves after cancellation must not publish its result.
            return '1.19.0'
          }
        }
      })
      const providers: ProviderPreflightAccess = {
        resolveProviderApiEndpoints: () => [],
        resolveActiveModel: () => undefined,
        isProviderKeyUsable: async () => false
      }
      const controller = new AbortController()
      const pending =
        operation === 'getPreflight'
          ? manager.getPreflight(providers, controller.signal)
          : manager.checkEnvironment()
      const outcome = pending.then(
        () => 'resolved',
        (error: Error) => error.name
      )
      const signals = await Promise.all([claudeEntered.promise, opencodeEntered.promise])
      if (cancellation === 'caller') {
        controller.abort()
        expect(signals.map((signal) => signal?.aborted)).toEqual([true, true])
      }
      let disposed = false
      const disposal = manager.dispose().then(() => {
        disposed = true
      })
      releaseClaude.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      const waitedForSibling = !disposed
      releaseOpencode.resolve()
      await disposal

      expect(signals.map((signal) => signal?.aborted)).toEqual([true, true])
      expect(waitedForSibling).toBe(true)
      expect(await outcome).toBe('AbortError')
      expect(await repository.getSettings()).toMatchObject({
        claude: { version: 'old' },
        opencodeVersion: 'old'
      })
      await expect(
        operation === 'getPreflight' ? manager.getPreflight(providers) : manager.checkEnvironment()
      ).rejects.toMatchObject({ name: 'AbortError' })
    }
  )

  it('propagates failed installation cleanup through disposal', async () => {
    const entered = Promise.withResolvers<void>()
    const cleanupFailure = new Error('Installer cleanup was not confirmed')
    runInstallWithFallbackSpy.mockImplementation(
      ({ signal, installId, onCleanupFailure }) =>
        new Promise((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              onCleanupFailure?.(cleanupFailure)
              resolve({ installId, ok: false, error: 'Installation cancelled.' })
            },
            { once: true }
          )
          entered.resolve()
        })
    )
    const install = manager.installClaude({ source: 'npm' }, vi.fn())
    await entered.promise
    await expect(manager.dispose()).rejects.toBe(cleanupFailure)
    await expect(install).resolves.toMatchObject({ ok: false })
  })

  it('rejects new detection and install work after disposal starts', async () => {
    await manager.dispose()

    await expect(manager.detectClaude(new AbortController().signal)).rejects.toMatchObject({
      name: 'AbortError'
    })
    await expect(manager.installClaude({ source: 'managed' }, vi.fn())).resolves.toMatchObject({
      ok: false,
      error: 'Settings service is shutting down.'
    })
  })

  it('cancels the default Codex JavaScript adapter version probe promptly', async () => {
    await mkdir(dirname(managedAdapterPath), { recursive: true })
    await writeFile(managedAdapterPath, 'setTimeout(() => {}, 1000)\n')
    inventory.opencode.set(managedAdapterPath, 'unused')
    manager = createManager({ codexDetectDeps: undefined })
    const controller = new AbortController()
    const startedAt = Date.now()
    setTimeout(() => controller.abort(), 25)

    await expect(manager.detectCodex(controller.signal)).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(Date.now() - startedAt).toBeLessThan(750)
  })

  it.skipIf(process.platform === 'win32')(
    'reaps the default Codex JavaScript probe descendants on cancellation',
    async () => {
      const pidFile = join(storageRoot, 'codex-probe-pid')
      await mkdir(dirname(managedAdapterPath), { recursive: true })
      await writeFile(managedAdapterPath, descendantProbeSource(pidFile))
      inventory.opencode.set(managedAdapterPath, 'unused')
      manager = createManager({ codexDetectDeps: undefined })
      const controller = new AbortController()
      const result = manager.detectCodex(controller.signal).catch((error: unknown) => error)
      let descendant: number | undefined
      try {
        await vi.waitFor(async () => {
          descendant = Number(await readFile(pidFile, 'utf8'))
          expect(descendant).toBeGreaterThan(0)
        })
        controller.abort()
        expect(await result).toMatchObject({ name: 'AbortError' })
        expect(() => process.kill(descendant!, 0)).toThrow(
          expect.objectContaining({ code: 'ESRCH' })
        )
      } finally {
        controller.abort()
        await result
        killFixtureProcess(descendant)
      }
    }
  )

  it.runIf(process.env.CODEBUDDY_TEST_PATH)(
    'checks an installed CodeBuddy with a local model and no subscription login',
    async () => {
      const path = process.env.CODEBUDDY_TEST_PATH!
      await expect(manager.resolveCodeBuddyExecutable(path, 'internal')).resolves.toBe(path)
    },
    30_000
  )

  it('keeps an unavailable CodeBuddy path and its last version until removal', async () => {
    const codebuddyPath = join(storageRoot, 'saved-codebuddy')
    await writeFile(codebuddyPath, '', { mode: 0o755 })
    await repository.setCodeBuddyInfo(codebuddyPath, '2.139.0')
    await repository.setAgentFramework('codebuddy')
    manager = createManager({
      codebuddyDetectDeps: {
        probe: async () => false,
        env: {},
        homePath: '/home',
        platform: 'linux',
        isExecutable: async (candidate) => candidate === codebuddyPath,
        getVersion: () => Promise.resolve('2.139.0'),
        resolveNpmBinDirs: () => Promise.resolve([])
      }
    })

    await expect(manager.checkEnvironment()).resolves.toMatchObject({
      agentFrameworkId: 'codebuddy',
      runtime: { found: false }
    })
    await manager.detectCodeBuddy()
    expect(await repository.getSettings()).toMatchObject({
      codebuddyPath,
      codebuddyVersion: '2.139.0'
    })
    await rm(codebuddyPath)
    await manager.detectCodeBuddy()
    const updated = await repository.getSettings()
    expect(updated.codebuddyPath).toBeUndefined()
    expect(updated.codebuddyVersion).toBeUndefined()
  })

  it('never retries a mismatched managed shim or its PATH alias as an external CLI', async () => {
    const dir = managedCodeBuddyDir(storageRoot)
    const shim = join(dir, process.platform === 'win32' ? 'codebuddy.cmd' : 'codebuddy')
    const alias = join(storageRoot, process.platform === 'win32' ? 'cbc.cmd' : 'cbc')
    await mkdir(dir, { recursive: true })
    await writeFile(shim, '', { mode: 0o755 })
    await link(shim, alias)
    const probe = vi.fn().mockResolvedValue(true)
    const getVersion = vi.fn().mockResolvedValue('9.0.0')
    manager = createManager({
      codebuddyDetectDeps: {
        ...createOpencodeDeps(inventory),
        platform: process.platform,
        env: { PATH: storageRoot },
        isExecutable: async (path) => path === shim || path === alias,
        probe,
        getVersion
      }
    })
    await expect(manager.resolveCodeBuddyExecutable(shim)).rejects.toThrow(
      'CodeBuddy executable not found'
    )
    expect(getVersion).toHaveBeenCalledTimes(2)
    getVersion.mockResolvedValue(CODEBUDDY_VERSION)
    await expect(manager.resolveCodeBuddyExecutable(shim)).resolves.toBe(shim)
    expect(probe).not.toHaveBeenCalled()
  })

  it('keeps a supported CodeBuddy executable outside discovery paths', async () => {
    const savedPath = join(storageRoot, 'saved-codebuddy')
    await writeFile(savedPath, '', { mode: 0o755 })
    await repository.setCodeBuddyInfo(savedPath, CODEBUDDY_VERSION)
    manager = createManager({
      codebuddyDetectDeps: {
        env: {},
        homePath: '/home',
        platform: 'linux',
        isExecutable: async (candidate) => candidate === savedPath,
        probe: async () => true,
        getVersion: async () => '9.0.0',
        resolveNpmBinDirs: async () => []
      }
    })

    await manager.detectCodeBuddy()
    expect(await repository.getSettings()).toMatchObject({
      codebuddyPath: savedPath,
      codebuddyVersion: '9.0.0'
    })
  })

  it('revalidates a saved CodeBuddy executable before launching it', async () => {
    const savedPath = join(storageRoot, 'saved', 'codebuddy')
    await mkdir(dirname(savedPath), { recursive: true })
    await writeFile(savedPath, '#!/bin/sh\n')
    await chmod(savedPath, 0o755)
    await repository.setCodeBuddyInfo(savedPath, CODEBUDDY_VERSION)
    const probe = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false)
    manager = createManager({
      codebuddyDetectDeps: {
        ...createOpencodeDeps(inventory),
        isExecutable: async (candidate) => candidate === savedPath,
        getVersion: async () => CODEBUDDY_VERSION,
        probe
      }
    })
    await manager.checkEnvironment()
    const providers: ProviderPreflightAccess = {
      resolveProviderApiEndpoints: () => [],
      resolveActiveModel: () => undefined,
      isProviderKeyUsable: async () => false
    }
    expect((await manager.getPreflight(providers)).codebuddyReady).toBe(false)
    await expect(manager.resolveCodeBuddyExecutable(savedPath, 'external')).rejects.toThrow(
      'CodeBuddy executable not found'
    )
    expect(probe).toHaveBeenLastCalledWith(savedPath, 'external', expect.any(AbortSignal))
  })

  it('preserves cached runtime records when live detection misses but their paths still exist', async () => {
    const claudePath = join(storageRoot, 'cached', 'claude')
    const opencodePath = join(storageRoot, 'cached', 'opencode')
    await mkdir(dirname(claudePath), { recursive: true })
    for (const path of [claudePath, opencodePath, managedAdapterPath]) {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, '#!/bin/sh\n')
      await chmod(path, 0o755)
    }
    await repository.setClaudeInfo({ resolvedPath: claudePath, version: 'cached-claude' })
    await repository.setOpencodeInfo(opencodePath, 'cached-opencode')
    await repository.setCodexInfo({
      resolvedPath: managedAdapterPath,
      version: 'cached-adapter',
      nativePath: managedCodexPath,
      nativeVersion: 'cached-native'
    })

    await manager.detectClaude()
    await manager.detectOpencode()
    await manager.detectCodex()

    expect(await repository.getSettings()).toMatchObject({
      claude: { resolvedPath: claudePath, version: 'cached-claude' },
      opencodePath,
      opencodeVersion: 'cached-opencode',
      codex: { resolvedPath: managedAdapterPath, version: 'cached-adapter' }
    })
  })

  it('computes selected-runtime preflight through the narrow provider access interface', async () => {
    const opencodePath = join(storageRoot, 'bin', 'opencode')
    inventory.opencode.set(opencodePath, '1.19.0')
    await repository.setOpencodeInfo(opencodePath, '1.19.0')
    await repository.setAgentFramework('opencode')
    await repository.upsertProvider({
      id: 'provider-a',
      type: 'custom',
      name: 'Provider A',
      model: 'stored-model',
      apiEndpoints: ['chat-completions'],
      keyRef: 'encrypted-key',
      lastValidatedAt: 10
    })
    await repository.setActiveProvider('provider-a', 'model-a')
    const providers: ProviderPreflightAccess = {
      resolveProviderApiEndpoints: vi.fn().mockReturnValue(['chat-completions']),
      resolveActiveModel: vi.fn().mockReturnValue('model-a'),
      isProviderKeyUsable: vi.fn().mockResolvedValue(true)
    }

    const result = await manager.getPreflight(providers)
    const storedProvider = (await repository.getSettings()).providers[0]

    expect(result).toMatchObject({
      agentFrameworkId: 'opencode',
      opencodeReady: true,
      activeProviderReady: true,
      agentReady: true
    })
    expect(providers.resolveProviderApiEndpoints).toHaveBeenCalledWith(storedProvider, 'model-a')
    expect(providers.isProviderKeyUsable).toHaveBeenCalledWith(storedProvider)
  })

  it('projects a never-validated missing app credential as credential_invalid', async () => {
    await repository.upsertProvider({
      id: 'provider-a',
      type: 'custom',
      name: 'Provider A',
      model: 'model-a',
      apiEndpoints: ['messages'],
      keyRef: 'missing-key'
    })
    await repository.setActiveProvider('provider-a', 'model-a')
    const providers: ProviderPreflightAccess = {
      resolveProviderApiEndpoints: vi.fn().mockReturnValue(['messages']),
      resolveActiveModel: vi.fn().mockReturnValue('model-a'),
      isProviderKeyUsable: vi.fn().mockResolvedValue(false)
    }

    await expect(manager.getPreflight(providers)).resolves.toMatchObject({
      providerReadiness: { status: 'not_ready', reason: 'credential_invalid' }
    })
    expect(providers.isProviderKeyUsable).toHaveBeenCalledOnce()
  })

  it('fails Codex preflight when the installed ACP adapter is below the supported version', async () => {
    inventory.codexAdapter.set(managedAdapterPath, 'codex-acp 1.1.4')
    inventory.codexNative.set(managedCodexPath, 'codex-cli 0.166.0')
    await repository.setCodexInfo({
      resolvedPath: managedAdapterPath,
      version: '1.1.4',
      nativePath: managedCodexPath,
      nativeVersion: '0.166.0'
    })
    await repository.setAgentFramework('codex')
    const providers: ProviderPreflightAccess = {
      resolveProviderApiEndpoints: vi.fn().mockReturnValue(undefined),
      resolveActiveModel: vi.fn().mockReturnValue(undefined),
      isProviderKeyUsable: vi.fn().mockResolvedValue(false)
    }

    await expect(manager.getPreflight(providers)).resolves.toMatchObject({
      codexReady: false,
      agentReady: false
    })
  })

  it('refuses to launch an installed Codex ACP adapter below the supported version', async () => {
    await mkdir(dirname(managedAdapterPath), { recursive: true })
    await writeFile(managedAdapterPath, '#!/usr/bin/env node\n')
    await chmod(managedAdapterPath, 0o755)
    inventory.codexAdapter.set(managedAdapterPath, 'codex-acp 1.1.4')

    await expect(
      manager.resolveCodexExecutable(managedAdapterPath, managedCodexPath)
    ).rejects.toThrow(
      'Codex ACP adapter 1.1.4 is no longer supported. Update to 2.6.0 or later in settings.'
    )
  })

  it('avoids a third configured-runtime probe pass across the startup inspection chain', async () => {
    const claudePath = join(storageRoot, 'bin', 'claude')
    const opencodePath = join(storageRoot, 'bin', 'opencode')
    inventory.claude.set(claudePath, '2.1.118')
    inventory.opencode.set(opencodePath, '1.19.0')
    inventory.codexAdapter.set(managedAdapterPath, 'codex-acp 2.6.0')
    inventory.codexNative.set(managedCodexPath, 'codex-cli 0.166.0')
    await repository.setClaudeInfo({ resolvedPath: claudePath, version: '2.1.118' })
    await repository.setOpencodeInfo(opencodePath, '1.19.0')
    await repository.setCodexInfo({
      resolvedPath: managedAdapterPath,
      version: '2.6.0',
      nativePath: managedCodexPath,
      nativeVersion: '0.166.0'
    })

    const claudeDeps = createClaudeDeps(inventory)
    const opencodeDeps = createOpencodeDeps(inventory)
    const codexDeps = createCodexDeps(inventory, managedAdapterPath, managedCodexPath)
    const getClaudeVersion = vi.fn(claudeDeps.getVersion)
    const getOpencodeVersion = vi.fn(opencodeDeps.getVersion)
    const getAdapterVersion = vi.fn(codexDeps.getAdapterVersion)
    const getCodexVersion = vi.fn(codexDeps.getCodexVersion)
    manager = createManager({
      detectDeps: { ...claudeDeps, getVersion: getClaudeVersion },
      opencodeDetectDeps: { ...opencodeDeps, getVersion: getOpencodeVersion },
      codexDetectDeps: { ...codexDeps, getAdapterVersion, getCodexVersion }
    })
    const providers: ProviderPreflightAccess = {
      resolveProviderApiEndpoints: vi.fn().mockReturnValue(undefined),
      resolveActiveModel: vi.fn().mockReturnValue(undefined),
      isProviderKeyUsable: vi.fn().mockResolvedValue(false)
    }

    await manager.getPreflight(providers)
    await manager.checkEnvironment()
    const refreshed = await manager.getPreflight(providers)

    expect(refreshed).toMatchObject({
      claudeReady: true,
      opencodeReady: true,
      codexReady: true
    })
    expect(
      getClaudeVersion.mock.calls.filter(([path]) => path === claudePath).length
    ).toBeLessThanOrEqual(2)
    expect(
      getOpencodeVersion.mock.calls.filter(([path]) => path === opencodePath).length
    ).toBeLessThanOrEqual(2)
    expect(
      getAdapterVersion.mock.calls.filter(([path]) => path === managedAdapterPath).length
    ).toBeLessThanOrEqual(2)
    expect(
      getCodexVersion.mock.calls.filter(([path]) => path === managedCodexPath).length
    ).toBeLessThanOrEqual(2)
  })

  it('probes again for an independent Preflight call after an external runtime change', async () => {
    const claudePath = join(storageRoot, 'bin', 'claude')
    inventory.claude.set(claudePath, '2.1.0')
    await repository.setClaudeInfo({ resolvedPath: claudePath, version: '2.1.0' })
    const claudeDeps = createClaudeDeps(inventory)
    const getVersion = vi.fn(claudeDeps.getVersion)
    manager = createManager({ detectDeps: { ...claudeDeps, getVersion } })
    const providers: ProviderPreflightAccess = {
      resolveProviderApiEndpoints: vi.fn().mockReturnValue(undefined),
      resolveActiveModel: vi.fn().mockReturnValue(undefined),
      isProviderKeyUsable: vi.fn().mockResolvedValue(false)
    }

    await manager.getPreflight(providers)
    inventory.claude.set(claudePath, undefined)
    const refreshed = await manager.getPreflight(providers)

    expect(refreshed.claudeReady).toBe(false)
    expect(getVersion).toHaveBeenCalledTimes(2)
  })

  it('projects a newly detected runtime without a third version subprocess', async () => {
    const claudePath = posix.join('/detected', 'claude')
    inventory.claude.set(claudePath, '2.1.118')
    const claudeDeps = createClaudeDeps(inventory)
    const getVersion = vi.fn(claudeDeps.getVersion)
    manager = createManager({
      detectDeps: {
        ...claudeDeps,
        env: { PATH: posix.dirname(claudePath) },
        getVersion
      }
    })
    const providers: ProviderPreflightAccess = {
      resolveProviderApiEndpoints: vi.fn().mockReturnValue(undefined),
      resolveActiveModel: vi.fn().mockReturnValue(undefined),
      isProviderKeyUsable: vi.fn().mockResolvedValue(false)
    }

    expect((await manager.getPreflight(providers)).claudeReady).toBe(false)
    await manager.checkEnvironment()
    const refreshed = await manager.getPreflight(providers)

    expect(refreshed.claudeReady).toBe(true)
    expect(
      getVersion.mock.calls.filter(([path]) => path === claudePath).length
    ).toBeLessThanOrEqual(2)
  })

  it('reuses a failed configured-runtime probe across the startup chain', async () => {
    const claudePath = join(storageRoot, 'broken', 'claude')
    await mkdir(dirname(claudePath), { recursive: true })
    await writeFile(claudePath, '#!/bin/sh\n')
    await repository.setClaudeInfo({ resolvedPath: claudePath, version: 'stale' })
    const claudeDeps = createClaudeDeps(inventory)
    const getVersion = vi.fn(claudeDeps.getVersion)
    manager = createManager({ detectDeps: { ...claudeDeps, getVersion } })
    const providers: ProviderPreflightAccess = {
      resolveProviderApiEndpoints: vi.fn().mockReturnValue(undefined),
      resolveActiveModel: vi.fn().mockReturnValue(undefined),
      isProviderKeyUsable: vi.fn().mockResolvedValue(false)
    }

    expect((await manager.getPreflight(providers)).claudeReady).toBe(false)
    await manager.checkEnvironment()
    expect((await manager.getPreflight(providers)).claudeReady).toBe(false)

    expect(getVersion).toHaveBeenCalledTimes(1)
  })

  it('reuses partial Codex probes through fallback detection and component diagnostics', async () => {
    inventory.codexAdapter.set(managedAdapterPath, 'codex-acp 2.6.0')
    await repository.setCodexInfo({
      resolvedPath: managedAdapterPath,
      version: 'stale-adapter',
      nativePath: managedCodexPath,
      nativeVersion: 'stale-native'
    })
    const codexDeps = createCodexDeps(inventory, managedAdapterPath, managedCodexPath)
    const getAdapterVersion = vi.fn(codexDeps.getAdapterVersion)
    const getCodexVersion = vi.fn(codexDeps.getCodexVersion)
    const smokeInitialize = vi.fn(codexDeps.smokeInitialize)
    manager = createManager({
      codexDetectDeps: { ...codexDeps, getAdapterVersion, getCodexVersion, smokeInitialize }
    })
    const providers: ProviderPreflightAccess = {
      resolveProviderApiEndpoints: vi.fn().mockReturnValue(undefined),
      resolveActiveModel: vi.fn().mockReturnValue(undefined),
      isProviderKeyUsable: vi.fn().mockResolvedValue(false)
    }

    expect((await manager.getPreflight(providers)).codexReady).toBe(false)
    await manager.checkEnvironment()
    expect((await manager.getPreflight(providers)).codexReady).toBe(false)

    expect(
      getAdapterVersion.mock.calls.filter(([path]) => path === managedAdapterPath)
    ).toHaveLength(1)
    expect(getCodexVersion.mock.calls.filter(([path]) => path === managedCodexPath)).toHaveLength(1)
    expect(smokeInitialize).toHaveBeenCalledTimes(1)
  })

  it('uses the shared allocator and forwards the same event sink through managed installs', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(123)
    const allocateSettingsIdSequence = vi
      .fn<() => number>()
      .mockReturnValueOnce(11)
      .mockReturnValueOnce(12)
      .mockReturnValueOnce(13)
      .mockReturnValueOnce(14)
    const onEvent = vi.fn<(event: ClaudeInstallEvent) => void>()
    const installManagedClaudeImpl: NonNullable<ManagerOptions['installManagedClaudeImpl']> = vi.fn(
      async (options) => {
        options.onEvent({
          kind: 'log',
          installId: options.installId,
          stream: 'system',
          chunk: 'claude\n'
        })
        return {
          result: { installId: options.installId, ok: true },
          resolvedPath: join(storageRoot, 'installed', 'claude'),
          version: '2.1.0'
        }
      }
    )
    const installManagedOpencodeImpl: NonNullable<ManagerOptions['installManagedOpencodeImpl']> =
      vi.fn(async (options) => {
        options.onEvent({
          kind: 'log',
          installId: options.installId,
          stream: 'system',
          chunk: 'opencode\n'
        })
        return {
          result: { installId: options.installId, ok: true },
          resolvedPath: join(storageRoot, 'installed', 'opencode'),
          version: '1.19.0'
        }
      })
    const installManagedCodexImpl: NonNullable<ManagerOptions['installManagedCodexImpl']> = vi.fn(
      async (options) => {
        options.onEvent({
          kind: 'log',
          installId: options.installId,
          stream: 'system',
          chunk: 'codex\n'
        })
        return {
          result: { installId: options.installId, ok: true },
          adapterPath: managedAdapterPath,
          adapterVersion: '2.6.0',
          codexPath: managedCodexPath,
          codexVersion: '0.166.0'
        }
      }
    )
    const installManagedCodeBuddyImpl: NonNullable<ManagerOptions['installManagedCodeBuddyImpl']> =
      vi.fn(async (options) => {
        options.onEvent({
          kind: 'log',
          installId: options.installId,
          stream: 'system',
          chunk: 'codebuddy\n'
        })
        return {
          result: { installId: options.installId, ok: true },
          resolvedPath: join(storageRoot, 'installed', 'codebuddy'),
          version: CODEBUDDY_VERSION
        }
      })
    const claudePath = join(storageRoot, 'installed', 'claude')
    inventory.claude.set(claudePath, '2.1.0')
    manager = createManager({
      allocateSettingsIdSequence,
      installManagedClaudeImpl,
      installManagedOpencodeImpl,
      installManagedCodeBuddyImpl,
      installManagedCodexImpl
    })

    const results = [
      await manager.installClaude({ source: 'managed' }, onEvent),
      await manager.installOpencode({ source: 'managed' }, onEvent),
      await manager.installCodeBuddy({ source: 'managed' }, onEvent),
      await manager.installCodex({ source: 'managed' }, onEvent)
    ]

    expect(results.map((result) => result.installId)).toEqual([
      'install-123-11',
      'install-opencode-123-12',
      'install-codebuddy-123-13',
      'install-codex-123-14'
    ])
    expect(allocateSettingsIdSequence).toHaveBeenCalledTimes(4)
    for (const installer of [
      installManagedClaudeImpl,
      installManagedOpencodeImpl,
      installManagedCodeBuddyImpl,
      installManagedCodexImpl
    ]) {
      expect(installer).toHaveBeenCalledWith(expect.objectContaining({ onEvent }))
    }
    expect(onEvent.mock.calls.map(([event]) => event.installId)).toEqual([
      'install-123-11',
      'install-opencode-123-12',
      'install-codebuddy-123-13',
      'install-codex-123-14'
    ])
  })

  it('excludes installation until detection finishes publishing its snapshot', async () => {
    inventory.codexAdapter.set(managedAdapterPath, '2.6.0')
    inventory.codexNative.set(managedCodexPath, '0.166.0')
    const publishing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const setInfo = repository.setCodexInfo.bind(repository)
    vi.spyOn(repository, 'setCodexInfo').mockImplementationOnce(async (info) => {
      publishing.resolve()
      await release.promise
      return setInfo(info)
    })
    const installManagedCodexImpl = vi.fn(async ({ installId }: { installId: string }) => ({
      result: { installId, ok: false, error: 'installer reached' }
    }))
    manager = createManager({ installManagedCodexImpl })
    const detection = manager.detectCodex()
    await publishing.promise
    try {
      await expect(manager.installCodex({ source: 'managed' }, vi.fn())).resolves.toMatchObject({
        ok: false,
        error: 'Runtime detection is in progress. Retry after it finishes.'
      })
      expect(installManagedCodexImpl).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await detection
    }
    await expect(manager.installCodex({ source: 'managed' }, vi.fn())).resolves.toMatchObject({
      error: 'installer reached'
    })
  })

  it('keeps bootstrap ACP initialization inside the runtime detection admission', async () => {
    inventory.codexAdapter.set(managedAdapterPath, '2.6.0')
    inventory.codexNative.set(managedCodexPath, '0.166.0')
    await repository.setCodexInfo({
      resolvedPath: managedAdapterPath,
      version: '2.6.0',
      nativePath: managedCodexPath,
      nativeVersion: '0.166.0'
    })
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<boolean>()
    const install = vi.fn(async ({ installId }: { installId: string }) => ({
      result: { installId, ok: false, error: 'installer reached' }
    }))
    manager = createManager({
      codexDetectDeps: {
        ...createCodexDeps(inventory, managedAdapterPath, managedCodexPath),
        smokeInitialize: async () => {
          started.resolve()
          return release.promise
        }
      },
      installManagedCodexImpl: install
    })
    const bootstrap = manager.bootstrapCodex(vi.fn())
    await started.promise
    try {
      await expect(manager.installCodex({ source: 'managed' }, vi.fn())).resolves.toMatchObject({
        ok: false,
        error: 'Runtime detection is in progress. Retry after it finishes.'
      })
      expect(install).not.toHaveBeenCalled()
    } finally {
      release.resolve(true)
      await bootstrap
    }
    await expect(manager.installCodex({ source: 'managed' }, vi.fn())).resolves.toMatchObject({
      error: 'installer reached'
    })
  })

  it('rejects independent detection during installation and admits it after failure', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    manager = createManager({
      installManagedCodexImpl: async ({ installId }) => {
        started.resolve()
        await release.promise
        return { result: { installId, ok: false, error: 'stopped' } }
      }
    })
    const install = manager.installCodex({ source: 'managed' }, vi.fn())
    await started.promise
    try {
      await expect(manager.detectCodex()).rejects.toThrow('Runtime installation is in progress')
      await expect(manager.detectClaude()).rejects.toThrow('Runtime installation is in progress')
    } finally {
      release.resolve()
      await install
    }
    await expect(manager.detectCodex()).resolves.toBeUndefined()
  })

  it('rejects a second managed runtime install until the active install finishes', async () => {
    const installStarted = Promise.withResolvers<void>()
    const releaseInstall = Promise.withResolvers<void>()
    const installManagedClaudeImpl: NonNullable<ManagerOptions['installManagedClaudeImpl']> = vi.fn(
      async ({ installId }) => {
        installStarted.resolve()
        await releaseInstall.promise
        return { result: { installId, ok: false, error: 'first install stopped' } }
      }
    )
    const installManagedOpencodeImpl: NonNullable<ManagerOptions['installManagedOpencodeImpl']> =
      vi.fn(async ({ installId }) => ({
        result: { installId, ok: false, error: 'second installer was invoked' }
      }))
    manager = createManager({ installManagedClaudeImpl, installManagedOpencodeImpl })

    const firstInstall = manager.installClaude({ source: 'managed' }, vi.fn())
    await installStarted.promise

    try {
      await expect(manager.installOpencode({ source: 'managed' }, vi.fn())).resolves.toMatchObject({
        ok: false,
        error: 'Another install is already in progress.'
      })
      expect(installManagedOpencodeImpl).not.toHaveBeenCalled()
    } finally {
      releaseInstall.resolve()
      await firstInstall
    }

    await expect(manager.installOpencode({ source: 'managed' }, vi.fn())).resolves.toMatchObject({
      ok: false,
      error: 'second installer was invoked'
    })
    expect(installManagedOpencodeImpl).toHaveBeenCalledOnce()
  })

  it('rejects managed runtime installs while update handoff holds admission', async () => {
    const installManagedClaudeImpl: NonNullable<ManagerOptions['installManagedClaudeImpl']> = vi.fn(
      async ({ installId }) => ({
        result: { installId, ok: false, error: 'installer was invoked' }
      })
    )
    manager = createManager({ installManagedClaudeImpl })
    const releaseAdmission = manager.holdInstallAdmission()

    try {
      await expect(manager.installClaude({ source: 'managed' }, vi.fn())).resolves.toMatchObject({
        ok: false,
        error: 'Another install is already in progress.'
      })
      expect(installManagedClaudeImpl).not.toHaveBeenCalled()
    } finally {
      releaseAdmission()
    }

    await manager.installClaude({ source: 'managed' }, vi.fn())
    expect(installManagedClaudeImpl).toHaveBeenCalledOnce()
  })

  it('keeps admission closed until every overlapping handoff releases it', async () => {
    const installManagedClaudeImpl: NonNullable<ManagerOptions['installManagedClaudeImpl']> = vi.fn(
      async ({ installId }) => ({
        result: { installId, ok: false, error: 'installer was invoked' }
      })
    )
    manager = createManager({ installManagedClaudeImpl })
    const releaseUpdate = manager.holdInstallAdmission()
    const releaseDataRoot = manager.holdInstallAdmission()

    releaseUpdate()
    await expect(manager.installClaude({ source: 'managed' }, vi.fn())).resolves.toMatchObject({
      ok: false,
      error: 'Another install is already in progress.'
    })
    expect(installManagedClaudeImpl).not.toHaveBeenCalled()

    releaseDataRoot()
    await manager.installClaude({ source: 'managed' }, vi.fn())
    expect(installManagedClaudeImpl).toHaveBeenCalledOnce()
  })

  it('keeps managed CodeBuddy installs behind the shared install lock', async () => {
    const installStarted = Promise.withResolvers<void>()
    const releaseInstall = Promise.withResolvers<void>()
    const installManagedClaudeImpl: NonNullable<ManagerOptions['installManagedClaudeImpl']> = vi.fn(
      async ({ installId }) => {
        installStarted.resolve()
        await releaseInstall.promise
        return { result: { installId, ok: false, error: 'first install stopped' } }
      }
    )
    const installManagedCodeBuddyImpl: NonNullable<ManagerOptions['installManagedCodeBuddyImpl']> =
      vi.fn(async ({ installId }) => ({
        result: { installId, ok: false, error: 'second installer was invoked' }
      }))
    manager = createManager({ installManagedClaudeImpl, installManagedCodeBuddyImpl })

    const firstInstall = manager.installClaude({ source: 'managed' }, vi.fn())
    await installStarted.promise

    try {
      await expect(manager.installCodeBuddy({ source: 'managed' }, vi.fn())).resolves.toMatchObject(
        {
          ok: false,
          error: 'Another install is already in progress.'
        }
      )
      expect(installManagedCodeBuddyImpl).not.toHaveBeenCalled()
    } finally {
      releaseInstall.resolve()
      await firstInstall
    }
  })

  it('verifies a managed Windows CodeBuddy shim through the command shell', async () => {
    const run = vi.fn(async () => ({ stdout: '2.138.0\n' }))
    const binPath = 'C:\\Open-Science\\codebuddy.cmd'

    await expect(verifyCodeBuddyVersion(binPath, 'win32', run)).resolves.toBe('2.138.0')
    expect(run).toHaveBeenCalledWith(`"${binPath}"`, ['--version'], {
      timeout: 15_000,
      windowsHide: true,
      shell: true
    })
  })

  it('updates only the managed adapter when Codex CLI is user-owned', async () => {
    const externalCodexPath = join(storageRoot, 'user-bin', 'codex')
    inventory.codexNative.set(externalCodexPath, 'codex-cli 0.166.0')
    await repository.setCodexInfo({
      resolvedPath: managedAdapterPath,
      version: '1.1.4',
      nativePath: externalCodexPath,
      nativeVersion: '0.166.0'
    })
    const installManagedCodexImpl: NonNullable<ManagerOptions['installManagedCodexImpl']> = vi.fn(
      async ({ installId }) => ({
        result: { installId, ok: true },
        adapterPath: managedAdapterPath,
        adapterVersion: '2.6.0',
        codexPath: externalCodexPath,
        codexVersion: '0.166.0'
      })
    )
    manager = createManager({ installManagedCodexImpl })

    await manager.installCodex({ source: 'managed' }, vi.fn())

    expect(installManagedCodexImpl).toHaveBeenCalledWith(
      expect.objectContaining({ existingCodexPath: externalCodexPath })
    )
    expect((await repository.getSettings()).codex).toMatchObject({
      resolvedPath: managedAdapterPath,
      version: '2.6.0',
      nativePath: externalCodexPath,
      nativeVersion: '0.166.0'
    })
  })

  it('falls back to the managed Codex CLI when the stored user-owned path is stale', async () => {
    const staleCodexPath = join(storageRoot, 'missing-user-bin', 'codex')
    await repository.setCodexInfo({
      resolvedPath: managedAdapterPath,
      version: '1.1.4',
      nativePath: staleCodexPath,
      nativeVersion: '0.166.0'
    })
    const installManagedCodexImpl: NonNullable<ManagerOptions['installManagedCodexImpl']> = vi.fn(
      async ({ installId }) => ({
        result: { installId, ok: true },
        adapterPath: managedAdapterPath,
        adapterVersion: '2.6.0',
        codexPath: managedCodexPath,
        codexVersion: '0.166.0'
      })
    )
    manager = createManager({ installManagedCodexImpl })

    await manager.installCodex({ source: 'managed' }, vi.fn())

    expect(installManagedCodexImpl).toHaveBeenCalledWith(
      expect.not.objectContaining({ existingCodexPath: expect.anything() })
    )
    expect((await repository.getSettings()).codex).toMatchObject({
      nativePath: managedCodexPath,
      nativeVersion: '0.166.0'
    })
  })

  it('preserves a managed Claude runtime when the replacement cannot report a version', async () => {
    const existingPath = join(managedClaudeDir(storageRoot), 'claude')
    await mkdir(dirname(existingPath), { recursive: true })
    await writeFile(existingPath, 'WORKING-CLAUDE')
    await repository.setClaudeInfo({ resolvedPath: existingPath, version: '2.1.208' })
    const replacement = Buffer.from('BROKEN-CLAUDE')
    const tgz = buildManagedClaudeTgz(replacement)
    const detectDeps = createClaudeDeps(inventory)
    detectDeps.getVersion = async (path) =>
      (await readFile(path, 'utf8')) === 'WORKING-CLAUDE' ? '2.1.208' : undefined
    manager = createManager({
      detectDeps,
      installManagedClaudeImpl: (options) =>
        installManagedClaude({
          ...options,
          registries: ['https://reg'],
          platform: {
            key: 'linux-x64',
            pkg: '@anthropic-ai/claude-code-linux-x64',
            binName: 'claude'
          },
          fetchJson: async (url) =>
            url.endsWith('claude-code-linux-x64/2.1.209')
              ? { dist: { tarball: 'https://reg/x.tgz', integrity: sha512(tgz) } }
              : { 'dist-tags': { latest: '2.1.209' } },
          fetchTarball: async () => ({ stream: Readable.from([tgz]), totalBytes: tgz.length })
        })
    })

    const onEvent = vi.fn<(event: ClaudeInstallEvent) => void>()
    await expect(manager.installClaude({ source: 'managed' }, onEvent)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('could not report its version')
    })
    expect(await readFile(existingPath, 'utf8')).toBe('WORKING-CLAUDE')
    expect((await repository.getSettings()).claude).toEqual({
      resolvedPath: existingPath,
      version: '2.1.208'
    })
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'log',
        stream: 'system',
        chunk: expect.stringContaining('could not report its version')
      })
    )
  })

  it('preserves unmanaged runtimes and falls back to the built-in Agent on uninstall', async () => {
    const unmanagedClaude = join(storageRoot, 'external', 'claude')
    await repository.setClaudeInfo({ resolvedPath: unmanagedClaude, version: '2.1.0' })

    await expect(manager.uninstallClaude()).resolves.toEqual({ activeBackendAffected: false })
    expect((await repository.getSettings()).claude?.resolvedPath).toBe(unmanagedClaude)

    const opencodePath = join(managedOpencodeDir(storageRoot), 'opencode')
    await mkdir(dirname(opencodePath), { recursive: true })
    await writeFile(opencodePath, '#!/bin/sh\n')
    await chmod(opencodePath, 0o755)
    await repository.setOpencodeInfo(opencodePath, '1.19.0')
    await repository.setCodexInfo({
      resolvedPath: managedAdapterPath,
      version: '2.6.0',
      nativePath: managedCodexPath,
      nativeVersion: '0.166.0'
    })
    await repository.setAgentFramework('opencode')
    inventory.codexAdapter.set(managedAdapterPath, 'codex-acp 2.6.0')
    inventory.codexNative.set(managedCodexPath, 'codex-cli 0.166.0')
    // The stored Claude path exists as a candidate but cannot report a version, so it is not ready.
    inventory.claude.set(unmanagedClaude, undefined)

    await expect(manager.uninstallOpencode()).resolves.toEqual({ activeBackendAffected: true })

    expect(await repository.getSettings()).toMatchObject({
      agentFrameworkId: 'open-science-agent',
      claude: { resolvedPath: unmanagedClaude },
      codex: { resolvedPath: managedAdapterPath }
    })
    expect((await repository.getSettings()).opencodePath).toBeUndefined()
  })

  it('mounts the Skill projection for shared, isolated, and custom Claude probes', async () => {
    const executeClaudeProbe = vi.fn().mockResolvedValue(undefined)
    manager = createManager({ executeClaudeProbe })
    const executablePath = join(storageRoot, 'bin', 'claude')
    await repository.setClaudeInfo({ resolvedPath: executablePath, version: '2.1.0' })
    const settings = await repository.getSettings()
    const configDir = getAppClaudeConfigDir(storageRoot)
    const projectionRoot = join(
      storageRoot,
      'runtime-support',
      'agent-skills',
      'claude',
      'v1',
      'revision-1'
    )
    const provisionRuntime = vi.spyOn(manager, 'provisionClaudeRuntimeConfig').mockResolvedValue({
      mainAllowedNames: [],
      privateProfileDir: configDir,
      settingsPath: join(configDir, 'settings.json'),
      privateSettings: {},
      skillProjection: { root: projectionRoot, revision: 'revision-1' }
    })

    await expect(
      manager.runClaudeSubscriptionProbe(
        { type: 'claude-shared', model: 'claude-sonnet' },
        settings
      )
    ).resolves.toEqual({ ok: true, category: 'ok' })
    await expect(
      manager.runClaudeSubscriptionProbe(
        { type: 'claude-isolated', model: 'claude-sonnet', key: 'setup-token' },
        settings
      )
    ).resolves.toEqual({ ok: true, category: 'ok' })
    await expect(
      manager.runClaudeSubscriptionProbe(
        {
          type: 'custom',
          model: 'custom-model',
          baseUrl: 'https://gateway.example/v1',
          key: 'api-key'
        },
        settings
      )
    ).resolves.toEqual({ ok: true, category: 'ok' })

    expect(provisionRuntime).toHaveBeenCalledTimes(3)
    expect(executeClaudeProbe).toHaveBeenNthCalledWith(
      1,
      executablePath,
      expect.objectContaining({ CLAUDE_CONFIG_DIR: join(storageRoot, 'user-claude') }),
      [
        '--settings',
        join(configDir, 'settings.json'),
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--permission-mode',
        'default',
        '--add-dir',
        projectionRoot
      ]
    )
    expect(executeClaudeProbe).toHaveBeenNthCalledWith(
      2,
      executablePath,
      expect.objectContaining({
        CLAUDE_CONFIG_DIR: configDir,
        CLAUDE_CODE_OAUTH_TOKEN: 'setup-token'
      }),
      ['--add-dir', projectionRoot]
    )
    expect(executeClaudeProbe).toHaveBeenNthCalledWith(
      3,
      executablePath,
      expect.objectContaining({
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_BASE_URL: 'https://gateway.example',
        ANTHROPIC_AUTH_TOKEN: 'api-key'
      }),
      ['--add-dir', projectionRoot]
    )
  })

  describe('subscription probe process launch', () => {
    const installations = [
      { name: 'native executable with spaces', native: true, spacedExecutable: true },
      { name: 'native executable with spaced runtime paths', native: true, spacedRuntime: true },
      { name: 'native executable with space-free paths', native: true },
      { name: 'JavaScript CLI entry with spaces', native: false, spacedExecutable: true },
      { name: 'Windows npm shim', native: false, shim: true, spacedExecutable: true }
    ]

    for (const installation of installations) {
      it
        .skipIf(process.platform !== 'win32' && (installation.native || installation.shim))
        .each(['claude-shared', 'claude-isolated'] as const)(
        `validates %s using ${installation.name}`,
        async (type) => {
          const binDir = join(storageRoot, installation.spacedExecutable ? 'THANH HUY LE' : 'bin')
          const configDir = join(storageRoot, installation.spacedRuntime ? 'Data Location' : 'data')
          const projectionRoot = join(configDir, 'skills')
          const settingsPath = join(configDir, 'settings.json')
          await mkdir(binDir, { recursive: true })
          const expectedArgs = [
            ...(type === 'claude-shared'
              ? [
                  '--settings',
                  settingsPath,
                  '--setting-sources',
                  '',
                  '--strict-mcp-config',
                  '--permission-mode',
                  'default'
                ]
              : []),
            '--add-dir',
            projectionRoot,
            '-p',
            'ok'
          ]
          const expectedPath = join(binDir, 'expected.txt')
          await writeFile(expectedPath, expectedArgs.join('\n') + '\n')
          let executablePath: string
          if (installation.native) {
            // Windows ships this compiler with .NET Framework. Use a real executable so cmd.exe's
            // quoting/empty-argument behavior is exercised, without a Claude account or network.
            const sourcePath = join(binDir, 'Probe.cs')
            executablePath = join(binDir, 'claude.exe')
            await writeFile(
              sourcePath,
              `
using System;
using System.IO;
using System.Linq;
class Probe {
  static int Main(string[] args) {
    var expected = File.ReadAllLines(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "expected.txt"));
    if (args.SequenceEqual(expected)) return 0;
    Console.Error.WriteLine("Invalid CLI arguments: " + string.Join(" | ", args));
    return 2;
  }
}`
            )
            execFileSync(
              join(
                process.env.SystemRoot!,
                'Microsoft.NET',
                'Framework64',
                'v4.0.30319',
                'csc.exe'
              ),
              ['/nologo', `/out:${executablePath}`, sourcePath],
              { windowsHide: true }
            )
          } else {
            const packageDir = installation.shim
              ? join(binDir, 'node_modules', '@anthropic-ai', 'claude-code')
              : binDir
            await mkdir(packageDir, { recursive: true })
            const entryPath = join(packageDir, 'cli.mjs')
            await writeFile(
              entryPath,
              `import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
assert.deepEqual(process.argv.slice(2), ${JSON.stringify(expectedArgs)});
writeFileSync(${JSON.stringify(join(binDir, 'received.txt'))}, 'validated');
console.log('ok');\n`
            )
            executablePath = entryPath
            if (installation.shim) {
              executablePath = join(binDir, 'claude.cmd')
              await writeFile(
                executablePath,
                `@echo off\r\n"${process.execPath}" "${entryPath}" %*\r\n`
              )
              await writeFile(
                join(packageDir, 'package.json'),
                JSON.stringify({ bin: { claude: 'cli.mjs' } })
              )
            }
          }
          vi.spyOn(manager, 'provisionClaudeRuntimeConfig').mockResolvedValue({
            mainAllowedNames: [],
            privateProfileDir: configDir,
            settingsPath,
            privateSettings: {},
            skillProjection: { root: projectionRoot, revision: 'test' }
          })
          const settings = {
            ...(await repository.getSettings()),
            claude: { resolvedPath: executablePath, version: '2.1.309' }
          }
          await expect(
            manager.runClaudeSubscriptionProbe({ type, key: 'test-token' }, settings)
          ).resolves.toEqual({ ok: true, category: 'ok' })
          if (!installation.native) {
            await expect(readFile(join(binDir, 'received.txt'), 'utf8')).resolves.toBe('validated')
          }
        }
      )
    }
  })

  it('prepares shared documents without transferring Specialist authority into Main', async () => {
    const { ConnectorSettingsModule } = await import('./connector-settings')
    const connectors = new ConnectorSettingsModule(repository)
    const skills = {
      materializeSkills: vi.fn().mockResolvedValue(undefined),
      listHostSkills: vi
        .fn()
        .mockResolvedValue([{ id: 'disabled', name: 'private-research', source: 'personal' }])
    } as unknown as SkillCatalogModule
    manager = createManager({ connectors, skills })
    const settings = { ...(await repository.getSettings()), disabledSkillIds: ['disabled'] }
    const root = join(storageRoot, 'codex')
    const [main, specialist] = await Promise.all([
      manager.prepareAgentSkillDiscovery(settings, root, new Set()),
      manager.prepareAgentSkillDiscovery(settings, root, new Set(['disabled', 'mcp-orphadata']), [
        'mcp-orphadata',
        'private-research'
      ])
    ])
    expect(main.allowedNames).not.toContain('mcp-orphadata')
    expect(main.allowedNames).not.toContain('private-research')
    expect(specialist.allowedNames).toEqual(
      expect.arrayContaining(['mcp-orphadata', 'private-research'])
    )
    expect(specialist.mainAllowedNames).toEqual(main.mainAllowedNames)
    expect(specialist.mainAllowedNames).not.toContain('private-research')
    const path = join(root, 'skills', 'mcp-orphadata', 'SKILL.md')
    expect(main.allowedPaths).not.toContain(path)
    expect(specialist.allowedPaths).toContain(path)
    await manager.prepareAgentSkillDiscovery(settings, root, new Set(), [])
    await expect(readFile(path, 'utf8')).resolves.toContain('get_disease_genes')
    expect(await repository.getSettings()).not.toHaveProperty('enabledConnectorIds')
  })

  it('aligns OpenCode public skill IDs and permission paths without enabling disabled skills', async () => {
    const { ConnectorSettingsModule } = await import('./connector-settings')
    const connectors = new ConnectorSettingsModule(repository)
    const materializeSkills = vi.fn().mockResolvedValue(undefined)
    const skills = {
      materializeSkills,
      listHostSkills: vi.fn().mockResolvedValue([
        { id: 'imported-abstract-summarizer', name: 'abstract-summarizer', source: 'imported' },
        { id: 'private', name: 'private-research', source: 'personal' }
      ])
    } as unknown as SkillCatalogModule
    manager = createManager({ connectors, skills })
    const settings = { ...(await repository.getSettings()), disabledSkillIds: ['private'] }
    const root = join(storageRoot, 'opencode', 'config', 'opencode')
    const options = { directoryLayout: 'agent-facing-shared' as const }
    const discovery = await manager.prepareAgentSkillDiscovery(
      settings,
      root,
      new Set(),
      undefined,
      options
    )

    expect(materializeSkills).toHaveBeenCalledWith(root, [], expect.any(Set), options)
    expect(discovery.allowedNames).toContain('abstract-summarizer')
    expect(discovery.allowedPaths).toContain(
      join(root, 'skills', 'abstract-summarizer', 'SKILL.md')
    )
    expect(discovery.allowedNames).not.toContain('private-research')
    expect(discovery.allowedPaths).not.toContain(
      join(root, 'skills', 'private-research', 'SKILL.md')
    )
    expect(discovery.allowedPaths.some((path) => path.includes('os-imported-'))).toBe(false)
  })

  it('synchronizes provisioned custom Connector docs into isolated agent Skill roots', async () => {
    const customSkillName = 'mcp-xt'
    const sourceDir = join(connectorSkillSourceDir(storageRoot), customSkillName)
    await mkdir(sourceDir, { recursive: true })
    await writeFile(
      join(sourceDir, 'SKILL.md'),
      '---\nname: mcp-xt\ndescription: Use XT records.\nsource: connector\n---\n\n# XT\n',
      'utf8'
    )
    let materialized = [customSkillName]
    const connectors = {
      getConnectors: vi.fn().mockResolvedValue(undefined),
      enabledConnectorIds: vi.fn().mockReturnValue([]),
      materializedCustomSkillNames: vi.fn(() => materialized)
    } as unknown as ConnectorSettingsModule
    manager = createManager({ connectors })
    const agentRoot = join(storageRoot, 'isolated-agent')
    const targetFile = join(agentRoot, 'skills', customSkillName, 'SKILL.md')

    await expect(
      manager.materializeAgentSkills(await repository.getSettings(), agentRoot, new Set())
    ).resolves.toEqual([customSkillName])
    await expect(readFile(targetFile, 'utf8')).resolves.toContain('Use XT records.')

    materialized = []
    await expect(
      manager.materializeAgentSkills(await repository.getSettings(), agentRoot, new Set())
    ).resolves.toEqual([])
    await expect(readFile(targetFile, 'utf8')).rejects.toThrow()
  })

  it.each([
    {
      name: 'timeout',
      error: Object.assign(new Error('timed out'), { killed: true }),
      result: {
        ok: false,
        category: 'timeout',
        message: 'Claude token validation timed out. Try again.'
      }
    },
    {
      name: 'authentication rejection',
      error: Object.assign(new Error('request failed'), { stderr: 'HTTP 401 unauthorized' }),
      result: {
        ok: false,
        category: 'auth',
        message:
          'Claude rejected the setup token. Run `claude setup-token` again and paste a new token.'
      }
    },
    {
      name: 'network failure',
      error: Object.assign(new Error('fetch failed'), { code: 'ENETUNREACH' }),
      result: {
        ok: false,
        category: 'network',
        message:
          'Claude could not reach Anthropic while validating the token. Check your network and try again.'
      }
    }
  ])(
    'classifies an isolated Claude $name without mutating provider state',
    async ({ error, result }) => {
      manager = createManager({ executeClaudeProbe: vi.fn().mockRejectedValue(error) })
      const configDir = getAppClaudeConfigDir(storageRoot)
      vi.spyOn(manager, 'provisionClaudeRuntimeConfig').mockResolvedValue({
        mainAllowedNames: [],
        privateProfileDir: configDir,
        settingsPath: join(configDir, 'settings.json'),
        privateSettings: {},
        skillProjection: {
          root: join(storageRoot, 'runtime-support', 'agent-skills', 'claude', 'v1', 'revision-1'),
          revision: 'revision-1'
        }
      })
      await repository.setClaudeInfo({ resolvedPath: '/bin/claude', version: '2.1.0' })

      await expect(
        manager.runClaudeSubscriptionProbe(
          { type: 'claude-isolated', key: 'setup-token' },
          await repository.getSettings()
        )
      ).resolves.toEqual(result)
      expect((await repository.getSettings()).providers).toEqual([])
    }
  )

  it('uses the managed Claude directory shape expected by the uninstall ownership guard', () => {
    expect(
      manager.isManagedRuntimePath('claude-code', join(managedClaudeDir(storageRoot), 'claude'))
    ).toBe(true)
    expect(
      manager.isManagedRuntimePath('claude-code', join(storageRoot, 'external', 'claude'))
    ).toBe(false)
  })

  it('uses the managed CodeBuddy directory shape expected by the uninstall ownership guard', () => {
    expect(
      manager.isManagedRuntimePath('codebuddy', join(managedCodeBuddyDir(storageRoot), 'codebuddy'))
    ).toBe(true)
    expect(
      manager.isManagedRuntimePath('codebuddy', join(storageRoot, 'external', 'codebuddy'))
    ).toBe(false)
  })

  it('owns materialization of framework-generated runtime config files', async () => {
    const configPath = join(storageRoot, 'runtime-config', 'agent.json')

    await manager.materializeAgentConfigFiles([
      { path: configPath, content: '{"runtime":"managed"}\n' }
    ])

    await expect(readFile(configPath, 'utf8')).resolves.toBe('{"runtime":"managed"}\n')
  })

  it('probes registries concurrently and puts the fastest mirror first for all managed agents', async () => {
    const probeRegistry = vi.fn<NonNullable<ManagerOptions['probeRegistry']>>(async (registry) => {
      if (registry === 'npmjs') {
        await new Promise((resolve) => setTimeout(resolve, 25))
        return 25
      }
      return 5
    })
    const installManagedClaudeImpl: NonNullable<ManagerOptions['installManagedClaudeImpl']> = vi.fn(
      async ({ installId }) => ({
        result: { installId, ok: true },
        resolvedPath: join(storageRoot, 'installed', 'claude'),
        version: '2.1.118'
      })
    )
    const installManagedClaudeAcpImpl = vi.fn<
      NonNullable<ManagerOptions['installManagedClaudeAcpImpl']>
    >(async () => undefined)
    const installManagedOpencodeImpl: NonNullable<ManagerOptions['installManagedOpencodeImpl']> =
      vi.fn(async ({ installId }) => ({
        result: { installId, ok: true },
        resolvedPath: join(storageRoot, 'installed', 'opencode'),
        version: '1.19.0'
      }))
    const installManagedCodeBuddyImpl: NonNullable<ManagerOptions['installManagedCodeBuddyImpl']> =
      vi.fn(async ({ installId }) => ({
        result: { installId, ok: true },
        resolvedPath: join(storageRoot, 'installed', 'codebuddy'),
        version: CODEBUDDY_VERSION
      }))
    const installManagedCodexImpl: NonNullable<ManagerOptions['installManagedCodexImpl']> = vi.fn(
      async ({ installId }) => ({
        result: { installId, ok: true },
        adapterPath: managedAdapterPath,
        adapterVersion: '2.6.0',
        codexPath: managedCodexPath,
        codexVersion: '0.166.0'
      })
    )
    const installManagedPiImpl: NonNullable<ManagerOptions['installManagedPiImpl']> = vi.fn(
      async ({ installId }) => ({ installId, ok: true })
    )
    inventory.claude.set(join(storageRoot, 'installed', 'claude'), '2.1.118')
    manager = createManager({
      probeRegistry,
      installManagedClaudeImpl,
      installManagedClaudeAcpImpl,
      installManagedOpencodeImpl,
      installManagedCodeBuddyImpl,
      installManagedCodexImpl,
      installManagedPiImpl
    })

    await manager.installClaude({ source: 'managed' }, vi.fn())
    await manager.installOpencode({ source: 'managed' }, vi.fn())
    await manager.installCodeBuddy({ source: 'managed' }, vi.fn())
    await manager.installCodex({ source: 'managed' }, vi.fn())
    await manager.installPi({ source: 'managed' }, vi.fn())

    const expectedRegistries = ['https://registry.npmmirror.com', 'https://registry.npmjs.org']
    expect(installManagedClaudeImpl).toHaveBeenCalledWith(
      expect.objectContaining({ registries: expectedRegistries })
    )
    expect(installManagedClaudeAcpImpl).toHaveBeenCalledWith(
      expect.objectContaining({ registries: expectedRegistries })
    )
    expect(installManagedOpencodeImpl).toHaveBeenCalledWith(
      expect.objectContaining({ registries: expectedRegistries })
    )
    expect(installManagedCodeBuddyImpl).toHaveBeenCalledWith(
      expect.objectContaining({ registries: expectedRegistries })
    )
    expect(installManagedCodexImpl).toHaveBeenCalledWith(
      expect.objectContaining({ registries: expectedRegistries })
    )
    expect(installManagedPiImpl).toHaveBeenCalledWith(
      expect.objectContaining({ registries: expectedRegistries })
    )
    expect(probeRegistry.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      ['npmjs', '/@anthropic-ai%2fclaude-code/latest'],
      ['npmmirror', '/@anthropic-ai%2fclaude-code/latest'],
      ['npmjs', '/opencode-ai/latest'],
      ['npmmirror', '/opencode-ai/latest'],
      ['npmjs', `/@tencent-ai%2fcodebuddy-code/${CODEBUDDY_VERSION}`],
      ['npmmirror', `/@tencent-ai%2fcodebuddy-code/${CODEBUDDY_VERSION}`],
      ['npmjs', '/@agentclientprotocol%2fcodex-acp/latest'],
      ['npmmirror', '/@agentclientprotocol%2fcodex-acp/latest'],
      ['npmjs', '/@openma%2fpi-acp/0.1.8'],
      ['npmmirror', '/@openma%2fpi-acp/0.1.8']
    ])
  })

  it('keeps the official registry first when it answers faster than npmmirror', async () => {
    const probeRegistry = vi.fn<NonNullable<ManagerOptions['probeRegistry']>>(async (registry) => {
      if (registry === 'npmmirror') {
        await new Promise((resolve) => setTimeout(resolve, 25))
        return 25
      }
      return 5
    })
    const installManagedOpencodeImpl: NonNullable<ManagerOptions['installManagedOpencodeImpl']> =
      vi.fn(async ({ installId }) => ({
        result: { installId, ok: true },
        resolvedPath: join(storageRoot, 'installed', 'opencode'),
        version: '1.19.0'
      }))
    manager = createManager({ probeRegistry, installManagedOpencodeImpl })

    await manager.installOpencode({ source: 'managed' }, vi.fn())

    expect(installManagedOpencodeImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        registries: ['https://registry.npmjs.org', 'https://registry.npmmirror.com']
      })
    )
  })

  it('resolves an installation failure instead of rejecting when disposed during registry probing', async () => {
    const probeStarted = Promise.withResolvers<void>()
    let startedCount = 0
    const probeRegistry = vi.fn<NonNullable<ManagerOptions['probeRegistry']>>(
      (_registry, _path, signal) =>
        new Promise<number>((_resolve, reject) => {
          startedCount += 1
          if (startedCount === 2) probeStarted.resolve()
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const installManagedOpencodeImpl = vi.fn()
    manager = createManager({ probeRegistry, installManagedOpencodeImpl })

    const install = manager.installOpencode({ source: 'managed' }, vi.fn())
    await probeStarted.promise

    await manager.dispose()

    await expect(install).resolves.toMatchObject({
      ok: false,
      error: 'Installation cancelled.'
    })
    expect(installManagedOpencodeImpl).not.toHaveBeenCalled()
  })

  it('skips registry probing for failed non-managed Claude installs and honors managedRegistry', async () => {
    const probeRegistry = vi.fn<NonNullable<ManagerOptions['probeRegistry']>>(async () => 10)
    const installManagedClaudeImpl: NonNullable<ManagerOptions['installManagedClaudeImpl']> = vi.fn(
      async ({ installId }) => ({
        result: { installId, ok: false, error: 'stopped' }
      })
    )
    runInstallWithFallbackSpy.mockResolvedValue({
      installId: 'install-npm',
      ok: false,
      error: 'npm failed'
    })
    manager = createManager({ probeRegistry, installManagedClaudeImpl })

    await manager.installClaude({ source: 'npm' }, vi.fn())
    await manager.installClaude({ source: 'managed', managedRegistry: 'npmmirror' }, vi.fn())

    expect(probeRegistry).not.toHaveBeenCalled()
    expect(installManagedClaudeImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        registries: ['https://registry.npmmirror.com', 'https://registry.npmjs.org']
      })
    )
  })

  it('probes lazily for non-managed Claude installs only when ACP is missing', async () => {
    const probeRegistry = vi.fn<NonNullable<ManagerOptions['probeRegistry']>>(async (registry) => {
      if (registry === 'npmjs') {
        await new Promise((resolve) => setTimeout(resolve, 25))
        return 25
      }
      return 5
    })
    const installManagedClaudeAcpImpl = vi.fn<
      NonNullable<ManagerOptions['installManagedClaudeAcpImpl']>
    >(async () => undefined)
    runInstallWithFallbackSpy.mockResolvedValue({ installId: 'install-npm', ok: true })
    manager = createManager({ probeRegistry, installManagedClaudeAcpImpl })

    await manager.installClaude({ source: 'npm' }, vi.fn())

    expect(probeRegistry).toHaveBeenCalledTimes(2)
    expect(installManagedClaudeAcpImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        registries: ['https://registry.npmmirror.com', 'https://registry.npmjs.org']
      })
    )

    probeRegistry.mockClear()
    installManagedClaudeAcpImpl.mockClear()
    const {
      claudeAcpAdapterPath,
      claudeAcpAdapterRevision,
      claudeAcpInstallationReceipt,
      managedClaudeAcpRoot
    } = await import('../acp/agent-process')
    const acpRoot = managedClaudeAcpRoot(storageRoot)
    const acpEntry = join(acpRoot, claudeAcpAdapterPath, 'index.js')
    const acpLaunch = join(acpRoot, claudeAcpAdapterPath, 'open-science-launch.js')
    const sdkPkg = join(acpRoot, 'node_modules/@anthropic-ai/claude-agent-sdk/package.json')
    await mkdir(dirname(acpEntry), { recursive: true })
    await mkdir(dirname(sdkPkg), { recursive: true })
    await writeFile(join(acpRoot, claudeAcpInstallationReceipt), claudeAcpAdapterRevision)
    await writeFile(acpEntry, '')
    await writeFile(acpLaunch, '')
    await writeFile(sdkPkg, '{}')

    await manager.installClaude({ source: 'npm' }, vi.fn())

    expect(probeRegistry).not.toHaveBeenCalled()
    expect(installManagedClaudeAcpImpl).not.toHaveBeenCalled()
  })

  it('forwards probeRegistry and AbortSignal from checkEnvironment to runEnvironmentCheck', async () => {
    const { runEnvironmentCheck } = await import('./environment-check')
    const runEnvMock = vi.mocked(runEnvironmentCheck)
    runEnvMock.mockClear()
    const probeRegistry = vi.fn<NonNullable<ManagerOptions['probeRegistry']>>(async () => 12)
    manager = createManager({ probeRegistry })

    await manager.checkEnvironment()

    expect(runEnvMock).toHaveBeenCalledWith(
      expect.objectContaining({
        deps: { probeRegistry },
        signal: expect.any(AbortSignal)
      })
    )
  })
})

describe('sweepAbandonedClaudeAcpInstalls', () => {
  it('reaps quiet staging of exited hosts and keeps live, recent or unrelated staging', async () => {
    const { sweepAbandonedClaudeAcpInstalls } = await import('./agent-runtime-manager')
    const { spawnSync } = await import('node:child_process')
    const { utimes } = await import('node:fs/promises')
    const configRoot = await mkdtemp(join(tmpdir(), 'claude-acp-install-sweep-'))
    try {
      const exited = spawnSync(process.execPath, ['-e', ''])
      const now = Date.now()
      const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000)
      const names = {
        deadQuiet: `.claude-acp-install-${exited.pid}-abc123`,
        // A detached npm tree of the crashed host may still be writing here.
        deadRecent: `.claude-acp-install-${exited.pid}-def456`,
        own: `.claude-acp-install-${process.pid}-abc123`,
        legacyRecent: '.claude-acp-install-Leg001',
        installed: 'claude-agent-acp'
      }
      for (const name of Object.values(names)) {
        await mkdir(join(configRoot, name, 'node_modules'), { recursive: true })
        await utimes(join(configRoot, name), twoHoursAgo, twoHoursAgo)
      }
      await utimes(join(configRoot, names.deadRecent), new Date(now), new Date(now))
      await sweepAbandonedClaudeAcpInstalls(configRoot, now)
      expect((await readdir(configRoot)).sort()).toEqual(
        [names.deadRecent, names.own, names.legacyRecent, names.installed].sort()
      )
    } finally {
      await rm(configRoot, { recursive: true, force: true })
    }
  })
})
