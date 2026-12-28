import type { AcpRuntimeCoordinator } from '../acp/runtime-coordinator'
import type { NotebookExecutionApproval, NotebookRuntimeService } from '../notebook/runtime-service'
import type { PermissionProfileId } from '../../shared/permission-profiles'
import { directNotebookExecutionScope } from '../notebook/direct-execution-approval'

// Each callback reads the current Session profile at the actual host decision, after discovery.
// Binding preparation and code-risk approval remain separate capabilities.
export function bindNotebookApprovals(
  notebook: Pick<NotebookRuntimeService, 'setExecutionApproval' | 'setRuntimeBindingApproval'>,
  runtimeForApproval: () =>
    | Pick<
        AcpRuntimeCoordinator,
        'permissionProfileForApproval' | 'requestAppApproval' | 'pendingNotebookReviews'
      >
    | undefined,
  readSessionProfile?: (
    projectId: string,
    sessionId: string
  ) => Promise<PermissionProfileId | undefined>
): void {
  const runtime = (): NonNullable<ReturnType<typeof runtimeForApproval>> => {
    const current = runtimeForApproval()
    if (!current) throw new Error('ACP runtime is not initialized.')
    return current
  }
  const approve = async (
    request: Parameters<NotebookExecutionApproval>[0],
    defaultManagedFirstBinding: boolean
  ): Promise<boolean> => {
    request.signal?.throwIfAborted()
    let profile = runtime().permissionProfileForApproval(request.sessionId)
    if (profile === undefined && request.projectId && readSessionProfile) {
      const saved = await readSessionProfile(request.projectId, request.sessionId)
      request.signal?.throwIfAborted()
      // A live Session may have attached or tightened its policy during the disk read.
      profile = runtime().permissionProfileForApproval(request.sessionId) ?? saved
    }
    if (profile === 'full' || (profile === 'auto' && defaultManagedFirstBinding)) return true
    if (request.permissionPrompts === 'none') return false
    return (
      directNotebookExecutionScope.getStore()?.approve(request) ??
      runtime().requestAppApproval(request)
    )
  }
  notebook.setExecutionApproval(
    (request) => approve(request, false),
    (sessionId) => runtimeForApproval()?.pendingNotebookReviews(sessionId) ?? []
  )
  notebook.setRuntimeBindingApproval((request) =>
    approve(request, request.defaultManagedFirstBinding)
  )
}
