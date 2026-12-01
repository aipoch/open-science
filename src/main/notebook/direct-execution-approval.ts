import { AsyncLocalStorage } from 'node:async_hooks'

type DirectApproval = (request: {
  projectId?: string
  sessionId: string
  title: string
  rawInput: unknown
  signal?: AbortSignal
}) => Promise<boolean>

// Only the authenticated external execution entry point installs this per-request relay.
export const directNotebookApproval = new AsyncLocalStorage<DirectApproval>()
