import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

const HANDOFF_DIRECTORY = '.open-science-agent/compute-password-handoffs'
const HANDOFF_VERSION = 1 as const

export const computePasswordHandoffId = z.string().uuid()

export const computePasswordHandoffStatus = z.strictObject({
  version: z.literal(HANDOFF_VERSION),
  handoffId: computePasswordHandoffId,
  action: z.enum(['create', 'reset', 'change']),
  status: z.enum(['pending', 'processing', 'completed', 'failed']),
  operationId: z.string().trim().min(1).max(255),
  providerId: z.string().trim().min(1).max(512).optional(),
  sshAlias: z.string().trim().min(1).max(256).optional(),
  displayName: z.string().trim().min(1).max(256).optional(),
  username: z.string().trim().min(1).max(256).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  identityFile: z.string().trim().min(1).max(4096).optional(),
  executionMode: z.enum(['direct_ssh', 'slurm']).optional(),
  authenticationMode: z.enum(['ssh_config', 'password']).optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  resultRevision: z.number().int().nonnegative().optional(),
  errorCode: z
    .string()
    .regex(/^[a-z][a-z0-9_]{1,63}$/)
    .optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive()
})

export type ComputePasswordHandoffStatus = z.infer<typeof computePasswordHandoffStatus>

const handoffDirectory = (profile: string): string => join(profile, HANDOFF_DIRECTORY)
const statusPath = (profile: string, handoffId: string): string =>
  join(handoffDirectory(profile), `${handoffId}.status.json`)

const writePrivateJson = async (path: string, value: unknown): Promise<void> => {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 })
  await chmod(temporary, 0o600)
  await rename(temporary, path)
  await chmod(path, 0o600)
}

export const writeComputePasswordHandoffStatus = async (
  profile: string,
  status: ComputePasswordHandoffStatus
): Promise<ComputePasswordHandoffStatus> => {
  const parsed = computePasswordHandoffStatus.parse(status)
  const directory = handoffDirectory(profile)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  await writePrivateJson(statusPath(profile, parsed.handoffId), parsed)
  return parsed
}

export const readComputePasswordHandoffStatus = async (
  profile: string,
  handoffId: string
): Promise<ComputePasswordHandoffStatus> => {
  const parsedId = computePasswordHandoffId.parse(handoffId)
  const raw = JSON.parse(await readFile(statusPath(profile, parsedId), 'utf8'))
  return computePasswordHandoffStatus.parse(raw)
}

export const updateComputePasswordHandoffStatus = async (
  profile: string,
  status: ComputePasswordHandoffStatus,
  patch: Partial<
    Pick<ComputePasswordHandoffStatus, 'status' | 'providerId' | 'resultRevision' | 'errorCode'>
  >,
  now = Date.now()
): Promise<ComputePasswordHandoffStatus> =>
  writeComputePasswordHandoffStatus(profile, {
    ...status,
    ...patch,
    updatedAt: now
  })
