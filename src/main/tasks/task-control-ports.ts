export { TaskRunTracingError } from '../../shared/task-api'
import type { ArtifactReference } from '../../shared/artifacts'
import type {
  ListProjectFilesRequest,
  ProjectFilesPage,
  ReadProjectFileRequest,
  ReadProjectFileResult,
  UploadProjectFileRequest,
  UploadProjectFileResult
} from '../../shared/project-files'

type TaskControlPorts = {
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
    resolveUploadReference?(
      projectId: string,
      versionId: string
    ): Promise<ArtifactReference | undefined>
  }
  specialists: {
    resolve(reference: string): Promise<{ id: string }>
  }
}

export type { TaskControlPorts }
