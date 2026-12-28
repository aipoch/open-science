/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'

export const MODEL_HANDOFF_STATUSES = Object.freeze([
  'requested',
  'user_action_required',
  'completed',
  'cancelled',
  'expired',
  'failed'
])
export const MODEL_HANDOFF_METHODS = Object.freeze([
  'reuse_agent_subscription',
  'reuse_agent_api_configuration',
  'new_api_key',
  'open_science_subscription',
  'existing_or_manual_configuration'
])
export const MODEL_HANDOFF_TTL_MS = 30 * 60 * 1000

const recordSchema = z.strictObject({
  version: z.literal(1),
  handoffId: z.uuid(),
  profileFingerprint: z.string().regex(/^[a-f0-9]{32}$/),
  framework: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  method: z.enum(MODEL_HANDOFF_METHODS),
  providerId: z
    .string()
    .regex(/^[A-Za-z0-9_.:-]{1,128}$/)
    .optional(),
  model: z.string().trim().min(1).max(512).optional(),
  apiKeyEnv: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
    .optional(),
  credentialRef: z
    .string()
    .regex(/^[A-Za-z0-9_.:-]{1,128}$/)
    .optional(),
  status: z.enum(MODEL_HANDOFF_STATUSES),
  subscriptionValidated: z.boolean().optional(),
  apiValidated: z.boolean().optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  failureCode: z
    .string()
    .regex(/^[a-z][a-z0-9_]{1,63}$/)
    .optional()
})

const directoryName = '.open-science-agent'
const handoffDirectory = (profile) => join(resolve(profile), directoryName, 'handoffs')
const handoffPath = (profile, handoffId) => join(handoffDirectory(profile), `${handoffId}.json`)

export const profileFingerprint = (profile) =>
  createHash('sha256').update(resolve(profile)).digest('hex').slice(0, 32)

const assertProfile = (record, profile) => {
  if (record.profileFingerprint !== profileFingerprint(profile)) {
    throw Object.assign(new Error('Model handoff belongs to a different Profile.'), {
      code: 'handoff_profile_mismatch'
    })
  }
}

const writeRecord = async (profile, record) => {
  const directory = handoffDirectory(profile)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, `.${record.handoffId}.${randomUUID()}.tmp`)
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, handoffPath(profile, record.handoffId))
  return record
}

export const createModelHandoff = async ({
  profile,
  framework,
  method,
  providerId,
  model,
  apiKeyEnv,
  credentialRef,
  now = Date.now(),
  ttlMs = MODEL_HANDOFF_TTL_MS
}) => {
  const handoffId = randomUUID()
  const record = recordSchema.parse({
    version: 1,
    handoffId,
    profileFingerprint: profileFingerprint(profile),
    framework,
    method,
    ...(providerId === undefined ? {} : { providerId }),
    ...(model === undefined ? {} : { model }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(credentialRef === undefined ? {} : { credentialRef }),
    status: 'requested',
    createdAt: now,
    updatedAt: now,
    expiresAt: now + ttlMs
  })
  await writeRecord(profile, record)
  return record
}

export const loadModelHandoff = async ({ profile, handoffId, now = Date.now() }) => {
  let raw
  try {
    raw = JSON.parse(await readFile(handoffPath(profile, handoffId), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT')
      throw Object.assign(new Error('Model handoff was not found in this Profile.'), {
        code: 'handoff_not_found'
      })
    throw Object.assign(new Error('Model handoff record is invalid.'), {
      code: 'handoff_failed',
      cause: error
    })
  }
  const record = recordSchema.safeParse(raw)
  if (!record.success)
    throw Object.assign(new Error('Model handoff record is invalid.'), { code: 'handoff_failed' })
  assertProfile(record.data, profile)
  if (
    now >= record.data.expiresAt &&
    !['completed', 'cancelled', 'expired', 'failed'].includes(record.data.status)
  ) {
    return await updateModelHandoff({ profile, record: record.data, status: 'expired', now })
  }
  return record.data
}

export const updateModelHandoff = async ({
  profile,
  record,
  status,
  failureCode,
  providerId,
  model,
  apiKeyEnv,
  credentialRef,
  subscriptionValidated,
  apiValidated,
  now = Date.now()
}) => {
  assertProfile(record, profile)
  const updated = recordSchema.parse({
    ...record,
    status,
    updatedAt: now,
    ...(providerId === undefined ? {} : { providerId }),
    ...(model === undefined ? {} : { model }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(credentialRef === undefined ? {} : { credentialRef }),
    ...(subscriptionValidated === undefined ? {} : { subscriptionValidated }),
    ...(apiValidated === undefined ? {} : { apiValidated }),
    ...(failureCode === undefined ? {} : { failureCode })
  })
  return writeRecord(profile, updated)
}

export const deleteModelHandoff = async ({ profile, handoffId }) => {
  await rm(handoffPath(profile, handoffId), { force: true })
}

export const isModelHandoffTerminal = (status) =>
  ['completed', 'cancelled', 'expired', 'failed'].includes(status)
