import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { TaskRunnerError } from '../tasks/task-runner-error'

const HANDOFF_DIRECTORY = '.open-science-agent/compute-password-handoffs'
const HANDOFF_VERSION = 1 as const
const handoffWrites = new Map<string, Promise<void>>()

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
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 })
  await chmod(temporary, 0o600)
  await rename(temporary, path)
  await chmod(path, 0o600)
}

const writeComputePasswordHandoffStatus = async (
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

const serializeHandoff = <Result>(
  profile: string,
  handoffId: string,
  operation: () => Promise<Result>
): Promise<Result> => {
  const path = statusPath(profile, handoffId)
  const result = (handoffWrites.get(path) ?? Promise.resolve()).then(operation)
  const settled = result.then(
    () => undefined,
    () => undefined
  )
  handoffWrites.set(path, settled)
  void settled.then(() => {
    if (handoffWrites.get(path) === settled) handoffWrites.delete(path)
  })
  return result
}

export const readComputePasswordHandoffStatus = async (
  profile: string,
  handoffId: string
): Promise<ComputePasswordHandoffStatus> => {
  const parsedId = computePasswordHandoffId.parse(handoffId)
  const contents = await readFile(statusPath(profile, parsedId), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      throw new TaskRunnerError(
        'compute_password_handoff_not_found',
        'The SSH password handoff was not found in this Profile.'
      )
    }
  )
  const raw = JSON.parse(contents)
  return computePasswordHandoffStatus.parse(raw)
}

export const createComputePasswordHandoff = (
  profile: string,
  input: ComputePasswordHandoffStatus
): Promise<ComputePasswordHandoffStatus> =>
  serializeHandoff(profile, input.handoffId, async () => {
    let current: ComputePasswordHandoffStatus
    try {
      current = await readComputePasswordHandoffStatus(profile, input.handoffId)
    } catch (error) {
      if (
        !(error instanceof TaskRunnerError) ||
        error.code !== 'compute_password_handoff_not_found'
      )
        throw error
      return writeComputePasswordHandoffStatus(profile, input)
    }
    const requestFields = [
      'action',
      'operationId',
      'sshAlias',
      'displayName',
      'username',
      'port',
      'identityFile',
      'executionMode',
      'authenticationMode',
      'expectedRevision'
    ] as const
    if (
      !requestFields.every((field) => current[field] === input[field]) ||
      (input.action !== 'create' && current.providerId !== input.providerId)
    )
      throw new TaskRunnerError('request_id_conflict', 'This SSH handoff ID has different details.')
    return current
  })

export const claimComputePasswordHandoff = (
  profile: string,
  handoffId: string
): Promise<{ status: ComputePasswordHandoffStatus; claimed: boolean }> =>
  serializeHandoff(profile, handoffId, async () => {
    const current = await readComputePasswordHandoffStatus(profile, handoffId)
    if (current.status !== 'pending') return { status: current, claimed: false }
    const status = await writeComputePasswordHandoffStatus(profile, {
      ...current,
      status: 'processing',
      updatedAt: Date.now()
    })
    return { status, claimed: true }
  })

export const finishComputePasswordHandoff = (
  profile: string,
  handoffId: string,
  patch: Pick<ComputePasswordHandoffStatus, 'providerId' | 'resultRevision' | 'errorCode'> & {
    status: 'completed' | 'failed'
  }
): Promise<ComputePasswordHandoffStatus> =>
  serializeHandoff(profile, handoffId, async () => {
    const current = await readComputePasswordHandoffStatus(profile, handoffId)
    if (current.status !== 'processing') return current
    return writeComputePasswordHandoffStatus(profile, {
      ...current,
      ...patch,
      updatedAt: Date.now()
    })
  })
