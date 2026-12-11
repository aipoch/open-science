// Renderer-side store for reviewer state. Backed by SQLite (via IPC) and updated by push events
// from the main process as review lifecycle/checks change.

import { create } from 'zustand'

import type { ReviewWithChecks, ReviewUpdateEvent } from '../../../shared/reviewer'

type ReviewStoreData = {
  // Map from projectId + sessionId to that session's reviews (newest first).
  reviewsBySession: Record<string, ReviewWithChecks[]>
  // Successful history loads, tracked separately because a push can create a provisional review list.
  loadedReviewSessions: Record<string, boolean>
  loadErrorsBySession: Record<string, string>
}

type ReviewStore = ReviewStoreData & {
  // Load existing reviews for a session from the DB at startup.
  loadReviewsForSession: (sessionId: string, projectId?: string) => Promise<void>
  // Handle a push event from the main process (lifecycle/checks updated).
  handleReviewUpdate: (event: ReviewUpdateEvent) => void
  // Returns the reviews for a session, newest-first.
  getReviewsForSession: (sessionId: string, projectId?: string) => ReviewWithChecks[]
  // Returns the most recent review for a given turn (by turnMessageId), if any.
  getReviewForTurn: (
    sessionId: string,
    turnMessageId: string,
    projectId?: string
  ) => ReviewWithChecks | undefined
}

const mergeReviewVersion = (
  current: ReviewWithChecks,
  incoming: ReviewWithChecks,
  preferIncomingAtSameTime: boolean
): ReviewWithChecks => {
  const currentIsRunning = current.lifecycle === 'running'
  const incomingIsRunning = incoming.lifecycle === 'running'
  if (currentIsRunning !== incomingIsRunning) {
    const terminal = currentIsRunning ? incoming : current
    const running = currentIsRunning ? current : incoming
    // A resumed fix loop can update saved findings on the original row while its stored lifecycle
    // still says "running". Keep the newer results and the terminal lifecycle in either arrival order.
    if (
      terminal.lifecycle === 'complete' &&
      terminal.outcome === 'flagged' &&
      running.updatedAt > terminal.updatedAt &&
      running.checks.some((check) => check.status === 'warn' || check.status === 'fail')
    ) {
      return {
        ...running,
        lifecycle: terminal.lifecycle,
        outcome: terminal.outcome,
        errorMessage: terminal.errorMessage
      }
    }
    return terminal
  }
  const timeDifference = incoming.updatedAt - current.updatedAt
  return timeDifference > 0 || (timeDifference === 0 && preferIncomingAtSameTime)
    ? incoming
    : current
}

// Inserts or replaces a review in the list by id, keeping the list in createdAt desc order. `stale` is
// transient (never sent by a push and only computed on load), so a same-id update that doesn't carry an
// explicit stale result inherits the current one — otherwise a plain reviewer:updated push would drop a
// known "outdated" flag. An explicit false (a load that computed not-stale) still wins via ??.
const upsertReview = (
  reviews: ReviewWithChecks[],
  updated: ReviewWithChecks
): ReviewWithChecks[] => {
  const current = reviews.find((r) => r.id === updated.id)
  const base = current ? mergeReviewVersion(current, updated, true) : updated
  if (current && base === current) {
    // A delayed push may still be the only copy carrying the captured log after a newer list load
    // (which intentionally omits it). Keep the newer review data without discarding that log.
    if (current.reviewerLog.length === 0 && updated.reviewerLog.length > 0) {
      return reviews.map((review) =>
        review.id === current.id ? { ...current, reviewerLog: updated.reviewerLog } : review
      )
    }
    return reviews
  }
  const merged = current
    ? {
        ...base,
        // List loads omit the log; never let an empty copy erase one already received from a push.
        reviewerLog: updated.reviewerLog.length === 0 ? current.reviewerLog : updated.reviewerLog,
        stale: updated.stale ?? current.stale,
        verificationUnavailable: updated.verificationUnavailable ?? current.verificationUnavailable
      }
    : updated
  const without = reviews.filter((r) => r.id !== updated.id)
  return [merged, ...without].sort((a, b) => b.createdAt - a.createdAt)
}

// Merges a freshly-loaded snapshot into the existing list. A focus-triggered load reads a DB snapshot
// and then does slow scope hashing; meanwhile a push (e.g. a fix-loop resolving a finding) can update
// the store. A load carries two kinds of information that must be merged differently:
//   - review/finding data: the same version rules as pushes, but a load with the same updatedAt
//     never replaces findings already in the store.
//   - the `stale` flag: applied whenever the load actually COMPUTED it (an explicit boolean), even when
//     the load isn't newer — that's how a focus reload surfaces an edit to an otherwise-unchanged
//     review, and it only sets the flag on the retained review (never reverts finding data). A load that
//     could NOT compute staleness leaves it undefined; that is ignored so it can't clear a known flag.
// New reviews the snapshot didn't include (a just-created one) are preserved.
const mergeLoadedReviews = (
  existing: ReviewWithChecks[],
  loaded: ReviewWithChecks[]
): ReviewWithChecks[] => {
  const byId = new Map(existing.map((review) => [review.id, review]))
  for (const review of loaded) {
    const current = byId.get(review.id)
    if (!current) {
      byId.set(review.id, review)
      continue
    }
    // `stale` is only meaningful when this load actually COMPUTED it (an explicit boolean); a load that
    // failed to recompute leaves it undefined and must inherit the current flag — otherwise it would
    // clear a known outdated marker. This holds on BOTH branches, so even a newer payload with a failed
    // recompute keeps the existing stale rather than replacing it with undefined.
    const stale = review.stale ?? current.stale
    const base = mergeReviewVersion(current, review, false)
    // The list projection omits the log. A newer summary must still inherit the log already held
    // for this Review (from a push or an earlier full load) instead of replacing it with [].
    const reviewerLog =
      review.reviewerLog.length === 0 && current.reviewerLog.length > 0
        ? current.reviewerLog
        : review.reviewerLog
    const verificationUnavailable =
      review.verificationUnavailable ?? current.verificationUnavailable
    byId.set(
      review.id,
      base.stale === stale &&
        base.verificationUnavailable === verificationUnavailable &&
        base.reviewerLog === reviewerLog
        ? base
        : { ...base, reviewerLog, stale, verificationUnavailable }
    )
  }
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt)
}

export const createInitialReviewState = (): ReviewStoreData => ({
  reviewsBySession: {},
  loadedReviewSessions: {},
  loadErrorsBySession: {}
})

// Session ids with a load in flight, so repeated focus events don't launch overlapping loads. Kept
// outside the store (transient control state, not rendered) and cleared in loadReviewsForSession.
const loadsInFlight = new Set<string>()
const reviewSessionKey = (projectId: string, sessionId: string): string =>
  `${projectId}\0${sessionId}`
const EMPTY_REVIEWS: ReviewWithChecks[] = []

// Reactive consumers must select the scoped review array itself instead of selecting one of the
// store's stable query functions. That gives Zustand a value whose identity changes when a reviewer
// push updates this Project + Session, while keeping unrelated Sessions from causing a render.
export const selectProjectSessionReviews = (
  reviewsBySession: Record<string, ReviewWithChecks[]>,
  projectId: string | undefined,
  sessionId: string | undefined
): ReviewWithChecks[] => {
  if (!sessionId) return EMPTY_REVIEWS
  return reviewsBySession[reviewSessionKey(projectId ?? '', sessionId)] ?? EMPTY_REVIEWS
}

// Unlike selectProjectSessionReviews, this preserves the distinction between a Session that has
// loaded an empty review snapshot and one that only has provisional reviews delivered by a push.
export const selectProjectSessionReviewSnapshot = (
  reviewsBySession: Record<string, ReviewWithChecks[]>,
  projectId: string | undefined,
  sessionId: string | undefined,
  loadedReviewSessions: Record<string, boolean>
): ReviewWithChecks[] | undefined => {
  if (!sessionId) return undefined
  const key = reviewSessionKey(projectId ?? '', sessionId)
  if (loadedReviewSessions[key] !== true) return undefined
  return reviewsBySession[key] ?? EMPTY_REVIEWS
}

export const selectProjectSessionReviewLoadError = (
  loadErrorsBySession: Record<string, string>,
  projectId: string | undefined,
  sessionId: string | undefined
): string | undefined => {
  if (!sessionId) return undefined
  return loadErrorsBySession[reviewSessionKey(projectId ?? '', sessionId)]
}

export const selectReviewRunsForMessage = (
  reviewsBySession: Record<string, ReviewWithChecks[]>,
  projectId: string | undefined,
  sessionId: string | undefined,
  messageId: string,
  availableMessageIds?: ReadonlySet<string>
): readonly ReviewWithChecks[] =>
  selectProjectSessionReviews(reviewsBySession, projectId, sessionId)
    .filter((review) => {
      const scopeAnchor = review.scope.turnMessageId
      const auditedAnchor =
        typeof scopeAnchor === 'string' &&
        scopeAnchor.trim().length > 0 &&
        (!availableMessageIds || availableMessageIds.has(scopeAnchor))
          ? scopeAnchor
          : review.turnMessageId
      return auditedAnchor === messageId
    })
    .sort((left, right) =>
      left.createdAt !== right.createdAt
        ? left.createdAt - right.createdAt
        : left.id < right.id
          ? -1
          : left.id > right.id
            ? 1
            : 0
    )

export const useReviewStore = create<ReviewStore>((set, get) => ({
  ...createInitialReviewState(),

  loadReviewsForSession: async (sessionId: string, projectId = '') => {
    // Dedup concurrent loads for the same session: focus can fire repeatedly, and each load runs slow
    // scope hashing in main — overlapping loads would amplify that and race each other back.
    const key = reviewSessionKey(projectId, sessionId)
    if (loadsInFlight.has(key)) return
    loadsInFlight.add(key)
    try {
      const reviews = (await window.api.reviewer.getForSession({
        projectId,
        appSessionId: sessionId
      })) as ReviewWithChecks[]
      // Merge (not replace): a slow load must not overwrite a newer review a push delivered meanwhile.
      set((state) => {
        const loadErrorsBySession = { ...state.loadErrorsBySession }
        delete loadErrorsBySession[key]
        return {
          reviewsBySession: {
            ...state.reviewsBySession,
            [key]: mergeLoadedReviews(state.reviewsBySession[key] ?? [], reviews)
          },
          loadedReviewSessions: {
            ...state.loadedReviewSessions,
            [key]: true
          },
          loadErrorsBySession
        }
      })
    } catch (error) {
      console.error('Failed to load review history:', error)
      const message = error instanceof Error ? error.message : String(error)
      set((state) => ({
        loadErrorsBySession: {
          ...state.loadErrorsBySession,
          [key]: message
        }
      }))
    } finally {
      loadsInFlight.delete(key)
    }
  },

  handleReviewUpdate: (event: ReviewUpdateEvent) => {
    const { review } = event
    const key = reviewSessionKey(review.projectId, review.sessionId)
    set((state) => ({
      reviewsBySession: {
        ...state.reviewsBySession,
        [key]: upsertReview(state.reviewsBySession[key] ?? [], review)
      }
    }))
  },

  getReviewsForSession: (sessionId: string, projectId?: string) =>
    projectId !== undefined
      ? selectProjectSessionReviews(get().reviewsBySession, projectId, sessionId)
      : Object.values(get().reviewsBySession)
          .flat()
          .filter((review) => review.sessionId === sessionId)
          .sort((left, right) => right.createdAt - left.createdAt),

  getReviewForTurn: (sessionId: string, turnMessageId: string, projectId?: string) =>
    get()
      .getReviewsForSession(sessionId, projectId)
      .find((review) => review.turnMessageId === turnMessageId)
}))
