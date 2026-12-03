import { mkdir, readdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { readFileWithinLimit, writeDurableJsonFile } from '@aipoch/durable-files'
import { z } from 'zod'
import {
  packageFileDigestSchema,
  sensitiveExportDecisionSchema,
  sessionPackageRequestSchema,
  type PackageOperationRequest,
  type PackageOperationSnapshot
} from '../../shared/session-package'

const receiptSchema = z.strictObject({
  operationId: z.uuid(),
  correlationId: z.uuid(),
  session: sessionPackageRequestSchema,
  destinationPath: z
    .string()
    .max(32768)
    .regex(/\.science$/i)
    .refine(isAbsolute),
  fileDigest: packageFileDigestSchema,
  sensitiveExportDecision: sensitiveExportDecisionSchema.optional()
})

type ExportReceipt = z.infer<typeof receiptSchema>
type OperationLookup = Extract<PackageOperationRequest, { action: 'lookup-agent-operation' }>

const receiptDirectory = (profile: string): string =>
  join(profile, 'session-package-export-receipts')
const receiptName = ({ operationId, correlationId }: ExportReceipt): string =>
  `${operationId}.${correlationId}.json`

export const saveExportReceipt = async (profile: string, receipt: ExportReceipt): Promise<void> => {
  const value = receiptSchema.parse(receipt)
  const directory = receiptDirectory(profile)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeDurableJsonFile(join(directory, receiptName(value)), JSON.stringify(value))
}

export const readExportReceipt = async (
  profile: string,
  { operationId, correlationId }: OperationLookup
): Promise<PackageOperationSnapshot | null> => {
  const directory = receiptDirectory(profile)
  const names = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    throw error
  })
  const matches = names.filter(
    (entry) =>
      entry.isFile() &&
      entry.name.endsWith('.json') &&
      (!operationId || entry.name.startsWith(`${operationId}.`)) &&
      (!correlationId || entry.name.endsWith(`.${correlationId}.json`))
  )
  if (matches.length !== 1) return null
  const name = matches[0].name
  const value = receiptSchema.parse(
    JSON.parse(await readFileWithinLimit(join(directory, name), 256 * 1024))
  )
  if (name !== receiptName(value)) return null
  return {
    id: value.operationId,
    kind: 'export',
    state: 'succeeded',
    progress: { phase: 'saving' },
    session: value.session,
    agent: { correlationId: value.correlationId, destinationPath: value.destinationPath },
    result: { filePath: value.destinationPath, fileDigest: value.fileDigest },
    ...(value.sensitiveExportDecision
      ? { sensitiveExportDecision: value.sensitiveExportDecision }
      : {})
  }
}
