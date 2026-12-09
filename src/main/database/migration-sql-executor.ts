import type { Prisma, PrismaClient } from '@prisma/client'

type MigrationSqlClient = PrismaClient | Prisma.TransactionClient
type SecureDeleteClient = Pick<PrismaClient, '$queryRawUnsafe' | '$transaction'>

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

const secureDeleteQueues = new WeakMap<object, Promise<void>>()

// Serializes transactions that erase or overwrite sensitive rows so PRAGMA secure_delete = ON
// covers the full transaction and is always restored to OFF afterward on the shared connection.
const withSecureDelete = async <Result>(
  client: SecureDeleteClient,
  operation: (transaction: Prisma.TransactionClient) => Promise<Result>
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

export { migrationSqlExecutor, withSecureDelete }
export type { MigrationSqlClient, SecureDeleteClient }
