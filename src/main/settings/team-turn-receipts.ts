import { createHash } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import {
  isTeamUsageRecordRef,
  isTeamUsageRequestId,
  MAX_TEAM_TURN_RECORDS,
  normalizeTeamServerUrl,
  type TeamTurnBilling
} from '../../shared/team'

export const teamUsageDeploymentKey = (serverUrl: string): string =>
  createHash('sha256').update(normalizeTeamServerUrl(serverUrl)).digest('hex')

export type TeamReceiptCapture = (
  headers: IncomingHttpHeaders
) => ((recordRef?: string) => void) | undefined

export const teamUsageRef = (
  deploymentKey: string | undefined,
  upstream: Response
): string | undefined => {
  const requestId = upstream.headers.get('x-request-id')
  if (upstream.ok && deploymentKey && isTeamUsageRequestId(requestId)) {
    return `${deploymentKey}:${requestId}`
  }
  return undefined
}

export const teamBillingForAcceptedResponse = (reference: unknown): TeamTurnBilling =>
  isTeamUsageRecordRef(reference)
    ? { recordRefs: [reference] }
    : { recordRefs: [], incomplete: true }

// One instance per transport generation. A request retains its original capture even if a
// later prompt for the same native session starts before the upstream response arrives.
export class TeamTurnReceipts {
  private readonly active = new Map<
    string,
    { recordRefs: Set<string>; pending: number; incomplete: boolean }
  >()

  begin = (sessionId: string): (() => TeamTurnBilling | undefined) => {
    const previous = this.active.get(sessionId)
    const capture = { recordRefs: new Set<string>(), pending: 0, incomplete: !!previous }
    if (previous) previous.incomplete = true
    this.active.set(sessionId, capture)
    return () => {
      if (this.active.get(sessionId) === capture) this.active.delete(sessionId)
      const incomplete = capture.incomplete || capture.pending > 0
      if (!capture.recordRefs.size && !incomplete) return undefined
      return {
        recordRefs: [...capture.recordRefs],
        ...(incomplete ? { incomplete: true } : {})
      }
    }
  }

  forHeaders(...names: string[]): TeamReceiptCapture {
    return (headers) =>
      this.admit(names.map((name) => headers[name]).find((value) => value !== undefined))
  }

  // CodeBuddy runs each conversation in its own process and serializes prompts on that connection.
  captureOnlyActive: TeamReceiptCapture = () => {
    if (this.active.size === 1) return this.admit(this.active.keys().next().value)
    for (const capture of this.active.values()) capture.incomplete = true
    return undefined
  }

  private admit(
    sessionId: string | string[] | undefined
  ): ((recordRef?: string) => void) | undefined {
    const capture = typeof sessionId === 'string' ? this.active.get(sessionId) : undefined
    if (!capture) return undefined
    capture.pending++
    return (recordRef) => {
      capture.pending--
      if (!recordRef) return
      if (capture.recordRefs.size < MAX_TEAM_TURN_RECORDS) capture.recordRefs.add(recordRef)
      else if (!capture.recordRefs.has(recordRef)) capture.incomplete = true
    }
  }
}
