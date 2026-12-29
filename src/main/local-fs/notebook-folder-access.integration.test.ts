import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import { AcpPermissionBroker } from '../acp/permission-broker'
import { bindNotebookFolderApprovals } from '../composition/notebook-approvals'
import { NotebookRuntimeService } from '../notebook/runtime-service'
import { NotebookRunRepository } from '../notebook/repository'
import { healthyNotebookMemoryPolicy } from '../notebook/memory-policy.test-support'
import type { AcpPermissionRequest } from '../../shared/acp'
import { NotebookNetworkSandboxOwner } from '../notebook/network-sandbox-owner'
import { DEFAULT_NOTEBOOK_NETWORK_SETTINGS } from '../../shared/notebook-network'
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { GrantedLocalRoot } from '../../shared/local-fs'
import { windowsLaunch } from '../../../packages/notebook-network-sandbox/runtime/src/platform/windows-appcontainer'
import { ViolationLog } from '../../../packages/notebook-network-sandbox/runtime/src/gateway/violation-log'
import { createRuntimeConfig } from '../../../packages/notebook-network-sandbox/src/config'
import { LocalFsService, type GrantedLocalRootsStore } from './service'

vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn() }
}))

configureTestRuntimeMetadata()

// Uses existing protection; grants only disposable fixture directories. No setup or UAC.
it.skipIf(process.platform !== 'win32' || process.env.OPEN_SCIENCE_TEST_PATH_ACL !== '1')(
  'recovers real AppContainer file denial with explicit grants shared across sessions and revocation',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'notebook-folder-grant-')))
    const folder = join(root, 'config')
    const file = join(folder, 'settings.json')
    const sessionA = join(root, 'session-a')
    const sessionB = join(root, 'session-b')
    const config = createRuntimeConfig({
      resources: {
        root: resolve(
          process.env.OPEN_SCIENCE_TEST_SANDBOX_RESOURCE_ROOT ??
            'packages/notebook-network-sandbox/vendor'
        )
      },
      policy: { allowedDomains: [], deniedDomains: [] }
    })
    let roots: GrantedLocalRoot[] = []
    const store: GrantedLocalRootsStore = {
      list: async () => roots,
      upsertByPath: async (entry) => {
        roots = [entry]
        return entry
      },
      setAccess: async (id, access) => {
        roots = roots.map((entry) => (entry.id === id ? { ...entry, access } : entry))
      },
      remove: async (id) => {
        roots = roots.filter((entry) => entry.id !== id)
      }
    }
    const policyChange = vi.fn(async () => undefined)
    const service = new LocalFsService(store, policyChange)
    const executable = resolve(
      process.env.OPEN_SCIENCE_TEST_WINDOWS_NODE ??
        'packages/notebook-network-sandbox/vendor/windows-runtime/x64/node/node.exe'
    )
    const execute = async (
      cwd: string,
      mode: 'read' | 'write' = 'read',
      output = 'stderr'
    ): Promise<SpawnSyncReturns<string>> => {
      const grants = await service.listGrantedRoots()
      const script = `
        const fs = require('node:fs');
        try {
          ${mode === 'read' ? `process.stdout.write(fs.readFileSync(${JSON.stringify(file)}, 'utf8'));` : `fs.writeFileSync(${JSON.stringify(file)}, 'changed');`}
        } catch (error) {
          const message = ${output === 'json' ? 'JSON.stringify({ error: error.message })' : 'error.message'};
          process.${output === 'stderr' ? 'stderr' : 'stdout'}.write(message);
          process.exitCode = 1;
        }
      `
      const wrapped = windowsLaunch({
        command: '',
        executable,
        args: ['-e', script],
        cwd,
        env: { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd },
        hostPath: config.windowsHostPath,
        installationId: config.installationId,
        ownershipRoot: config.windowsOwnershipRoot,
        gatewayPort: 61200,
        gatewayCredentials: { username: 'unused-fixture', password: 'unused-fixture' },
        filesystem: {
          readOnlyRoots: [dirname(executable), ...grants.map((entry) => entry.path)],
          readWriteRoots: [
            cwd,
            ...grants.filter((entry) => entry.access === 'rw').map((entry) => entry.path)
          ],
          deniedReadRoots: [],
          deniedWriteRoots: []
        }
      })
      try {
        const result = spawnSync(wrapped.argv[0], wrapped.argv.slice(1), {
          cwd,
          env: wrapped.env,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 30_000
        })
        expect(result.error, result.stderr).toBeUndefined()
        return result
      } finally {
        expect(await wrapped.confirmProcessTreeTermination()).toBe(true)
      }
    }
    try {
      await Promise.all([folder, sessionA, sessionB].map((path) => mkdir(path)))
      await writeFile(file, '{"fixture":true}')
      for (const output of ['stderr', 'stdout', 'json'] as const) {
        // The fixture formats an actual failed read, including JSON-escaped Windows paths.
        const denied = await execute(sessionA, 'read', output)
        expect(denied.status).toBe(1)
        expect(denied.stdout + denied.stderr).toMatch(/EPERM|EACCES/)
        const stdout = denied.stdout
        const diagnostic = new ViolationLog().attach(output, denied.stderr, undefined, stdout)
        expect(diagnostic, JSON.stringify({ output, stdout, stderr: denied.stderr })).toContain(
          `OPEN_SCIENCE_FILESYSTEM_ACCESS_BLOCKED: ${file}`
        )
        expect(denied.stdout).toBe(stdout)
        expect(await service.listGrantedRoots()).toEqual([])
        expect(policyChange).not.toHaveBeenCalled()
      }
      const [grant] = await service.grantRoot({ path: folder, access: 'ro' })
      expect(policyChange).toHaveBeenCalledExactlyOnceWith(folder)
      for (const session of [sessionA, sessionB]) {
        const retried = await execute(session)
        expect(retried.status, retried.stderr).toBe(0)
        expect(retried.stdout).toBe('{"fixture":true}')
      }
      expect((await execute(sessionB, 'write')).status).not.toBe(0)
      expect(await readFile(file, 'utf8')).toBe('{"fixture":true}')
      await service.setGrantedRootAccess({ id: grant.id, access: 'rw' })
      const written = await execute(sessionB, 'write')
      expect(written.status, written.stderr).toBe(0)
      expect(await readFile(file, 'utf8')).toContain('changed')
      await service.removeGrantedRoot({ id: grant.id })
      for (const session of [sessionA, sessionB]) {
        expect((await execute(session)).status).not.toBe(0)
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  },
  120_000
)

// A login-shaped command must write the real host file, rather than a sandbox-only copy.
it.skipIf(
  (process.platform !== 'darwin' && process.platform !== 'linux') ||
    (process.platform === 'linux' && process.env.VITEST_PORTABLE_CI === '1')
)(
  'persists login credentials on the host after a writable grant and denies writes after revocation',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'notebook-login-grant-')))
    const workspace = join(root, 'workspace')
    const folder = join(root, 'external', '.config', 'fixture-cli')
    const token = join(folder, 'user-access-token.txt')
    await mkdir(workspace)
    let roots: GrantedLocalRoot[] = []
    const service = new LocalFsService({
      list: async () => roots,
      upsertByPath: async (entry) => {
        roots = [entry]
        return entry
      },
      setAccess: async (id, access) => {
        roots = roots.map((entry) => (entry.id === id ? { ...entry, access } : entry))
      },
      remove: async (id) => {
        roots = roots.filter((entry) => entry.id !== id)
      }
    })
    vi.spyOn(service, 'getRoots').mockReturnValue({ home: root, machineName: 'Fixture' })
    const owner = new NotebookNetworkSandboxOwner({
      configRoot: join(root, 'app'),
      resourceRoot: resolve('packages/notebook-network-sandbox/vendor'),
      temporaryRoot: join(root, 'commands'),
      getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      getFolderRestrictionEnabled: async () => true,
      getGrantedLocalRoots: () => service.listGrantedRoots(),
      persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      requestDecision: async () => 'deny'
    })
    const login = async (): Promise<{ code: number | null; stderr: string }> => {
      const wrapped = await owner.wrap({
        executable: process.execPath,
        args: [
          '-e',
          `const fs = require('node:fs'); fs.mkdirSync(${JSON.stringify(folder)}, {recursive:true}); fs.writeFileSync(${JSON.stringify(token)}, 'fixture-access-token');`
        ],
        env: { PATH: process.env.PATH },
        cwd: workspace,
        commandText: 'fixture-cli login',
        sessionId: 'login-session',
        projectId: 'login-project',
        runtime: 'repl',
        filesystem: {
          readOnlyRoots: [dirname(await realpath(process.execPath))],
          readWriteRoots: [workspace],
          deniedReadRoots: [],
          deniedWriteRoots: []
        }
      })
      let started = false
      try {
        return await new Promise((resolve, reject) => {
          const child = spawn(wrapped.executable, [...wrapped.args], {
            cwd: workspace,
            env: wrapped.env
          })
          let stderr = ''
          child.once('spawn', () => {
            started = true
          })
          child.once('error', reject)
          child.stdout.resume()
          child.stderr.on('data', (chunk) => {
            stderr += chunk
          })
          child.once('close', (code) => resolve({ code, stderr }))
        })
      } finally {
        await wrapped.cleanup(started ? 'exit' : 'spawn-failed', { processesTerminated: true })
      }
    }
    try {
      expect((await login()).code).not.toBe(0)
      await expect(readFile(token)).rejects.toThrow()
      const [grant] = await service.grantRoot({ path: folder, access: 'rw', createDirectory: true })
      const result = await login()
      expect(result.code, result.stderr).toBe(0)
      expect(await readFile(token, 'utf8')).toBe('fixture-access-token')
      await service.removeGrantedRoot({ id: grant.id })
      expect((await login()).code).not.toBe(0)
      expect(await readFile(token, 'utf8')).toBe('fixture-access-token')
    } finally {
      await owner.dispose()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000
)

it
  .skipIf(process.platform !== 'darwin')
  .each(['missing', 'readonly', 'pipeline', 'redirect'] as const)(
  'waits for permission and retries login through the real shell sandbox (%s)',
  async (scenario) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'shell-login-approval-')))
    const folder = join(root, '.config', 'fixture-cli')
    const token = join(folder, 'user-access-token.txt')
    await mkdir(dirname(folder), { recursive: true })
    let roots: GrantedLocalRoot[] = []
    const service = new LocalFsService({
      list: async () => roots,
      upsertByPath: async (entry) => {
        roots = [entry]
        return entry
      },
      setAccess: async (id, access) => {
        roots = roots.map((entry) => (entry.id === id ? { ...entry, access } : entry))
      },
      remove: async (id) => {
        roots = roots.filter((entry) => entry.id !== id)
      }
    })
    vi.spyOn(service, 'getRoots').mockReturnValue({ home: root, machineName: 'Fixture' })
    if (scenario !== 'missing') await mkdir(folder, { recursive: true })
    if (scenario === 'readonly') {
      await service.grantRoot({ path: folder, access: 'ro' })
    }
    const owner = new NotebookNetworkSandboxOwner({
      configRoot: join(root, 'app'),
      resourceRoot: resolve('packages/notebook-network-sandbox/vendor'),
      temporaryRoot: join(root, 'commands'),
      getSettings: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      getFolderRestrictionEnabled: async () => true,
      getGrantedLocalRoots: () => service.listGrantedRoots(),
      persistAlwaysAllow: async () => DEFAULT_NOTEBOOK_NETWORK_SETTINGS,
      requestDecision: async () => 'deny'
    })
    const runtime = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: join(root, 'app'),
      dataRoot: join(root, 'data'),
      projectId: 'login-project',
      repository: new NotebookRunRepository(join(root, 'data')),
      processSandbox: owner,
      getGrantedLocalRoots: () => service.listGrantedRoots()
    })
    const emitted = Promise.withResolvers<AcpPermissionRequest>()
    const broker = new AcpPermissionBroker((request) => emitted.resolve(request))
    bindNotebookFolderApprovals(
      runtime,
      () => ({ requestAppPermission: (request) => broker.requestAppPermission(request) }),
      service,
      () => true
    )
    const quote = (value: string): string => "'" + value.replaceAll("'", "'\"'\"'") + "'"
    const script = `const fs = require('node:fs'); const dir = require('node:os').homedir() + '/.config/fixture-cli'; console.log('login attempt'); fs.mkdirSync(dir, {recursive:true}); fs.writeFileSync(dir + '/user-access-token.txt', 'fixture-token'); console.log('login saved');`
    const login = `HOME=${quote(root)} ${quote(process.execPath)} -e ${quote(script)}`
    const log = join(folder, 'cli-login.log')
    const request = {
      sessionId: 'login-session',
      workspaceCwd: root,
      command:
        scenario === 'redirect'
          ? `${login} > ${quote(log)} 2>&1; echo "exit=$?"`
          : scenario === 'pipeline'
            ? `ls -la ${quote(folder)} 2>&1 | head; true`
            : login,
      executionInvocationId: 'login-once'
    }
    const abort = new AbortController()
    try {
      let settled = false
      const completion = runtime.executeShell(request, abort.signal).then((value) => {
        settled = true
        return value
      })
      // Include completion in the race so a missing prompt fails immediately rather than hanging.
      const pending = await Promise.race([
        emitted.promise,
        completion.then(() => {
          throw new Error('Command finished without waiting for folder approval')
        })
      ])
      expect(settled).toBe(false)
      expect(pending.rawInput).toMatchObject({
        notebookFolderApproval: { path: folder, access: 'rw' }
      })
      await expect(readFile(token)).rejects.toThrow()
      await broker.respond({ requestId: pending.requestId, optionId: 'grant-and-retry' })
      const result = await completion
      expect(result.exitCode, result.stderr).toBe(0)
      if (scenario === 'redirect') {
        expect(result.stdout.trim()).toBe('exit=0')
        expect(await readFile(log, 'utf8')).toBe('login attempt\nlogin saved\n')
      } else if (scenario === 'pipeline') {
        expect(result.stdout).not.toMatch(/operation not permitted/i)
        const saved = await runtime.executeShell({
          ...request,
          command: login,
          executionInvocationId: 'login-after-probe'
        })
        expect(saved.exitCode, saved.stderr).toBe(0)
        expect(saved.stdout).toContain('login saved')
      } else {
        expect(result.stderr).toContain('login attempt')
        expect(result.stdout).toBe('login attempt\nlogin saved\n')
      }
      expect(result.stderr).toContain('FOLDER_ACCESS_APPROVED')
      expect(result.stderr).toMatch(/permission|permitted/i)
      expect(await readFile(token, 'utf8')).toBe('fixture-token')
      expect(
        await broker.respond({ requestId: pending.requestId, optionId: 'grant-and-retry' })
      ).toBe(false)
      expect((await runtime.executeShell(request)).runId).toBe(result.runId)
    } finally {
      abort.abort()
      await runtime.shutdownAll()
      await owner.dispose()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000
)
