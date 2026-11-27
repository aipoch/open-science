import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createTwoFilesPatch } from 'diff'

import { AgentMarkdown } from '@/components/streamdown/AgentMarkdown'
import { ErrorNotice } from '@/components/error-notice'
import { Button } from '@/components/ui/button'
import { DiffViewer } from '@/components/diff-viewer'

import { diffManuscriptProposal, type ManuscriptProposal } from './manuscript-proposal'

type ManuscriptProposalReviewProps = {
  proposal: ManuscriptProposal
  onAccept?: (proposalId: string) => void | Promise<void>
  onReject?: (proposalId: string) => void | Promise<void>
  onDismiss?: (proposalId: string) => void
  notice?: string
  accepting?: boolean
}

export const ManuscriptProposalReview = ({
  proposal,
  onAccept,
  onReject,
  onDismiss,
  notice,
  accepting = false
}: ManuscriptProposalReviewProps): React.JSX.Element => {
  const { t } = useTranslation()
  const [view, setView] = useState<'preview' | 'diff'>('diff')
  const patch = useMemo(
    () =>
      createTwoFilesPatch(
        proposal.target.name,
        proposal.target.name,
        proposal.base.content,
        proposal.proposedContent,
        t('Current version'),
        t('Review')
      ),
    [proposal.base.content, proposal.proposedContent, proposal.target.name, t]
  )
  const lines = useMemo(
    () => diffManuscriptProposal(proposal.base.content, proposal.proposedContent),
    [proposal.base.content, proposal.proposedContent]
  )
  const added = lines.filter((line) => line.kind === 'added').length
  const removed = lines.filter((line) => line.kind === 'removed').length

  return (
    <section
      className="mb-3 min-h-0 overflow-hidden rounded-md border border-border-300/70 bg-bg-000"
      aria-label={t('Review')}
      data-manuscript-proposal=""
    >
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border-300/70 px-3 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs text-text-100">
            <span className="font-medium text-text-000">{t('Agent')}</span>
            <span aria-hidden="true">·</span>
            <span className="break-all">{proposal.target.name}</span>
            {proposal.base.versionId ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="break-all">
                  {t('Version {{version}}', { version: proposal.base.versionId })}
                </span>
              </>
            ) : null}
          </div>
          {proposal.summary ? (
            <p className="mt-1 text-sm text-text-000">{proposal.summary}</p>
          ) : null}
          <p className="mt-1 text-xs text-text-100">
            <span className="text-diff-added-foreground">+{added}</span>{' '}
            <span className="text-diff-removed-foreground">−{removed}</span>
          </p>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={accepting}
            onClick={() => void (onReject ?? onDismiss)?.(proposal.id)}
          >
            {onReject ? t('Reject') : t('Dismiss')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={accepting || !onAccept}
            onClick={() => void onAccept?.(proposal.id)}
          >
            {t('Accept')}
          </Button>
        </div>
      </header>
      {notice && <ErrorNotice inline role="alert" title={notice} />}
      <div className="flex items-center gap-1 border-b border-border-300/70 px-2 py-1">
        <Button
          type="button"
          variant={view === 'diff' ? 'secondary' : 'ghost'}
          size="sm"
          aria-pressed={view === 'diff'}
          onClick={() => setView('diff')}
        >
          {t('Review')}
        </Button>
        <Button
          type="button"
          variant={view === 'preview' ? 'secondary' : 'ghost'}
          size="sm"
          aria-pressed={view === 'preview'}
          onClick={() => setView('preview')}
        >
          {t('Preview')}
        </Button>
      </div>
      {view === 'preview' ? (
        <div className="max-h-80 overflow-auto px-4 py-3" data-manuscript-proposal-preview="">
          <AgentMarkdown content={proposal.proposedContent} allowMedia={false} />
        </div>
      ) : (
        <div data-manuscript-proposal-diff="">
          <DiffViewer
            name={proposal.target.name}
            patch={patch}
            language="markdown"
            defaultOpen
            unavailable={t('No text changes.')}
          />
        </div>
      )}
    </section>
  )
}
