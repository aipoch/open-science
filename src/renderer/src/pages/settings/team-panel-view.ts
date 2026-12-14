import type { TeamConnectionState, TeamErrorCode } from '../../../../shared/team'

// Renderer-side presentation helpers for the Team panel. Kept outside the component so the panel file
// only exports React components (react-refresh) and so these mappings can be reused by tests.

const TEAM_STATUS_LABEL_KEYS: Record<TeamConnectionState, string> = {
  unconfigured: 'Not configured',
  signedOut: 'Not signed in',
  signingIn: 'Waiting for browser confirmation…',
  authenticated: 'Signed in',
  expired: 'Session expired — sign in again',
  unreachable: 'Connection failed',
  blocked: 'team access blocked'
}

export const teamStatusLabelKey = (state: TeamConnectionState): string =>
  TEAM_STATUS_LABEL_KEYS[state]

const TEAM_ERROR_COPY_KEYS: Record<TeamErrorCode, string> = {
  'server-url-missing': 'Enter a team server address.',
  'server-url-invalid': 'team server address must be a valid HTTP or HTTPS URL.',
  'server-url-insecure': 'Use HTTPS for a team server that is not on this computer.',
  'server-url-credentials': 'Remove credentials from the team server address.',
  'server-url-query': 'team server address must not include query parameters or fragments.',
  cancelled: 'team sign-in was cancelled.',
  expired: 'The sign-in request expired. Start sign-in again.',
  unauthorized: 'team sign-in failed. Try again.',
  'license-inactive': 'Your team license is inactive.',
  'seat-required': 'A team seat is required for this account.',
  'org-inactive': 'Your team is inactive.',
  'account-disabled': 'This account is disabled.',
  'device-limit':
    'This account already uses the maximum number of team devices. Choose a device to replace in the browser, then retry.',
  'rate-limited': 'Too many team requests. Try again in a moment.',
  timeout: 'The team server took too long to respond. Check your connection and try again.',
  'server-error':
    'The team server returned an error. Try again shortly. If the problem persists, contact your team administrator.',
  network:
    'Could not connect to the team server. Check the server address and your network connection, then try again.',
  'invalid-response':
    'The team server returned an unexpected response. Check the server address or ask your team administrator to verify the service.',
  unknown: 'Could not complete the team request. Try again.'
}

export const teamErrorCopyKey = (code: TeamErrorCode): string => TEAM_ERROR_COPY_KEYS[code]

const TEAM_PROTOCOL_LABELS: Record<string, string> = {
  'chat-completions': 'Chat Completions',
  responses: 'Responses',
  messages: 'Anthropic Messages',
  gemini: 'Gemini'
}

// Protocol labels are technical identifiers and intentionally stay in English in every locale; the
// panel still routes the returned string through t() so the copy boundary stays uniform.
export const teamModelProtocolLabel = (protocols: readonly string[]): string =>
  protocols
    .map((protocol) =>
      Object.hasOwn(TEAM_PROTOCOL_LABELS, protocol) ? TEAM_PROTOCOL_LABELS[protocol] : protocol
    )
    .join(' · ')
