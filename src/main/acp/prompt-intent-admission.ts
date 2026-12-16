import type { AcpPromptRequest } from '../../shared/acp'
import { canSatisfyHumanApproval, type CallerContext } from '../caller-context'

export function admitPromptIntent(
  intent: AcpPromptRequest['turnIntent'],
  caller: CallerContext
): AcpPromptRequest['turnIntent'] {
  if (intent === 'plan-first') return intent
  if (intent === 'create-skill' || intent === 'resume-skill') {
    return canSatisfyHumanApproval(caller) ? intent : undefined
  }
  return undefined
}

// Survives Main's request copies, but cannot be supplied via IPC or provider text.
// Keep the original caller until the workflow has matched a CodeBuddy draft.
const humanContinuation = Symbol('humanContinuation')
type ContinuationCaller = { assertCurrent(): void }
export const markHumanContinuation = (
  request: AcpPromptRequest,
  caller?: ContinuationCaller
): void => {
  Object.assign(request, { [humanContinuation]: caller ?? true })
}

export const admitDraftContinuation = (request: AcpPromptRequest): boolean => {
  const caller = (request as { [humanContinuation]?: true | ContinuationCaller })[humanContinuation]
  if (!caller) return false
  if (caller !== true) caller.assertCurrent()
  return true
}
