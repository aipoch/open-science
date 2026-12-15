import { buildSync } from 'esbuild'
import { runInNewContext } from 'node:vm'
import { EventEmitter } from 'node:events'
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
  type FileHandle
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadManagedCodexErrorHandler } from './codex-error.test-utils'
import { describePromptError } from '../acp/prompt-error'

import {
  ACP_MODEL_CALL_USAGE_META_KEY,
  ACP_MODEL_TURN_COUNT_META_KEY,
  ACP_TURN_TOKEN_USAGE_META_KEY,
  toAcpTurnTokenUsage
} from '../../shared/acp'

const PINNED_SKILL_MAPPER_FIXTURE = [
  'function buildPromptItems(prompt) {',
  '  return prompt.map((block) => {',
  '    switch (block.type) {',
  '      case "text":',
  '        return { type: "text", text: block.text, text_elements: [] };',
  '      default:',
  '        return null;',
  '    }',
  '  }).filter((block) => block !== null);',
  '}'
].join('\n')

const PINNED_MODEL_CATALOG_STARTUP_FIXTURE = [
  'function startCodexConnection(codexPath, env) {',
  '  const spawnEnv = env ?? process.env;',
  '  let codex;',
  '  if (codexPath) {',
  '    codex = process.platform === "win32" ? spawn(`"${codexPath}" app-server`, { shell: true, env: spawnEnv }) : spawn(codexPath, ["app-server"], { env: spawnEnv });',
  '  } else {',
  '    const bundledCodexPath = createRequire(import.meta.url).resolve("@openai/codex/bin/codex.js");',
  '    codex = spawn(process.execPath, [bundledCodexPath, "app-server"], { env: spawnEnv });',
  '  }',
  '  return codex;',
  '}'
].join('\n')

const adapterFixture = (marker: string): Buffer =>
  Buffer.from(
    `${marker}\n${PINNED_SKILL_MAPPER_FIXTURE}\n${PINNED_MODEL_CATALOG_STARTUP_FIXTURE}\n`
  )

const withPinnedSkillMapper = (source: string): string =>
  `${source}\n${PINNED_SKILL_MAPPER_FIXTURE}\n${PINNED_MODEL_CATALOG_STARTUP_FIXTURE}`

// Injectable fault flags for the fs/promises mock — each targets one specific rename call:
//   onStagedMove: throw EPERM when src is the .codex-install- scratch dir (staged→destination)
//   onStagedMoveEio: throw EIO on the same call (non-EPERM staged-failure path)
//   onDestBackup: throw EPERM when dest contains .backup- (destination→backup, upgrade path)
//   onRestore: throw EPERM when src contains .backup- (backup→destination restore)
//   cp: throw EPERM from cp() to exercise the copy-failure→backup-restore branch
//   adapterReplaceFailures: transiently lock the destination during temp→adapter publication
const fsFaults = vi.hoisted(() => ({
  renameOnStagedMove: false,
  renameOnStagedMoveEio: false,
  renameOnDestBackup: false,
  renameOnRestore: false,
  cpFailure: false,
  adapterReplaceFailures: 0,
  adapterReplaceFailureCode: 'EPERM' as 'EPERM' | 'EBUSY',
  pauseNextWrite: false,
  partialWritePublished: undefined as (() => void) | undefined,
  resumeWrite: undefined as Promise<void> | undefined,
  extractionOpened: undefined as ((file: FileHandle) => Promise<void>) | undefined
}))

vi.mock('node:fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const file = await actual.open(...args)
      if (String(args[0]).endsWith('cancelled-entry')) await fsFaults.extractionOpened?.(file)
      return file
    },
    rename: vi.fn(async (src: string, dest: string) => {
      if (fsFaults.renameOnStagedMove && src.includes('.codex-install-') && !src.endsWith('.tmp')) {
        fsFaults.renameOnStagedMove = false
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
      if (
        fsFaults.renameOnStagedMoveEio &&
        src.includes('.codex-install-') &&
        !src.endsWith('.tmp')
      ) {
        fsFaults.renameOnStagedMoveEio = false
        throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' })
      }
      if (fsFaults.renameOnDestBackup && dest.includes('.backup-')) {
        fsFaults.renameOnDestBackup = false
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
      if (fsFaults.renameOnRestore && src.includes('.backup-')) {
        fsFaults.renameOnRestore = false
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
      if (
        fsFaults.adapterReplaceFailures > 0 &&
        src.endsWith('.tmp') &&
        dest.endsWith('index.js')
      ) {
        fsFaults.adapterReplaceFailures -= 1
        const code = fsFaults.adapterReplaceFailureCode
        throw Object.assign(new Error(`${code}: destination is temporarily locked, rename`), {
          code
        })
      }
      return actual.rename(src, dest)
    }),
    cp: vi.fn(async (src: string, dest: string, opts?: object) => {
      if (fsFaults.cpFailure) {
        fsFaults.cpFailure = false
        throw Object.assign(new Error('EPERM: operation not permitted, copyfile'), {
          code: 'EPERM'
        })
      }
      return actual.cp(src, dest, opts as Parameters<typeof actual.cp>[2])
    }),
    writeFile: vi.fn(async (...args: Parameters<typeof actual.writeFile>) => {
      const [file, data] = args
      if (fsFaults.pauseNextWrite && typeof data === 'string') {
        fsFaults.pauseNextWrite = false
        const patchTarget = '    const contextTokenUsage = this.sessionState.lastTokenUsage;'
        const targetOffset = data.indexOf(patchTarget)
        if (targetOffset !== -1) {
          await actual.writeFile(file, data.slice(0, targetOffset))
          fsFaults.partialWritePublished?.()
          await fsFaults.resumeWrite
        }
      }
      return actual.writeFile(...args)
    })
  }
})

const { errorLogSpy, warnLogSpy } = vi.hoisted(() => ({
  errorLogSpy: vi.fn(),
  warnLogSpy: vi.fn()
}))

vi.mock('@aipoch/diagnostics/node', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aipoch/diagnostics/node')>()),
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnLogSpy,
    error: errorLogSpy
  })
}))

// The smoke check reaps the adapter + its Codex grandchild via terminateProcessTree. Stub it with a
// spy that reports a clean reap but does NOT kill the child, so the tests can assert it is invoked on
// both the success and error paths. Because it no longer kills, each fake adapter must exit on its own
// for the handshake promise to settle without hitting the 15s timeout.
const { terminateProcessTreeSpy } = vi.hoisted(() => ({
  terminateProcessTreeSpy: vi.fn<(...args: unknown[]) => Promise<{ reaped: boolean }>>(() =>
    Promise.resolve({ reaped: true })
  )
}))

vi.mock('../process-tree', async (importActual) => ({
  ...(await importActual<typeof import('../process-tree')>()),
  terminateProcessTree: terminateProcessTreeSpy
}))

import {
  CODEX_ACP_VERSION,
  CODEX_ACP_INTEGRITY,
  CODEX_INTEGRITIES,
  CODEX_VERSION,
  ensureManagedCodexContextUsage,
  managedCodexAdapterEntry,
  managedCodexBinary,
  managedCodexRoot,
  installManagedCodex,
  spawnCodexWithInstallAdmission,
  patchCodexAcpContextUsageSource,
  patchCodexAcpModelCatalogStartupSource,
  patchCodexAcpPromptFailureSource,
  patchCodexAcpCompactionSource,
  patchCodexAcpSkillInputSource,
  patchCodexAcpTurnUsageSource,
  resolveManagedCodexPlatform,
  runManagedCodexVersion,
  sanitizeManagedCodexDiagnostic,
  verifyManagedCodexPair,
  sweepAbandonedManagedCodexInstalls,
  uninstallManagedCodex
} from './managed-codex'

it('normalizes the managed ACP 2.6 bundle idempotently and preserves usage and terminal failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-acp-26-'))
  const adapter = join(root, 'adapter.js')
  try {
    const source = await readFile(
      new URL('../../../test/fixtures/codex-acp/2.6.0.txt', import.meta.url),
      'utf8'
    )
    await writeFile(adapter, source)
    await ensureManagedCodexContextUsage(adapter)
    const patched = await readFile(adapter, 'utf8')
    await ensureManagedCodexContextUsage(adapter)
    expect(await readFile(adapter, 'utf8')).toBe(patched)
    const methods = patched.split('// Executable usage and failure methods\n')[1]
    const result = await runInNewContext(
      `${methods}
      (async () => {
        const adapter = new Adapter();
        const state = { currentModelId: "fixture", threadHasHistory: false };
        adapter.beginPromptTokenUsage(state);
        const usage = (n) => toTokenCount({ ...ZERO_TOKEN_COUNT, inputTokens: n, totalTokens: n });
        for (const [total, last] of [[30, 10], [30, 10], [5, 5]]) {
          state.lastTokenUsage = usage(last);
          state.promptTokenUsage.observe(usage(total), state.lastTokenUsage);
        }
        await adapter.handleFailedTurn({ id: "turn", status: "failed", error: null });
        const air = new Adapter();
        air.supportsTypedSessionFailures = true;
        air.sessionState = { currentTurnId: "turn", authConfigured: true };
        const error = { message: "Sign in again.", codexErrorInfo: "unauthorized", additionalDetails: null };
        await air.createErrorEvent({ turnId: "turn", willRetry: false, error });
        const authEventFailure = air.failure;
        air.failure = null;
        await air.handleFailedTurn({ id: "turn", status: "failed", error });
        return [adapter.buildQuotaMeta(state), adapter.buildPromptUsage(state), adapter.failure, authEventFailure, air.failure];
      })()`,
      {
        RequestError: {
          internalError: (_data: unknown, message: string) => message,
          authRequired: (data: unknown) => ({ code: -32000, data })
        }
      }
    )
    expect(result).toMatchObject([
      {
        [ACP_TURN_TOKEN_USAGE_META_KEY]: { totalTokens: 35 },
        [ACP_MODEL_TURN_COUNT_META_KEY]: 2,
        [ACP_MODEL_CALL_USAGE_META_KEY]: [{ totalTokens: 30 }, { totalTokens: 5 }]
      },
      { totalTokens: 5 },
      'Codex turn failed.',
      { code: -32000, data: { codexErrorInfo: 'unauthorized' } },
      { code: -32000, data: { codexErrorInfo: 'unauthorized' } }
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('reports a provider 401 through the prompt failure instead of sending its text to chat', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-acp-401-'))
  const adapter = join(root, 'adapter.js')
  try {
    await copyFile(new URL('../../../test/fixtures/codex-acp/2.6.0.txt', import.meta.url), adapter)
    await ensureManagedCodexContextUsage(adapter)
    const methods = (await readFile(adapter, 'utf8')).split(
      '// Executable usage and failure methods\n'
    )[1]
    const raw =
      'unexpected status 401 Unauthorized: Incorrect API key provided: test-secret, auth error code: invalid_api_key'
    const result = await runInNewContext(
      `${methods}
      (async () => {
        const adapter = new Adapter();
        adapter.sessionState = { currentTurnId: "turn", authConfigured: true };
        const error = { message: raw, codexErrorInfo: "other" };
        const event = await adapter.createErrorEvent({ turnId: "turn", willRetry: false, error });
        const eventFailure = adapter.failure;
        adapter.failure = null;
        const json = JSON.stringify({ status: 401, error: { code: "invalid_api_key", message: "test-secret" } });
        await adapter.handleFailedTurn({ id: "turn", status: "failed", error: { ...error, message: json } });
        const forbidden = { ...error, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } } };
        return [event, eventFailure, adapter.failure, adapter.openScienceProvider401(forbidden) === forbidden];
      })()`,
      { raw, RequestError: { internalError: (data: unknown) => data } }
    )
    const expected = {
      message: 'Authentication required',
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } }
    }
    expect(result).toEqual([null, expected, expected, true])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps terminal provider diagnostics on the failed prompt for standard ACP clients', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-acp-terminal-'))
  const adapter = join(root, 'adapter.js')
  try {
    await copyFile(new URL('../../../test/fixtures/codex-acp/2.6.0.txt', import.meta.url), adapter)
    await ensureManagedCodexContextUsage(adapter)
    const methods = (await readFile(adapter, 'utf8')).split(
      '// Executable usage and failure methods\n'
    )[1]
    const result = await runInNewContext(
      `${methods}
      (async () => {
        const outcomes = [];
        for (const source of ['event', 'completed']) {
          for (const code of ['usageLimitExceeded', 'serverOverloaded', 'other', { httpConnectionFailed: { httpStatusCode: 401 } }]) {
            const adapter = new Adapter();
            adapter.sessionState = { currentTurnId: 'turn', authConfigured: true };
            const error = { message: 'Provider failure', codexErrorInfo: code, additionalDetails: null };
            const update = source === 'event'
              ? await adapter.createErrorEvent({ turnId: 'turn', willRetry: false, error })
              : await adapter.handleFailedTurn({ id: 'turn', status: 'failed', error });
            const failure = adapter.getFailure();
            outcomes.push({ update: update ?? null, code: failure.data.codexErrorInfo, marked: failuresShownAsMessages.has(failure) });
          }
        }
        return outcomes;
      })()`,
      {
        failuresShownAsMessages: new WeakSet(),
        RequestError: { internalError: (data: unknown) => ({ data }) }
      }
    )
    const codes = [
      'usageLimitExceeded',
      'serverOverloaded',
      'other',
      { httpConnectionFailed: { httpStatusCode: 401 } }
    ]
    expect(result).toEqual(
      [...codes, ...codes].map((code) => ({ update: null, code, marked: true }))
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('runs Windows Codex command shims through the shell during version verification', async () => {
  const spawnVersion = vi.fn(async () => ({ status: 0, stdout: 'codex-cli 0.166.0' }))

  await expect(
    runManagedCodexVersion(
      'C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd',
      ['--version'],
      { NO_BROWSER: '1' },
      'win32',
      spawnVersion
    )
  ).resolves.toBe('0.166.0')
  expect(spawnVersion).toHaveBeenCalledWith(
    '"C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd"',
    ['--version'],
    expect.objectContaining({ shell: true })
  )
})

it('aborts a running Codex version check', async () => {
  const controller = new AbortController()
  const startedAt = Date.now()
  setTimeout(() => controller.abort(), 25)

  await expect(
    runManagedCodexVersion(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 1000)'],
      undefined,
      process.platform,
      undefined,
      controller.signal
    )
  ).resolves.toBeUndefined()
  expect(Date.now() - startedAt).toBeLessThan(750)
})

it.skipIf(process.platform === 'win32')(
  'reaps Codex version descendants before cancellation completes',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-version-tree-'))
    const childPidFile = join(root, 'child-pid')
    const controller = new AbortController()
    const actual = await vi.importActual<typeof import('../process-tree')>('../process-tree')
    terminateProcessTreeSpy.mockImplementation((...args) =>
      actual.terminateProcessTree(...(args as Parameters<typeof actual.terminateProcessTree>))
    )
    const probe = runManagedCodexVersion(
      process.execPath,
      [
        '-e',
        [
          "const { spawn } = require('node:child_process')",
          "const { writeFileSync } = require('node:fs')",
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
          `writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid))`,
          'setInterval(() => {}, 1000)'
        ].join('\n')
      ],
      undefined,
      process.platform,
      undefined,
      controller.signal
    )
    let childPid: number | undefined
    try {
      await vi.waitFor(async () => {
        childPid = Number(await readFile(childPidFile, 'utf8'))
        expect(childPid).toBeGreaterThan(0)
      })
      controller.abort()
      await expect(probe).resolves.toBeUndefined()
      expect(() => process.kill(childPid!, 0)).toThrow()
    } finally {
      controller.abort()
      await probe
      terminateProcessTreeSpy.mockImplementation(() => Promise.resolve({ reaped: true }))
      if (childPid) {
        try {
          process.kill(childPid, 'SIGKILL')
        } catch {
          /* Already reaped. */
        }
      }
      await rm(root, { recursive: true, force: true })
    }
  }
)

const tarEntry = (name: string, content: Buffer, mode = 0o644): Buffer => {
  const header = Buffer.alloc(512)
  header.write(name, 0, 'ascii')
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'ascii')
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
  header.write('00000000000\0', 136, 'ascii')
  header.write('        ', 148, 'ascii')
  header.write('0', 156, 'ascii')
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')

  const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512)
  content.copy(padded)
  return Buffer.concat([header, padded])
}

const buildTgz = (entries: { name: string; content: Buffer; mode?: number }[]): Buffer =>
  gzipSync(
    Buffer.concat([
      ...entries.map((entry) => tarEntry(entry.name, entry.content, entry.mode)),
      Buffer.alloc(1024)
    ])
  )

const sha512 = (data: Buffer): string =>
  `sha512-${createHash('sha512').update(data).digest('base64')}`

describe('managed Codex paths and platform resolution', () => {
  it.each([
    ['darwin', 'x64', 'darwin-x64', 'x86_64-apple-darwin', 'codex'],
    ['darwin', 'arm64', 'darwin-arm64', 'aarch64-apple-darwin', 'codex'],
    ['linux', 'x64', 'linux-x64', 'x86_64-unknown-linux-musl', 'codex'],
    ['linux', 'arm64', 'linux-arm64', 'aarch64-unknown-linux-musl', 'codex'],
    ['win32', 'x64', 'win32-x64', 'x86_64-pc-windows-msvc', 'codex.exe'],
    ['win32', 'arm64', 'win32-arm64', 'aarch64-pc-windows-msvc', 'codex.exe']
  ] as const)(
    'maps %s %s to its published native package and target',
    (platform, arch, key, target, binName) => {
      expect(resolveManagedCodexPlatform({ platform, arch })).toEqual({ key, target, binName })
    }
  )

  it('exposes pinned versions and stable install paths', () => {
    const root = '/data/open-science'
    const platform = resolveManagedCodexPlatform({ platform: 'darwin', arch: 'arm64' })

    expect(CODEX_ACP_VERSION).toBe('2.6.0')
    expect(CODEX_VERSION).toBe('0.166.0')
    expect(CODEX_ACP_INTEGRITY).toMatch(/^sha512-/)
    expect(Object.keys(CODEX_INTEGRITIES).sort()).toEqual([
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-arm64',
      'win32-x64'
    ])
    expect(managedCodexRoot(root)).toBe(join(root, 'codex-managed'))
    expect(managedCodexAdapterEntry(root)).toBe(
      join(root, 'codex-managed', 'adapter', 'dist', 'index.js')
    )
    expect(managedCodexBinary(root, platform)).toBe(
      join(root, 'codex-managed', 'codex', 'vendor', platform.target, 'bin', 'codex')
    )
  })
})

describe('installManagedCodex', () => {
  let root: string | undefined

  afterEach(async () => {
    fsFaults.extractionOpened = undefined
    if (root) await rm(root, { recursive: true, force: true })
    root = undefined
    errorLogSpy.mockClear()
    warnLogSpy.mockClear()
    terminateProcessTreeSpy.mockClear()
    terminateProcessTreeSpy.mockImplementation(() => Promise.resolve({ reaped: true }))
  })

  it('closes a vendor file opened while extraction is being cancelled', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-cancel-'))
    const platform = resolveManagedCodexPlatform({ platform: 'darwin', arch: 'arm64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('cancel-test') }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/cancelled-entry`,
        content: Buffer.alloc(64 * 1024, 'x')
      }
    ])
    const controller = new AbortController()
    const opened = Promise.withResolvers<FileHandle>()
    const resume = Promise.withResolvers<void>()
    fsFaults.extractionOpened = async (file) => {
      opened.resolve(file)
      await resume.promise
    }
    const installation = installManagedCodex({
      installId: 'cancel-extraction',
      onEvent: () => undefined,
      dataRoot: root,
      platform,
      registries: ['https://reg'],
      fetchJson: async (url) => ({
        dist: url.includes('codex-acp')
          ? { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) }
          : { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) }
      }),
      fetchTarball: async (url) => {
        const bytes = url.includes('adapter') ? adapterTgz : nativeTgz
        return { stream: Readable.from(bytes), totalBytes: bytes.length }
      },
      integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) },
      signal: controller.signal
    })
    const file = await opened.promise
    try {
      controller.abort()
      resume.resolve()
      expect((await installation).result.ok).toBe(false)
      await expect(file.stat()).rejects.toThrow()
    } finally {
      resume.resolve()
      await installation
      await file.close()
    }
  })

  it('verifies an installed adapter and Codex binary with a real ACP initialize exchange', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-pair-'))
    const adapterPath = join(root, 'adapter.js')
    const codexPath = join(root, 'codex')
    const codexHome = join(root, 'home')
    await writeFile(
      adapterPath,
      [
        'let stdinEnded = false',
        "process.stdin.setEncoding('utf8')",
        "process.stdin.on('end', () => { stdinEnded = true })",
        "process.stdin.on('data', (chunk) => {",
        '  const request = JSON.parse(chunk)',
        '  setTimeout(() => {',
        '    if (stdinEnded) process.exit(3)',
        `    if (request.method !== 'initialize' || process.env.CODEX_PATH !== ${JSON.stringify(codexPath)} || process.env.CODEX_HOME !== ${JSON.stringify(codexHome)}) process.exit(2)`,
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }) + '\\n')",
        // Self-exit so the smoke check settles: the mocked terminateProcessTree no longer kills us.
        '    process.exit(0)',
        '  }, 25)',
        '})'
      ].join('\n')
    )

    await expect(verifyManagedCodexPair(adapterPath, codexPath, codexHome)).resolves.toBeUndefined()
    await expect(readFile(adapterPath, 'utf8')).resolves.toContain(
      "request.method !== 'initialize'"
    )
  })

  it('strips host Codex credentials from the smoke child and forces an ephemeral config.toml', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-pair-'))
    const adapterPath = join(root, 'reporting-adapter.js')
    const codexPath = join(root, 'codex')
    const codexHome = join(root, 'home')
    const reportPath = join(root, 'env-report.json')
    // On initialize the adapter records the credential env it actually received and the config.toml it
    // sees in CODEX_HOME, then completes the handshake so verifyManagedCodexPair resolves.
    await writeFile(
      adapterPath,
      [
        "const fs = require('fs')",
        "const path = require('path')",
        "process.stdin.setEncoding('utf8')",
        "process.stdin.on('data', (chunk) => {",
        '  const request = JSON.parse(chunk)',
        '  const report = {',
        '    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,',
        '    CODEX_API_KEY: process.env.CODEX_API_KEY ?? null,',
        '    CODEX_CONFIG: process.env.CODEX_CONFIG ?? null,',
        '    CODEX_HOME: process.env.CODEX_HOME ?? null,',
        "    configToml: fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8')",
        '  }',
        `  fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify(report))`,
        "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }) + '\\n')",
        // Self-exit so the smoke check settles: the mocked terminateProcessTree no longer kills us.
        '  process.exit(0)',
        '})'
      ].join('\n')
    )

    const previous = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      CODEX_API_KEY: process.env.CODEX_API_KEY,
      CODEX_CONFIG: process.env.CODEX_CONFIG
    }
    process.env.OPENAI_API_KEY = 'host-openai-key'
    process.env.CODEX_API_KEY = 'host-codex-key'
    process.env.CODEX_CONFIG = '/host/codex/config'

    try {
      await expect(
        verifyManagedCodexPair(adapterPath, codexPath, codexHome)
      ).resolves.toBeUndefined()
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }

    const report = JSON.parse(await readFile(reportPath, 'utf8')) as Record<string, string | null>
    // (a) None of the host credential/config vars reach the smoke child.
    expect(report.OPENAI_API_KEY).toBeNull()
    expect(report.CODEX_API_KEY).toBeNull()
    expect(report.CODEX_CONFIG).toBeNull()
    // The smoke child is pointed at the ephemeral scratch home instead.
    expect(report.CODEX_HOME).toBe(codexHome)
    // (b) A config.toml forcing the in-memory credential store exists before the handshake.
    expect(report.configToml).toContain('cli_auth_credentials_store = "ephemeral"')
    await expect(readFile(join(codexHome, 'config.toml'), 'utf8')).resolves.toBe(
      'cli_auth_credentials_store = "ephemeral"\n'
    )
  })

  it.each(['pair', 'detection'] as const)(
    'contains real stdin closure during the %s initialize handshake',
    async (mode) => {
      const fixture = await mkdtemp(join(process.cwd(), 'node_modules/.cache/codex-stdin-'))
      const closed = join(fixture, 'closed.js')
      try {
        await writeFile(join(fixture, 'package.json'), '{"type":"commonjs"}')
        await writeFile(
          closed,
          [
            "const fs = require('node:fs')",
            'fs.closeSync(0)',
            "fs.writeFileSync(__filename + '.ready', String(process.pid))",
            'setInterval(() => {}, 1000)',
            // Bound the fixture's lifetime even if the isolated host dies before cleanup.
            'setTimeout(() => process.exit(0), 4000)'
          ].join('\n')
        )
        const answered = join(fixture, 'answered-and-closed.js')
        await writeFile(
          answered,
          [
            "const fs = require('node:fs')",
            'fs.writeSync(1, \'{"id":1,"result":{"protocolVersion":1}}\\n\')',
            'fs.closeSync(0)',
            "fs.writeFileSync(__filename + '.ready', String(process.pid))",
            'process.exit(0)'
          ].join('\n')
        )
        const valid = join(fixture, 'valid.js')
        await writeFile(
          valid,
          [
            "require('node:readline').createInterface({ input: process.stdin }).on('line', line => {",
            '  const request = JSON.parse(line)',
            "  process.stdout.write(JSON.stringify({ id: request.id, result: { protocolVersion: 1 } }) + '\\n')",
            '})'
          ].join('\n')
        )
        const runner = join(fixture, 'runner.cjs')
        buildSync({
          stdin: {
            contents: `
              import { verifyManagedCodexPair } from './src/main/settings/managed-codex';
              import { runAcpInitializeSmoke } from './src/main/settings/codex-detect';
              const hold = setInterval(() => {}, 1000);
              (async () => {
                let ok = false;
                let message;
                try {
                  const signal = AbortSignal.timeout(1500);
                  if (process.argv[2] === 'pair') {
                    await verifyManagedCodexPair(process.argv[3], process.argv[3], process.argv[4], signal);
                    ok = true;
                  } else ok = await runAcpInitializeSmoke(process.platform)(process.argv[3], {}, signal);
                } catch (error) { message = error.message }
                console.log('HANDSHAKE_RESULT', JSON.stringify({ ok, message }));
              })().catch(error => { console.error(error); process.exitCode = 2 }).finally(() => clearInterval(hold));
            `,
            resolveDir: resolve('.')
          },
          // Schedule the actual child before returning its handle, as can happen if the parent is
          // descheduled after spawn. No fake streams, emitted events or cleanup results are used.
          banner: {
            js: `
            const cp = require('node:child_process');
            const fs = require('node:fs');
            const actualSpawn = cp.spawn;
            cp.spawn = (...args) => {
              const child = actualSpawn(...args);
              const adapter = args[1]?.[0];
              if (adapter?.endsWith('closed.js')) {
                const until = Date.now() + 1000;
                while (!fs.existsSync(adapter + '.ready') && Date.now() < until)
                  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
                if (!fs.existsSync(adapter + '.ready')) throw new Error('Fixture did not close stdin');
              }
              return child;
            };
          `
          },
          outfile: runner,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          packages: 'external'
        })
        for (const adapter of mode === 'pair' ? [valid, closed, answered] : [valid, closed]) {
          const result = spawnSync(
            process.execPath,
            [runner, mode, adapter, join(fixture, 'home')],
            {
              encoding: 'utf8',
              timeout: 5000
            }
          )
          expect(result.error).toBeUndefined()
          expect(result.status, result.stderr).toBe(0)
          const line = result.stdout
            .split('\n')
            .find((line) => line.startsWith('HANDSHAKE_RESULT '))
          expect(line).toBeDefined()
          const outcome = JSON.parse(line!.slice('HANDSHAKE_RESULT '.length))
          expect(outcome.ok, adapter).toBe(adapter !== closed)
          if (adapter === closed && mode === 'pair')
            expect(outcome.message).toMatch(/ACP initialize check/)
          if (adapter === closed) {
            const pid = Number(await readFile(closed + '.ready', 'utf8'))
            expect(pid).toBeGreaterThan(0)
            await vi.waitFor(
              () =>
                expect(() => process.kill(pid, 0)).toThrow(
                  expect.objectContaining({ code: 'ESRCH' })
                ),
              { timeout: 1000 }
            )
          }
        }
      } finally {
        const pid = Number(await readFile(closed + '.ready', 'utf8').catch(() => '0'))
        if (pid) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            /* Already reaped. */
          }
        }
        await rm(fixture, { recursive: true, force: true })
      }
    }
  )

  it('rejects an adapter pair that does not complete ACP initialize', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-pair-'))
    const adapterPath = join(root, 'broken-adapter.js')
    await writeFile(adapterPath, "process.stdout.write('not-json\\n')\n")

    await expect(
      verifyManagedCodexPair(adapterPath, join(root, 'codex'), join(root, 'home'))
    ).rejects.toThrow(/ACP initialize check/)
    expect(errorLogSpy).toHaveBeenCalledWith(
      'ACP initialize check failed',
      expect.objectContaining({ status: 0, initialized: false, stdoutLineCount: 1 })
    )
  })

  it('treats a completed initialize as success regardless of the adapter exit code', async () => {
    // The check reaps the process tree the moment initialize answers (so a Codex grandchild can't be
    // orphaned), which makes the adapter's own exit code our forced-teardown signal rather than a
    // meaningful one. A valid protocolVersion-1 response is the pairing proof; a later non-zero exit is not.
    root = await mkdtemp(join(tmpdir(), 'managed-codex-pair-'))
    const adapterPath = join(root, 'initialized-then-exit.js')
    await writeFile(
      adapterPath,
      'process.stdout.write(\'{"id":1,"result":{"protocolVersion":1}}\\n\', () => process.exit(1))\n'
    )

    await expect(
      verifyManagedCodexPair(adapterPath, join(root, 'codex'), join(root, 'home'))
    ).resolves.toBeUndefined()
  })

  it('reaps the whole process tree via terminateProcessTree on the successful handshake path', async () => {
    // A grandchild Codex app-server would be orphaned if the tree were not reaped when initialize
    // answers, so the smoke check must drive terminateProcessTree even on the happy path.
    root = await mkdtemp(join(tmpdir(), 'managed-codex-pair-'))
    const adapterPath = join(root, 'reaped-success.js')
    await writeFile(
      adapterPath,
      'process.stdout.write(\'{"id":1,"result":{"protocolVersion":1}}\\n\', () => process.exit(0))\n'
    )

    await expect(
      verifyManagedCodexPair(adapterPath, join(root, 'codex'), join(root, 'home'))
    ).resolves.toBeUndefined()
    // The initialize handler and the terminal `finish` path both reap, but through one memoized promise:
    // exactly one teardown, driven with the adapter child handle. A second concurrent call is a defect.
    expect(terminateProcessTreeSpy).toHaveBeenCalledTimes(1)
    expect(terminateProcessTreeSpy.mock.calls[0]?.[0]).toBeDefined()
    // A clean reap must not warn.
    expect(warnLogSpy).not.toHaveBeenCalled()
  })

  it('still reaps the process tree exactly once when the adapter exits without a valid ACP response', async () => {
    // On the error/non-initialized path the parent is torn down in `finish`, so the grandchild is not
    // leaked even when the handshake fails. The adapter self-exits with non-JSON output.
    root = await mkdtemp(join(tmpdir(), 'managed-codex-pair-'))
    const adapterPath = join(root, 'reaped-error.js')
    await writeFile(adapterPath, "process.stdout.write('boom\\n'); process.exit(1)\n")

    await expect(
      verifyManagedCodexPair(adapterPath, join(root, 'codex'), join(root, 'home'))
    ).rejects.toThrow(/ACP initialize check/)
    expect(terminateProcessTreeSpy).toHaveBeenCalledTimes(1)
  })

  it.skipIf(process.platform === 'win32')(
    'reaps a real app-server descendant after the pairing adapter crashes',
    async () => {
      root = await mkdtemp(join(tmpdir(), 'managed-codex-pair-tree-'))
      const adapterPath = join(root, 'crashed-adapter.cjs')
      const pidFile = join(root, 'app-server-pid')
      const actual = await vi.importActual<typeof import('../process-tree')>('../process-tree')
      terminateProcessTreeSpy.mockImplementation((...args) =>
        actual.terminateProcessTree(...(args as Parameters<typeof actual.terminateProcessTree>))
      )
      await writeFile(
        adapterPath,
        [
          "const { spawn } = require('node:child_process')",
          "const { writeFileSync } = require('node:fs')",
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
          `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))`,
          'process.exit(1)'
        ].join('\n')
      )
      let childPid: number | undefined
      try {
        await expect(
          verifyManagedCodexPair(adapterPath, join(root, 'codex'), join(root, 'home'))
        ).rejects.toThrow(/ACP initialize check/)
        childPid = Number(await readFile(pidFile, 'utf8'))
        expect(childPid).toBeGreaterThan(0)
        await vi.waitFor(
          () =>
            expect(() => process.kill(childPid!, 0)).toThrow(
              expect.objectContaining({ code: 'ESRCH' })
            ),
          { timeout: 3_000 }
        )
      } finally {
        childPid ??= Number(await readFile(pidFile, 'utf8').catch(() => '0'))
        if (childPid) {
          try {
            process.kill(childPid, 'SIGKILL')
          } catch {
            /* Already reaped. */
          }
        }
      }
    }
  )

  it('surfaces a degraded reap (reaped:false) as a warning while the handshake still succeeds', async () => {
    // A taskkill fallback / surviving descendant leaves the tree only partially reaped. The pairing is
    // still valid (initialize answered), but the degraded cleanup must not be swallowed silently.
    terminateProcessTreeSpy.mockImplementation(() => Promise.resolve({ reaped: false }))
    root = await mkdtemp(join(tmpdir(), 'managed-codex-pair-'))
    const adapterPath = join(root, 'degraded-reap.js')
    await writeFile(
      adapterPath,
      'process.stdout.write(\'{"id":1,"result":{"protocolVersion":1}}\\n\', () => process.exit(0))\n'
    )

    await expect(
      verifyManagedCodexPair(adapterPath, join(root, 'codex'), join(root, 'home'))
    ).resolves.toBeUndefined()
    expect(terminateProcessTreeSpy).toHaveBeenCalledTimes(1)
    // The degraded teardown is reported once (memoized), not per call site.
    expect(warnLogSpy).toHaveBeenCalledTimes(1)
  })

  it('installs the pinned adapter and complete native vendor subtree after both smoke checks pass', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'darwin', arch: 'arm64' })
    const adapterTgz = buildTgz([
      {
        name: 'package/dist/index.js',
        content: adapterFixture('#!/usr/bin/env node\nconsole.log("codex-acp")'),
        mode: 0o755
      }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('native-codex'),
        mode: 0o755
      },
      {
        name: `package/vendor/${platform.target}/codex-path/rg`,
        content: Buffer.from('managed-rg'),
        mode: 0o755
      },
      {
        name: `package/vendor/${platform.target}/codex-resources/zsh/bin/zsh`,
        content: Buffer.from('managed-zsh'),
        mode: 0o755
      }
    ])
    const metadataUrls: string[] = []
    const fetchJson = async (url: string): Promise<unknown> => {
      metadataUrls.push(url)
      return url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) } }
    }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => {
      const body = url.includes('adapter') ? adapterTgz : nativeTgz
      return { stream: Readable.from(body), totalBytes: body.length }
    }

    await mkdir(managedCodexRoot(root), { recursive: true })
    await writeFile(join(managedCodexRoot(root), 'old-install'), 'old')

    const controller = new AbortController()
    const verifyAdapter = vi.fn().mockResolvedValue('2.6.0')
    const verifyCodex = vi.fn().mockResolvedValue('0.166.0')
    const verifyPair = vi.fn().mockResolvedValue(undefined)
    const outcome = await installManagedCodex({
      installId: 'codex-1',
      onEvent: () => undefined,
      dataRoot: root,
      registries: ['https://reg'],
      platform,
      fetchJson,
      fetchTarball,
      verifyAdapter,
      verifyCodex,
      verifyPair,
      signal: controller.signal,
      integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
    })

    expect(outcome).toEqual({
      result: { installId: 'codex-1', ok: true },
      adapterPath: managedCodexAdapterEntry(root),
      adapterVersion: '2.6.0',
      codexPath: managedCodexBinary(root, platform),
      codexVersion: '0.166.0'
    })
    expect(metadataUrls).toEqual([
      'https://reg/@agentclientprotocol%2fcodex-acp/2.6.0',
      'https://reg/@openai%2fcodex/0.166.0-darwin-arm64'
    ])
    expect(await readFile(managedCodexAdapterEntry(root), 'utf8')).toContain('codex-acp')
    expect(await readFile(managedCodexBinary(root, platform), 'utf8')).toBe('native-codex')
    expect(verifyAdapter).toHaveBeenCalledWith(expect.any(String), controller.signal)
    expect(verifyCodex).toHaveBeenCalledWith(expect.any(String), controller.signal)
    expect(verifyPair).toHaveBeenCalledWith(
      expect.stringContaining(join('adapter', 'dist', 'index.js')),
      expect.stringContaining(join('codex', 'vendor', platform.target, 'bin', 'codex')),
      expect.stringContaining('smoke-home'),
      controller.signal
    )
    expect(
      await readFile(
        join(managedCodexRoot(root), 'codex', 'vendor', platform.target, 'codex-path', 'rg'),
        'utf8'
      )
    ).toBe('managed-rg')
    await expect(readFile(join(managedCodexRoot(root), 'old-install'))).rejects.toThrow()
  })

  it('updates only the adapter when paired with a user-owned Codex CLI', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-adapter-'))
    const platform = resolveManagedCodexPlatform({ platform: 'darwin', arch: 'arm64' })
    const adapterTgz = buildTgz([
      {
        name: 'package/dist/index.js',
        content: adapterFixture('adapter-only'),
        mode: 0o755
      }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('managed-codex-should-not-be-installed'),
        mode: 0o755
      }
    ])
    const externalCodexPath = join(root, 'user-bin', 'codex')
    await mkdir(dirname(externalCodexPath), { recursive: true })
    await writeFile(externalCodexPath, 'user-owned-codex')
    await mkdir(dirname(managedCodexAdapterEntry(root)), { recursive: true })
    await writeFile(managedCodexAdapterEntry(root), 'old-adapter')

    const metadataUrls: string[] = []
    const fetchJson = async (url: string): Promise<unknown> => {
      metadataUrls.push(url)
      return url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) } }
    }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => {
      const body = url.includes('adapter') ? adapterTgz : nativeTgz
      return { stream: Readable.from(body), totalBytes: body.length }
    }
    const verifyPair = vi.fn().mockResolvedValue(undefined)

    const outcome = await installManagedCodex({
      installId: 'adapter-only',
      onEvent: () => undefined,
      dataRoot: root,
      registries: ['https://reg'],
      platform,
      fetchJson,
      fetchTarball,
      verifyAdapter: () => Promise.resolve('2.6.0'),
      verifyCodex: () => Promise.resolve('0.166.0'),
      verifyPair,
      integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) },
      existingCodexPath: externalCodexPath
    })

    expect(outcome).toEqual({
      result: { installId: 'adapter-only', ok: true },
      adapterPath: managedCodexAdapterEntry(root),
      adapterVersion: '2.6.0',
      codexPath: externalCodexPath,
      codexVersion: '0.166.0'
    })
    expect(metadataUrls).toEqual(['https://reg/@agentclientprotocol%2fcodex-acp/2.6.0'])
    expect(await readFile(managedCodexAdapterEntry(root), 'utf8')).toContain('adapter-only')
    expect(await readFile(externalCodexPath, 'utf8')).toBe('user-owned-codex')
    await expect(readFile(managedCodexBinary(root, platform))).rejects.toThrow()
    expect(verifyPair).toHaveBeenCalledWith(
      expect.stringContaining(join('adapter', 'dist', 'index.js')),
      externalCodexPath,
      expect.stringContaining('smoke-home')
    )
  })

  it.each(['handshake', 'obsolete', 'unknown', 'prerelease'])(
    'falls back to the managed Codex CLI when the user-owned CLI is incompatible (%s)',
    async (reason) => {
      root = await mkdtemp(join(tmpdir(), 'managed-codex-fallback-'))
      const platform = resolveManagedCodexPlatform({ platform: 'darwin', arch: 'arm64' })
      const adapterTgz = buildTgz([
        {
          name: 'package/dist/index.js',
          content: adapterFixture('fallback-adapter'),
          mode: 0o755
        }
      ])
      const nativeTgz = buildTgz([
        {
          name: `package/vendor/${platform.target}/bin/codex`,
          content: Buffer.from('managed-compatible-codex'),
          mode: 0o755
        }
      ])
      const externalCodexPath = join(root, 'user-bin', 'codex')
      await mkdir(dirname(externalCodexPath), { recursive: true })
      await writeFile(externalCodexPath, 'user-owned-incompatible-codex')

      const metadataUrls: string[] = []
      const fetchJson = async (url: string): Promise<unknown> => {
        metadataUrls.push(url)
        return url.includes('agentclientprotocol%2fcodex-acp')
          ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
          : { dist: { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) } }
      }
      const fetchTarball = async (
        url: string
      ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => {
        const body = url.includes('adapter') ? adapterTgz : nativeTgz
        return { stream: Readable.from(body), totalBytes: body.length }
      }
      const verifyPair = vi.fn(async (_adapterPath: string, codexPath: string) => {
        if (codexPath === externalCodexPath && reason === 'handshake')
          throw new Error('incompatible Codex CLI')
      })

      const outcome = await installManagedCodex({
        installId: 'codex-fallback',
        onEvent: () => undefined,
        dataRoot: root,
        registries: ['https://reg'],
        platform,
        fetchJson,
        fetchTarball,
        verifyAdapter: () => Promise.resolve('2.6.0'),
        verifyCodex: (path) =>
          Promise.resolve(
            path !== externalCodexPath || reason === 'handshake'
              ? '0.166.0'
              : reason === 'obsolete'
                ? '0.153.4'
                : reason === 'prerelease'
                  ? '0.166.0-alpha.1'
                  : undefined
          ),
        verifyPair,
        integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) },
        existingCodexPath: externalCodexPath
      })

      expect(outcome).toEqual({
        result: { installId: 'codex-fallback', ok: true },
        adapterPath: managedCodexAdapterEntry(root),
        adapterVersion: '2.6.0',
        codexPath: managedCodexBinary(root, platform),
        codexVersion: '0.166.0'
      })
      expect(metadataUrls).toContain('https://reg/@openai%2fcodex/0.166.0-darwin-arm64')
      expect(await readFile(externalCodexPath, 'utf8')).toBe('user-owned-incompatible-codex')
      expect(await readFile(managedCodexBinary(root, platform), 'utf8')).toBe(
        'managed-compatible-codex'
      )
      expect(verifyPair).toHaveBeenCalledTimes(reason === 'handshake' ? 2 : 1)
    }
  )

  it('runs the smoke handshake from a home outside the staged runtime tree', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'darwin', arch: 'arm64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('adapter'), mode: 0o755 }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('native-codex'),
        mode: 0o755
      }
    ])
    const fetchJson = async (url: string): Promise<unknown> =>
      url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) } }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => ({
      stream: Readable.from(url.includes('adapter') ? adapterTgz : nativeTgz)
    })

    let capturedAdapterPath = ''
    let capturedSmokeHome = ''
    const verifyPair = vi.fn(async (adapterPath: string, _codexPath: string, smokeHome: string) => {
      capturedAdapterPath = adapterPath
      capturedSmokeHome = smokeHome
    })

    const outcome = await installManagedCodex({
      installId: 'codex-smoke-home',
      onEvent: () => undefined,
      dataRoot: root,
      registries: ['https://reg'],
      platform,
      fetchJson,
      fetchTarball,
      verifyAdapter: () => Promise.resolve('2.6.0'),
      verifyCodex: () => Promise.resolve('0.166.0'),
      verifyPair,
      integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
    })

    expect(outcome.result.ok).toBe(true)
    // The staged runtime is adapter/dist/index.js three levels below the staged root that gets moved
    // into the final install; the smoke home must never live under it, or Codex writes would ride along.
    const stagedRoot = dirname(dirname(dirname(capturedAdapterPath)))
    expect(capturedSmokeHome).not.toBe(stagedRoot)
    expect(capturedSmokeHome.startsWith(`${stagedRoot}${sep}`)).toBe(false)
    // It is a sibling of the staged runtime inside the auto-removed scratch dir.
    expect(dirname(capturedSmokeHome)).toBe(dirname(stagedRoot))
    // The final installed runtime never contains the smoke home either.
    expect(capturedSmokeHome.startsWith(`${managedCodexRoot(root)}${sep}`)).toBe(false)
  })

  it('preserves the previous runtime when the native package fails SRI verification', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'linux', arch: 'x64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('adapter'), mode: 0o755 }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('codex'),
        mode: 0o755
      }
    ])
    const fetchJson = async (url: string): Promise<unknown> =>
      url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg/codex.tgz', integrity: 'sha512-wrong' } }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => ({
      stream: Readable.from(url.includes('adapter') ? adapterTgz : nativeTgz)
    })

    await mkdir(managedCodexRoot(root), { recursive: true })
    await writeFile(join(managedCodexRoot(root), 'previous-runtime'), 'keep-me')
    let smokeChecks = 0

    const outcome = await installManagedCodex({
      installId: 'codex-sri-failure',
      onEvent: () => undefined,
      dataRoot: root,
      registries: ['https://reg'],
      platform,
      fetchJson,
      fetchTarball,
      verifyAdapter: async () => {
        smokeChecks += 1
        return '2.6.0'
      },
      verifyCodex: async () => {
        smokeChecks += 1
        return '0.166.0'
      },
      integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
    })

    expect(outcome.result.ok).toBe(false)
    expect(outcome.result.error).toMatch(/pinned manifest/)
    expect(smokeChecks).toBe(0)
    expect(await readFile(join(managedCodexRoot(root), 'previous-runtime'), 'utf8')).toBe('keep-me')
    await expect(readFile(managedCodexAdapterEntry(root))).rejects.toThrow()
  })

  it('preserves the previous runtime when the extracted Codex binary fails its smoke check', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'linux', arch: 'arm64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('adapter'), mode: 0o755 }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('broken-codex'),
        mode: 0o755
      }
    ])
    const fetchJson = async (url: string): Promise<unknown> => {
      const adapter = url.includes('agentclientprotocol%2fcodex-acp')
      const body = adapter ? adapterTgz : nativeTgz
      return {
        dist: {
          tarball: adapter ? 'https://reg/adapter.tgz' : 'https://reg/codex.tgz',
          integrity: sha512(body)
        }
      }
    }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => {
      const body = url.includes('adapter') ? adapterTgz : nativeTgz
      return { stream: Readable.from(body), totalBytes: body.length }
    }

    await mkdir(managedCodexRoot(root), { recursive: true })
    await writeFile(join(managedCodexRoot(root), 'previous-runtime'), 'keep-me')

    const outcome = await installManagedCodex({
      installId: 'codex-smoke-failure',
      onEvent: () => undefined,
      dataRoot: root,
      registries: ['https://reg'],
      platform,
      fetchJson,
      fetchTarball,
      verifyAdapter: () => Promise.resolve('2.6.0'),
      verifyCodex: () => Promise.resolve(undefined),
      integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
    })

    expect(outcome.result.ok).toBe(false)
    expect(outcome.result.error).toMatch(/Codex binary failed its --version check/)
    expect(await readFile(join(managedCodexRoot(root), 'previous-runtime'), 'utf8')).toBe('keep-me')
  })

  it('falls back to copy+delete when staged→destination rename throws EPERM (first install)', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'linux', arch: 'x64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('adapter-eperm'), mode: 0o755 }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('codex-eperm'),
        mode: 0o755
      }
    ])
    const fetchJson = async (url: string): Promise<unknown> =>
      url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) } }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => ({
      stream: Readable.from(url.includes('adapter') ? adapterTgz : nativeTgz)
    })

    fsFaults.renameOnStagedMove = true
    try {
      const outcome = await installManagedCodex({
        installId: 'codex-eperm-staged',
        onEvent: () => undefined,
        dataRoot: root,
        registries: ['https://reg'],
        platform,
        fetchJson,
        fetchTarball,
        verifyAdapter: () => Promise.resolve('2.6.0'),
        verifyCodex: () => Promise.resolve('0.166.0'),
        verifyPair: vi.fn().mockResolvedValue(undefined),
        integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
      })

      expect(outcome.result.ok).toBe(true)
      expect(await readFile(managedCodexAdapterEntry(root), 'utf8')).toContain('adapter-eperm')
      expect(await readFile(managedCodexBinary(root, platform), 'utf8')).toBe('codex-eperm')
    } finally {
      fsFaults.renameOnStagedMove = false
    }
  })

  it('falls back to copy+delete when destination→backup rename throws EPERM (upgrade path)', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'linux', arch: 'x64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('adapter-upgrade'), mode: 0o755 }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('codex-upgrade'),
        mode: 0o755
      }
    ])
    const fetchJson = async (url: string): Promise<unknown> =>
      url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) } }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => ({
      stream: Readable.from(url.includes('adapter') ? adapterTgz : nativeTgz)
    })

    // Pre-seed an existing codex-managed dir (simulates an upgrade/reinstall scenario).
    await mkdir(managedCodexRoot(root), { recursive: true })
    await writeFile(join(managedCodexRoot(root), 'old-runtime'), 'old')

    fsFaults.renameOnDestBackup = true
    try {
      const outcome = await installManagedCodex({
        installId: 'codex-eperm-backup',
        onEvent: () => undefined,
        dataRoot: root,
        registries: ['https://reg'],
        platform,
        fetchJson,
        fetchTarball,
        verifyAdapter: () => Promise.resolve('2.6.0'),
        verifyCodex: () => Promise.resolve('0.166.0'),
        verifyPair: vi.fn().mockResolvedValue(undefined),
        integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
      })

      expect(outcome.result.ok).toBe(true)
      expect(await readFile(managedCodexAdapterEntry(root), 'utf8')).toContain('adapter-upgrade')
      expect(await readFile(managedCodexBinary(root, platform), 'utf8')).toBe('codex-upgrade')
      // Old runtime must be gone from the final destination.
      await expect(readFile(join(managedCodexRoot(root), 'old-runtime'))).rejects.toThrow()
    } finally {
      fsFaults.renameOnDestBackup = false
    }
  })

  it('restores backup and surfaces error with backup path when cp fails during EPERM fallback', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'linux', arch: 'x64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('adapter-cp-fail'), mode: 0o755 }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('codex-cp-fail'),
        mode: 0o755
      }
    ])
    const fetchJson = async (url: string): Promise<unknown> =>
      url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) } }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => ({
      stream: Readable.from(url.includes('adapter') ? adapterTgz : nativeTgz)
    })

    // Pre-seed an existing install so hasBackup=true when the copy fallback runs.
    await mkdir(managedCodexRoot(root), { recursive: true })
    await writeFile(join(managedCodexRoot(root), 'previous-runtime'), 'keep-me')

    // rename(staged→destination) throws EPERM, then cp also throws EPERM, then restore rename throws EPERM.
    fsFaults.renameOnStagedMove = true
    fsFaults.cpFailure = true
    fsFaults.renameOnRestore = true
    try {
      const outcome = await installManagedCodex({
        installId: 'codex-cp-fail',
        onEvent: () => undefined,
        dataRoot: root,
        registries: ['https://reg'],
        platform,
        fetchJson,
        fetchTarball,
        verifyAdapter: () => Promise.resolve('2.6.0'),
        verifyCodex: () => Promise.resolve('0.166.0'),
        verifyPair: vi.fn().mockResolvedValue(undefined),
        integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
      })

      // Install must fail.
      expect(outcome.result.ok).toBe(false)
      // Error must mention the backup path so the user can recover manually.
      expect(outcome.result.error).toMatch(/backup retained at/)
      // errorLog must have been called with the backup path.
      expect(errorLogSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to restore backup'),
        expect.anything()
      )
    } finally {
      fsFaults.renameOnStagedMove = false
      fsFaults.cpFailure = false
      fsFaults.renameOnRestore = false
    }
  })

  it('restores the previous install when cp fails during EPERM fallback and restore succeeds', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'linux', arch: 'x64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('adapter-restore'), mode: 0o755 }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('codex-restore'),
        mode: 0o755
      }
    ])
    const fetchJson = async (url: string): Promise<unknown> =>
      url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) } }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => ({
      stream: Readable.from(url.includes('adapter') ? adapterTgz : nativeTgz)
    })

    // Pre-seed an existing install so hasBackup=true when the copy fallback runs.
    await mkdir(managedCodexRoot(root), { recursive: true })
    await writeFile(join(managedCodexRoot(root), 'previous-runtime'), 'keep-me')

    // rename(staged→destination) throws EPERM, cp throws EPERM, the restore rename succeeds.
    fsFaults.renameOnStagedMove = true
    fsFaults.cpFailure = true
    try {
      const outcome = await installManagedCodex({
        installId: 'codex-restore-ok',
        onEvent: () => undefined,
        dataRoot: root,
        registries: ['https://reg'],
        platform,
        fetchJson,
        fetchTarball,
        verifyAdapter: () => Promise.resolve('2.6.0'),
        verifyCodex: () => Promise.resolve('0.166.0'),
        verifyPair: vi.fn().mockResolvedValue(undefined),
        integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
      })

      // Install must fail with the raw copy error — no "backup retained" annotation needed,
      // because the backup was successfully moved back into place.
      expect(outcome.result.ok).toBe(false)
      expect(outcome.result.error).toContain('copyfile')
      expect(outcome.result.error).not.toMatch(/backup retained at/)
      // The previous install must be back at the destination, intact.
      expect(await readFile(join(managedCodexRoot(root), 'previous-runtime'), 'utf8')).toBe(
        'keep-me'
      )
      expect(errorLogSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('Failed to restore backup'),
        expect.anything()
      )
    } finally {
      fsFaults.renameOnStagedMove = false
      fsFaults.cpFailure = false
    }
  })

  it('logs the backup path when the destination→backup cp fallback also fails', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'linux', arch: 'x64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('adapter-backup-fail'), mode: 0o755 }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('codex-backup-fail'),
        mode: 0o755
      }
    ])
    const fetchJson = async (url: string): Promise<unknown> =>
      url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) } }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => ({
      stream: Readable.from(url.includes('adapter') ? adapterTgz : nativeTgz)
    })

    // Pre-seed an existing install so step 1 tries to back it up.
    await mkdir(managedCodexRoot(root), { recursive: true })
    await writeFile(join(managedCodexRoot(root), 'previous-runtime'), 'keep-me')

    // rename(destination→backup) throws EPERM, then the cp fallback also throws EPERM.
    fsFaults.renameOnDestBackup = true
    fsFaults.cpFailure = true
    try {
      const outcome = await installManagedCodex({
        installId: 'codex-backup-fail',
        onEvent: () => undefined,
        dataRoot: root,
        registries: ['https://reg'],
        platform,
        fetchJson,
        fetchTarball,
        verifyAdapter: () => Promise.resolve('2.6.0'),
        verifyCodex: () => Promise.resolve('0.166.0'),
        verifyPair: vi.fn().mockResolvedValue(undefined),
        integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
      })

      expect(outcome.result.ok).toBe(false)
      // The surfaced error must carry the real cause (the cp failure), not the original EPERM.
      expect(outcome.result.error).toContain('copyfile')
      expect(outcome.result.error).toMatch(/backup may be incomplete at/)
      // The failure must be logged with the backup path so the user can recover manually.
      expect(errorLogSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to back up existing install'),
        expect.anything()
      )
    } finally {
      fsFaults.renameOnDestBackup = false
      fsFaults.cpFailure = false
    }
  })

  it('surfaces the backup path when a non-EPERM staged rename fails and restore also fails', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'linux', arch: 'x64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('adapter-eio'), mode: 0o755 }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('codex-eio'),
        mode: 0o755
      }
    ])
    const fetchJson = async (url: string): Promise<unknown> =>
      url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) } }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => ({
      stream: Readable.from(url.includes('adapter') ? adapterTgz : nativeTgz)
    })

    // Pre-seed an existing install so hasBackup=true when the staged rename fails.
    await mkdir(managedCodexRoot(root), { recursive: true })
    await writeFile(join(managedCodexRoot(root), 'previous-runtime'), 'keep-me')

    // rename(staged→destination) throws EIO (not EPERM — no cp fallback), then the restore
    // rename also throws EPERM: the previous install survives only at the backup path.
    fsFaults.renameOnStagedMoveEio = true
    fsFaults.renameOnRestore = true
    try {
      const outcome = await installManagedCodex({
        installId: 'codex-eio-restore-fail',
        onEvent: () => undefined,
        dataRoot: root,
        registries: ['https://reg'],
        platform,
        fetchJson,
        fetchTarball,
        verifyAdapter: () => Promise.resolve('2.6.0'),
        verifyCodex: () => Promise.resolve('0.166.0'),
        verifyPair: vi.fn().mockResolvedValue(undefined),
        integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
      })

      expect(outcome.result.ok).toBe(false)
      // The real cause (EIO) must surface, annotated with the backup path for manual recovery.
      expect(outcome.result.error).toContain('EIO')
      expect(outcome.result.error).toMatch(/backup retained at/)
      expect(errorLogSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to restore backup'),
        expect.anything()
      )
    } finally {
      fsFaults.renameOnStagedMoveEio = false
      fsFaults.renameOnRestore = false
    }
  })

  it('does not retry the next registry when the local replace step fails', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'linux', arch: 'x64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('adapter-local-fail'), mode: 0o755 }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('codex-local-fail'),
        mode: 0o755
      }
    ])
    const fetchJson = async (url: string): Promise<unknown> =>
      url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg-a/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg-a/codex.tgz', integrity: sha512(nativeTgz) } }
    const fetchJsonSpy = vi.fn(fetchJson)
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => ({
      stream: Readable.from(url.includes('adapter') ? adapterTgz : nativeTgz)
    })

    // rename(staged→destination) throws EPERM, then the cp fallback also throws EPERM — a
    // deterministic local filesystem failure, identical for every registry.
    fsFaults.renameOnStagedMove = true
    fsFaults.cpFailure = true
    try {
      const outcome = await installManagedCodex({
        installId: 'codex-local-fail',
        onEvent: () => undefined,
        dataRoot: root,
        registries: ['https://reg-a', 'https://reg-b'],
        platform,
        fetchJson: fetchJsonSpy,
        fetchTarball,
        verifyAdapter: () => Promise.resolve('2.6.0'),
        verifyCodex: () => Promise.resolve('0.166.0'),
        verifyPair: vi.fn().mockResolvedValue(undefined),
        integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
      })

      expect(outcome.result.ok).toBe(false)
      expect(outcome.result.error).toContain('copyfile')
      // The second registry must never be contacted for a local filesystem failure
      // (2 fetchJson calls = a single resolve round, all against reg-a).
      expect(fetchJsonSpy).toHaveBeenCalledTimes(2)
      expect(
        fetchJsonSpy.mock.calls.every(([url]) => String(url).startsWith('https://reg-a/'))
      ).toBe(true)
    } finally {
      fsFaults.renameOnStagedMove = false
      fsFaults.cpFailure = false
    }
  })

  it('keeps the backup-path error and the orphaned backup when restore fails', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    const platform = resolveManagedCodexPlatform({ platform: 'linux', arch: 'x64' })
    const adapterTgz = buildTgz([
      { name: 'package/dist/index.js', content: adapterFixture('adapter-orphan'), mode: 0o755 }
    ])
    const nativeTgz = buildTgz([
      {
        name: `package/vendor/${platform.target}/bin/codex`,
        content: Buffer.from('codex-orphan'),
        mode: 0o755
      }
    ])
    const fetchJson = async (url: string): Promise<unknown> =>
      url.includes('agentclientprotocol%2fcodex-acp')
        ? { dist: { tarball: 'https://reg/adapter.tgz', integrity: sha512(adapterTgz) } }
        : { dist: { tarball: 'https://reg/codex.tgz', integrity: sha512(nativeTgz) } }
    const fetchTarball = async (
      url: string
    ): Promise<{ stream: NodeJS.ReadableStream; totalBytes?: number }> => ({
      stream: Readable.from(url.includes('adapter') ? adapterTgz : nativeTgz)
    })

    // Pre-seed an existing install so the failed replace leaves an orphaned backup behind.
    await mkdir(managedCodexRoot(root), { recursive: true })
    await writeFile(join(managedCodexRoot(root), 'previous-runtime'), 'keep-me')

    // rename(staged→destination) throws EPERM, cp throws EPERM, restore rename throws EPERM.
    fsFaults.renameOnStagedMove = true
    fsFaults.cpFailure = true
    fsFaults.renameOnRestore = true
    try {
      const outcome = await installManagedCodex({
        installId: 'codex-restore-orphan',
        onEvent: () => undefined,
        dataRoot: root,
        registries: ['https://reg-a', 'https://reg-b'],
        platform,
        fetchJson,
        fetchTarball,
        verifyAdapter: () => Promise.resolve('2.6.0'),
        verifyCodex: () => Promise.resolve('0.166.0'),
        verifyPair: vi.fn().mockResolvedValue(undefined),
        integrities: { adapter: sha512(adapterTgz), codex: sha512(nativeTgz) }
      })

      expect(outcome.result.ok).toBe(false)
      // The backup-path error must survive — not overwritten by a second registry round.
      expect(outcome.result.error).toMatch(/backup retained at/)
      // The orphaned backup dir is deliberately retained for manual recovery.
      const entries = await readdir(root)
      expect(entries.some((entry) => entry.startsWith('codex-managed.backup-'))).toBe(true)
    } finally {
      fsFaults.renameOnStagedMove = false
      fsFaults.cpFailure = false
      fsFaults.renameOnRestore = false
    }
  })

  it('uninstall removes only UUID-shaped backup dirs left behind by failed installs', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    await mkdir(join(managedCodexRoot(root), 'adapter', 'dist'), { recursive: true })
    await writeFile(managedCodexAdapterEntry(root), 'adapter')
    // Production backups are always directories named `<root>.backup-<uuid>`.
    const orphanBackup = `${managedCodexRoot(root)}.backup-123e4567-e89b-42d3-a456-426614174000`
    await mkdir(orphanBackup, { recursive: true })
    await writeFile(join(orphanBackup, 'stranded-runtime'), 'stuck')
    // Look-alikes sharing the prefix must survive: a non-UUID dir and a UUID-named plain file.
    const notOurs = `${managedCodexRoot(root)}.backup-not-ours`
    await mkdir(notOurs, { recursive: true })
    await writeFile(join(notOurs, 'keep-me'), 'not-ours')
    const uuidFile = `${managedCodexRoot(root)}.backup-223e4567-e89b-42d3-a456-426614174000`
    await writeFile(uuidFile, 'not-a-dir')
    await writeFile(join(root, 'unrelated-runtime'), 'keep-me')

    await uninstallManagedCodex(root)

    await expect(readFile(managedCodexAdapterEntry(root))).rejects.toThrow()
    await expect(readFile(join(orphanBackup, 'stranded-runtime'))).rejects.toThrow()
    expect(await readFile(join(notOurs, 'keep-me'), 'utf8')).toBe('not-ours')
    expect(await readFile(uuidFile, 'utf8')).toBe('not-a-dir')
    expect(await readFile(join(root, 'unrelated-runtime'), 'utf8')).toBe('keep-me')
  })

  it('uninstalls only the managed Codex tree and is idempotent', async () => {
    root = await mkdtemp(join(tmpdir(), 'managed-codex-'))
    await mkdir(join(managedCodexRoot(root), 'adapter', 'dist'), { recursive: true })
    await writeFile(managedCodexAdapterEntry(root), 'adapter')
    await writeFile(join(root, 'unrelated-runtime'), 'keep-me')

    await uninstallManagedCodex(root)
    await uninstallManagedCodex(root)

    await expect(readFile(managedCodexAdapterEntry(root))).rejects.toThrow()
    expect(await readFile(join(root, 'unrelated-runtime'), 'utf8')).toBe('keep-me')
  })
})

describe('Codex authentication repair', () => {
  it('repairs the pinned authentication method in an installed adapter and remains idempotent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-auth-repair-'))
    try {
      const method = await readFile(
        new URL('./fixtures/codex-acp-1.6.2-authentication-status.txt', import.meta.url),
        'utf8'
      )
      const adapterPath = join(root, 'index.js')
      await writeFile(
        adapterPath,
        withPinnedSkillMapper(`class Client {${method}}\n// Other pinned patch targets`)
      )
      await ensureManagedCodexContextUsage(adapterPath)
      const repaired = await readFile(adapterPath, 'utf8')
      const Client = runInNewContext(
        `${repaired.split('// Other pinned patch targets')[0]}\nClient`
      )
      const client = new Client()
      client.getCurrentModelProvider = async () => 'open-science-chatgpt-https'
      client.getAccount = async () => ({ requiresOpenaiAuth: true, account: null })
      expect((await client.getAuthenticationStatus()).type).toBe('unauthenticated')
      client.getAccount = async () => ({ requiresOpenaiAuth: false, account: null })
      expect((await client.getAuthenticationStatus()).type).toBe('gateway')
      await ensureManagedCodexContextUsage(adapterPath)
      expect(await readFile(adapterPath, 'utf8')).toBe(repaired)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('Codex terminal error normalization', () => {
  it.each([
    ['serverOverloaded', true, -32603, false],
    ['usageLimitExceeded', true, -32603, false],
    ['unauthorized', true, -32603, true],
    ['unauthorized', false, -32000, true],
    [{ httpConnectionFailed: { httpStatusCode: 401 } }, true, -32603, true],
    [{ httpConnectionFailed: { httpStatusCode: 401 } }, false, -32000, true],
    [{ httpConnectionFailed: { httpStatusCode: 403 } }, true, -32603, false]
  ] as const)(
    'preserves %s with authConfigured=%s as an ACP error',
    async (code, auth, rpcCode, authenticationRequired) => {
      const root = await mkdtemp(join(tmpdir(), 'codex-terminal-error-'))
      try {
        const handler = await loadManagedCodexErrorHandler(root)
        handler.sessionState.authConfigured = auth
        const update = await handler.createErrorEvent({
          turnId: 'turn-1',
          willRetry: false,
          error: {
            message: 'Provider could not finish.',
            codexErrorInfo: code,
            additionalDetails: null
          }
        })
        expect(update).toBeNull()
        expect(handler.getFailure()).toMatchObject({
          code: rpcCode,
          data: { codexErrorInfo: code, message: 'Provider could not finish.' }
        })
        expect(describePromptError(handler.getFailure()) === 'Authentication required').toBe(
          authenticationRequired
        )
        const adapterPath = join(root, 'index.js')
        const normalized = await readFile(adapterPath, 'utf8')
        await ensureManagedCodexContextUsage(adapterPath)
        expect(await readFile(adapterPath, 'utf8')).toBe(normalized)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it('rejects a drifted or ambiguous upstream terminal error target', async () => {
    const source = await readFile(
      new URL('./fixtures/codex-acp-1.6.2-error-handler.txt', import.meta.url),
      'utf8'
    )
    expect(() =>
      patchCodexAcpPromptFailureSource(
        source.replace(
          'return createAgentTextMessageChunk(`${params.error.message}',
          'return createAgentTextMessageChunk(`${params.error.detail}'
        )
      )
    ).toThrow('Pinned Codex ACP prompt-failure patch no longer matches the adapter bundle')
    expect(() => patchCodexAcpPromptFailureSource(`${source}\n${source}`)).toThrow(
      'Pinned Codex ACP prompt-failure patch no longer matches the adapter bundle'
    )
  })
})

describe('patchCodexAcpContextUsageSource', () => {
  it('treats omitted cached input tokens as zero', () => {
    const source = [
      '  const adapter = {',
      '    sessionState: { lastTokenUsage: { inputTokens: 42 } },',
      '    createUsageUpdate(params) {',
      '    const used = this.sessionState.lastTokenUsage?.totalTokens;',
      '    return used;',
      '    }',
      '  };',
      '  return adapter.createUsageUpdate({});'
    ].join('\n')

    const patched = patchCodexAcpContextUsageSource(source)
    const used = Function(patched)() as number

    expect(used).toBe(42)
  })

  it("recombines the pinned adapter's exclusive input and cached input for context usage", () => {
    const source = [
      '  createUsageUpdate(params) {',
      '    this.handleTokenUsageUpdated(params);',
      '    const used = this.sessionState.lastTokenUsage?.totalTokens;',
      '    return { used };',
      '  }'
    ].join('\n')

    const patched = patchCodexAcpContextUsageSource(source)

    expect(patched).toContain(
      ': contextTokenUsage.inputTokens + (contextTokenUsage.cachedInputTokens ?? 0);'
    )
    expect(patched).not.toContain('lastTokenUsage?.totalTokens')
    expect(patchCodexAcpContextUsageSource(patched)).toBe(patched)
  })

  it('updates an already-installed managed adapter in place', async () => {
    const patchRoot = await mkdtemp(join(tmpdir(), 'managed-codex-patch-'))
    try {
      const adapterPath = join(patchRoot, 'index.js')
      await writeFile(
        adapterPath,
        withPinnedSkillMapper(
          [
            '  createUsageUpdate(params) {',
            '    const used = this.sessionState.lastTokenUsage?.totalTokens;',
            '  }'
          ].join('\n')
        )
      )

      await ensureManagedCodexContextUsage(adapterPath)
      await ensureManagedCodexContextUsage(adapterPath)

      expect(await readFile(adapterPath, 'utf8')).toContain(
        ': contextTokenUsage.inputTokens + (contextTokenUsage.cachedInputTokens ?? 0);'
      )
    } finally {
      await rm(patchRoot, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')(
    'preserves executable access when patching an installed adapter',
    async () => {
      const patchRoot = await mkdtemp(join(tmpdir(), 'managed-codex-patch-mode-'))
      try {
        const adapterPath = join(patchRoot, 'index.js')
        await writeFile(
          adapterPath,
          withPinnedSkillMapper(
            [
              '  createUsageUpdate(params) {',
              '    const used = this.sessionState.lastTokenUsage?.totalTokens;',
              '  }'
            ].join('\n')
          )
        )
        await chmod(adapterPath, 0o755)

        await ensureManagedCodexContextUsage(adapterPath)

        await expect(access(adapterPath, constants.X_OK)).resolves.toBeUndefined()
      } finally {
        await rm(patchRoot, { recursive: true, force: true })
      }
    }
  )

  it.each(['EPERM', 'EBUSY'] as const)(
    'retries an atomic adapter replace after a transient %s destination lock',
    async (errorCode) => {
      const patchRoot = await mkdtemp(join(tmpdir(), 'managed-codex-patch-lock-'))
      try {
        const adapterPath = join(patchRoot, 'index.js')
        await writeFile(
          adapterPath,
          withPinnedSkillMapper(
            [
              '  createUsageUpdate(params) {',
              '    const used = this.sessionState.lastTokenUsage?.totalTokens;',
              '  }'
            ].join('\n')
          )
        )
        fsFaults.adapterReplaceFailureCode = errorCode
        fsFaults.adapterReplaceFailures = 1

        await ensureManagedCodexContextUsage(adapterPath)

        expect(await readFile(adapterPath, 'utf8')).toContain(
          ': contextTokenUsage.inputTokens + (contextTokenUsage.cachedInputTokens ?? 0);'
        )
      } finally {
        fsFaults.adapterReplaceFailures = 0
        fsFaults.adapterReplaceFailureCode = 'EPERM'
        await rm(patchRoot, { recursive: true, force: true })
      }
    }
  )

  it('keeps concurrent context-usage checks from observing a partially patched adapter', async () => {
    const patchRoot = await mkdtemp(join(tmpdir(), 'managed-codex-patch-race-'))
    let releaseWrite: (() => void) | undefined
    try {
      const adapterPath = join(patchRoot, 'index.js')
      await writeFile(
        adapterPath,
        withPinnedSkillMapper(
          [
            '  const usageSchema = { totalTokens: true };',
            '  createUsageUpdate(params) {',
            '    this.handleTokenUsageUpdated(params);',
            '    const used = this.sessionState.lastTokenUsage?.totalTokens;',
            '    return { used };',
            '  }'
          ].join('\n')
        )
      )

      const partialWritePublished = new Promise<void>((resolve) => {
        fsFaults.partialWritePublished = resolve
      })
      fsFaults.resumeWrite = new Promise<void>((resolve) => {
        releaseWrite = resolve
      })
      fsFaults.pauseNextWrite = true

      const firstCheck = ensureManagedCodexContextUsage(adapterPath)
      await partialWritePublished
      const secondCheck = ensureManagedCodexContextUsage(adapterPath)

      await expect(secondCheck).resolves.toBeUndefined()
      releaseWrite?.()

      await expect(firstCheck).resolves.toBeUndefined()
      expect(await readFile(adapterPath, 'utf8')).toContain(
        ': contextTokenUsage.inputTokens + (contextTokenUsage.cachedInputTokens ?? 0);'
      )
    } finally {
      releaseWrite?.()
      fsFaults.pauseNextWrite = false
      fsFaults.partialWritePublished = undefined
      fsFaults.resumeWrite = undefined
      await rm(patchRoot, { recursive: true, force: true })
    }
  })

  it('fails closed when a Codex ACP bundle no longer matches the pinned patch target', () => {
    const drifted = [
      '  createUsageUpdate(params) {',
      '    const used = this.sessionState.lastTokenUsage.totalTokens;',
      '  }'
    ].join('\n')

    expect(() => patchCodexAcpContextUsageSource(drifted)).toThrow(
      /context-usage patch no longer matches/
    )
  })
})

describe('patchCodexAcpTurnUsageSource', () => {
  type FixtureTokenUsage = {
    totalTokens: number
    inputTokens: number
    cachedInputTokens?: number
    outputTokens: number
    reasoningOutputTokens: number
  }

  const fixture = [
    '  const sessionState = { currentTurnId: null, lastTokenUsage: null, totalTokenUsage: null };',
    '  const activePrompt = { complete() {} };',
    '  const adapter = {',
    '    sessionState,',
    '    handleTokenUsageUpdated(params) {',
    '      this.sessionState.lastTokenUsage = params.tokenUsage.last;',
    '      this.sessionState.totalTokenUsage = params.tokenUsage.total;',
    '    },',
    '  createUsageUpdate(params) {',
    '    this.handleTokenUsageUpdated(params);',
    '    return null;',
    '  },',
    '    buildPromptUsage(usage) { return usage; },',
    '    buildQuotaMeta() { return { quota: { remaining: 42 } }; },',
    '    startPrompt() {',
    '    sessionState.currentTurnId = null;',
    '    sessionState.lastTokenUsage = null;',
    '    },',
    '    commandResponse() { return { usage: this.buildPromptUsage(sessionState.lastTokenUsage), _meta: this.buildQuotaMeta(sessionState), }; },',
    '    normalResponse() { return { usage: this.buildPromptUsage(sessionState.lastTokenUsage), _meta: this.buildQuotaMeta(sessionState), }; },',
    '    cancelledResponse() { return { usage: this.buildPromptUsage(sessionState.lastTokenUsage), _meta: this.buildQuotaMeta(sessionState), }; },',
    '    finishPrompt() {',
    '      const response = this.normalResponse();',
    '      activePrompt.complete();',
    '      return response;',
    '    }',
    '  };',
    '  return adapter;'
  ].join('\n')

  // Mirrors codex-acp 1.1.4's buildPromptUsage -> toPromptUsage output rather than using the
  // passthrough mapper above, so this fixture covers the adapter-to-runtime cache-field contract.
  const fixtureWithPinnedPromptUsage = fixture.replace(
    '    buildPromptUsage(usage) { return usage; },',
    [
      '    buildPromptUsage(tokenCount) {',
      '      if (tokenCount == null) return null;',
      '      return {',
      '        totalTokens: tokenCount.totalTokens,',
      '        inputTokens: tokenCount.inputTokens,',
      '        cachedReadTokens: tokenCount.cachedInputTokens,',
      '        outputTokens: tokenCount.outputTokens,',
      '        thoughtTokens: tokenCount.reasoningOutputTokens',
      '      };',
      '    },'
    ].join('\n')
  )

  const usage = (
    totalTokens: number,
    inputTokens: number,
    cachedInputTokens: number,
    outputTokens: number,
    reasoningOutputTokens: number
  ): FixtureTokenUsage => ({
    totalTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens
  })

  const uncachedUsage = (
    totalTokens: number,
    inputTokens: number,
    outputTokens: number,
    reasoningOutputTokens: number
  ): FixtureTokenUsage => ({
    totalTokens,
    inputTokens,
    outputTokens,
    reasoningOutputTokens
  })

  it('accumulates every model request in one Codex prompt without double-counting updates', () => {
    const patched = patchCodexAcpTurnUsageSource(fixture)
    const adapter = Function(patched)() as {
      startPrompt: () => void
      createUsageUpdate: (params: unknown) => void
      finishPrompt: () => {
        usage: ReturnType<typeof usage> | null
        _meta?: Record<string, unknown>
      }
    }

    // Seed the previous completed turn so the first update is derived from cumulative totals.
    adapter.createUsageUpdate({
      tokenUsage: {
        last: usage(100, 70, 13, 15, 2),
        total: usage(100, 70, 13, 15, 2)
      }
    })
    adapter.startPrompt()
    adapter.createUsageUpdate({
      tokenUsage: {
        last: usage(18, 12, 3, 3, 0),
        total: usage(118, 82, 16, 18, 2)
      }
    })
    // Codex can repeat the same cumulative snapshot; a zero delta must not add the request twice.
    adapter.createUsageUpdate({
      tokenUsage: {
        last: usage(18, 12, 3, 3, 0),
        total: usage(118, 82, 16, 18, 2)
      }
    })
    adapter.createUsageUpdate({
      tokenUsage: {
        last: usage(27, 19, 5, 3, 0),
        total: usage(145, 101, 21, 21, 2)
      }
    })

    const response = adapter.finishPrompt()
    expect(response.usage).toEqual(usage(27, 19, 5, 3, 0))
    expect(response._meta?.['open-science/turn-usage']).toEqual(usage(45, 31, 8, 6, 0))
    expect(response._meta?.['open-science/model-turn-count']).toBe(2)
    expect(response._meta?.[ACP_MODEL_CALL_USAGE_META_KEY]).toEqual([
      usage(18, 12, 3, 3, 0),
      usage(27, 19, 5, 3, 0)
    ])
    expect(patchCodexAcpTurnUsageSource(patched)).toBe(patched)
  })

  it('preserves cached-input totals through the pinned adapter mapping and ACP normalization', () => {
    const adapter = Function(patchCodexAcpTurnUsageSource(fixtureWithPinnedPromptUsage))() as {
      startPrompt: () => void
      createUsageUpdate: (params: unknown) => void
      finishPrompt: () => { _meta?: Record<string, unknown> }
    }

    adapter.createUsageUpdate({
      tokenUsage: {
        last: usage(100, 70, 13, 15, 2),
        total: usage(100, 70, 13, 15, 2)
      }
    })
    adapter.startPrompt()
    adapter.createUsageUpdate({
      tokenUsage: {
        last: usage(18, 12, 3, 3, 0),
        total: usage(118, 82, 16, 18, 2)
      }
    })
    adapter.createUsageUpdate({
      tokenUsage: {
        last: usage(27, 19, 5, 3, 0),
        total: usage(145, 101, 21, 21, 2)
      }
    })

    const response = adapter.finishPrompt()
    expect(toAcpTurnTokenUsage(response._meta?.[ACP_TURN_TOKEN_USAGE_META_KEY])).toEqual({
      inputTokens: 31,
      cacheTokens: 8,
      outputTokens: 6
    })
  })

  it('merges whole-turn usage with the pinned adapter quota metadata', () => {
    const adapter = Function(patchCodexAcpTurnUsageSource(fixture))() as {
      startPrompt: () => void
      createUsageUpdate: (params: unknown) => void
      finishPrompt: () => { _meta?: Record<string, unknown> }
    }

    adapter.startPrompt()
    adapter.createUsageUpdate({
      tokenUsage: {
        last: usage(18, 12, 3, 3, 0),
        total: usage(18, 12, 3, 3, 0)
      }
    })

    expect(adapter.finishPrompt()._meta).toEqual({
      quota: { remaining: 42 },
      [ACP_TURN_TOKEN_USAGE_META_KEY]: usage(18, 12, 3, 3, 0),
      [ACP_MODEL_TURN_COUNT_META_KEY]: 1,
      [ACP_MODEL_CALL_USAGE_META_KEY]: [usage(18, 12, 3, 3, 0)]
    })
  })

  it('uses the first request snapshot when a resumed session has no cumulative baseline', () => {
    const adapter = Function(patchCodexAcpTurnUsageSource(fixture))() as {
      startPrompt: () => void
      createUsageUpdate: (params: unknown) => void
      finishPrompt: () => { usage: ReturnType<typeof usage> | null }
    }

    adapter.startPrompt()
    adapter.createUsageUpdate({
      tokenUsage: {
        last: usage(18, 12, 3, 3, 0),
        total: usage(10_018, 8_012, 1_003, 903, 100)
      }
    })

    const response = adapter.finishPrompt() as {
      usage: ReturnType<typeof usage> | null
      _meta?: Record<string, unknown>
    }
    expect(response.usage).toEqual(usage(18, 12, 3, 3, 0))
    expect(response._meta?.['open-science/turn-usage']).toEqual(usage(18, 12, 3, 3, 0))
  })

  it('normalizes omitted cached-input counters without double-counting repeated updates', () => {
    const adapter = Function(patchCodexAcpTurnUsageSource(fixture))() as {
      startPrompt: () => void
      createUsageUpdate: (params: unknown) => void
      finishPrompt: () => { _meta?: Record<string, unknown> }
    }

    adapter.createUsageUpdate({
      tokenUsage: {
        last: uncachedUsage(100, 70, 15, 2),
        total: uncachedUsage(100, 70, 15, 2)
      }
    })
    adapter.startPrompt()
    for (const snapshot of [
      uncachedUsage(118, 82, 18, 2),
      uncachedUsage(118, 82, 18, 2),
      uncachedUsage(145, 101, 21, 2)
    ]) {
      adapter.createUsageUpdate({
        tokenUsage: {
          last:
            snapshot.totalTokens === 118
              ? uncachedUsage(18, 12, 3, 0)
              : uncachedUsage(27, 19, 3, 0),
          total: snapshot
        }
      })
    }

    expect(adapter.finishPrompt()._meta?.['open-science/turn-usage']).toEqual(
      usage(45, 31, 0, 6, 0)
    )
  })

  it('upgrades the existing turn-usage patch to normalize cached-input counters', () => {
    const normalized = patchCodexAcpTurnUsageSource(fixture)
    const legacy = normalized
      .replace(
        [
          '    const normalizeTokenUsage = (usage) =>',
          '      usage == null',
          '        ? usage',
          '        : { ...usage, cachedInputTokens: usage.cachedInputTokens ?? 0 };',
          '    const previousTotalTokenUsage = normalizeTokenUsage(this.sessionState.totalTokenUsage);'
        ].join('\n'),
        '    const previousTotalTokenUsage = this.sessionState.totalTokenUsage;'
      )
      .replace(
        '    const currentTotalTokenUsage = normalizeTokenUsage(this.sessionState.totalTokenUsage);',
        '    const currentTotalTokenUsage = this.sessionState.totalTokenUsage;'
      )
      .replace(
        '    const lastTokenUsage = normalizeTokenUsage(this.sessionState.lastTokenUsage);',
        '    const lastTokenUsage = this.sessionState.lastTokenUsage;'
      )

    expect(legacy).not.toBe(normalized)
    expect(patchCodexAcpTurnUsageSource(legacy)).toBe(normalized)
  })

  it('upgrades the overwritten turn-usage metadata shape in an existing managed adapter', () => {
    const patched = patchCodexAcpTurnUsageSource(fixture)
    const latestUsage = [
      'usage: this.buildPromptUsage(',
      '  sessionState.lastTokenUsage',
      '),'
    ].join('\n')
    const overwrittenUsage = [
      latestUsage,
      '...(sessionState.promptTokenUsageObserved',
      '  ? {',
      '      _meta: {',
      `        "${ACP_TURN_TOKEN_USAGE_META_KEY}": this.buildPromptUsage(sessionState.promptTokenUsage),`,
      `        "${ACP_MODEL_TURN_COUNT_META_KEY}": sessionState.promptModelTurnCount`,
      '      }',
      '    }',
      '  : {}),'
    ].join('\n')
    const mergedMeta = [
      '_meta: {',
      '  ...this.buildQuotaMeta(sessionState),',
      '  ...(sessionState.promptTokenUsageObserved',
      '    ? {',
      `        "${ACP_TURN_TOKEN_USAGE_META_KEY}": this.buildPromptUsage(sessionState.promptTokenUsage),`,
      `        "${ACP_MODEL_TURN_COUNT_META_KEY}": sessionState.promptModelTurnCount,`,
      `        "${ACP_MODEL_CALL_USAGE_META_KEY}": sessionState.promptModelCalls.map((usage) => this.buildPromptUsage(usage))`,
      '      }',
      '    : {})',
      '}'
    ].join('\n')
    const overwritten = patched.replaceAll(
      `${latestUsage} ${mergedMeta}`,
      `${overwrittenUsage} _meta: this.buildQuotaMeta(sessionState)`
    )

    expect(overwritten).not.toBe(patched)
    expect(patchCodexAcpTurnUsageSource(overwritten)).toBe(patched)
  })

  it('repairs an overwritten response when other response sites already match the current patch', () => {
    const patched = patchCodexAcpTurnUsageSource(fixture)
    const latestUsage = [
      'usage: this.buildPromptUsage(',
      '  sessionState.lastTokenUsage',
      '),'
    ].join('\n')
    const overwrittenUsage = [
      latestUsage,
      '...(sessionState.promptTokenUsageObserved',
      '  ? {',
      '      _meta: {',
      `        "${ACP_TURN_TOKEN_USAGE_META_KEY}": this.buildPromptUsage(sessionState.promptTokenUsage),`,
      `        "${ACP_MODEL_TURN_COUNT_META_KEY}": sessionState.promptModelTurnCount`,
      '      }',
      '    }',
      '  : {}),'
    ].join('\n')
    const mixedResponseSites = `${patched}\n${overwrittenUsage}`

    expect(patchCodexAcpTurnUsageSource(mixedResponseSites)).toBe(`${patched}\n${latestUsage}`)
  })

  it('patches Codex ACP 1.6.2 extra terminalFailure usage site', () => {
    const adapter162 = fixture.replace(
      '    cancelledResponse() { return { usage: this.buildPromptUsage(sessionState.lastTokenUsage), _meta: this.buildQuotaMeta(sessionState), }; },',
      [
        '    cancelledResponse() { return { usage: this.buildPromptUsage(sessionState.lastTokenUsage), _meta: this.buildQuotaMeta(sessionState), }; },',
        '    terminalFailureResponse() { return { usage: this.buildPromptUsage(sessionState.lastTokenUsage), _meta: { ...this.buildQuotaMeta(sessionState) } }; },'
      ].join('\n')
    )

    expect(() => patchCodexAcpTurnUsageSource(adapter162)).not.toThrow()
    const patched = patchCodexAcpTurnUsageSource(adapter162)
    expect(
      patched.split('usage: this.buildPromptUsage(\n  sessionState.lastTokenUsage\n),').length - 1
    ).toBe(4)
    expect(patched).toContain('promptTokenUsageObserved')
  })

  it('fails closed when PromptResponse usage sites drift past the known 1.1.4 and 1.6.2 shapes', () => {
    const drifted = `${fixture}\n    extraA() { return { usage: this.buildPromptUsage(sessionState.lastTokenUsage), }; }\n    extraB() { return { usage: this.buildPromptUsage(sessionState.lastTokenUsage), }; }`

    expect(() => patchCodexAcpTurnUsageSource(drifted)).toThrow(
      /turn-usage patch no longer matches/
    )
  })

  it('composes with the context-usage patch without duplicate declarations', () => {
    const contextFixture = fixture.replace(
      '    this.handleTokenUsageUpdated(params);\n    return null;',
      [
        '    this.handleTokenUsageUpdated(params);',
        '    const used = this.sessionState.lastTokenUsage?.totalTokens;',
        '    return used;'
      ].join('\n')
    )
    const composed = patchCodexAcpTurnUsageSource(patchCodexAcpContextUsageSource(contextFixture))

    expect(() => Function(composed)).not.toThrow()
    expect(composed).toContain(
      ': contextTokenUsage.inputTokens + (contextTokenUsage.cachedInputTokens ?? 0);'
    )
  })
})

// Adapter startup already patched by the previous application release.
const PREVIOUS_MODEL_CATALOG_STARTUP_FIXTURE =
  [
    'function startCodexConnection(codexPath, env) {',
    '  const spawnEnv = env ?? process.env;',
    '  const startupConfigString = spawnEnv["CODEX_CONFIG"];',
    '  const startupConfig = startupConfigString ? JSON.parse(startupConfigString) : void 0;',
    '  const modelCatalogPath = typeof startupConfig?.model_catalog_json === "string"',
    '    ? startupConfig.model_catalog_json',
    '    : void 0;',
    '  const appServerArgs = modelCatalogPath',
    '    ? ["app-server", "-c", `model_catalog_json=${JSON.stringify(modelCatalogPath)}`]',
    '    : ["app-server"];',
    '  let codex;',
    '  if (codexPath) {',
    '    codex = process.platform === "win32"',
    '      ? spawn(`"${codexPath}" app-server`, appServerArgs.slice(1), { shell: true, env: spawnEnv })',
    '      : spawn(codexPath, appServerArgs, { env: spawnEnv });',
    '  } else {',
    '    const bundledCodexPath = createRequire(import.meta.url).resolve("@openai/codex/bin/codex.js");',
    '    codex = spawn(process.execPath, [bundledCodexPath, ...appServerArgs], { env: spawnEnv });',
    '  }'
  ].join('\n') + '\n  return codex;\n}'

describe('patchCodexAcpModelCatalogStartupSource', () => {
  it.each(['C:\\Program Files\\Codex\\codex.exe', undefined])(
    'hides the nested Windows app-server console for executable %s',
    (codexPath) => {
      const patched = patchCodexAcpModelCatalogStartupSource(PINNED_MODEL_CATALOG_STARTUP_FIXTURE)
      const spawn = vi.fn<(...args: unknown[]) => { pid: number }>(() => ({ pid: 1 }))
      const start = Function(
        'spawn',
        'process',
        'createRequire',
        'importMetaUrl',
        `${patched.replace('import.meta.url', 'importMetaUrl')}; return startCodexConnection;`
      )(
        spawn,
        { platform: 'win32', execPath: 'node.exe', env: {} },
        () => ({ resolve: () => 'bundled-codex.js' }),
        'file:///adapter.js'
      ) as (path: string | undefined, env: NodeJS.ProcessEnv) => unknown
      const env = { CODEX_CONFIG: JSON.stringify({ model: 'gpt-5.4' }) }
      start(codexPath, env)
      expect(spawn).toHaveBeenCalledOnce()
      expect(spawn.mock.calls[0]).toEqual(
        codexPath
          ? [`"${codexPath}" app-server`, [], { shell: true, env, windowsHide: true }]
          : ['node.exe', ['bundled-codex.js', 'app-server'], { env, windowsHide: true }]
      )
    }
  )

  it('upgrades the installed startup patch and leaves a second check unchanged', async () => {
    const root = await mkdtemp(join(tmpdir(), 'managed-codex-console-'))
    try {
      const adapterPath = join(root, 'index.js')
      await writeFile(
        adapterPath,
        withPinnedSkillMapper('').replace(
          PINNED_MODEL_CATALOG_STARTUP_FIXTURE,
          PREVIOUS_MODEL_CATALOG_STARTUP_FIXTURE
        )
      )
      await ensureManagedCodexContextUsage(adapterPath)
      const upgraded = await readFile(adapterPath, 'utf8')
      const spawn = vi.fn<(...args: unknown[]) => { pid: number }>(() => ({ pid: 1 }))
      const start = Function(
        'spawn',
        'process',
        'createRequire',
        'importMetaUrl',
        `${upgraded.replace('import.meta.url', 'importMetaUrl')}; return startCodexConnection;`
      )(
        spawn,
        { platform: 'win32', execPath: 'node.exe', env: {} },
        () => ({ resolve: () => 'bundled-codex.js' }),
        'file:///adapter.js'
      ) as (path: string | undefined, env: NodeJS.ProcessEnv) => unknown
      const env = { CODEX_CONFIG: JSON.stringify({ model_catalog_json: 'C:\\Data\\catalog.json' }) }
      start('C:\\Program Files\\Codex\\codex.exe', env)
      start(undefined, env)
      expect(spawn.mock.calls.map((call) => call[2])).toEqual([
        { shell: true, env, windowsHide: true },
        { env, windowsHide: true }
      ])
      const catalogArg = `model_catalog_json=${JSON.stringify('C:\\Data\\catalog.json')}`
      expect(spawn.mock.calls[0]?.[1]).toEqual(['-c', catalogArg])
      expect(spawn.mock.calls[1]?.[1]).toEqual(['bundled-codex.js', 'app-server', '-c', catalogArg])
      const before = await stat(adapterPath)
      await ensureManagedCodexContextUsage(adapterPath)
      expect(await readFile(adapterPath, 'utf8')).toBe(upgraded)
      expect((await stat(adapterPath)).mtimeMs).toBe(before.mtimeMs)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('passes a generated model catalog to the native app-server at process startup', () => {
    const patched = patchCodexAcpModelCatalogStartupSource(PINNED_MODEL_CATALOG_STARTUP_FIXTURE)
    const spawn = vi.fn(() => ({ pid: 1 }))
    const startCodexConnection = Function(
      'spawn',
      'process',
      'createRequire',
      'importMetaUrl',
      `${patched.replace('import.meta.url', 'importMetaUrl')}; return startCodexConnection;`
    )(
      spawn,
      { platform: 'darwin', execPath: '/runtime/node', env: {} },
      () => ({ resolve: () => '/runtime/bundled-codex.js' }),
      'file:///runtime/adapter.js'
    ) as (codexPath: string, env: NodeJS.ProcessEnv) => unknown
    const catalogPath = '/data/codex/model-catalog-with spaces.json'

    startCodexConnection('/runtime/codex', {
      CODEX_CONFIG: JSON.stringify({ model_catalog_json: catalogPath, model: 'MiniMax-M3' })
    })

    expect(spawn).toHaveBeenCalledWith(
      '/runtime/codex',
      ['app-server', '-c', `model_catalog_json=${JSON.stringify(catalogPath)}`],
      expect.objectContaining({ env: expect.any(Object) })
    )
    expect(patchCodexAcpModelCatalogStartupSource(patched)).toBe(patched)
  })

  it('keeps the native app-server command unchanged without a generated catalog', () => {
    const patched = patchCodexAcpModelCatalogStartupSource(PINNED_MODEL_CATALOG_STARTUP_FIXTURE)
    const spawn = vi.fn(() => ({ pid: 1 }))
    const startCodexConnection = Function(
      'spawn',
      'process',
      'createRequire',
      'importMetaUrl',
      `${patched.replace('import.meta.url', 'importMetaUrl')}; return startCodexConnection;`
    )(
      spawn,
      { platform: 'darwin', execPath: '/runtime/node', env: {} },
      () => ({ resolve: () => '/runtime/bundled-codex.js' }),
      'file:///runtime/adapter.js'
    ) as (codexPath: string, env: NodeJS.ProcessEnv) => unknown

    startCodexConnection('/runtime/codex', { CODEX_CONFIG: JSON.stringify({ model: 'gpt-5.4' }) })

    expect(spawn).toHaveBeenCalledWith(
      '/runtime/codex',
      ['app-server'],
      expect.objectContaining({ env: expect.any(Object) })
    )
  })

  it('rejects ambiguous original and previously patched startup functions', () => {
    expect(() =>
      patchCodexAcpModelCatalogStartupSource(
        `${PINNED_MODEL_CATALOG_STARTUP_FIXTURE}\n${PREVIOUS_MODEL_CATALOG_STARTUP_FIXTURE}`
      )
    ).toThrow(/model-catalog startup patch no longer matches/)
  })

  it('fails closed when the pinned app-server spawn source drifts', () => {
    const drifted = PINNED_MODEL_CATALOG_STARTUP_FIXTURE.replace(
      'spawn(codexPath, ["app-server"], { env: spawnEnv })',
      'spawn(codexPath, ["app-server", "--stdio"], { env: spawnEnv })'
    )

    expect(() => patchCodexAcpModelCatalogStartupSource(drifted)).toThrow(
      /model-catalog startup patch no longer matches/
    )
  })
})

describe('Codex Reviewer MCP normalization', () => {
  // The config projection from codex-acp 1.6.2; transport conversion is unchanged.
  const fixture = `function createSessionConfig(serversToConfigure) {
    return {
      "mcp_servers": Object.fromEntries(serversToConfigure.map((mcp) => [mcp.name, this.createMcpSeverConfig(mcp.server)]))
    };
  }`

  const normalize = async (source: string): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), 'managed-codex-mcp-config-'))
    try {
      const adapterPath = join(root, 'index.js')
      await writeFile(adapterPath, withPinnedSkillMapper(source))
      await ensureManagedCodexContextUsage(adapterPath)
      return (await readFile(adapterPath, 'utf8')).split('\nfunction buildPromptItems')[0]
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  it('requires only Reviewer MCP and preserves stdio/HTTP transport config', async () => {
    const patched = await normalize(fixture)
    const project = Function(`${patched}; return createSessionConfig;`)() as (
      servers: Array<{ name: string; server: Record<string, unknown> }>
    ) => { mcp_servers: Record<string, Record<string, unknown>> }
    for (const server of [
      { command: 'node', args: ['reviewer.js'], env: { TOKEN: 'test' } },
      { url: 'http://127.0.0.1:1234/mcp', http_headers: { Authorization: 'test' } }
    ]) {
      const result = project.call({ createMcpSeverConfig: (value: unknown) => value }, [
        { name: 'open-science-reviewer', server },
        { name: 'optional-user-server', server }
      ])
      expect(result.mcp_servers['open-science-reviewer']).toEqual({ ...server, required: true })
      expect(result.mcp_servers['optional-user-server']).toEqual(server)
      expect(server).not.toHaveProperty('required')
    }
    expect(await normalize(patched)).toBe(patched)
  })

  it('upgrades an existing managed adapter atomically and leaves the second check unchanged', async () => {
    const root = await mkdtemp(join(tmpdir(), 'managed-codex-reviewer-'))
    try {
      const adapterPath = join(root, 'index.js')
      const previous = withPinnedSkillMapper(fixture)
      await writeFile(adapterPath, previous)
      await ensureManagedCodexContextUsage(adapterPath)
      const upgraded = await readFile(adapterPath, 'utf8')
      expect(upgraded).toContain(await normalize(fixture))
      const before = await stat(adapterPath)
      await ensureManagedCodexContextUsage(adapterPath)
      expect(await readFile(adapterPath, 'utf8')).toBe(upgraded)
      expect((await stat(adapterPath)).mtimeMs).toBe(before.mtimeMs)
      expect(await readdir(root)).toEqual(['index.js'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects drifted, duplicated or mixed config projections', async () => {
    for (const source of [
      fixture.replace('mcp.server)', 'mcp.server, true)'),
      `${fixture}\n${fixture}`,
      `${fixture}\n${await normalize(fixture)}`
    ]) {
      await expect(normalize(source)).rejects.toThrow(
        'Pinned Codex ACP Reviewer MCP patch no longer matches the adapter bundle'
      )
    }
  })
})

describe('patchCodexAcpSkillInputSource', () => {
  it('maps a private ACP descriptor to native Skill input before unchanged text', async () => {
    const root = await mkdtemp(join(tmpdir(), 'managed-codex-skill-input-'))
    const codexHome = join(root, 'codex-home')
    const skillPath = join(codexHome, 'skills', 'mcp-pubmed', 'SKILL.md')
    try {
      await mkdir(dirname(skillPath), { recursive: true })
      await writeFile(skillPath, '# PubMed')
      const source = [
        'function buildPromptItems(prompt) {',
        '  return prompt.map((block) => {',
        '    switch (block.type) {',
        '      case "text":',
        '        return { type: "text", text: block.text, text_elements: [] };',
        '      default:',
        '        return null;',
        '    }',
        '  }).filter((block) => block !== null);',
        '}'
      ].join('\n')

      const patched = patchCodexAcpSkillInputSource(source)
      const buildPromptItems = Function(
        'path4',
        'fs4',
        'process',
        `${patched}; return buildPromptItems;`
      )(await import('node:path'), await import('node:fs'), { env: { CODEX_HOME: codexHome } }) as (
        prompt: unknown[]
      ) => unknown[]

      expect(
        buildPromptItems([
          {
            type: 'text',
            text: 'Search PubMed',
            _meta: {
              'open-science/skill-inputs': [{ name: 'mcp-pubmed', path: skillPath }]
            }
          }
        ])
      ).toEqual([
        { type: 'skill', name: 'mcp-pubmed', path: skillPath },
        { type: 'text', text: 'Search PubMed', text_elements: [] }
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')(
    'ignores a descriptor whose apparent Skill path escapes through a symlink',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'managed-codex-skill-symlink-'))
      const codexHome = join(root, 'codex-home')
      const outsidePath = join(root, 'outside-SKILL.md')
      const skillPath = join(codexHome, 'skills', 'escape', 'SKILL.md')
      try {
        await mkdir(dirname(skillPath), { recursive: true })
        await writeFile(outsidePath, '# Outside')
        await symlink(outsidePath, skillPath)
        const source = [
          'function buildPromptItems(prompt) {',
          '  return prompt.map((block) => {',
          '    switch (block.type) {',
          '      case "text":',
          '        return { type: "text", text: block.text, text_elements: [] };',
          '      default:',
          '        return null;',
          '    }',
          '  }).filter((block) => block !== null);',
          '}'
        ].join('\n')
        const patched = patchCodexAcpSkillInputSource(source)
        const buildPromptItems = Function(
          'path4',
          'fs4',
          'process',
          `${patched}; return buildPromptItems;`
        )(await import('node:path'), await import('node:fs'), {
          env: { CODEX_HOME: codexHome }
        }) as (prompt: unknown[]) => unknown[]

        expect(
          buildPromptItems([
            {
              type: 'text',
              text: 'Keep this text',
              _meta: {
                'open-science/skill-inputs': [{ name: 'escape', path: skillPath }]
              }
            }
          ])
        ).toEqual([{ type: 'text', text: 'Keep this text', text_elements: [] }])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it('ignores invalid and duplicate descriptors while preserving original text', async () => {
    const root = await mkdtemp(join(tmpdir(), 'managed-codex-skill-validation-'))
    const codexHome = join(root, 'codex-home')
    const validPath = join(codexHome, 'skills', 'mcp-pubmed', 'SKILL.md')
    const outsidePath = join(root, 'outside', 'SKILL.md')
    try {
      await mkdir(dirname(validPath), { recursive: true })
      await mkdir(dirname(outsidePath), { recursive: true })
      await writeFile(validPath, '# PubMed')
      await writeFile(outsidePath, '# Outside')
      const source = [
        'function buildPromptItems(prompt) {',
        '  return prompt.map((block) => {',
        '    switch (block.type) {',
        '      case "text":',
        '        return { type: "text", text: block.text, text_elements: [] };',
        '      default:',
        '        return null;',
        '    }',
        '  }).filter((block) => block !== null);',
        '}'
      ].join('\n')
      const patched = patchCodexAcpSkillInputSource(source)
      const buildPromptItems = Function(
        'path4',
        'fs4',
        'process',
        `${patched}; return buildPromptItems;`
      )(await import('node:path'), await import('node:fs'), {
        env: { CODEX_HOME: codexHome }
      }) as (prompt: unknown[]) => unknown[]

      expect(
        buildPromptItems([
          {
            type: 'text',
            text: 'Original text',
            _meta: {
              'open-science/skill-inputs': [
                { name: 'mcp-pubmed', path: validPath },
                { name: 'mcp-pubmed', path: validPath },
                { name: '', path: validPath },
                { name: 'relative', path: 'skills/relative/SKILL.md' },
                { name: 'outside', path: outsidePath },
                { name: 'missing', path: join(codexHome, 'skills', 'missing', 'SKILL.md') }
              ]
            }
          },
          { type: 'text', text: 'No metadata' }
        ])
      ).toEqual([
        { type: 'skill', name: 'mcp-pubmed', path: validPath },
        { type: 'text', text: 'Original text', text_elements: [] },
        { type: 'text', text: 'No metadata', text_elements: [] }
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('fails closed when the pinned buildPromptItems source drifts', () => {
    const drifted = [
      'function buildPromptItems(prompt) {',
      '  return prompt.map((block) => ({ type: "text", text: block.text }));',
      '}'
    ].join('\n')

    expect(() => patchCodexAcpSkillInputSource(drifted)).toThrow(
      /Skill-input patch no longer matches/
    )
  })

  it('fails closed when the pinned prompt mapper is renamed or removed', () => {
    const drifted = [
      'function mapPromptItems(prompt) {',
      '  return prompt.map((block) => ({ type: "text", text: block.text }));',
      '}'
    ].join('\n')

    expect(() => patchCodexAcpSkillInputSource(drifted)).toThrow(
      /Skill-input patch no longer matches/
    )
  })
})

describe('sanitizeManagedCodexDiagnostic', () => {
  it('redacts credential-like values and bounds child output', () => {
    const diagnostic = sanitizeManagedCodexDiagnostic(
      `Authorization: Bearer live-token\napi_key=secret-value\ntoken: another-secret\nsk-1234567890abcdef\n${'x'.repeat(5000)}`
    )

    expect(diagnostic.text).not.toContain('live-token')
    expect(diagnostic.text).not.toContain('secret-value')
    expect(diagnostic.text).not.toContain('another-secret')
    expect(diagnostic.text).not.toContain('sk-1234567890abcdef')
    expect(diagnostic.text).toContain('[redacted]')
    expect(diagnostic.text.length).toBeLessThanOrEqual(4 * 1024)
    expect(diagnostic.truncated).toBe(true)
  })
})

const actualProcessTree = await vi.importActual<typeof import('../process-tree')>('../process-tree')

describe('managed Codex process admission', () => {
  it('releases admission after a real missing executable fails to spawn', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'codex-failed-spawn-'))
    try {
      const child = spawnCodexWithInstallAdmission([managedCodexAdapterEntry(dataRoot)], () =>
        spawn(join(dataRoot, 'missing-executable'), [], { stdio: 'pipe' })
      )
      child.on('error', () => undefined)
      await new Promise<void>((resolve) => child.once('close', () => resolve()))
      expect(child.pid).toBeUndefined()
      await expect(actualProcessTree.terminateProcessTree(child)).resolves.toEqual({ reaped: true })
      expect(
        (
          await installManagedCodex({
            dataRoot,
            installId: 'retry',
            onEvent: vi.fn(),
            registries: []
          })
        ).result.error
      ).toBe('no registries configured')
    } finally {
      await rm(dataRoot, { recursive: true, force: true })
    }
  })

  it('blocks replacement after adapter close until every process tree is reaped', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'codex-admission-'))
    const adapter = managedCodexAdapterEntry(dataRoot)
    const native = managedCodexBinary(dataRoot)
    const first = new EventEmitter() as ChildProcessWithoutNullStreams
    const second = new EventEmitter() as ChildProcessWithoutNullStreams
    const options = { dataRoot, installId: 'update', onEvent: vi.fn(), registries: [] }
    try {
      spawnCodexWithInstallAdmission([adapter, native], () => first)
      spawnCodexWithInstallAdmission([adapter, native], () => second)
      expect((await installManagedCodex(options)).result.error).toContain('Codex is in use')
      first.emit('close', 0)
      expect((await installManagedCodex(options)).result.error).toContain('Codex is in use')
      second.emit('close', 0)
      expect((await installManagedCodex(options)).result.error).toContain('Codex is in use')
      await actualProcessTree.terminateProcessTree(first)
      expect((await installManagedCodex(options)).result.error).toContain('Codex is in use')
      await actualProcessTree.terminateProcessTree(second)
      expect((await installManagedCodex(options)).result.error).toBe('no registries configured')
    } finally {
      first.emit('close', 0)
      second.emit('close', 0)
      await rm(dataRoot, { recursive: true, force: true })
    }
  })

  it('blocks a racing spawn during installation and releases after failure', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'codex-admission-'))
    const adapter = managedCodexAdapterEntry(dataRoot)
    const spawn = vi.fn(() => new EventEmitter() as ChildProcessWithoutNullStreams)
    try {
      const install = installManagedCodex({
        dataRoot,
        installId: 'update',
        onEvent: vi.fn(),
        registries: []
      })
      expect(() => spawnCodexWithInstallAdmission([adapter], spawn)).toThrow('being updated')
      expect(spawn).not.toHaveBeenCalled()
      await install
      await actualProcessTree.terminateProcessTree(spawnCodexWithInstallAdmission([adapter], spawn))
      expect(spawn).toHaveBeenCalledOnce()
      expect(() =>
        spawnCodexWithInstallAdmission([adapter], () => {
          throw new Error('spawn failed')
        })
      ).toThrow('spawn failed')
      expect(
        (
          await installManagedCodex({
            dataRoot,
            installId: 'retry',
            onEvent: vi.fn(),
            registries: []
          })
        ).result.error
      ).toBe('no registries configured')
    } finally {
      await rm(dataRoot, { recursive: true, force: true })
    }
  })
})

describe('Codex native compaction settlement patch', () => {
  const source = `class Client {
  async runCompact(params) {
    const compactionCompleted = this.awaitCompactionCompleted(params.threadId);
    await this.threadCompactStart(params);
    return await compactionCompleted;
  }
}
class Bridge {
  async runCompact(sessionId) {
    await this.codexClient.runCompact({ threadId: sessionId });
  }
}
async function command() {
  switch (name) {
      case "compact": {
        await this.runWithProcessCheck(() => this.codexAcpClient.runCompact(sessionId));
        return { handled: true };
      }
  }
}`
  // The dynamically evaluated class is the pinned adapter code under test.
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  const harness = () => {
    const patched = patchCodexAcpCompactionSource(source)
    expect(patchCodexAcpCompactionSource(patched)).toBe(patched)
    const Client = new Function(
      'RequestError',
      'isCompactionCompletedNotification',
      `${patched}; return Client`
    )(
      {
        internalError: (data: unknown, message: string) =>
          Object.assign(new Error(message), { data })
      },
      (event: { method: string }) => event.method === 'thread/compacted'
    )
    const client = new Client()
    client.codexEventHandlers = []
    const completions = new Map<string, (event: unknown) => void>()
    client.captureTurnCompletions = (
      threadId: string,
      capture: (event: unknown) => void
    ): (() => void) => {
      completions.set(threadId, capture)
      return () => {
        completions.delete(threadId)
      }
    }
    client.threadCompactStart = vi.fn(async () => {})
    const emit = (method: string, params: Record<string, unknown>): void => {
      if (method === 'turn/completed') completions.get(String(params.threadId))?.(params)
      for (const callback of [...client.codexEventHandlers])
        callback({ eventType: 'notification', method, params })
    }
    return { client, emit, completions }
  }

  it.each(['completed', 'interrupted'])(
    'settles a %s turn and releases its listener',
    async (status) => {
      const { client, emit } = harness()
      const started = vi.fn()
      const pending = client.runCompact({ threadId: 'one' }, started)
      emit('turn/started', { threadId: 'one', turn: { id: 'turn' } })
      expect(started).toHaveBeenCalledWith('turn', 'one')
      emit('turn/completed', { threadId: 'other', turn: { id: 'turn', status } })
      expect(client.codexEventHandlers).toHaveLength(1)
      emit('turn/completed', { threadId: 'one', turn: { id: 'turn', status } })
      await expect(pending).resolves.toMatchObject({ turn: { status } })
      expect(client.codexEventHandlers).toHaveLength(0)
    }
  )

  it('settles the native close fence and releases both subscriptions', async () => {
    const { client, emit, completions } = harness()
    const pending = client.runCompact({ threadId: 'one' })
    emit('turn/started', { threadId: 'one', turn: { id: 'turn' } })
    // closeSession calls recordTurnCompleted directly after fencing stale notifications.
    completions.get('one')?.({ threadId: 'one', turn: { id: 'turn', status: 'interrupted' } })
    await expect(pending).resolves.toMatchObject({ turn: { status: 'interrupted' } })
    expect(completions.size).toBe(0)
    expect(client.codexEventHandlers).toHaveLength(0)
  })

  it('ignores retries and rejects only the active turn terminal error', async () => {
    const { client, emit } = harness()
    const pending = client.runCompact({ threadId: 'one' })
    emit('turn/started', { threadId: 'one', turn: { id: 'turn' } })
    emit('error', { threadId: 'one', turnId: 'old', willRetry: false, error: { message: 'stale' } })
    emit('error', { threadId: 'one', turnId: 'turn', willRetry: true, error: { message: 'retry' } })
    expect(client.codexEventHandlers).toHaveLength(1)
    emit('error', {
      threadId: 'one',
      turnId: 'turn',
      willRetry: false,
      error: { message: 'context full' }
    })
    await expect(pending).rejects.toThrow('context full')
    expect(client.codexEventHandlers).toHaveLength(0)
  })

  it('retains native success and cleans up a rejected start', async () => {
    const { client, emit } = harness()
    const pending = client.runCompact({ threadId: 'one' })
    emit('thread/compacted', { threadId: 'one' })
    await expect(pending).resolves.toBeUndefined()
    client.threadCompactStart.mockRejectedValueOnce(new Error('start rejected'))
    await expect(client.runCompact({ threadId: 'one' })).rejects.toThrow('start rejected')
    expect(client.codexEventHandlers).toHaveLength(0)
  })

  it('rejects ambiguous or drifted pinned code', () => {
    expect(() => patchCodexAcpCompactionSource(source + source)).toThrow('no longer matches')
    expect(() =>
      patchCodexAcpCompactionSource(
        source.replace('await this.threadCompactStart(params)', 'await changed(params)')
      )
    ).toThrow('no longer matches')
  })
})

it.each(['pair', 'detection'] as const)(
  'contains real unterminated ACP output without crashing the %s host',
  async (mode) => {
    const fixture = await mkdtemp(join(process.cwd(), 'node_modules/.cache/codex-output-'))
    const adapter = join(fixture, 'adapter.js')
    const pidFile = join(fixture, 'adapter.pid')
    try {
      await writeFile(join(fixture, 'package.json'), '{"type":"commonjs"}')
      await writeFile(
        adapter,
        `
        require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        setTimeout(() => process.exit(0), 6000).unref();
        if (process.argv.includes('--valid')) process.stdout.write(JSON.stringify({ id: 1, result: { protocolVersion: 1 } }) + '\\n');
        else {
          const chunk = 'x'.repeat(256 * 1024);
          let remaining = 512;
          const write = () => { while (remaining-- > 0) if (!process.stdout.write(chunk)) { process.stdout.once('drain', write); return; } };
          write();
        }
        setInterval(() => {}, 1000);
      `
      )
      const runner = join(fixture, 'runner.cjs')
      buildSync({
        stdin: {
          contents: `
        import { verifyManagedCodexPair } from './src/main/settings/managed-codex';
        import { runAcpInitializeSmoke } from './src/main/settings/codex-detect';
        const hold = setInterval(() => {}, 1000);
        (async () => {
          let ok = false;
          try {
            if (${JSON.stringify(mode)} === 'pair') { await verifyManagedCodexPair(process.argv[2], process.argv[2], process.argv[3], AbortSignal.timeout(3000)); ok = true; }
            else ok = await runAcpInitializeSmoke(process.platform)(process.argv[2], {}, AbortSignal.timeout(3000));
          } catch {}
          console.log('OUTPUT_RESULT', JSON.stringify({ ok }));
        })().catch(() => { process.exitCode = 2 }).finally(() => clearInterval(hold));
      `,
          resolveDir: resolve('.')
        },
        outfile: runner,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        packages: 'external'
      })
      const validAdapter = join(fixture, 'valid.js')
      await writeFile(
        validAdapter,
        (await readFile(adapter, 'utf8')).replace("process.argv.includes('--valid')", 'true')
      )
      // A small host heap contains the real OOM inside a disposable process, not the test runner.
      for (const [path, ok] of [
        [validAdapter, true],
        [adapter, false]
      ] as const) {
        const result = spawnSync(
          process.execPath,
          ['--max-old-space-size=32', runner, path, join(fixture, 'home')],
          { encoding: 'utf8', timeout: 5000 }
        )
        expect(result.error).toBeUndefined()
        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout).toContain('OUTPUT_RESULT ' + JSON.stringify({ ok }))
        const pid = Number(await readFile(pidFile, 'utf8'))
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
      }
    } finally {
      const pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'))
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          /* Already reaped. */
        }
      }
      await rm(fixture, { recursive: true, force: true })
    }
  }
)

describe('sweepAbandonedManagedCodexInstalls', () => {
  it('reaps install scratch of exited hosts and never touches backups or live scratch', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'codex-install-sweep-'))
    try {
      const exited = spawnSync(process.execPath, ['-e', ''])
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
      const names = {
        dead: `.codex-install-${exited.pid}-abc123`,
        own: `.codex-install-${process.pid}-abc123`,
        legacyOld: '.codex-install-Old001',
        legacyFresh: '.codex-install-New001',
        backup: 'codex-managed.backup-0b0e6a2c-1d1e-4f5a-9b8c-7d6e5f4a3b2c',
        managed: 'codex-managed'
      }
      for (const name of Object.values(names)) {
        await mkdir(join(dataRoot, name, 'runtime'), { recursive: true })
        await utimes(join(dataRoot, name), old, old)
      }
      await utimes(join(dataRoot, names.legacyFresh), new Date(), new Date())
      await sweepAbandonedManagedCodexInstalls(dataRoot)
      expect((await readdir(dataRoot)).sort()).toEqual(
        [names.own, names.legacyFresh, names.backup, names.managed].sort()
      )
    } finally {
      await rm(dataRoot, { recursive: true, force: true })
    }
  })
})
