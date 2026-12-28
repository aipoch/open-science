import type { PrismaClient } from '@prisma/client'
import type { ReplayRecords } from '@aipoch/research-film'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { ReviewRepository } from '../reviewer/repository'
import type { ReadSessionJobHistory } from '../compute/job-repository'

export async function readFilmEvidence(
  getClient: () => Promise<PrismaClient>,
  session: PersistedChatSession,
  readJobs: ReadSessionJobHistory
): Promise<ReplayRecords> {
  const scope = { projectId: session.projectId, sessionId: session.id }
  const [reviews, jobs] = await Promise.all([
    new ReviewRepository(getClient).getReviewSummariesForProjectSession(
      scope.projectId,
      scope.sessionId
    ),
    readJobs(session)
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
      id: j.id,
      status: j.status,
      text: JSON.stringify({
        command: j.command,
        stdout: j.stdout,
        stderr: j.stderr,
        exitCode: j.exitCode,
        error: j.error,
        unavailable: j.protectedContentUnavailable || undefined
      }),
      producerRunId: j.producerRunId,
      recordedAt: j.createdAt
    }))
  }
}
