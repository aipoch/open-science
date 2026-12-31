export type SessionSecretScope = { projectId: string; sessionId: string }
export type SecretRequest = SessionSecretScope & {
  sourceMessageId: string
  envVar: string
  purpose: string
  hostHint?: string
}
export type PendingSecret = SecretRequest & { id: string; persistent: boolean }
export type SecretSnapshot = {
  pending: PendingSecret[]
  grants: (SessionSecretScope & { envVar: string })[]
}
export type SecretCommand =
  | { action: 'list' }
  | { action: 'respond'; id: string; value?: string }
  | ({ action: 'revoke'; envVar: string } & SessionSecretScope)

// Restrict chat reminders to vendor signatures and private key headers.
// Generic assignments and authorization examples are intentionally excluded.
export function pastedSessionKey(content: string): boolean {
  return /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/.test(
    content
  )
}
