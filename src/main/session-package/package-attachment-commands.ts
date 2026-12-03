import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  packageAttachmentProjectSchema,
  packageAttachmentReadSchema,
  packageAttachmentReferenceSchema,
  packageAttachmentStageSchema,
  type PackageAttachmentApi,
  type PackageAttachmentGroup
} from '../../shared/package-attachment'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { assertRegularStoragePath } from '../artifacts/provenance-storage'
import { readBoundedManagedFilePreview } from '../managed-file-preview'
import type { ProjectRepository } from '../projects/repository'
import type { SessionRepository } from '../session-persistence/repository'
import type { UploadRepository } from '../uploads/repository'
import { fileChecksum } from './archive'
import type { SessionPackageService } from './service'

export function createPackageAttachmentCommands(
  surfaces: {
    projectRepository: Pick<ProjectRepository, 'get'>
    sessionRepository: Pick<SessionRepository, 'loadSession'>
    sessionPackageService: Pick<SessionPackageService, 'options' | 'packageAttachments'>
  },
  uploads: Pick<UploadRepository, 'stageLocalFile' | 'deleteUpload'>,
  onDeleted: (projectId: string) => void
): PackageAttachmentApi {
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
      for (const child of await readdir(join(root, key), { withFileTypes: true })) {
        if (
          !child.isDirectory() ||
          !packageAttachmentProjectSchema.shape.projectId.safeParse(child.name).success
        )
          continue
        const source = await surfaces.sessionRepository.loadSession(projectId, child.name)
        if (!source || source.archivedAt !== undefined) continue
        const index = await surfaces.sessionPackageService.packageAttachments.read({
          projectId,
          sessionId: child.name
        })
        if (index && (index.files.length || index.resourceReferences?.length))
          groups.push({ index, title: source.title, readOnly: !!source.packageOrigin })
      }
      return groups
    },
    async read(raw) {
      const { projectId, sessionId, attachmentId, ...options } =
        packageAttachmentReadSchema.parse(raw)
      await session(projectId, sessionId)
      const { path } = await surfaces.sessionPackageService.packageAttachments.locate(
        { projectId, sessionId },
        attachmentId
      )
      return readBoundedManagedFilePreview(path, { path, ...options }, 'Invalid preview encoding.')
    },
    async delete(raw) {
      const { projectId, sessionId, attachmentId } = packageAttachmentReferenceSchema.parse(raw)
      const source = await session(projectId, sessionId)
      if (source.packageOrigin) throw new Error('Imported Session is read-only.')
      const identity = { projectId, sessionId }
      await surfaces.sessionPackageService.packageAttachments.remove(identity, attachmentId)
      onDeleted(projectId)
    },
    async stageForChat(raw) {
      const { projectId, sessionId, attachmentId, targetSessionId } =
        packageAttachmentStageSchema.parse(raw)
      await session(projectId, sessionId)
      const target = await session(projectId, targetSessionId)
      if (target.packageOrigin) throw new Error('Imported Session is read-only.')
      const { file, path } = await surfaces.sessionPackageService.packageAttachments.locate(
        { projectId, sessionId },
        attachmentId
      )
      const staged = await uploads.stageLocalFile({
        transferId: randomUUID(),
        name: file.originalName,
        sourcePath: path,
        size: file.size,
        mimeType: file.mimeType
      })
      try {
        if ((await fileChecksum(staged.path)) !== file.sha256)
          throw new Error('Package attachment checksum mismatch.')
        return staged
      } catch (error) {
        await uploads.deleteUpload({ path: staged.path })
        throw error
      }
    }
  }
}
