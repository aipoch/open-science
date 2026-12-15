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
// This only identifies a human continuation. The original draft owner must still match.
const humanContinuation = Symbol('humanContinuation')
export const markHumanContinuation = (request: AcpPromptRequest): void => {
  Object.assign(request, { [humanContinuation]: true })
}

export const isHumanContinuation = (request: AcpPromptRequest): boolean =>
  (request as { [humanContinuation]?: boolean })[humanContinuation] === true
