import { notebookFolderAccessTargetKind } from '../../shared/notebook-folder-access'
import { realpath, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { isSameOrInsideLocalDirectory, validateGrantCandidate } from '../../shared/local-fs'
import {
  resolveGrantDirectory,
  type LocalFsService,
  type ProtectedAppRoots
} from '../local-fs/service'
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

// This uses the same human-only broker surface as network approval. The scope is an exact
// canonical directory plus a single replay, not authority for the Agent to approve itself.
export function bindNotebookFolderApprovals(
  notebook: Pick<NotebookRuntimeService, 'setFolderAccessApproval'>,
  runtime: () => Pick<AcpRuntimeCoordinator, 'requestAppPermission'> | undefined,
  localFs: Pick<LocalFsService, 'getRoots' | 'grantRoot' | 'listGrantedRoots'>,
  isAvailable: () => boolean,
  getProtectedRoots: () => ProtectedAppRoots = () => ({})
): void {
  notebook.setFolderAccessApproval(async (request) => {
    if (request.signal.aborted) return 'ineligible'
    let path = request.path
    try {
      const targetStat = await stat(path)
      if (!targetStat.isDirectory()) {
        // Resolve existing symlinked files before deriving the grant parent. This
        // keeps the approval scoped to the directory containing the real target.
        path = dirname(await realpath(path))
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'ineligible'
      // Node CLI failures identify the operation. Never infer a directory from a file extension.
      const kind = notebookFolderAccessTargetKind(path, request.diagnostics, request.command, {
        language: request.language
      })
      if (kind === 'file') path = dirname(path)
      else if (kind !== 'directory') return 'ineligible'
    }
    let createDirectory: boolean
    try {
      const target = await resolveGrantDirectory(path, request.signal)
      path = target.path
      createDirectory = target.createDirectory
      const home = await realpath(localFs.getRoots().home)
      if (!validateGrantCandidate(path, home, process.platform).ok) return 'ineligible'
      const { configRoot, dataRoot } = getProtectedRoots()
      for (const rawProtected of [configRoot, dataRoot]) {
        if (!rawProtected) continue
        const canonicalProtected = await realpath(rawProtected).catch(() => resolve(rawProtected))
        if (
          isSameOrInsideLocalDirectory(path, canonicalProtected, process.platform) ||
          isSameOrInsideLocalDirectory(canonicalProtected, path, process.platform)
        ) {
          return 'ineligible'
        }
      }
      const existingRoots = await localFs.listGrantedRoots()
      if (
        existingRoots.some(
          (root) =>
            root.access === 'rw' && isSameOrInsideLocalDirectory(path, root.path, process.platform)
        )
      ) {
        return 'ineligible'
      }
    } catch (error) {
      if (request.signal.aborted) throw error
      return 'ineligible'
    }
    request.signal.throwIfAborted()

    // Only eligible paths may fall back to a local picker without automatic replay.
    const coordinator = isAvailable() ? runtime() : undefined
    if (!coordinator) return 'review-required'
    let prompted = false
    let selected: string | undefined
    try {
      selected = await coordinator.requestAppPermission({
        sessionId: request.sessionId,
        title: 'Folder access required',
        onAdmitted: () => {
          prompted = true
          request.onPrompted?.()
        },
        rawInput: {
          notebookFolderApproval: {
            path,
            createDirectory,
            access: 'rw',
            command: request.command,
            runId: request.runId,
            projectId: request.projectId,
            language: request.language ?? 'bash'
          }
        },
        options: [
          {
            optionId: 'grant-and-retry',
            name: 'Grant and retry',
            kind: 'allow_once',
            scope: 'once'
          },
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
    } catch (error) {
      if (request.signal.aborted) throw error
      return 'review-required'
    }
    if (!request.signal.aborted && selected === 'grant-and-retry') return 'approved'
    return prompted ? 'denied' : 'review-required'
  })
}
