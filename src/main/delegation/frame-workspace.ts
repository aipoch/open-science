import { randomUUID } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { parseArtifactVersionLocator } from '../../shared/artifact-version-locator'
import { parseUploadVersionReference } from '../../shared/uploads'
import type { SessionKey } from './session-records'
import type { DelegatedProcessOwnership } from './process-ownership'

type ResolvedImmutableInput = Readonly<{
  path: string
  filename?: string
  copyTo?: (destinationPath: string) => Promise<void>
  close?: () => Promise<void>
}>

type ProductionFrameWorkspaceOptions = Readonly<{
  root: string
  ownership?: DelegatedProcessOwnership
  resolveInput(identity: string, session: SessionKey): Promise<ResolvedImmutableInput>
}>

type ProductionFrameWorkspace = Readonly<{
  validateInput(identity: string, session: SessionKey): Promise<boolean>
  prepare(session: SessionKey, frameId: string, inputs: readonly string[]): Promise<{ cwd: string }>
  deleteAttemptRuntime(session: SessionKey, attemptId: string): Promise<void>
  deleteSession(session: SessionKey): Promise<void>
  deleteProject(projectId: string): Promise<void>
}>

const safeSegment = (value: string, label: string): string => {
  if (
    !value ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new Error(`Unsafe delegated ${label}: ${JSON.stringify(value)}`)
  }
  return value
}

const safeFilename = (value: string): string => {
  const name = basename(value)
    .replaceAll(/[^\p{L}\p{N}._ -]/gu, '_')
    .trim()
  return name && name !== '.' && name !== '..' ? name : 'input'
}

const assertVersionIdentityScope = (identity: string, session: SessionKey): void => {
  const upload = parseUploadVersionReference(identity)
  if (upload) {
    if (upload.projectId && upload.projectId !== session.projectId) {
      throw new Error('Upload Version belongs to a different Project.')
    }
    if (upload.sessionId && upload.sessionId !== session.sessionId) {
      throw new Error('Upload Version belongs to a different Session.')
    }
    return
  }
  const artifact = parseArtifactVersionLocator(identity)
  if (
    !artifact ||
    artifact.projectId !== session.projectId ||
    artifact.appSessionId !== session.sessionId
  ) {
    throw new Error('Input is not an immutable Upload or Artifact Version in this Session.')
  }
}

const makeTreeRemovable = async (path: string): Promise<void> => {
  const entry = await lstat(path).catch(() => undefined)
  if (!entry) return
  // chmod and traversal must never follow a workspace symlink into caller-owned data. The parent
  // directory is made writable, which is sufficient for rm to unlink this leaf.
  if (entry.isSymbolicLink()) return
  if (!entry.isDirectory()) {
    await chmod(path, 0o644)
    return
  }
  await chmod(path, 0o755)
  for (const child of await readdir(path)) await makeTreeRemovable(join(path, child))
}

const stagingName = /^.+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// The delegation root lives in the data root, which this host owns exclusively for its lifetime.
// Any staging folder that is not an in-flight prepare in this process was left by a crash. The set
// is process-wide so a second workspace instance over the same root never reaps live staging.
const activeStaging = new Set<string>()

const createProductionFrameWorkspace = (
  options: ProductionFrameWorkspaceOptions
): ProductionFrameWorkspace => {
  const sweepAbandonedStaging = async (stagingRoot: string): Promise<void> => {
    const entries = await readdir(stagingRoot, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const path = join(stagingRoot, entry.name)
      if (!entry.isDirectory() || !stagingName.test(entry.name) || activeStaging.has(path)) continue
      try {
        await makeTreeRemovable(path)
        await rm(path, { recursive: true, force: true })
      } catch {
        // Retried by the next prepare in this Session.
      }
    }
  }
  const projectRoot = (projectId: string): string =>
    join(options.root, safeSegment(projectId, 'Project id'))
  const sessionRoot = (session: SessionKey): string =>
    join(projectRoot(session.projectId), safeSegment(session.sessionId, 'Session id'))

  const resolve = async (
    identity: string,
    session: SessionKey
  ): Promise<ResolvedImmutableInput> => {
    assertVersionIdentityScope(identity, session)
    return options.resolveInput(identity, session)
  }

  const workspace = Object.freeze({
    async validateInput(identity: string, session: SessionKey): Promise<boolean> {
      let input: ResolvedImmutableInput | undefined
      try {
        input = await resolve(identity, session)
        return true
      } catch {
        return false
      } finally {
        await input?.close?.().catch(() => undefined)
      }
    },
    async prepare(
      session: SessionKey,
      frameId: string,
      inputs: readonly string[]
    ): Promise<{ cwd: string }> {
      await options.ownership?.recover({ ...session, frameId })
      options.ownership?.assertClear({ ...session, frameId })
      const root = sessionRoot(session)
      const cwd = join(root, 'frames', safeSegment(frameId, 'Frame id'))
      const staging = join(root, '.staging', `${frameId}-${randomUUID()}`)
      const stagedInputs = join(staging, 'inputs')
      let resolved: ResolvedImmutableInput[] = []
      activeStaging.add(staging)
      try {
        await sweepAbandonedStaging(join(root, '.staging'))
        await mkdir(stagedInputs, { recursive: true })
        // A lease may resolve after another input fails; wait for it before closing the batch.
        const resolutions = await Promise.allSettled(
          inputs.map((identity) => resolve(identity, session))
        )
        resolved = resolutions.flatMap((result) =>
          result.status === 'fulfilled' ? [result.value] : []
        )
        const failed = resolutions.find((result) => result.status === 'rejected')
        if (failed?.status === 'rejected') throw failed.reason
        const inputsDir = join(cwd, 'inputs')
        const alreadyPrepared = await stat(inputsDir)
          .then((entry) => entry.isDirectory())
          .catch(() => false)
        if (alreadyPrepared) return { cwd }
        for (const [index, input] of resolved.entries()) {
          const ordinal = String(index + 1).padStart(2, '0')
          const target = join(
            stagedInputs,
            `${ordinal}-${safeFilename(input.filename ?? input.path)}`
          )
          if (input.copyTo) await input.copyTo(target)
          else await copyFile(input.path, target)
          await chmod(target, 0o444)
        }
        await mkdir(cwd, { recursive: true })
        await rename(stagedInputs, inputsDir)
        await chmod(inputsDir, 0o555)
        return { cwd }
      } finally {
        await Promise.all(resolved.map((input) => input.close?.().catch(() => undefined)))
        await chmod(stagedInputs, 0o755).catch(() => undefined)
        await rm(staging, { recursive: true, force: true }).catch(() => undefined)
        activeStaging.delete(staging)
      }
    },
    async deleteAttemptRuntime(session: SessionKey, attemptId: string): Promise<void> {
      const root = join(sessionRoot(session), 'runtime', safeSegment(attemptId, 'Attempt id'))
      const scope = { ...session, attemptId }
      await options.ownership?.recover(scope)
      options.ownership?.assertClear(scope)
      await makeTreeRemovable(root)
      await rm(root, { recursive: true, force: true })
    },
    async deleteSession(session: SessionKey): Promise<void> {
      await options.ownership?.recover(session)
      options.ownership?.assertClear(session)
      const root = sessionRoot(session)
      await makeTreeRemovable(root)
      await rm(root, { recursive: true, force: true })
    },
    async deleteProject(projectId: string): Promise<void> {
      await options.ownership?.recover({ projectId })
      options.ownership?.assertClear({ projectId })
      const root = projectRoot(projectId)
      await makeTreeRemovable(root)
      await rm(root, { recursive: true, force: true })
    }
  })
  if (!options.ownership) return workspace
  const ownership = options.ownership
  return Object.freeze({
    ...workspace,
    deleteAttemptRuntime: (session, attemptId) =>
      ownership.withWorkspace({ ...session, attemptId }, () =>
        workspace.deleteAttemptRuntime(session, attemptId)
      ),
    prepare: (session, frameId, inputs) =>
      ownership.withWorkspace({ ...session, frameId }, () =>
        workspace.prepare(session, frameId, inputs)
      ),
    deleteSession: (session) =>
      ownership.withWorkspace(session, () => workspace.deleteSession(session)),
    deleteProject: (projectId) =>
      ownership.withWorkspace({ projectId }, () => workspace.deleteProject(projectId))
  })
}

export { createProductionFrameWorkspace }
export type { ProductionFrameWorkspace, ProductionFrameWorkspaceOptions, ResolvedImmutableInput }
