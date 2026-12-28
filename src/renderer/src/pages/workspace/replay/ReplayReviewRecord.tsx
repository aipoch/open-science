import { memo, useState } from 'react'
import type { ReviewWithChecks } from '../../../../../shared/reviewer'
import { SessionReviewerPanel } from '../SessionReviewerPanel'
import { WorkspaceActivityGroupSurface } from '../WorkspaceTranscriptSurface'
import { useReplayTranslation } from './replay-presentation'

// The replay detail reads saved evidence and can return to its source conversation.
export const ReplayReviewRecord = memo(function ReplayReviewRecord({
  review,
  showResults,
  onBackToConversation
}: {
  review: ReviewWithChecks
  showResults: boolean
  onBackToConversation?: () => void
}): React.JSX.Element {
  const { t } = useReplayTranslation()
  const [expanded, setExpanded] = useState(false)
  return (
    <div data-replay-review={review.id} className="min-w-0">
      <WorkspaceActivityGroupSurface
        animate={false}
        title={t('Session Reviewer')}
        meta={
          showResults
            ? review.outcome === 'pass'
              ? t('No issues found')
              : review.outcome === 'flagged' ||
                  (review.submittedChecks?.length ?? review.checks.length) > 0
                ? t('Issues found')
                : t('Review incomplete')
            : t('Reconstructed activity')
        }
        isExpanded={expanded}
        onToggle={() => setExpanded((value) => !value)}
      >
        {showResults ? (
          <SessionReviewerPanel
            review={review}
            activeFindingId={undefined}
            historical
            onBackToConversation={onBackToConversation}
          />
        ) : (
          <p className="p-3 text-xs text-text-300">
            {t('Recorded results appear later in the replay.')}
          </p>
        )}
      </WorkspaceActivityGroupSurface>
    </div>
  )
})
