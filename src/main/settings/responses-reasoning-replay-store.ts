import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ResponsesReasoningSnapshot } from '@aipoch/providers/protocol'
import type { ResponsesReplayOwner } from './responses-transport-contract'

const MAX_ENTRIES = 4096
const MAX_BYTES = 8 * 1024 * 1024
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS reasoning_checkpoint_v1 (
    scope TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    target TEXT NOT NULL,
    write_id TEXT NOT NULL,
    snapshot TEXT,
    checksum TEXT,
    entries INTEGER NOT NULL DEFAULT 1,
    size INTEGER NOT NULL DEFAULT 0,
    touched INTEGER NOT NULL
  )
`

const checksum = (value: string): string => createHash('sha256').update(value).digest('hex')

function decodeSnapshot(
  row: Record<string, unknown> | undefined
): ResponsesReasoningSnapshot | undefined {
  if (!row || typeof row.snapshot !== 'string' || checksum(row.snapshot) !== row.checksum)
    return undefined
  try {
    const value: unknown = JSON.parse(row.snapshot)
    if (
      Array.isArray(value) &&
      value.every(
        (group) =>
          group &&
          typeof group.text === 'string' &&
          group.text.length > 0 &&
          Array.isArray(group.itemIds) &&
          group.itemIds.length > 0 &&
          group.itemIds.every((id: unknown) => typeof id === 'string')
      )
    )
      return value
  } catch {
    // A cache entry is disposable when it cannot be decoded.
  }
  return undefined
}

const isUnusableDatabase = (error: unknown): boolean =>
  error instanceof Error &&
  'errcode' in error &&
  typeof error.errcode === 'number' &&
  [11, 26].includes(error.errcode & 0xff)

type ReasoningCheckpointWrite = {
  previous: ResponsesReasoningSnapshot | undefined
  complete(snapshot: ResponsesReasoningSnapshot): void
}

export class ResponsesReasoningReplayStore {
  private readonly path: string

  constructor(dataRoot: string) {
    this.path = join(dataRoot, 'codex-bridge-cache', 'reasoning.sqlite')
  }

  canResume(scope: string, owner: ResponsesReplayOwner, target: string): boolean {
    try {
      return this.use(false, (db) => this.read(db, scope, owner, target)) !== undefined
    } catch {
      return false
    }
  }

  begin(
    scope: string,
    owner: ResponsesReplayOwner,
    target: string
  ): ReasoningCheckpointWrite | undefined {
    const writeId = randomUUID()
    const previous = this.use(true, (db) => {
      db.exec('BEGIN IMMEDIATE')
      const snapshot = this.read(db, scope, owner, target)
      // Invalidate before a request can extend the provider's transcript. An interrupted request
      // leaves a cache miss, and a late response cannot overwrite a newer request or a deletion.
      db.prepare(
        `
        INSERT OR REPLACE INTO reasoning_checkpoint_v1 (
          scope, project_id, session_id, target, write_id, touched
        ) VALUES (?, ?, ?, ?, ?, ?)
      `
      ).run(scope, owner.projectId, owner.sessionId, target, writeId, Date.now())
      this.trim(db)
      db.exec('COMMIT')
      return { snapshot }
    })
    if (!previous) return undefined

    return {
      previous: previous.snapshot,
      complete: (snapshot: ResponsesReasoningSnapshot): void => {
        const json = JSON.stringify(snapshot)
        let entries = 0
        let characters = 0
        for (const group of snapshot) {
          entries += group.itemIds.length
          characters += group.text.length * group.itemIds.length
        }
        const size = Math.max(Buffer.byteLength(json), characters)
        if (entries > MAX_ENTRIES || size > MAX_BYTES) return
        try {
          this.use(false, (db) => {
            db.exec('BEGIN IMMEDIATE')
            db.prepare(
              `
              UPDATE reasoning_checkpoint_v1
              SET snapshot = ?, checksum = ?, entries = ?, size = ?, touched = ?
              WHERE scope = ? AND write_id = ?
            `
            ).run(json, checksum(json), Math.max(entries, 1), size, Date.now(), scope, writeId)
            this.trim(db)
            db.exec('COMMIT')
          })
        } catch {
          // The request remains usable. Its invalidated checkpoint cannot authorize a later resume.
        }
      }
    }
  }

  deleteSession(projectId: string, sessionId: string): void {
    this.use(false, (db) => {
      db.prepare('DELETE FROM reasoning_checkpoint_v1 WHERE project_id = ? AND session_id = ?').run(
        projectId,
        sessionId
      )
    })
  }

  deleteProject(projectId: string): void {
    this.use(false, (db) => {
      db.prepare('DELETE FROM reasoning_checkpoint_v1 WHERE project_id = ?').run(projectId)
    })
  }

  invalidateScopes(scopes: Iterable<string>, target: string): void {
    this.use(false, (db) => {
      db.exec('BEGIN IMMEDIATE')
      const remove = db.prepare(
        'DELETE FROM reasoning_checkpoint_v1 WHERE scope = ? AND target = ?'
      )
      for (const scope of scopes) remove.run(scope, target)
      db.exec('COMMIT')
    })
  }

  private read(
    db: DatabaseSync,
    scope: string,
    owner: ResponsesReplayOwner,
    target: string
  ): ResponsesReasoningSnapshot | undefined {
    return decodeSnapshot(
      db
        .prepare(
          `
      SELECT snapshot, checksum FROM reasoning_checkpoint_v1
      WHERE scope = ? AND project_id = ? AND session_id = ? AND target = ?
        AND length(CAST(snapshot AS BLOB)) <= ?
    `
        )
        .get(scope, owner.projectId, owner.sessionId, target, MAX_BYTES)
    )
  }

  private trim(db: DatabaseSync): void {
    db.prepare(
      `
      DELETE FROM reasoning_checkpoint_v1 WHERE scope IN (
        SELECT scope FROM (
          SELECT scope, sum(entries) OVER recent AS total_entries, sum(size) OVER recent AS total_size
          FROM reasoning_checkpoint_v1 WINDOW recent AS (
            ORDER BY touched DESC, rowid DESC ROWS UNBOUNDED PRECEDING
          )
        ) WHERE total_entries > ? OR total_size > ?
      )
    `
    ).run(MAX_ENTRIES, MAX_BYTES)
  }

  private use<T>(create: boolean, operation: (db: DatabaseSync) => T): T | undefined {
    if (!existsSync(this.path)) {
      if (!create) return undefined
      try {
        mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
        closeSync(openSync(this.path, 'a', 0o600))
      } catch {
        return undefined
      }
    }
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(this.path)
      db.exec('PRAGMA busy_timeout = 250; PRAGMA secure_delete = ON')
      db.exec(SCHEMA)
      return operation(db)
    } catch (error) {
      if (isUnusableDatabase(error)) return undefined
      throw error
    } finally {
      db?.close()
    }
  }
}
