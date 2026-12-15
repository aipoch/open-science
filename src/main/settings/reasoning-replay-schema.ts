const REASONING_REPLAY_SCHEMA_VERSION = 1

const reasoningReplaySchemaStatements = [
  `CREATE TABLE IF NOT EXISTS reasoning_checkpoint_v1 (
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
  )`
] as const

const reasoningReplaySchemaObjects = ['reasoning_checkpoint_v1'] as const

export {
  REASONING_REPLAY_SCHEMA_VERSION,
  reasoningReplaySchemaObjects,
  reasoningReplaySchemaStatements
}
