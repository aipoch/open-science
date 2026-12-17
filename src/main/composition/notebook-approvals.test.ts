import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalFsService } from '../local-fs/service'
import type {
  NotebookFolderAccessDecision,
  NotebookFolderAccessRequest
} from '../notebook/process-sandbox'
import type { GrantedLocalRoot } from '../../shared/local-fs'
import type { AcpPermissionRequest } from '../../shared/acp'
import { expect, it, vi } from 'vitest'
import { bindNotebookApprovals, bindNotebookFolderApprovals } from './notebook-approvals'
import type {
  NotebookExecutionApproval,
  NotebookRuntimeBindingApproval
} from '../notebook/runtime-service'
import { AcpPermissionBroker } from '../acp/permission-broker'
import type {
  PermissionProfileId,
  SessionPermissionProfileState
} from '../../shared/permission-profiles'

function profile(selectedProfile: PermissionProfileId): SessionPermissionProfileState {
  return {
    selectedProfile,
    effectiveProfile: selectedProfile,
    availableModeIds: [],
    fullAccessAvailable: true
  }
}

function harness(saved: () => Promise<PermissionProfileId | undefined>): {
  execute: NotebookExecutionApproval
  bind: NotebookRuntimeBindingApproval
  broker: AcpPermissionBroker
  read: ReturnType<typeof vi.fn<typeof saved>>
  requestAppApproval: ReturnType<typeof vi.fn<() => Promise<boolean>>>
} {
  let execute!: NotebookExecutionApproval
  let bind!: NotebookRuntimeBindingApproval
  const broker = new AcpPermissionBroker(vi.fn())
  const requestAppApproval = vi.fn(async () => true)
  const read = vi.fn(saved)
  bindNotebookApprovals(
    {
      setExecutionApproval: (handler) => {
        execute = handler
      },
      setRuntimeBindingApproval: (handler) => {
        bind = handler
      }
    },
    () => ({
      permissionProfileForApproval: (sessionId) => broker.permissionProfileForApproval(sessionId),
      requestAppApproval,
      pendingNotebookReviews: () => []
    }),
    read
  )
  return {
    execute: (request: Parameters<NotebookExecutionApproval>[0]) => execute(request),
    bind: (request: Parameters<NotebookRuntimeBindingApproval>[0]) => bind(request),
    broker,
    read,
    requestAppApproval
  }
}
const request = {
  projectId: 'project',
  sessionId: 'session',
  title: 'Run',
  rawInput: {},
  permissionPrompts: 'none' as const
}

it.each(['ask', 'auto', 'full', undefined] as const)(
  'uses the saved %s profile before runtime attachment without opening approval UI',
  async (profile) => {
    const h = harness(async () => profile)
    expect(await h.execute(request)).toBe(profile === 'full')
    expect(await h.bind({ ...request, defaultManagedFirstBinding: true })).toBe(
      profile === 'full' || profile === 'auto'
    )
    expect(await h.bind({ ...request, defaultManagedFirstBinding: false })).toBe(profile === 'full')
    expect(h.read).toHaveBeenCalledWith('project', 'session')
    expect(h.requestAppApproval).not.toHaveBeenCalled()
  }
)

it('rejects already-granted rw roots and protected app roots as ineligible without prompting', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'notebook-folder-ineligible-')))
  const external = join(home, 'external')
  const configRoot = join(home, 'config-root')
  const dataRoot = join(home, 'data-root')
  await Promise.all([external, configRoot, dataRoot].map((dir) => mkdir(dir, { recursive: true })))
  let roots: GrantedLocalRoot[] = []
  const service = new LocalFsService({
    list: async () => roots,
    upsertByPath: async (entry) => {
      roots = [entry]
      return entry
    },
    setAccess: async () => undefined,
    remove: async () => undefined
  })
  vi.spyOn(service, 'getRoots').mockReturnValue({ home, machineName: 'Fixture' })
  const requestAppPermission = vi.fn(async () => 'grant-and-retry')
  let approval!: (request: NotebookFolderAccessRequest) => Promise<NotebookFolderAccessDecision>
  bindNotebookFolderApprovals(
    {
      setFolderAccessApproval: (handler) => {
        approval = handler
      }
    },
    () => ({ requestAppPermission }),
    service,
    () => true,
    () => ({ configRoot, dataRoot })
  )
  try {
    await expect(
      approval({
        projectId: 'project',
        sessionId: 'session',
        runId: 'run',
        command: 'fixture-cli',
        path: join(configRoot, 'secrets'),
        diagnostics: `EPERM: operation not permitted, mkdir '${join(configRoot, 'secrets')}'`,
        signal: new AbortController().signal
      })
    ).resolves.toBe('ineligible')
    await service.grantRoot({ path: external, access: 'rw' })
    await expect(
      approval({
        projectId: 'project',
        sessionId: 'session',
        runId: 'run',
        command: 'fixture-cli',
        path: external,
        diagnostics: `EPERM: operation not permitted, mkdir '${external}'`,
        signal: new AbortController().signal
      })
    ).resolves.toBe('ineligible')
    expect(requestAppPermission).not.toHaveBeenCalled()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('re-arms on non-abort grant failure and forwards powershell language metadata', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'notebook-folder-rearm-')))
  const folder = join(home, 'external')
  await mkdir(folder, { recursive: true })
  let roots: GrantedLocalRoot[] = []
  const service = new LocalFsService({
    list: async () => roots,
    upsertByPath: async (entry) => {
      roots = [entry]
      return entry
    },
    setAccess: async () => undefined,
    remove: async () => undefined
  })
  vi.spyOn(service, 'getRoots').mockReturnValue({ home, machineName: 'Fixture' })
  const emitted = Promise.withResolvers<AcpPermissionRequest>()
  const broker = new AcpPermissionBroker((request) => emitted.resolve(request))
  let approval!: (request: NotebookFolderAccessRequest) => Promise<NotebookFolderAccessDecision>
  bindNotebookFolderApprovals(
    {
      setFolderAccessApproval: (handler) => {
        approval = handler
      }
    },
    () => ({ requestAppPermission: (request) => broker.requestAppPermission(request) }),
    service,
    () => true
  )
  try {
    vi.spyOn(service, 'grantRoot')
      .mockRejectedValueOnce(new Error('transient preflight failure'))
      .mockResolvedValueOnce([{ id: 'grant-1', name: 'external', path: folder, access: 'rw' }])
    const pendingDecision = approval({
      projectId: 'project-pwsh',
      sessionId: 'session',
      runId: 'run',
      command: 'Get-Content ./token.txt',
      path: folder,
      diagnostics: `EPERM: operation not permitted, mkdir '${folder}'`,
      language: 'powershell',
      signal: new AbortController().signal
    })
    const pending = await emitted.promise
    expect(pending.rawInput).toMatchObject({
      notebookFolderApproval: {
        projectId: 'project-pwsh',
        language: 'powershell'
      }
    })
    await expect(
      broker.respond({ requestId: pending.requestId, optionId: 'grant-and-retry' })
    ).rejects.toThrow('transient preflight failure')
    await expect(
      broker.respond({ requestId: pending.requestId, optionId: 'grant-and-retry' })
    ).resolves.toBe(true)
    await expect(pendingDecision).resolves.toBe('approved')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('honors a live permission change and cancellation while loading saved permissions', async () => {
  const pending = Promise.withResolvers<PermissionProfileId>()
  const h = harness(() => pending.promise)
  const decision = h.execute(request)
  h.broker.setLivePermissionProfile('session', profile('ask'))
  pending.resolve('full')
  expect(await decision).toBe(false)
  h.broker.clearLivePermissionProfile('session')
  const controller = new AbortController()
  const cancelled = h.execute({ ...request, signal: controller.signal })
  controller.abort()
  await expect(cancelled).rejects.toThrow()
  expect(h.requestAppApproval).not.toHaveBeenCalled()
})

it.each([
  ['full', 'ask', false],
  ['full', 'auto', true],
  ['auto', 'ask', false],
  ['auto', 'full', true],
  ['ask', 'full', false],
  ['ask', 'auto', false]
] as const)(
  'uses live authority for code and runtime binding during %s → %s',
  async (from, to, allowDefault) => {
    const h = harness(async () => 'full')
    h.broker.setLivePermissionProfile('other', profile('full'))
    h.broker.setLivePermissionProfile('session', profile(from))
    h.broker.invalidatePermissionProfile('session')
    expect(await h.execute(request)).toBe(false)
    h.broker.beginPermissionProfileTransition('session', profile(to), () => true)
    expect(await h.execute(request)).toBe(false)
    expect(await h.bind({ ...request, defaultManagedFirstBinding: true })).toBe(allowDefault)
    expect(await h.bind({ ...request, defaultManagedFirstBinding: false })).toBe(false)
    expect(await h.execute({ ...request, sessionId: 'other' })).toBe(true)
    h.broker.setLivePermissionProfile('session', profile(from))
    expect(await h.execute(request)).toBe(from === 'full')
    expect(await h.bind({ ...request, defaultManagedFirstBinding: true })).toBe(from !== 'ask')
    expect(h.read).not.toHaveBeenCalled()
    expect(h.requestAppApproval).not.toHaveBeenCalled()
  }
)

it('rejects already-granted rw roots and protected app roots as ineligible without prompting', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'notebook-folder-ineligible-')))
  const external = join(home, 'external')
  const configRoot = join(home, 'config-root')
  const dataRoot = join(home, 'data-root')
  await Promise.all([external, configRoot, dataRoot].map((dir) => mkdir(dir, { recursive: true })))
  let roots: GrantedLocalRoot[] = []
  const service = new LocalFsService({
    list: async () => roots,
    upsertByPath: async (entry) => {
      roots = [entry]
      return entry
    },
    setAccess: async () => undefined,
    remove: async () => undefined
  })
  vi.spyOn(service, 'getRoots').mockReturnValue({ home, machineName: 'Fixture' })
  const requestAppPermission = vi.fn(async () => 'grant-and-retry')
  let approval!: (request: NotebookFolderAccessRequest) => Promise<NotebookFolderAccessDecision>
  bindNotebookFolderApprovals(
    {
      setFolderAccessApproval: (handler) => {
        approval = handler
      }
    },
    () => ({ requestAppPermission }),
    service,
    () => true,
    () => ({ configRoot, dataRoot })
  )
  try {
    await expect(
      approval({
        projectId: 'project',
        sessionId: 'session',
        runId: 'run',
        command: 'fixture-cli',
        path: join(configRoot, 'secrets'),
        diagnostics: `EPERM: operation not permitted, mkdir '${join(configRoot, 'secrets')}'`,
        signal: new AbortController().signal
      })
    ).resolves.toBe('ineligible')
    await service.grantRoot({ path: external, access: 'rw' })
    await expect(
      approval({
        projectId: 'project',
        sessionId: 'session',
        runId: 'run',
        command: 'fixture-cli',
        path: external,
        diagnostics: `EPERM: operation not permitted, mkdir '${external}'`,
        signal: new AbortController().signal
      })
    ).resolves.toBe('ineligible')
    expect(requestAppPermission).not.toHaveBeenCalled()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('re-arms on non-abort grant failure and forwards powershell language metadata', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'notebook-folder-rearm-')))
  const folder = join(home, 'external')
  await mkdir(folder, { recursive: true })
  let roots: GrantedLocalRoot[] = []
  const service = new LocalFsService({
    list: async () => roots,
    upsertByPath: async (entry) => {
      roots = [entry]
      return entry
    },
    setAccess: async () => undefined,
    remove: async () => undefined
  })
  vi.spyOn(service, 'getRoots').mockReturnValue({ home, machineName: 'Fixture' })
  const emitted = Promise.withResolvers<AcpPermissionRequest>()
  const broker = new AcpPermissionBroker((request) => emitted.resolve(request))
  let approval!: (request: NotebookFolderAccessRequest) => Promise<NotebookFolderAccessDecision>
  bindNotebookFolderApprovals(
    {
      setFolderAccessApproval: (handler) => {
        approval = handler
      }
    },
    () => ({ requestAppPermission: (request) => broker.requestAppPermission(request) }),
    service,
    () => true
  )
  try {
    vi.spyOn(service, 'grantRoot')
      .mockRejectedValueOnce(new Error('transient preflight failure'))
      .mockResolvedValueOnce([{ id: 'grant-1', name: 'external', path: folder, access: 'rw' }])
    const pendingDecision = approval({
      projectId: 'project-pwsh',
      sessionId: 'session',
      runId: 'run',
      command: 'Get-Content ./token.txt',
      path: folder,
      diagnostics: `EPERM: operation not permitted, mkdir '${folder}'`,
      language: 'powershell',
      signal: new AbortController().signal
    })
    const pending = await emitted.promise
    expect(pending.rawInput).toMatchObject({
      notebookFolderApproval: {
        projectId: 'project-pwsh',
        language: 'powershell'
      }
    })
    await expect(
      broker.respond({ requestId: pending.requestId, optionId: 'grant-and-retry' })
    ).rejects.toThrow('transient preflight failure')
    await expect(
      broker.respond({ requestId: pending.requestId, optionId: 'grant-and-retry' })
    ).resolves.toBe(true)
    await expect(pendingDecision).resolves.toBe('approved')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it.each([
  'create',
  'upgrade',
  'deny',
  'cancel',
  'unavailable',
  'redirect',
  'cancel-during-grant'
] as const)(
  'folder approval uses the broker and commits only explicit authority (%s)',
  async (mode) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'folder-approval-')))
    const folder = join(home, '.config', 'fixture-cli')
    let roots: GrantedLocalRoot[] = []
    const restrictWrites = vi.fn(async () => undefined)
    const service = new LocalFsService(
      {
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
      },
      restrictWrites
    )
    vi.spyOn(service, 'getRoots').mockReturnValue({ home, machineName: 'Fixture' })
    let approval!: (request: NotebookFolderAccessRequest) => Promise<NotebookFolderAccessDecision>
    const emitted = Promise.withResolvers<AcpPermissionRequest>()
    const broker = new AcpPermissionBroker((request) => emitted.resolve(request))
    bindNotebookFolderApprovals(
      {
        setFolderAccessApproval: (handler) => {
          approval = handler
        }
      },
      () => ({ requestAppPermission: (request) => broker.requestAppPermission(request) }),
      service,
      () => mode !== 'unavailable'
    )
    const controller = new AbortController()
    try {
      if (mode === 'upgrade') {
        await mkdir(folder, { recursive: true })
        await service.grantRoot({ path: folder, access: 'ro' })
        restrictWrites.mockClear()
      }
      const redirect = mode === 'redirect'
      const log = join(folder, 'cli-login.log')
      if (redirect) await mkdir(folder, { recursive: true })
      const command = redirect
        ? `fixture-cli login --json > ${log} 2>&1; echo "exit=$?"`
        : 'fixture-cli login'
      if (mode === 'cancel-during-grant') {
        vi.spyOn(service, 'grantRoot').mockImplementationOnce(async () => {
          controller.abort()
          throw controller.signal.reason
        })
      }
      const onPrompted = vi.fn()
      const result = approval({
        projectId: 'project',
        sessionId: 'session',
        runId: 'run',
        command,
        path: redirect ? log : folder,
        diagnostics: redirect
          ? `/bin/sh: line 3: ${log}: Operation not permitted`
          : `EPERM: operation not permitted, mkdir '${folder}'`,
        signal: controller.signal,
        onPrompted
      })
      if (mode === 'unavailable') {
        expect(await result).toBe('ineligible')
        return
      }
      const pending = await emitted.promise
      expect(onPrompted).toHaveBeenCalledOnce()
      expect(pending.rawInput).toMatchObject({
        notebookFolderApproval: {
          path: folder,
          createDirectory: mode !== 'upgrade' && !redirect,
          access: 'rw',
          command
        }
      })
      if (mode !== 'upgrade' && !redirect) await expect(realpath(folder)).rejects.toThrow()
      if (mode === 'cancel') controller.abort()
      else
        await broker.respond({
          requestId: pending.requestId,
          optionId: mode === 'deny' || redirect ? 'deny' : 'grant-and-retry'
        })
      expect(await result).toBe(mode === 'create' || mode === 'upgrade' ? 'approved' : 'denied')
      expect(restrictWrites).not.toHaveBeenCalled()
      if (mode === 'create' || mode === 'upgrade') {
        expect(roots).toMatchObject([{ path: folder, access: 'rw' }])
        await writeFile(join(folder, 'user-access-token.txt'), 'fixture-token')
        expect(await readFile(join(folder, 'user-access-token.txt'), 'utf8')).toBe('fixture-token')
      } else {
        expect(roots).toEqual([])
        await expect(realpath(redirect ? log : folder)).rejects.toThrow()
      }
      expect(
        await broker.respond({ requestId: pending.requestId, optionId: 'grant-and-retry' })
      ).toBe(false)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }
)

it('rejects already-granted rw roots and protected app roots as ineligible without prompting', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'notebook-folder-ineligible-')))
  const external = join(home, 'external')
  const configRoot = join(home, 'config-root')
  const dataRoot = join(home, 'data-root')
  await Promise.all([external, configRoot, dataRoot].map((dir) => mkdir(dir, { recursive: true })))
  let roots: GrantedLocalRoot[] = []
  const service = new LocalFsService({
    list: async () => roots,
    upsertByPath: async (entry) => {
      roots = [entry]
      return entry
    },
    setAccess: async () => undefined,
    remove: async () => undefined
  })
  vi.spyOn(service, 'getRoots').mockReturnValue({ home, machineName: 'Fixture' })
  const requestAppPermission = vi.fn(async () => 'grant-and-retry')
  let approval!: (request: NotebookFolderAccessRequest) => Promise<NotebookFolderAccessDecision>
  bindNotebookFolderApprovals(
    {
      setFolderAccessApproval: (handler) => {
        approval = handler
      }
    },
    () => ({ requestAppPermission }),
    service,
    () => true,
    () => ({ configRoot, dataRoot })
  )
  try {
    await expect(
      approval({
        projectId: 'project',
        sessionId: 'session',
        runId: 'run',
        command: 'fixture-cli',
        path: join(configRoot, 'secrets'),
        diagnostics: `EPERM: operation not permitted, mkdir '${join(configRoot, 'secrets')}'`,
        signal: new AbortController().signal
      })
    ).resolves.toBe('ineligible')
    await service.grantRoot({ path: external, access: 'rw' })
    await expect(
      approval({
        projectId: 'project',
        sessionId: 'session',
        runId: 'run',
        command: 'fixture-cli',
        path: external,
        diagnostics: `EPERM: operation not permitted, mkdir '${external}'`,
        signal: new AbortController().signal
      })
    ).resolves.toBe('ineligible')
    expect(requestAppPermission).not.toHaveBeenCalled()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('re-arms on non-abort grant failure and forwards powershell language metadata', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'notebook-folder-rearm-')))
  const folder = join(home, 'external')
  await mkdir(folder, { recursive: true })
  let roots: GrantedLocalRoot[] = []
  const service = new LocalFsService({
    list: async () => roots,
    upsertByPath: async (entry) => {
      roots = [entry]
      return entry
    },
    setAccess: async () => undefined,
    remove: async () => undefined
  })
  vi.spyOn(service, 'getRoots').mockReturnValue({ home, machineName: 'Fixture' })
  const emitted = Promise.withResolvers<AcpPermissionRequest>()
  const broker = new AcpPermissionBroker((request) => emitted.resolve(request))
  let approval!: (request: NotebookFolderAccessRequest) => Promise<NotebookFolderAccessDecision>
  bindNotebookFolderApprovals(
    {
      setFolderAccessApproval: (handler) => {
        approval = handler
      }
    },
    () => ({ requestAppPermission: (request) => broker.requestAppPermission(request) }),
    service,
    () => true
  )
  try {
    vi.spyOn(service, 'grantRoot')
      .mockRejectedValueOnce(new Error('transient preflight failure'))
      .mockResolvedValueOnce([{ id: 'grant-1', name: 'external', path: folder, access: 'rw' }])
    const pendingDecision = approval({
      projectId: 'project-pwsh',
      sessionId: 'session',
      runId: 'run',
      command: 'Get-Content ./token.txt',
      path: folder,
      diagnostics: `EPERM: operation not permitted, mkdir '${folder}'`,
      language: 'powershell',
      signal: new AbortController().signal
    })
    const pending = await emitted.promise
    expect(pending.rawInput).toMatchObject({
      notebookFolderApproval: {
        projectId: 'project-pwsh',
        language: 'powershell'
      }
    })
    await expect(
      broker.respond({ requestId: pending.requestId, optionId: 'grant-and-retry' })
    ).rejects.toThrow('transient preflight failure')
    await expect(
      broker.respond({ requestId: pending.requestId, optionId: 'grant-and-retry' })
    ).resolves.toBe(true)
    await expect(pendingDecision).resolves.toBe('approved')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
