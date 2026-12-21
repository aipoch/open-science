import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { CredentialIdentityError } from './identity-contract'
import { CREDENTIAL_INVENTORY_MAX_AGE_MS } from './inventory-handoff'
import { windowsCredentialDiagnosticSchema } from './diagnostic'

export type CredentialInventoryLaunchOptions = {
  credentialInventory?: readonly Buffer[]
  credentialInventoryCapturedAt?: number
}

/** Reuse the pre-Chromium inventory only while it is still a bounded startup snapshot. */
export function recoveryCredentialInventoryOptions(
  ciphertexts: readonly Buffer[] | undefined,
  capturedAt: number | undefined,
  now = Date.now()
): CredentialInventoryLaunchOptions {
  if (
    !ciphertexts ||
    capturedAt === undefined ||
    now < capturedAt ||
    now - capturedAt > CREDENTIAL_INVENTORY_MAX_AGE_MS
  )
    return {}
  return {
    credentialInventory: ciphertexts,
    credentialInventoryCapturedAt: capturedAt
  }
}

export type WindowsRecoveryProof = (challenge: string) => Buffer

export const MAX_PROOF_BYTES = 16 * 1024
const challengeSchema = z.strictObject({
  protocolVersion: z.literal(1),
  kind: z.literal('windows-recovery-challenge'),
  attemptId: z.string().uuid(),
  nonce: z.string().regex(/^[0-9a-f]{64}$/)
})
const proofSchema = challengeSchema.extend({
  kind: z.literal('windows-recovery-proof'),
  encrypted: z
    .string()
    .min(1)
    .max(4 * Math.ceil(MAX_PROOF_BYTES / 3))
    .nullable(),
  failure: z
    .object({
      code: z.enum([
        'profile-read-failed',
        'profile-too-large',
        'profile-invalid-json',
        'key-verification-failed',
        'profile-verification-failed',
        'live-proof-failed',
        'unknown'
      ]),
      systemCode: z
        .enum([
          'EACCES',
          'EPERM',
          'EBUSY',
          'ENOENT',
          'EIO',
          'EMFILE',
          'ENFILE',
          'ETIMEDOUT',
          'UNKNOWN'
        ])
        .optional(),
      osStatus: z.number().int().min(0).max(0xffffffff).optional()
    })
    .optional()
})

// Both ends construct the same fixed-format plaintext. Never encrypt arbitrary IPC input.
const recoveryChallenge = (attemptId: string, nonce: string): string =>
  `open-science:windows-recovery:v1:${attemptId}:${nonce}`

export function serveWindowsRecoveryProof(
  child: ChildProcess,
  attemptId: string,
  prove: WindowsRecoveryProof
): () => void {
  const stop = (): void => {
    child.off('message', onMessage)
    child.off('disconnect', stop)
  }
  const onMessage = (message: unknown): void => {
    // Startup progress messages share this pipe.
    const request = challengeSchema.safeParse(message)
    if (!request.success || request.data.attemptId !== attemptId) return
    stop()
    if (!child.connected) return
    const { nonce } = request.data
    let encrypted: string | null = null
    let failure:
      | {
          code:
            | 'profile-read-failed'
            | 'profile-too-large'
            | 'profile-invalid-json'
            | 'key-verification-failed'
            | 'profile-verification-failed'
            | 'live-proof-failed'
            | 'unknown'
          systemCode?: string
          osStatus?: number
        }
      | undefined
    try {
      const proof = prove(recoveryChallenge(attemptId, nonce))
      if (proof.length && proof.length <= MAX_PROOF_BYTES) encrypted = proof.toString('base64')
    } catch (error) {
      // Preserve the classified failure for diagnostics without forwarding native details.
      if (error instanceof CredentialIdentityError) {
        const parsed = windowsCredentialDiagnosticSchema.safeParse(error.diagnostic)
        if (parsed.success) {
          const code =
            parsed.data.code === 'profile-read-failed' ||
            parsed.data.code === 'profile-too-large' ||
            parsed.data.code === 'profile-invalid-json' ||
            parsed.data.code === 'key-verification-failed' ||
            parsed.data.code === 'profile-verification-failed' ||
            parsed.data.code === 'live-proof-failed'
              ? parsed.data.code
              : 'unknown'
          failure = {
            code,
            ...(parsed.data.systemCode ? { systemCode: parsed.data.systemCode } : {}),
            ...(parsed.data.osStatus !== undefined ? { osStatus: parsed.data.osStatus } : {})
          }
        }
      } else {
        failure = { code: 'unknown' }
      }
    }
    try {
      child.send({ ...request.data, kind: 'windows-recovery-proof', encrypted, failure }, () => {
        /* The child may have disconnected. */
      })
    } catch {
      // Startup cancellation can close the pipe before send.
    }
  }
  child.on('message', onMessage)
  child.once('disconnect', stop)
  return stop
}

export async function requestWindowsRecoveryProof(
  attemptId: string
): Promise<{ challenge: string; encrypted: Buffer }> {
  const reply = Promise.withResolvers<unknown>()
  const fail = (): void => reply.resolve(null)
  const timeout = setTimeout(fail, 3_000)
  try {
    if (!process.connected || !process.send) throw new Error()
    const nonce = randomBytes(32).toString('hex')
    const request = challengeSchema.parse({
      protocolVersion: 1,
      kind: 'windows-recovery-challenge',
      attemptId,
      nonce
    })
    process.once('message', reply.resolve)
    process.once('disconnect', fail)
    process.send(request, (error) => {
      if (error) fail()
    })
    const response = proofSchema.parse(await reply.promise)
    if (response.attemptId !== attemptId || response.nonce !== nonce) throw new Error()
    if (response.failure) {
      const code = response.failure.code === 'unknown' ? 'live-proof-failed' : response.failure.code
      throw new CredentialIdentityError('windows-profile-key-unavailable', undefined, {
        code,
        ...(response.failure.systemCode ? { systemCode: response.failure.systemCode } : {}),
        ...(response.failure.osStatus !== undefined ? { osStatus: response.failure.osStatus } : {})
      })
    }
    if (response.encrypted === null) throw new Error()
    const encrypted = Buffer.from(response.encrypted, 'base64')
    if (encrypted.length > MAX_PROOF_BYTES || encrypted.toString('base64') !== response.encrypted)
      throw new Error()
    return { challenge: recoveryChallenge(attemptId, nonce), encrypted }
  } catch (error) {
    if (error instanceof CredentialIdentityError && error.diagnostic) throw error
    throw new CredentialIdentityError('windows-profile-key-unavailable', undefined, {
      code: 'live-proof-failed'
    })
  } finally {
    clearTimeout(timeout)
    process.off('message', reply.resolve)
    process.off('disconnect', fail)
  }
}
