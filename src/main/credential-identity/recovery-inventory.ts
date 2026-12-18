import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { windowsCredentialDiagnosticSchema, windowsLiveProofDetailSchema } from './diagnostic'
import { CredentialIdentityError } from './identity-contract'
import { CREDENTIAL_INVENTORY_MAX_AGE_MS } from './inventory-handoff'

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
const MAX_ENCODED_PROOF_LENGTH = 4 * Math.ceil(MAX_PROOF_BYTES / 3)
const PROOF_TIMEOUT_MS = 3_000
const challengeKind = 'windows-recovery-challenge'
const challengeSchema = z.strictObject({
  protocolVersion: z.literal(1),
  kind: z.literal(challengeKind),
  attemptId: z.string().uuid(),
  nonce: z.string().regex(/^[0-9a-f]{64}$/)
})
const responseFields = challengeSchema.extend({ kind: z.literal('windows-recovery-proof') })
// Only failures that can originate at the proof owner are valid on this side of the pipe.
const ownerDiagnosticSchema = z.union([
  z.strictObject({
    code: z.literal('live-proof-failed'),
    detail: windowsLiveProofDetailSchema.extract([
      'encrypt-failed',
      'proof-too-large',
      'invalid-response',
      'unknown'
    ])
  }),
  z.strictObject({
    code: z.literal('live-proof-failed'),
    detail: z.literal('profile-read-failed'),
    systemCode: windowsCredentialDiagnosticSchema.shape.systemCode
  }),
  z.strictObject({
    code: z.enum([
      'key-verification-failed',
      'profile-verification-failed',
      'profile-too-large',
      'profile-invalid-json'
    ])
  })
])
type OwnerDiagnostic = z.infer<typeof ownerDiagnosticSchema>
const responseSchema = z.union([
  responseFields.extend({ encrypted: z.string().min(1).max(MAX_ENCODED_PROOF_LENGTH) }),
  responseFields.extend({ diagnostic: ownerDiagnosticSchema })
])

type LiveProofDetail = z.infer<typeof windowsLiveProofDetailSchema>
type ChallengeError = Extract<LiveProofDetail, 'invalid-response' | 'challenge-mismatch'>

export function readWindowsRecoveryChallenge(
  message: unknown,
  attemptId: string
): z.infer<typeof challengeSchema> | ChallengeError | undefined {
  if (
    !message ||
    typeof message !== 'object' ||
    !('kind' in message) ||
    message.kind !== challengeKind
  )
    return undefined
  const request = challengeSchema.safeParse(message)
  if (!request.success) return 'invalid-response'
  return request.data.attemptId === attemptId ? request.data : 'challenge-mismatch'
}

export function windowsLiveProofFailure(
  detail: LiveProofDetail,
  fields?: Pick<z.infer<typeof windowsCredentialDiagnosticSchema>, 'systemCode' | 'elapsedMs'>
): CredentialIdentityError {
  return new CredentialIdentityError('windows-profile-key-unavailable', undefined, {
    code: 'live-proof-failed',
    detail,
    ...fields
  })
}

// Both ends construct the same fixed-format plaintext. Never encrypt arbitrary IPC input.
const recoveryChallenge = (attemptId: string, nonce: string): string =>
  `open-science:windows-recovery:v1:${attemptId}:${nonce}`

export function serveWindowsRecoveryProof(
  child: ChildProcess,
  attemptId: string,
  prove: WindowsRecoveryProof,
  onFailure?: (diagnostic: OwnerDiagnostic) => void
): () => void {
  const stop = (): void => {
    child.off('message', onMessage)
    child.off('disconnect', stop)
    child.off('exit', stop)
  }
  const onMessage = (message: unknown): void => {
    // Startup progress messages share this pipe.
    const request = readWindowsRecoveryChallenge(message, attemptId)
    if (!request) return
    stop()
    if (typeof request === 'string' || !child.connected) return
    const { nonce } = request
    let result: { encrypted: string } | { diagnostic: OwnerDiagnostic }
    try {
      const proof = prove(recoveryChallenge(attemptId, nonce))
      if (!Buffer.isBuffer(proof) || !proof.length)
        result = { diagnostic: { code: 'live-proof-failed', detail: 'invalid-response' } }
      else if (proof.length > MAX_PROOF_BYTES)
        result = { diagnostic: { code: 'live-proof-failed', detail: 'proof-too-large' } }
      else result = { encrypted: proof.toString('base64') }
    } catch (error) {
      const diagnostic = ownerDiagnosticSchema.safeParse(
        error instanceof CredentialIdentityError &&
          error.reason === 'windows-profile-key-unavailable'
          ? error.diagnostic
          : undefined
      )
      result = {
        diagnostic: diagnostic.success
          ? diagnostic.data
          : { code: 'live-proof-failed', detail: 'unknown' }
      }
    }
    if ('diagnostic' in result) onFailure?.(result.diagnostic)
    try {
      child.send({ ...request, kind: 'windows-recovery-proof', ...result }, () => {
        /* The child may have disconnected. */
      })
    } catch {
      // Startup cancellation can close the pipe before send.
    }
  }
  child.on('message', onMessage)
  child.once('disconnect', stop)
  child.once('exit', stop)
  return stop
}

export async function requestWindowsRecoveryProof(
  attemptId: string
): Promise<{ challenge: string; encrypted: Buffer }> {
  type TransportFailure = Extract<LiveProofDetail, `ipc-${string}`>
  const startedAt = performance.now()
  const elapsedFields = (): { elapsedMs?: number } => {
    const elapsedMs = windowsCredentialDiagnosticSchema.shape.elapsedMs.safeParse(
      Math.floor(performance.now() - startedAt)
    )
    return elapsedMs.success ? { elapsedMs: elapsedMs.data } : {}
  }
  const fail = (detail: LiveProofDetail): CredentialIdentityError =>
    windowsLiveProofFailure(detail, elapsedFields())
  const reply = Promise.withResolvers<
    { message: unknown; receivedAt: number } | { detail: TransportFailure }
  >()
  const onMessage = (message: unknown): void =>
    reply.resolve({ message, receivedAt: performance.now() })
  const onDisconnect = (): void => reply.resolve({ detail: 'ipc-disconnected' })
  const timeout = setTimeout(() => reply.resolve({ detail: 'ipc-timeout' }), PROOF_TIMEOUT_MS)
  try {
    if (!process.connected || !process.send) throw fail('ipc-disconnected')
    const nonce = randomBytes(32).toString('hex')
    const request = challengeSchema.parse({
      protocolVersion: 1,
      kind: challengeKind,
      attemptId,
      nonce
    })
    process.once('message', onMessage)
    process.once('disconnect', onDisconnect)
    try {
      process.send(request, (error) => {
        if (error) reply.resolve({ detail: 'ipc-send-failed' })
      })
    } catch {
      reply.resolve({ detail: 'ipc-send-failed' })
    }
    const outcome = await reply.promise
    if ('detail' in outcome) throw fail(outcome.detail)
    const message = outcome.message
    // Keep the size diagnostic for oversized IPC payloads without decoding them.
    if (
      message &&
      typeof message === 'object' &&
      'encrypted' in message &&
      typeof message.encrypted === 'string' &&
      message.encrypted.length > MAX_ENCODED_PROOF_LENGTH
    )
      throw fail('proof-too-large')
    const parsed = responseSchema.safeParse(message)
    if (!parsed.success) throw fail('invalid-response')
    const response = parsed.data
    if (response.attemptId !== attemptId || response.nonce !== nonce)
      throw fail('challenge-mismatch')
    if ('diagnostic' in response) {
      const diagnostic = response.diagnostic
      throw new CredentialIdentityError(
        'windows-profile-key-unavailable',
        undefined,
        diagnostic.code === 'live-proof-failed' ? { ...diagnostic, ...elapsedFields() } : diagnostic
      )
    }
    const encrypted = Buffer.from(response.encrypted, 'base64')
    if (encrypted.length > MAX_PROOF_BYTES) throw fail('proof-too-large')
    if (encrypted.toString('base64') !== response.encrypted) throw fail('invalid-response')
    if (outcome.receivedAt - startedAt >= PROOF_TIMEOUT_MS) throw fail('ipc-timeout')
    return { challenge: recoveryChallenge(attemptId, nonce), encrypted }
  } catch (error) {
    if (error instanceof CredentialIdentityError) throw error
    throw fail('unknown')
  } finally {
    clearTimeout(timeout)
    process.off('message', onMessage)
    process.off('disconnect', onDisconnect)
  }
}
