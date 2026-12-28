export { TaskRunTracingError } from '../../shared/task-api'
import type { PersistedUploadedAttachment } from '../../shared/uploads'
import type {
  ListProjectFilesRequest,
  ProjectFilesPage,
  ReadProjectFileRequest,
  ReadProjectFileResult,
  UploadProjectFileRequest,
  UploadProjectFileResult
} from '../../shared/project-files'

type TaskUploadInput = PersistedUploadedAttachment & { versionId: string; taskInput: true }

type TaskControlPorts = {
  listSessionSummaries?(
    projectId: string | undefined,
    includeArchived: boolean
  ): Promise<import('../../shared/task-api').TaskSessionSummary[]>
  findSessionAfterCatalogHydration?(sessionId: string): Promise<{ projectId: string } | undefined>
  findArtifactSessions?(
    artifactId: string
  ): Promise<Array<{ projectId: string; sessionId: string }>>
  projectFiles?: {
    listFiles(request: ListProjectFilesRequest): Promise<ProjectFilesPage>
    readFile(request: ReadProjectFileRequest): Promise<ReadProjectFileResult>
    uploadFile?(
      request: UploadProjectFileRequest,
      startPublication: () => void
    ): Promise<UploadProjectFileResult>
    resolveUploadInput?(projectId: string, versionId: string): Promise<TaskUploadInput | undefined>
  }
  specialists: {
    resolve(reference: string): Promise<{ id: string }>
  }
}

export type { TaskControlPorts, TaskUploadInput }
