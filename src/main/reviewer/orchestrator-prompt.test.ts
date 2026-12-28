// Unit tests for the isolated reviewer prompt: it advertises only the scope-bounded MCP evidence tools,
// carries no executable bootstrap/secret, and binds fix-loop dispositions to stable finding ids.

import { describe, expect, it } from 'vitest'

import { buildReviewerPrompt } from './orchestrator'
import { INITIAL_REVIEW_CHECKABILITY_GUIDANCE } from './rubric'
import type { ReviewCheck, TurnScope } from '../../shared/reviewer'

const scope: TurnScope = {
  turnMessageId: 'msg-1',
  blocks: [
    { id: 'message:msg-1', kind: 'message', sourceId: 'msg-1', blockIndex: 0, contentHash: 'h' }
  ],
  artifactVersionIds: []
}

describe('buildReviewerPrompt — isolated evidence access', () => {
  it('uses the session tool list and asks for a structured submission', () => {
    const prompt = buildReviewerPrompt(scope, 'initial')

    expect(prompt).toContain('If needed, use the session-local tool')
    expect(prompt).toContain(
      'Read the audited turn, apply the review rubric, and submit your checks through submit_findings.'
    )
    expect(prompt).not.toContain('call submit_findings once')
    expect(prompt).not.toContain('http://')
    expect(prompt).not.toContain('Bearer')
    expect(prompt).not.toContain('```python')
    expect(prompt).toContain('Do not use Bash')
  })

  it('lists work product versions separately from source documents', () => {
    const sourceDocumentVersionIds = ['source-1']
    const withProducts = buildReviewerPrompt(
      { ...scope, artifactVersionIds: ['work-1'], sourceDocumentVersionIds },
      'initial'
    )
    const withoutProducts = buildReviewerPrompt({ ...scope, sourceDocumentVersionIds }, 'initial')

    expect(withProducts).toContain('Work product version IDs: work-1')
    expect(withoutProducts).toContain('No work products in this turn.')
    expect(withProducts).not.toContain('source-1')
    expect(withoutProducts).not.toContain('source-1')
  })

  it('requires every fix-loop finding to be dispositioned by stable id', () => {
    const tracked: ReviewCheck[] = [
      {
        id: 'finding-stable-1',
        reviewId: 'review-1',
        status: 'fail',
        resolution: 'open',
        claim: 'The count is wrong',
        evidence: 'Output says 3',
        sortIndex: 0,
        reflagCount: 0
      }
    ]
    const prompt = buildReviewerPrompt(scope, 'tracked', tracked)

    expect(prompt).toContain('sourceFindingId')
    expect(prompt).toContain('finding-stable-1')
    expect(prompt).toContain('exactly once')
    expect(prompt).not.toMatch(/tracked\s+tracked/u)
  })

  it('distinguishes pure greetings from mixed messages with checkable claims', () => {
    const prompt = buildReviewerPrompt(scope, 'initial')

    expect(prompt).toContain(INITIAL_REVIEW_CHECKABILITY_GUIDANCE)
    expect(prompt).toMatch(/do not create a pass check merely because you read the turn/i)
  })

  it('keeps tracked mode strict even when the tracked check set is empty', () => {
    const prompt = buildReviewerPrompt(scope, 'tracked', [])

    expect(prompt).toContain('tracked re-review')
    expect(prompt).toContain('non-empty checks array')
    expect(prompt).not.toContain(INITIAL_REVIEW_CHECKABILITY_GUIDANCE)
  })
})
