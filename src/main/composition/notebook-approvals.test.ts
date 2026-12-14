import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalFsService } from '../local-fs/service'
import { AcpPermissionBroker } from '../acp/permission-broker'
import type { NotebookFolderAccessRequest } from '../notebook/process-sandbox'
import type { GrantedLocalRoot } from '../../shared/local-fs'
import type { AcpPermissionRequest } from '../../shared/acp'
import { expect, it, vi } from 'vitest'
import { bindNotebookApprovals, bindNotebookFolderApprovals } from './notebook-approvals'
import type {
  NotebookExecutionApproval,
  NotebookRuntimeBindingApproval
} from '../notebook/runtime-service'
import type { AcpRuntimeCoordinator } from '../acp/runtime-coordinator'
import type {
  PermissionProfileId,
  SessionPermissionProfileState
} from '../../shared/permission-profiles'

function harness(saved: () => Promise<PermissionProfileId | undefined>): {
  execute: NotebookExecutionApproval
  bind: NotebookRuntimeBindingApproval
  profiles: Record<string, SessionPermissionProfileState>
  read: ReturnType<typeof vi.fn<typeof saved>>
  requestAppApproval: ReturnType<typeof vi.fn<() => Promise<boolean>>>
} {
  let execute!: NotebookExecutionApproval
  let bind!: NotebookRuntimeBindingApproval
  const profiles: Record<string, SessionPermissionProfileState> = {}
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
    () =>
      ({
        getState: () => ({ permissionProfiles: profiles }),
        requestAppApproval,
        pendingNotebookReviews: () => []
      }) as unknown as Pick<
        AcpRuntimeCoordinator,
        'getState' | 'requestAppApproval' | 'pendingNotebookReviews'
      >,
    read
  )
  return {
    execute: (request: Parameters<NotebookExecutionApproval>[0]) => execute(request),
    bind: (request: Parameters<NotebookRuntimeBindingApproval>[0]) => bind(request),
    profiles,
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

it('honors a live permission change and cancellation while loading saved permissions', async () => {
  const pending = Promise.withResolvers<PermissionProfileId>()
  const h = harness(() => pending.promise)
  const decision = h.execute(request)
  h.profiles.session = {
    selectedProfile: 'ask',
    effectiveProfile: 'ask',
    availableModeIds: [],
    fullAccessAvailable: true
  }
  pending.resolve('full')
  expect(await decision).toBe(false)
  delete h.profiles.session
  const controller = new AbortController()
  const cancelled = h.execute({ ...request, signal: controller.signal })
  controller.abort()
  await expect(cancelled).rejects.toThrow()
  expect(h.requestAppApproval).not.toHaveBeenCalled()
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
    const folder = join(home, '.config', 'helixlife')
    let roots: GrantedLocalRoot[] = []
    const stopKernels = vi.fn(async () => ({ reaped: true }))
    const service = new LocalFsService(
      {
        list: async () => roots,
        upsertByPath: async (entry) => {
          roots = [entry]
          return entry
        },
        setAccess: async () => {},
        remove: async () => {}
      },
      stopKernels
    )
    vi.spyOn(service, 'getRoots').mockReturnValue({ home, machineName: 'Fixture' })
    let approval!: (request: NotebookFolderAccessRequest) => Promise<boolean>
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
      }
      const redirect = mode === 'redirect'
      const log = join(folder, 'ni-login.log')
      if (redirect) await mkdir(folder, { recursive: true })
      const command = redirect
        ? `newidea login --json > ${log} 2>&1; echo "exit=$?"`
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
        expect(await result).toBe(false)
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
      expect(await result).toBe(mode === 'create' || mode === 'upgrade')
      expect(stopKernels).not.toHaveBeenCalled()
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
