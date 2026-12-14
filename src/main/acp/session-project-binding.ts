import type { AcpResumeSessionRequest } from '../../shared/acp'

const bindResumeRequestToProject = <Request extends AcpResumeSessionRequest>(
  request: Request,
  projectId: string
): Request & { projectId: string } => {
  const assertedProjectId = request.projectId?.trim()
  if (assertedProjectId && assertedProjectId !== projectId) {
    throw new Error('Session does not belong to the requested Project.')
  }
  return { ...request, projectId }
}

export { bindResumeRequestToProject }
