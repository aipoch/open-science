import type { PrismaClient } from '@prisma/client'
import type { ReplayRecords } from '@aipoch/research-film'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { ReviewRepository } from '../reviewer/repository'
import { ComputeJobRepository } from '../compute/job-repository'

export async function readFilmEvidence(
  getClient: () => Promise<PrismaClient>,
  session: PersistedChatSession
): Promise<ReplayRecords> {
  const scope = { projectId: session.projectId, sessionId: session.id }
  const [reviews, jobs] = await Promise.all([
    new ReviewRepository(getClient).getReviewSummariesForProjectSession(
      scope.projectId,
      scope.sessionId
    ),
    new ComputeJobRepository(getClient).findByOwner(scope)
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
    jobs: jobs.map((j) => ({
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
  }
}
