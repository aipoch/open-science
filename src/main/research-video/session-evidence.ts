import type { PrismaClient } from '@prisma/client'
import type { ReplayRecords } from '@aipoch/research-film'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { ReviewRepository } from '../reviewer/repository'
import { ComputeJobRepository } from '../compute/job-repository'

type ImportedJob = {
  id: string
  status: string
  command: string
  stdout?: string
  stderr?: string
  exitCode?: number
  protectedContentUnavailable: boolean
  producerRunId?: string
  createdAt: number
}

export async function readFilmEvidence(
  getClient: () => Promise<PrismaClient>,
  session: PersistedChatSession,
  readImportedJobs?: (scope: { projectId: string; sessionId: string }) => Promise<ImportedJob[]>
): Promise<ReplayRecords> {
  const scope = { projectId: session.projectId, sessionId: session.id }
  const [reviews, jobs, inherited = []] = await Promise.all([
    new ReviewRepository(getClient).getReviewSummariesForProjectSession(
      scope.projectId,
      scope.sessionId
    ),
    new ComputeJobRepository(getClient).findByOwner(scope),
    session.packageOrigin || session.forkOrigin ? readImportedJobs?.(scope) : undefined
  ])
  return {
    reviews: reviews.map((r) => ({
      id: r.id,
      messageId: r.turnMessageId,
      status: r.outcome ?? r.lifecycle,
      text: JSON.stringify({
        scope: r.scope,
        lifecycle: r.lifecycle,
        outcome: r.outcome,
        error: r.errorMessage,
        checks: r.checks
      }),
      recordedAt: r.createdAt
    })),
    jobs: [
      ...inherited.map((j) => ({
        id: j.id,
        status: j.status,
        text: JSON.stringify({
          command: j.command,
          stdout: j.stdout,
          stderr: j.stderr,
          exitCode: j.exitCode,
          unavailable: j.protectedContentUnavailable
        }),
        producerRunId: j.producerRunId,
        recordedAt: j.createdAt
      })),
      ...jobs.map((j) => ({
        id: j.job_id,
        status: j.status,
        text: JSON.stringify({
          command: j.command,
          stdout: j.stdout_tail,
          stderr: j.stderr_tail,
          exitCode: j.exit_code,
          error: j.error_code
        }),
        producerRunId: j.producer_run_id,
        recordedAt: j.created_at
      }))
    ]
  }
}
