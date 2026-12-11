import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import {
  packageAttachmentDeleteSchema,
  packageAttachmentProjectSchema,
  packageAttachmentReadSchema,
  packageAttachmentStageSchema,
  type PackageAttachmentApi,
  type PackageAttachmentGroup
} from '../../shared/package-attachment'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { assertRegularStoragePath } from '../artifacts/provenance-storage'
import {
  readBoundedManagedFilePreview,
  readBoundedManagedFilePreviewLease
} from '../managed-file-preview'
import type { ProjectRepository } from '../projects/repository'
import type { SessionRepository } from '../session-persistence/repository'
import { isImportedResearchSession } from '../storage/session-package-state'
import type { UploadCommandOwner } from '../uploads/command-owner'
import type { ApplicationInvocation } from '../application-command-router'
import { fileChecksum } from './archive'
import type { SessionPackageService } from './service'

export function createPackageAttachmentCommands(
  surfaces: {
    projectRepository: Pick<ProjectRepository, 'get'>
    sessionRepository: Pick<SessionRepository, 'loadSession' | 'loadSessionSummaries'>
    sessionPackageService: Pick<SessionPackageService, 'packageAttachments'> & {
      options: Pick<SessionPackageService['options'], 'storageRoot'>
    }
  },
  uploads: Pick<UploadCommandOwner, 'stageVerifiedDraft'>,
  onDeleted: (projectId: string) => void
): Omit<PackageAttachmentApi, 'stageForChat'> & {
  stageForChat(
    invocation: ApplicationInvocation<Readonly<Parameters<PackageAttachmentApi['stageForChat']>>>
  ): ReturnType<PackageAttachmentApi['stageForChat']>
} {
  const session = async (projectId: string, sessionId: string): Promise<PersistedChatSession> => {
    const project = await surfaces.projectRepository.get(projectId)
    if (!project || project.archivedAt !== undefined) throw new Error('Project unavailable.')
    const source = await surfaces.sessionRepository.loadSession(projectId, sessionId)
    if (!source || source.archivedAt !== undefined || source.projectId !== projectId)
      throw new Error('Session unavailable.')
    return source
  }
  return {
    async list(raw) {
      const { projectId } = packageAttachmentProjectSchema.parse(raw)
      const project = await surfaces.projectRepository.get(projectId)
      if (!project || project.archivedAt !== undefined) return []
      const root = surfaces.sessionPackageService.options.storageRoot
      const key = `uploads/attachment/${projectId}`
      const groups: PackageAttachmentGroup[] = []
      try {
        await assertRegularStoragePath(root, key)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
      }
      const sessions = new Map(
        (await surfaces.sessionRepository.loadSessionSummaries()).flatMap((session) =>
          session.projectId === projectId && session.archivedAt === undefined
            ? [[session.id, session] as const]
            : []
        )
      )
      for (const child of await readdir(join(root, key), { withFileTypes: true })) {
        const source = sessions.get(child.name)
        if (!child.isDirectory() || !source) continue
        try {
          const index = await surfaces.sessionPackageService.packageAttachments.read({
            projectId,
            sessionId: source.id
          })
          if (index && (index.files.length || index.resourceReferences?.length)) {
            const readOnly = await isImportedResearchSession(root, projectId, source.id)
            groups.push({ index, title: source.title, readOnly })
          }
        } catch (error) {
          createLogger('session-package').warn('Could not list Session attachments', {
            projectId,
            sessionId: source.id,
            ...errorLogFields(error)
          })
        }
      }
      return groups
    },
    async preparePreview(raw) {
      const { projectId, sessionId, attachmentId, expectedSha256 } =
        packageAttachmentDeleteSchema.parse(raw)
      await session(projectId, sessionId)
      return surfaces.sessionPackageService.packageAttachments.preparePreview(
        { projectId, sessionId },
        attachmentId,
        expectedSha256
      )
    },
    async read(raw) {
      const { projectId, sessionId, attachmentId, expectedSha256, memberPath, ...options } =
        packageAttachmentReadSchema.parse(raw)
      await session(projectId, sessionId)
      const attachments = surfaces.sessionPackageService.packageAttachments
      if (memberPath !== undefined) {
        if (!expectedSha256) throw new Error('Missing archive identity.')
        const lease = await attachments.openPreview(
          { projectId, sessionId },
          attachmentId,
          expectedSha256,
          memberPath
        )
        try {
          return await readBoundedManagedFilePreviewLease(
            lease,
            { path: memberPath, ...options },
            'Invalid preview encoding.'
          )
        } finally {
          await lease.close()
        }
      }
      return attachments.withFile(
        { projectId, sessionId },
        attachmentId,
        expectedSha256,
        (_file, path) =>
          readBoundedManagedFilePreview(path, { path, ...options }, 'Invalid preview encoding.')
      )
    },
    async delete(raw) {
      const { projectId, sessionId, attachmentId, expectedSha256 } =
        packageAttachmentDeleteSchema.parse(raw)
      const source = await session(projectId, sessionId)
      if (source.packageOrigin) throw new Error('Imported Session is read-only.')
      const identity = { projectId, sessionId }
      await surfaces.sessionPackageService.packageAttachments.remove(
        identity,
        attachmentId,
        undefined,
        expectedSha256
      )
      onDeleted(projectId)
    },
    async stageForChat(invocation) {
      const { projectId, sessionId, attachmentId, targetSessionId } =
        packageAttachmentStageSchema.parse(invocation.args[0])
      await session(projectId, sessionId)
      const target = await session(projectId, targetSessionId)
      if (target.packageOrigin) throw new Error('Imported Session is read-only.')
      const { file, path } = await surfaces.sessionPackageService.packageAttachments.locate(
        { projectId, sessionId },
        attachmentId
      )
      return uploads.stageVerifiedDraft(
        {
          ...invocation,
          args: [
            {
              transferId: randomUUID(),
              name: file.originalName,
              sourcePath: path,
              size: file.size,
              mimeType: file.mimeType
            }
          ]
        },
        async (staged) => {
          if ((await fileChecksum(staged.path, invocation.callerLease.signal)) !== file.sha256)
            throw new Error('Package attachment checksum mismatch.')
        }
      )
    }
  }
}
