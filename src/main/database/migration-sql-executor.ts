import type { Prisma, PrismaClient } from '@prisma/client'

type MigrationSqlClient = PrismaClient | Prisma.TransactionClient
type SecureDeleteClient = Pick<PrismaClient, '$queryRawUnsafe' | '$transaction'>
type WalCheckpointRow = {
  busy?: bigint | number
  log?: bigint | number
  checkpointed?: bigint | number
}
type WalCheckpointOptions = {
  maxAttempts?: number
  retryDelayMs?: number
}

// Prisma's SQLite connector already applies a 5s busy_timeout per checkpoint statement, so 3
// attempts cover both short-lived real readers and mocked/zero-timeout callers without stalling
// the single connection indefinitely when an external reader stays open.
const DEFAULT_WAL_CHECKPOINT_ATTEMPTS = 3
const DEFAULT_WAL_CHECKPOINT_RETRY_DELAY_MS = 50

// This is the only production seam allowed to invoke Prisma's unsafe raw methods for schema work.
// Callers must supply trusted, application-owned SQL; user data stays on Prisma's parameterized APIs.
const migrationSqlExecutor = {
  execute: (client: MigrationSqlClient, statement: string, ...values: unknown[]): Promise<number> =>
    client.$executeRawUnsafe(statement, ...values),
  query: <Result>(
    client: MigrationSqlClient,
    statement: string,
    ...values: unknown[]
  ): Promise<Result> => client.$queryRawUnsafe<Result>(statement, ...values)
}

const isWalTruncated = (row: WalCheckpointRow | undefined): boolean =>
  row !== undefined &&
  Number(row.busy) === 0 &&
  Number(row.log) === 0 &&
  Number(row.checkpointed) === 0

// Flushes and truncates the WAL when the database is in WAL mode, retrying briefly if a
// short-lived read-only snapshot temporarily blocks truncation. Returns true when not in WAL mode
// or when SQLite confirms busy=0, log=0, checkpointed=0.
const checkpointTruncateWalIfActive = async (
  client: MigrationSqlClient,
  options: WalCheckpointOptions = {}
): Promise<boolean> => {
  const journalRows = await migrationSqlExecutor.query<
    Array<{ journal_mode?: string }> | undefined
  >(client, 'PRAGMA journal_mode')
  if (journalRows?.[0]?.journal_mode?.toLowerCase() !== 'wal') {
    return true
  }

  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_WAL_CHECKPOINT_ATTEMPTS)
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_WAL_CHECKPOINT_RETRY_DELAY_MS)

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const checkpointRows = await migrationSqlExecutor.query<WalCheckpointRow[] | undefined>(
      client,
      'PRAGMA wal_checkpoint(TRUNCATE)'
    )
    if (isWalTruncated(checkpointRows?.[0])) {
      return true
    }
    if (attempt < maxAttempts && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
    }
  }

  return false
}

const secureDeleteQueues = new WeakMap<object, Promise<void>>()

// Serializes transactions that erase or overwrite sensitive rows so PRAGMA secure_delete = ON
// covers the full transaction, WAL frames are verified flushed and truncated on commit, and
// secure_delete is always restored to OFF afterward on the shared connection.
const withSecureDelete = async <Result>(
  client: SecureDeleteClient,
  operation: (transaction: Prisma.TransactionClient) => Promise<Result>,
  options: WalCheckpointOptions = {}
): Promise<Result> => {
  const previous = secureDeleteQueues.get(client) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(
    () => current,
    () => current
  )
  secureDeleteQueues.set(client, tail)

  await previous
  let primaryError: unknown
  let hasPrimaryError = false
  let resetError: unknown
  let hasResetError = false
  let result!: Result
  try {
    result = await client.$transaction(async (transaction) => {
      await migrationSqlExecutor.query(
        transaction as MigrationSqlClient,
        'PRAGMA secure_delete = ON'
      )
      return operation(transaction)
    })
    const truncated = await checkpointTruncateWalIfActive(
      client as unknown as MigrationSqlClient,
      options
    )
    if (!truncated) {
      throw new Error(
        'WAL checkpoint could not truncate the journal after secure deletion because another reader kept an older snapshot open.'
      )
    }
  } catch (error) {
    primaryError = error
    hasPrimaryError = true
  } finally {
    try {
      await migrationSqlExecutor.query(
        client as unknown as MigrationSqlClient,
        'PRAGMA secure_delete = OFF'
      )
    } catch (error) {
      resetError = error
      hasResetError = true
    } finally {
      if (secureDeleteQueues.get(client) === tail) {
        secureDeleteQueues.delete(client)
      }
      release()
    }
  }
  if (hasPrimaryError) throw primaryError
  if (hasResetError) throw resetError
  return result
}

export { checkpointTruncateWalIfActive, migrationSqlExecutor, withSecureDelete }
export type { MigrationSqlClient, SecureDeleteClient, WalCheckpointOptions }
