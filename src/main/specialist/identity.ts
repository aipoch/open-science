// Builds framework-neutral identity injection text from a Specialist Profile's systemPrompt.
// The profile specializes the common Open-Science Agent identity. Capability enforcement remains
// separate and authoritative.

import { renderSpecialistIdentity } from '../../shared/agent-context/primary-system'
import type { SpecialistView } from '../../shared/specialist'

const buildSpecialistIdentity = (profile: SpecialistView): string => {
  const systemPrompt = profile.systemPrompt.trim()
  return systemPrompt ? renderSpecialistIdentity({ name: profile.name, systemPrompt }) : ''
}

// Builds the system-prompt APPEND text for Claude Code (preset 'claude_code', append mode).
// Returns an empty string when there is nothing to inject (no systemPrompt set).
export const buildSpecialistIdentityAppend = (profile: SpecialistView): string => {
  return buildSpecialistIdentity(profile)
}

// Builds the per-turn PROMPT PREFIX text for Codex and OpenCode (no session-meta append channel).
// Returns an empty string when there is nothing to inject (no systemPrompt set).
export const buildSpecialistIdentityPrefix = (profile: SpecialistView): string => {
  return buildSpecialistIdentity(profile)
}
