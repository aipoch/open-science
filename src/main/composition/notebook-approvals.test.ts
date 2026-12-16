import { expect, it, vi } from 'vitest'
import { bindNotebookApprovals } from './notebook-approvals'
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
