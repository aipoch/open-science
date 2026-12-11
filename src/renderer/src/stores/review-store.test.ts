import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ReviewCheck, ReviewWithChecks, TurnScope } from '../../../shared/reviewer'
import {
  createInitialReviewState,
  selectProjectSessionReviewLoadError,
  selectProjectSessionReviewSnapshot,
  selectReviewRunsForMessage,
  useReviewStore
} from './review-store'

const emptyScope = (turnMessageId: string): TurnScope => ({
  turnMessageId,
  blocks: [],
  artifactVersionIds: []
})

// Builds a minimal-but-valid ReviewWithChecks; overrides win so tests can vary id/session/time.
const makeReview = (overrides: Partial<ReviewWithChecks> = {}): ReviewWithChecks => {
  const turnMessageId = overrides.turnMessageId ?? 'turn-1'
  return {
    id: 'review-1',
    projectId: 'project-1',
    sessionId: 'session-1',
    turnMessageId,
    scope: emptyScope(turnMessageId),
    lifecycle: 'complete',
    outcome: 'pass',
    model: 'test-model',
    reviewerLog: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    checks: [],
    ...overrides
  }
}

const makeCheck = (overrides: Partial<ReviewCheck> = {}): ReviewCheck => ({
  id: 'check-1',
  reviewId: 'review-1',
  status: 'fail',
  claim: 'the table has 33 rows',
  evidence: 'the artifact shows 12 rows',
  resolution: 'open',
  sortIndex: 0,
  reflagCount: 0,
  ...overrides
})

describe('review store', () => {
  // Reset the store so each assertion starts from an empty reviewsBySession map.
  beforeEach(() => {
    useReviewStore.setState(createInitialReviewState())
  })

  it('ignores a delayed push after newer loaded or pushed data', () => {
    const newer = makeReview({ updatedAt: 2001, lifecycle: 'complete' })
    useReviewStore.getState().handleReviewUpdate({ review: newer })
    useReviewStore
      .getState()
      .handleReviewUpdate({ review: makeReview({ updatedAt: 2000, lifecycle: 'running' }) })
    expect(useReviewStore.getState().getReviewsForSession(newer.sessionId)[0]?.lifecycle).toBe(
      'complete'
    )
  })

  it('keeps a terminal push over a running snapshot even when storage has a newer timestamp', async () => {
    const oldRunning = makeReview({ lifecycle: 'running', outcome: null, updatedAt: 3_000 })
    const failed = makeReview({ lifecycle: 'error', outcome: null, updatedAt: 2_000 })
    const otherSessionRunning = { ...oldRunning, sessionId: 'session-2' }
    const otherProjectRunning = { ...oldRunning, projectId: 'project-2' }
    const newRun = { ...oldRunning, id: 'review-2', createdAt: 3_000 }

    const store = useReviewStore.getState()
    store.handleReviewUpdate({ review: oldRunning })
    store.handleReviewUpdate({ review: otherSessionRunning })
    store.handleReviewUpdate({ review: otherProjectRunning })
    const getForSession = vi.fn().mockResolvedValue([oldRunning])
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })

    try {
      const loading = store.loadReviewsForSession('session-1', 'project-1')
      store.handleReviewUpdate({ review: failed })
      store.handleReviewUpdate({ review: newRun })

      await loading
      store.handleReviewUpdate({ review: oldRunning })
      store.handleReviewUpdate({ review: { ...failed, updatedAt: 4_000 } })

      expect(store.getReviewsForSession('session-1', 'project-1')).toEqual([
        newRun,
        { ...failed, updatedAt: 4_000 }
      ])
      expect(store.getReviewsForSession('session-2', 'project-1')).toEqual([otherSessionRunning])
      expect(store.getReviewsForSession('session-1', 'project-2')).toEqual([otherProjectRunning])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each(['push', 'history load'] as const)(
    'updates resumed fix-loop findings from a %s without regressing the terminal lifecycle',
    async (source) => {
      const withCheck = (check: ReviewCheck): Partial<ReviewWithChecks> => ({
        checks: [check],
        submittedChecks: [{ kind: 'new', submissionIndex: 0, check }]
      })
      const open = makeCheck()
      const stopped = makeCheck({ resolution: 'unaddressed', unaddressedTrigger: 'aborted' })
      const resolved = makeCheck({ resolution: 'resolved' })
      const running = makeReview({
        lifecycle: 'running',
        outcome: null,
        updatedAt: 2_000,
        ...withCheck(open)
      })
      const terminal = makeReview({ outcome: 'flagged', updatedAt: 2_000, ...withCheck(stopped) })
      const resumed = { ...running, updatedAt: 3_000, ...withCheck(resolved) }
      const getForSession = vi.fn().mockResolvedValue([running])
      vi.stubGlobal('window', { api: { reviewer: { getForSession } } })
      const store = useReviewStore.getState()
      const current = (): ReviewWithChecks | undefined =>
        store.getReviewForTurn('session-1', 'turn-1', 'project-1')

      try {
        store.handleReviewUpdate({ review: terminal })
        await store.loadReviewsForSession('session-1', 'project-1')
        expect(current()).toMatchObject({ lifecycle: 'complete', ...withCheck(stopped) })

        if (source === 'push') {
          store.handleReviewUpdate({ review: resumed })
        } else {
          getForSession.mockResolvedValueOnce([resumed])
          await store.loadReviewsForSession('session-1', 'project-1')
        }
        expect(current()).toMatchObject({
          lifecycle: 'complete',
          outcome: 'flagged',
          updatedAt: 3_000,
          ...withCheck(resolved)
        })

        store.handleReviewUpdate({ review: running })
        await store.loadReviewsForSession('session-1', 'project-1')
        expect(current()).toMatchObject({ lifecycle: 'complete', ...withCheck(resolved) })
      } finally {
        vi.unstubAllGlobals()
      }
    }
  )

  it('keeps newer resumed fix-loop findings when a terminal event arrives late', () => {
    const store = useReviewStore.getState()
    const resolved = makeCheck({ resolution: 'resolved' })
    store.handleReviewUpdate({
      review: makeReview({
        lifecycle: 'running',
        outcome: null,
        updatedAt: 3_000,
        checks: [resolved]
      })
    })
    store.handleReviewUpdate({
      review: makeReview({
        outcome: 'flagged',
        updatedAt: 2_000,
        checks: [makeCheck({ resolution: 'unaddressed', unaddressedTrigger: 'aborted' })]
      })
    })

    expect(store.getReviewForTurn('session-1', 'turn-1', 'project-1')).toMatchObject({
      lifecycle: 'complete',
      outcome: 'flagged',
      updatedAt: 3_000,
      checks: [resolved]
    })
  })

  it('reads a durable incomplete review on the first history load', async () => {
    const failed = makeReview({ lifecycle: 'error', outcome: null })
    const getForSession = vi.fn().mockResolvedValue([failed])
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })

    try {
      const store = useReviewStore.getState()
      await store.loadReviewsForSession('session-1', 'project-1')
      expect(store.getReviewForTurn('session-1', 'turn-1', 'project-1')).toEqual(failed)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('retains an unverified history marker across pushes and clears it on successful retry', async () => {
    const unverified = makeReview({ verificationUnavailable: true })
    const getForSession = vi
      .fn()
      .mockResolvedValueOnce([unverified])
      .mockResolvedValueOnce([makeReview({ stale: false, verificationUnavailable: false })])
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })
    await useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')
    expect(
      useReviewStore.getState().getReviewsForSession('session-1', 'project-1')[0]
    ).toMatchObject({ verificationUnavailable: true, outcome: 'pass' })
    useReviewStore.getState().handleReviewUpdate({ review: makeReview({ updatedAt: 2000 }) })
    expect(
      useReviewStore.getState().getReviewsForSession('session-1', 'project-1')[0]
        .verificationUnavailable
    ).toBe(true)
    await useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')
    expect(
      useReviewStore.getState().getReviewsForSession('session-1', 'project-1')[0]
    ).toMatchObject({ verificationUnavailable: false, stale: false, updatedAt: 2000 })
  })

  it('keeps a pushed reviewer log when a newer list summary omits it', async () => {
    const logged = makeReview({
      reviewerLog: [{ kind: 'message', text: 'captured action' }],
      updatedAt: 1_000
    })
    useReviewStore.getState().handleReviewUpdate({ review: logged })

    const summary = makeReview({
      reviewerLog: [],
      updatedAt: 2_000,
      lifecycle: 'complete',
      outcome: 'flagged'
    })
    const getForSession = vi.fn().mockResolvedValue([summary])
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })

    await useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')

    const [stored] = useReviewStore.getState().getReviewsForSession('session-1', 'project-1')
    expect(stored).toMatchObject({
      reviewerLog: [{ kind: 'message', text: 'captured action' }],
      lifecycle: 'complete',
      outcome: 'flagged',
      updatedAt: 2_000
    })
    vi.unstubAllGlobals()
  })

  it('keeps a pushed reviewer log when a delayed older push arrives', () => {
    const summary = makeReview({ reviewerLog: [], updatedAt: 2_000, lifecycle: 'complete' })
    useReviewStore.getState().handleReviewUpdate({ review: summary })

    useReviewStore.getState().handleReviewUpdate({
      review: makeReview({
        reviewerLog: [{ kind: 'message', text: 'late log' }],
        updatedAt: 1_000,
        lifecycle: 'running'
      })
    })

    const [stored] = useReviewStore.getState().getReviewsForSession('session-1', 'project-1')
    expect(stored).toMatchObject({
      reviewerLog: [{ kind: 'message', text: 'late log' }],
      lifecycle: 'complete',
      updatedAt: 2_000
    })
  })

  it('selects every Review Run by audited anchor with root fallback and deterministic history order', () => {
    const reviews = [
      makeReview({
        id: 'review-z',
        turnMessageId: 'chain-root',
        scope: emptyScope('audited-answer'),
        createdAt: 2_000
      }),
      makeReview({
        id: 'review-b',
        turnMessageId: 'audited-answer',
        scope: { ...emptyScope(''), turnMessageId: '' },
        createdAt: 1_000
      }),
      makeReview({
        id: 'review-a',
        turnMessageId: 'other-root',
        scope: emptyScope('audited-answer'),
        createdAt: 1_000
      }),
      makeReview({ id: 'unrelated', turnMessageId: 'other', createdAt: 500 })
    ]
    const reviewsBySession = { 'project-1\0session-1': reviews }

    expect(
      selectReviewRunsForMessage(reviewsBySession, 'project-1', 'session-1', 'audited-answer').map(
        (review) => review.id
      )
    ).toEqual(['review-a', 'review-b', 'review-z'])
  })

  it('falls back to the chain root when a non-empty scope anchor is absent from the visible graph', () => {
    const orphanedScope = makeReview({
      id: 'review-orphaned-scope',
      turnMessageId: 'visible-chain-root',
      scope: emptyScope('deleted-scope-anchor')
    })
    const reviewsBySession = { 'project-1\0session-1': [orphanedScope] }

    expect(
      selectReviewRunsForMessage(
        reviewsBySession,
        'project-1',
        'session-1',
        'visible-chain-root',
        new Set(['prompt-1', 'visible-chain-root'])
      ).map((review) => review.id)
    ).toEqual(['review-orphaned-scope'])
  })

  it('starts empty and returns [] for an unknown session', () => {
    expect(useReviewStore.getState().reviewsBySession).toEqual({})
    expect(useReviewStore.getState().getReviewsForSession('missing')).toEqual([])
  })

  it('distinguishes an unloaded session from a loaded empty review snapshot', () => {
    expect(selectProjectSessionReviewSnapshot({}, 'project-1', 'session-1', {})).toBeUndefined()
    expect(
      selectProjectSessionReviewSnapshot({ 'project-1\0session-1': [] }, 'project-1', 'session-1', {
        'project-1\0session-1': true
      })
    ).toEqual([])
  })

  it('stores a pushed review under its session id', () => {
    const review = makeReview({ checks: [makeCheck()] })
    useReviewStore.getState().handleReviewUpdate({ review })

    const stored = useReviewStore.getState().getReviewsForSession('session-1')
    expect(stored).toHaveLength(1)
    expect(stored[0]).toBe(review)
  })

  it('keeps push-only reviews provisional until persisted history loads', async () => {
    const pushed = makeReview({ id: 'pushed-newest', createdAt: 2_000, updatedAt: 2_000 })
    useReviewStore.getState().handleReviewUpdate({ review: pushed })

    const pushOnlyState = useReviewStore.getState()
    expect(
      selectProjectSessionReviewSnapshot(
        pushOnlyState.reviewsBySession,
        'project-1',
        'session-1',
        pushOnlyState.loadedReviewSessions
      )
    ).toBeUndefined()

    const persisted = makeReview({ id: 'persisted-older', createdAt: 1_000, updatedAt: 1_000 })
    const getForSession = vi.fn().mockResolvedValue([persisted])
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })

    await useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')

    const loadedState = useReviewStore.getState()
    expect(
      selectProjectSessionReviewSnapshot(
        loadedState.reviewsBySession,
        'project-1',
        'session-1',
        loadedState.loadedReviewSessions
      )?.map((review) => review.id)
    ).toEqual(['pushed-newest', 'persisted-older'])
    vi.unstubAllGlobals()
  })

  it('replaces a review with the same id instead of appending a duplicate', () => {
    const running = makeReview({ id: 'review-1', lifecycle: 'running', outcome: null })
    useReviewStore.getState().handleReviewUpdate({ review: running })

    const complete = makeReview({ id: 'review-1', lifecycle: 'complete', outcome: 'flagged' })
    useReviewStore.getState().handleReviewUpdate({ review: complete })

    const stored = useReviewStore.getState().getReviewsForSession('session-1')
    expect(stored).toHaveLength(1)
    expect(stored[0]?.lifecycle).toBe('complete')
    expect(stored[0]?.outcome).toBe('flagged')
  })

  it('keeps a session list ordered newest-first by createdAt', () => {
    const older = makeReview({ id: 'review-old', turnMessageId: 'turn-old', createdAt: 1_000 })
    const newer = makeReview({ id: 'review-new', turnMessageId: 'turn-new', createdAt: 2_000 })

    // Push the older one last to prove ordering is by createdAt, not insertion order.
    useReviewStore.getState().handleReviewUpdate({ review: newer })
    useReviewStore.getState().handleReviewUpdate({ review: older })

    const stored = useReviewStore.getState().getReviewsForSession('session-1')
    expect(stored.map((r) => r.id)).toEqual(['review-new', 'review-old'])
  })

  it('keeps reviews from different sessions isolated', () => {
    useReviewStore
      .getState()
      .handleReviewUpdate({ review: makeReview({ id: 'a', sessionId: 's1' }) })
    useReviewStore
      .getState()
      .handleReviewUpdate({ review: makeReview({ id: 'b', sessionId: 's2' }) })

    expect(
      useReviewStore
        .getState()
        .getReviewsForSession('s1')
        .map((r) => r.id)
    ).toEqual(['a'])
    expect(
      useReviewStore
        .getState()
        .getReviewsForSession('s2')
        .map((r) => r.id)
    ).toEqual(['b'])
  })

  it('finds the review for a specific turn', () => {
    useReviewStore
      .getState()
      .handleReviewUpdate({ review: makeReview({ id: 'a', turnMessageId: 'turn-a' }) })
    useReviewStore
      .getState()
      .handleReviewUpdate({ review: makeReview({ id: 'b', turnMessageId: 'turn-b' }) })

    expect(useReviewStore.getState().getReviewForTurn('session-1', 'turn-b')?.id).toBe('b')
    expect(useReviewStore.getState().getReviewForTurn('session-1', 'turn-missing')).toBeUndefined()
  })

  it('loads persisted reviews for a session from the IPC bridge', async () => {
    const persisted = [makeReview({ id: 'persisted-1' })]
    const getForSession = vi.fn().mockResolvedValue(persisted)
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })

    await useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')

    expect(getForSession).toHaveBeenCalledWith({
      projectId: 'project-1',
      appSessionId: 'session-1'
    })
    expect(
      useReviewStore
        .getState()
        .getReviewsForSession('session-1')
        .map((r) => r.id)
    ).toEqual(['persisted-1'])
    vi.unstubAllGlobals()
  })

  it('records load errors, preserves cached reviews, and clears the error after retry', async () => {
    const cached = makeReview({ id: 'cached-1' })
    useReviewStore.getState().handleReviewUpdate({ review: cached })
    const getForSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce([cached])
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(
      useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')
    ).resolves.toBeUndefined()
    const failedState = useReviewStore.getState()
    expect(failedState.getReviewsForSession('session-1').map((review) => review.id)).toEqual([
      'cached-1'
    ])
    expect(
      selectProjectSessionReviewLoadError(failedState.loadErrorsBySession, 'project-1', 'session-1')
    ).toBe('db down')
    expect(consoleError).toHaveBeenCalledWith('Failed to load review history:', expect.any(Error))

    await useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')
    expect(
      selectProjectSessionReviewLoadError(
        useReviewStore.getState().loadErrorsBySession,
        'project-1',
        'session-1'
      )
    ).toBeUndefined()
    consoleError.mockRestore()
    vi.unstubAllGlobals()
  })

  it('keeps pushed finding data on an equal-timestamp load but still applies the load stale flag', async () => {
    // A fix loop resolved a finding and pushed it. A focus-load, mid-flight, holds the OLDER snapshot
    // (finding still open) at the SAME updatedAt (the concerning case) but freshly computed stale=true.
    const resolvedCheck = makeCheck({ id: 'c1', resolution: 'resolved' })
    const pushed = makeReview({
      id: 'review-1',
      updatedAt: 1_000,
      checks: [resolvedCheck],
      stale: false
    })
    useReviewStore.getState().handleReviewUpdate({ review: pushed })

    const staleSnapshot = [
      makeReview({
        id: 'review-1',
        updatedAt: 1_000,
        checks: [makeCheck({ id: 'c1', resolution: 'open' })],
        stale: true
      })
    ]
    const getForSession = vi.fn().mockResolvedValue(staleSnapshot)
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })

    await useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')

    const stored = useReviewStore.getState().getReviewsForSession('session-1')
    // Finding data is NOT reverted (still resolved), but the freshly-computed stale flag is applied.
    expect(stored[0]?.checks[0]?.resolution).toBe('resolved')
    expect(stored[0]?.stale).toBe(true)
    vi.unstubAllGlobals()
  })

  it('keeps the pushed submitted assessment when an equal-timestamp reload is older', async () => {
    const sourceCheck = makeCheck({ id: 'source-finding', reviewId: 'source-review' })
    const submittedChecks = [
      {
        kind: 'tracked' as const,
        submissionIndex: 0,
        sourceFindingId: sourceCheck.id,
        dispositionOutcome: 'resolved' as const,
        assessment: {
          status: 'pass' as const,
          claim: 'Round 3 corrected the row count',
          evidence: 'Round 3 observed 33 rows.',
          sortIndex: 0
        },
        sourceCheck
      }
    ]
    useReviewStore.getState().handleReviewUpdate({
      review: makeReview({ id: 'assessment-review', updatedAt: 2_000, submittedChecks })
    })
    const getForSession = vi.fn().mockResolvedValue([
      makeReview({
        id: 'assessment-review',
        updatedAt: 2_000,
        stale: true,
        submittedChecks: [
          {
            ...submittedChecks[0]!,
            dispositionOutcome: 'still_open',
            assessment: {
              status: 'fail',
              claim: 'Round 2 still had the mismatch',
              evidence: 'Round 2 observed 12 rows.',
              sortIndex: 0
            }
          }
        ]
      })
    ])
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })

    await useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')

    expect(
      useReviewStore.getState().getReviewsForSession('session-1', 'project-1')[0]?.submittedChecks
    ).toEqual(submittedChecks)
    expect(useReviewStore.getState().getReviewsForSession('session-1', 'project-1')[0]?.stale).toBe(
      true
    )
    vi.unstubAllGlobals()
  })

  it('does not let a stale load overwrite a newer review delivered by a push', async () => {
    // A push completes the review while a slow focus-load is mid-flight holding an older snapshot.
    useReviewStore.getState().handleReviewUpdate({
      review: makeReview({ id: 'review-1', lifecycle: 'complete', updatedAt: 2_000 })
    })

    const staleSnapshot = [
      makeReview({ id: 'review-1', lifecycle: 'running', outcome: null, updatedAt: 1_000 })
    ]
    const getForSession = vi.fn().mockResolvedValue(staleSnapshot)
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })

    await useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')

    // The newer pushed review (updatedAt 2000, complete) survives the merge.
    const stored = useReviewStore.getState().getReviewsForSession('session-1')
    expect(stored).toHaveLength(1)
    expect(stored[0]?.lifecycle).toBe('complete')
    expect(stored[0]?.updatedAt).toBe(2_000)
    vi.unstubAllGlobals()
  })

  it('a plain push inherits the current outdated flag instead of dropping it', async () => {
    // The review is flagged stale (a load computed it). A later push (e.g. a fix-loop finding change)
    // carries no stale value — it must not silently clear the known outdated marker.
    useReviewStore
      .getState()
      .handleReviewUpdate({ review: makeReview({ id: 'review-1', stale: true }) })

    useReviewStore.getState().handleReviewUpdate({
      review: makeReview({ id: 'review-1', checks: [makeCheck()], stale: undefined })
    })

    expect(useReviewStore.getState().getReviewsForSession('session-1')[0]?.stale).toBe(true)
  })

  it('a newer load that failed to recompute staleness keeps the existing outdated flag', async () => {
    useReviewStore
      .getState()
      .handleReviewUpdate({ review: makeReview({ id: 'review-1', updatedAt: 1_000, stale: true }) })

    // Newer payload, but stale could not be recomputed (undefined) — must inherit the current true.
    const newerButUncomputed = [makeReview({ id: 'review-1', updatedAt: 2_000, stale: undefined })]
    const getForSession = vi.fn().mockResolvedValue(newerButUncomputed)
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })

    await useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')

    const stored = useReviewStore.getState().getReviewsForSession('session-1')
    expect(stored[0]?.updatedAt).toBe(2_000)
    expect(stored[0]?.stale).toBe(true)
    vi.unstubAllGlobals()
  })

  it('a load that recomputed not-stale clears an existing outdated flag', async () => {
    // The other half of three-state merging: an explicit false (a load that successfully recomputed
    // and found the review is no longer outdated) must CLEAR a known stale=true, not just inherit it.
    useReviewStore
      .getState()
      .handleReviewUpdate({ review: makeReview({ id: 'review-1', updatedAt: 1_000, stale: true }) })

    const recomputedNotStale = [makeReview({ id: 'review-1', updatedAt: 2_000, stale: false })]
    const getForSession = vi.fn().mockResolvedValue(recomputedNotStale)
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })

    await useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')

    const stored = useReviewStore.getState().getReviewsForSession('session-1')
    expect(stored[0]?.stale).toBe(false)
    vi.unstubAllGlobals()
  })

  it('dedupes concurrent loads for the same session', async () => {
    let resolveLoad: ((value: ReviewWithChecks[]) => void) | undefined
    const getForSession = vi.fn().mockReturnValue(
      new Promise<ReviewWithChecks[]>((resolve) => {
        resolveLoad = resolve
      })
    )
    vi.stubGlobal('window', { api: { reviewer: { getForSession } } })

    const first = useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')
    const second = useReviewStore.getState().loadReviewsForSession('session-1', 'project-1')

    resolveLoad?.([makeReview({ id: 'r' })])
    await Promise.all([first, second])

    // The in-flight guard drops the overlapping second call.
    expect(getForSession).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })
})
