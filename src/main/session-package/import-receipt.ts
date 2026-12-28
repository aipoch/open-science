import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { readFileWithinLimit, writeDurableJsonFile } from '@aipoch/durable-files'
import { redactSensitiveText } from '@aipoch/diagnostics'
import { createLogger } from '@aipoch/diagnostics/node'
import { z } from 'zod'
import {
  sessionPackageCommandContracts,
  type PackageOperationRequest,
  type PackageOperationSnapshot
} from '../../shared/session-package'

const identity = z.uuid()
const receiptDirectory = (profile: string): string =>
  join(profile, 'session-package-import-receipts')

export const listImportReceipts = async (profile: string): Promise<PackageOperationSnapshot[]> => {
  const files = await readdir(receiptDirectory(profile), { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    }
  )
  const receipts: PackageOperationSnapshot[] = []
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue
    const [operationId, correlationId, extension] = file.name.split('.')
    if (
      extension !== 'json' ||
      !identity.safeParse(operationId).success ||
      !identity.safeParse(correlationId).success
    )
      continue
    try {
      const receipt = await readImportReceipt(profile, {
        action: 'lookup-agent-operation',
        operationId,
        correlationId
      })
      if (receipt) receipts.push(receipt)
    } catch {
      createLogger('session-package').warn(
        'Could not read import receipt during startup recovery',
        {
          operationId
        }
      )
    }
  }
  return receipts
}

export const saveImportReceipt = async (
  profile: string,
  snapshot: PackageOperationSnapshot
): Promise<void> => {
  const { id, kind, state, progress, agent, importTarget, result, error, cleanupPending } = snapshot
  if (kind !== 'import' || !agent?.sourcePath) return
  const filename = `${identity.parse(id)}.${identity.parse(agent.correlationId)}.json`
  const directory = receiptDirectory(profile)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeDurableJsonFile(
    join(directory, filename),
    JSON.stringify({
      id,
      kind,
      state,
      progress: { phase: progress.phase, importStage: progress.importStage },
      agent,
      importTarget,
      result,
      ...(error ? { error: redactSensitiveText(error).slice(0, 500) } : {}),
      cleanupPending
    })
  )
}

export const recoverImportReceipt = async (
  profile: string,
  recovery: { operationId: string; projectId: string; sessionId: string; committed: boolean }
): Promise<void> => {
  const receipt = await readImportReceipt(profile, {
    action: 'lookup-agent-operation',
    operationId: recovery.operationId
  })
  if (!receipt?.agent) return
  await saveImportReceipt(profile, {
    ...receipt,
    state: recovery.committed ? 'succeeded' : 'failed',
    progress: { phase: 'cleaning' },
    agent: { ...receipt.agent, failure: undefined },
    result: recovery.committed
      ? { imported: { projectId: recovery.projectId, sessionId: recovery.sessionId } }
      : undefined,
    error: recovery.committed ? undefined : receipt.error,
    cleanupPending: false
  })
}

export const readImportReceipt = async (
  profile: string,
  {
    operationId,
    correlationId
  }: Extract<PackageOperationRequest, { action: 'lookup-agent-operation' }>
): Promise<PackageOperationSnapshot | null> => {
  if (operationId) identity.parse(operationId)
  if (correlationId) identity.parse(correlationId)
  const directory = receiptDirectory(profile)
  const filename = operationId && correlationId ? `${operationId}.${correlationId}.json` : undefined
  const names = filename
    ? [filename]
    : (
        await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return []
          throw error
        })
      )
        .filter(
          (entry) =>
            entry.isFile() &&
            entry.name.endsWith('.json') &&
            (!operationId || entry.name.startsWith(`${operationId}.`)) &&
            (!correlationId || entry.name.endsWith(`.${correlationId}.json`))
        )
        .map((entry) => entry.name)
  if (names.length !== 1) return null
  const data = await readFileWithinLimit(join(directory, names[0]), 256 * 1024).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  )
  if (data === undefined) return null
  const snapshot = sessionPackageCommandContracts.operation.result.parse(JSON.parse(data))
  if (
    snapshot?.kind !== 'import' ||
    !snapshot.agent?.sourcePath ||
    names[0] !== `${snapshot.id}.${snapshot.agent.correlationId}.json`
  )
    return null
  return snapshot
}
