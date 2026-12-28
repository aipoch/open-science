import type { PersistedChatSession, SessionSummary } from '../../shared/session-persistence'
import type { TaskSessionOrigin, TaskSessionSummary } from '../../shared/task-api'

const summarizeSessionOrigin = ({
  importId,
  sourceProjectId,
  sourceSessionId,
  importedAt,
  manifestChecksum
}: TaskSessionOrigin): TaskSessionOrigin => ({
  importId,
  sourceProjectId,
  sourceSessionId,
  importedAt,
  manifestChecksum
})

export const summarizeSession = (session: PersistedChatSession): TaskSessionSummary => ({
  id: session.id,
  projectId: session.projectId,
  title: session.title,
  status: session.status,
  permissionProfile: session.permissionProfile,
  autoReviewEnabled: session.autoReviewEnabled === true,
  specialistId: session.specialistId,
  delegationPolicy: session.delegationPolicy === 'deny' ? 'deny' : 'allow',
  pinned: session.pinned === true,
  ...(session.revision !== undefined ? { revision: session.revision } : {}),
  archivedAt: session.archivedAt,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  output: session.messages.findLast((message) => message.role === 'agent')?.content,
  error: session.error,
  artifactCount: session.artifacts?.length ?? 0,
  readOnly: Boolean(session.packageOrigin),
  ...(session.packageOrigin
    ? { packageOrigin: summarizeSessionOrigin(session.packageOrigin) }
    : {}),
  ...(session.forkOrigin ? { forkOrigin: summarizeSessionOrigin(session.forkOrigin) } : {})
})

// The public Task result includes the last agent output, which can itself be large.
// Store only detached JSON, never a transcript or a string slice retaining its backing buffer.
const maxCharacters = 8 * 1024 * 1024
const maxEntries = 4096

export class TaskSessionSummaries {
  private readonly entries = new Map<
    string,
    { fingerprint: string; revision: number; json: string }
  >()
  private characters = 0

  constructor(
    private readonly fingerprint: (projectId: string, id: string) => Promise<string | undefined>
  ) {}

  private remove(id: string): void {
    const entry = this.entries.get(id)
    if (entry) this.characters -= entry.json.length
    this.entries.delete(id)
  }

  async remember(session: PersistedChatSession, before?: string): Promise<void> {
    if (session.activeRun || session.runtimeContext?.networkApprovals?.length) return
    const fingerprint = await this.fingerprint(session.projectId, session.id)
    if (!fingerprint || (before !== undefined && before !== fingerprint)) return
    const json = JSON.stringify(summarizeSession(session))
    if (json.length > maxCharacters) return
    this.remove(session.id)
    // Repeated large lists visit the same rows in order. A miss must not evict the next hit.
    while (this.entries.size >= maxEntries || this.characters + json.length > maxCharacters) {
      if (before !== undefined) return
      this.remove(this.entries.keys().next().value!)
    }
    this.entries.set(session.id, { fingerprint, revision: session.revision ?? 0, json })
    this.characters += json.length
  }

  async read(
    row: SessionSummary,
    load: () => Promise<PersistedChatSession | undefined>
  ): Promise<TaskSessionSummary | undefined> {
    const fingerprint = await this.fingerprint(row.projectId, row.id)
    const entry = this.entries.get(row.id)
    if (entry && entry.fingerprint === fingerprint && entry.revision === row.revision) {
      return JSON.parse(entry.json) as TaskSessionSummary
    }
    const session = await load()
    if (!session) return undefined
    if (fingerprint) await this.remember(session, fingerprint)
    return summarizeSession(session)
  }
}
