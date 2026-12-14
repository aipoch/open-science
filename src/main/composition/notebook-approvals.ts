import { notebookFolderAccessTargetKind } from '../../shared/notebook-folder-access'
import { realpath, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { validateGrantCandidate } from '../../shared/local-fs'
import { resolveGrantDirectory, type LocalFsService } from '../local-fs/service'
import type { AcpRuntimeCoordinator } from '../acp/runtime-coordinator'
import type { NotebookRuntimeService } from '../notebook/runtime-service'
import type { PermissionProfileId } from '../../shared/permission-profiles'
import { directNotebookExecutionScope } from '../notebook/direct-execution-approval'

// Each callback reads the current Session profile at the actual host decision, after discovery.
// Binding preparation and code-risk approval remain separate capabilities.
export function bindNotebookApprovals(
  notebook: Pick<NotebookRuntimeService, 'setExecutionApproval' | 'setRuntimeBindingApproval'>,
  runtimeForApproval: () =>
    | Pick<AcpRuntimeCoordinator, 'getState' | 'requestAppApproval' | 'pendingNotebookReviews'>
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
  const profileFor = async (request: {
    projectId?: string
    sessionId: string
    signal?: AbortSignal
  }): Promise<PermissionProfileId | undefined> => {
    request.signal?.throwIfAborted()
    const live = runtime().getState().permissionProfiles[request.sessionId]?.selectedProfile
    if (live !== undefined) return live
    const saved = request.projectId
      ? await readSessionProfile?.(request.projectId, request.sessionId)
      : undefined
    request.signal?.throwIfAborted()
    // A user may attach the session and tighten its policy while disk is being read.
    return runtime().getState().permissionProfiles[request.sessionId]?.selectedProfile ?? saved
  }
  notebook.setExecutionApproval(
    async (request) => {
      if ((await profileFor(request)) === 'full') return true
      if (request.permissionPrompts === 'none') return false
      return (
        directNotebookExecutionScope.getStore()?.approve(request) ??
        runtime().requestAppApproval(request)
      )
    },
    (sessionId) => runtimeForApproval()?.pendingNotebookReviews(sessionId) ?? []
  )
  notebook.setRuntimeBindingApproval(async (request) => {
    const profile = await profileFor(request)
    if (profile === 'full' || (profile === 'auto' && request.defaultManagedFirstBinding))
      return true
    if (request.permissionPrompts === 'none') return false
    return (
      directNotebookExecutionScope.getStore()?.approve(request) ??
      runtime().requestAppApproval(request)
    )
  })
}

// This uses the same human-only broker surface as network approval. The scope is an exact
// canonical directory plus a single replay, not authority for the Agent to approve itself.
export function bindNotebookFolderApprovals(
  notebook: Pick<NotebookRuntimeService, 'setFolderAccessApproval'>,
  runtime: () => Pick<AcpRuntimeCoordinator, 'requestAppPermission'> | undefined,
  localFs: Pick<LocalFsService, 'getRoots' | 'grantRoot'>,
  isAvailable: () => boolean
): void {
  notebook.setFolderAccessApproval(async (request) => {
    if (request.signal.aborted || !isAvailable()) return false
    const coordinator = runtime()
    if (!coordinator) return false
    let path = request.path
    try {
      if (!(await stat(path)).isDirectory()) path = dirname(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
      // Node CLI failures identify the operation. Never infer a directory from a file extension.
      const kind = notebookFolderAccessTargetKind(path, request.diagnostics, request.command)
      if (kind === 'file') path = dirname(path)
      else if (kind !== 'directory') return false
    }
    let createDirectory: boolean
    try {
      const target = await resolveGrantDirectory(path, request.signal)
      path = target.path
      createDirectory = target.createDirectory
      const home = await realpath(localFs.getRoots().home)
      if (!validateGrantCandidate(path, home, process.platform).ok) return false
    } catch {
      return false
    }
    request.signal.throwIfAborted()

    const selected = await coordinator.requestAppPermission({
      sessionId: request.sessionId,
      title: 'Folder access required',
      onAdmitted: request.onPrompted,
      rawInput: {
        notebookFolderApproval: {
          path,
          createDirectory,
          access: 'rw',
          command: request.command,
          runId: request.runId
        }
      },
      options: [
        { optionId: 'grant-and-retry', name: 'Grant and retry', kind: 'allow_once', scope: 'once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
      ],
      signal: request.signal,
      beforeRespond: async (optionId) => {
        if (optionId !== 'grant-and-retry') return
        if (request.signal.aborted) return
        try {
          await localFs.grantRoot(
            { path, access: 'rw', ...(createDirectory ? { createDirectory: true } : {}) },
            { additiveOnly: true, expectedPath: path, signal: request.signal }
          )
        } catch (error) {
          // The broker has already claimed this response. Throwing on cancellation
          // here would re-arm a request whose abort listener has already fired.
          if (!request.signal.aborted) throw error
        }
      }
    })
    return !request.signal.aborted && selected === 'grant-and-retry'
  })
}
