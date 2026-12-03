import type {
  GetProjectFilesOverviewRequest,
  ReadProjectExportFilesRequest,
  ProjectFileItem,
  ProjectFilesOverview
} from '../../../../shared/project-files'

type GetProjectFilesOverview = (
  request: GetProjectFilesOverviewRequest
) => Promise<ProjectFilesOverview>
type ReadExportFiles = (request: ReadProjectExportFilesRequest) => Promise<ProjectFileItem[]>
type RepairProjectFilesIndex = (request: { projectId: string }) => Promise<void>

type ListAllSessionArtifactsOptions = {
  getOverview: GetProjectFilesOverview
  readExportFiles: ReadExportFiles
  repairIndex: RepairProjectFilesIndex
  projectId: string
  sessionId: string
}

class SessionArtifactIndexIncompleteError extends Error {}

// Repairs the legacy index when needed, then reads one consistent export selection.
const listAllSessionArtifacts = async ({
  getOverview,
  readExportFiles,
  repairIndex,
  projectId,
  sessionId
}: ListAllSessionArtifactsOptions): Promise<ProjectFileItem[]> => {
  const scope = { projectId, sessionId }
  const overview = await getOverview(scope)
  if (!overview.isIndexComplete) {
    let repairFailure: { error: unknown } | undefined
    try {
      await repairIndex({ projectId })
    } catch (error) {
      repairFailure = { error }
    }

    // The global repair can report another Session's failure after this Session has recovered.
    const repairedOverview = await getOverview(scope)
    if (!repairedOverview.isIndexComplete) {
      if (repairFailure) throw repairFailure.error
      throw new SessionArtifactIndexIncompleteError()
    }
  }

  return readExportFiles(scope)
}

export { listAllSessionArtifacts, SessionArtifactIndexIncompleteError }
export type {
  GetProjectFilesOverview,
  ListAllSessionArtifactsOptions,
  ReadExportFiles,
  RepairProjectFilesIndex
}
