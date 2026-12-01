import { renderSpecialistIdentity } from '../../shared/agent-context/primary-system'
import type { SpecialistView } from '../../shared/specialist'

// The profile specializes the common Agent identity. Capability enforcement remains authoritative.
const buildSpecialistIdentity = (profile: SpecialistView): string => {
  const systemPrompt = profile.systemPrompt.trim()
  return systemPrompt ? renderSpecialistIdentity({ name: profile.name, systemPrompt }) : ''
}

// Builds the system-prompt APPEND text for Claude Code (preset 'claude_code', append mode).
// Returns an empty string when there is nothing to inject (no systemPrompt set).
export const buildSpecialistIdentityAppend = (profile: SpecialistView): string => {
  return buildSpecialistIdentity(profile)
}

// Builds the per-turn prompt prefix for frameworks other than Claude Code.
// Returns an empty string when there is nothing to inject (no systemPrompt set).
export const buildSpecialistIdentityPrefix = (profile: SpecialistView): string => {
  return buildSpecialistIdentity(profile)
}
