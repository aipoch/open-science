import { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest'
import { CredentialIdentityError } from './identity-contract'
import { CREDENTIAL_INVENTORY_MAX_AGE_MS } from './inventory-handoff'
import {
  MAX_PROOF_BYTES,
  recoveryCredentialInventoryOptions,
  requestWindowsRecoveryProof,
  serveWindowsRecoveryProof
} from './recovery-inventory'

describe('recovery credential inventory handoff', () => {
  it('reuses a fresh pre-Chromium snapshot for backend recovery', () => {
    const ciphertexts = [Buffer.from('ciphertext')]
    expect(recoveryCredentialInventoryOptions(ciphertexts, 10_000, 10_000)).toEqual({
      credentialInventory: ciphertexts,
      credentialInventoryCapturedAt: 10_000
    })
  })

  it('does not reuse an expired snapshot', () => {
    expect(
      recoveryCredentialInventoryOptions(
        [Buffer.from('ciphertext')],
        10_000,
        10_000 + CREDENTIAL_INVENTORY_MAX_AGE_MS + 1
      )
    ).toEqual({})
  })
})

describe('live Windows recovery proof', () => {
  const maxEncodedLength = 4 * Math.ceil(MAX_PROOF_BYTES / 3)
  const attemptId = 'a64f6d2b-5bc3-41fb-b63b-55ffb43af30b'
  const otherAttemptId = '4f2f5c14-4df5-4d89-a11e-2a7e6bdf3d7d'
  const unavailable = {
    name: 'CredentialIdentityError',
    reason: 'windows-profile-key-unavailable'
  }
  const proofFailure = (detail: string): object => ({
    ...unavailable,
    diagnostic: { code: 'live-proof-failed', detail, elapsedMs: expect.any(Number) }
  })
  type Send = (message: object, callback?: (error: Error | null) => void) => boolean

  // Keep both IPC endpoints isolated from the Vitest worker's parent pipe.
  function pipe(connected = true): {
    child: ChildProcess
    backend: EventEmitter
    send: Mock<Send>
    respond: Mock<Send>
  } {
    const child = new ChildProcess()
    const backend = new EventEmitter()
    const send = vi.fn<Send>((message) => child.emit('message', message))
    vi.stubGlobal(
      'process',
      Object.create(process, {
        connected: { value: connected },
        send: { value: send },
        once: { value: backend.once.bind(backend) },
        off: { value: backend.off.bind(backend) }
      })
    )
    const respond = vi.fn<Send>((message) => backend.emit('message', message))
    Object.assign(child, { connected: true, send: respond })
    return { child, backend, send, respond }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('answers once per child and binds a fresh challenge to the launch', async () => {
    const encrypted = Buffer.alloc(MAX_PROOF_BYTES, 0xff)
    const encoded = encrypted.toString('base64')
    expect(encoded).toHaveLength(maxEncodedLength)
    const prove = vi.fn(() => encrypted)
    const { child, backend, send, respond } = pipe()
    const stop = serveWindowsRecoveryProof(child, attemptId, prove)
    child.emit('message', { kind: 'progress', stage: 'credentials' })
    const first = await requestWindowsRecoveryProof(attemptId)
    expect(first.challenge).toMatch(
      new RegExp(`^open-science:windows-recovery:v1:${attemptId}:[0-9a-f]{64}$`)
    )
    expect(first.encrypted.equals(encrypted)).toBe(true)
    expect(respond.mock.calls[0][0]).toHaveProperty('encrypted', encoded)
    expect(prove).toHaveBeenCalledWith(first.challenge)
    child.emit('message', send.mock.calls[0][0])
    expect(prove).toHaveBeenCalledOnce()
    expect(respond).toHaveBeenCalledOnce()
    expect(backend.eventNames()).toEqual([])
    expect(child.eventNames()).toEqual([])
    stop()

    const next = pipe()
    serveWindowsRecoveryProof(next.child, attemptId, prove)
    expect((await requestWindowsRecoveryProof(attemptId)).challenge).not.toBe(first.challenge)
  })

  const challenge = {
    protocolVersion: 1,
    kind: 'windows-recovery-challenge',
    attemptId,
    nonce: 'a'.repeat(64)
  }

  it.each(['disconnect', 'exit'])('stops the proof listener on %s', (event) => {
    const { child } = pipe()
    const prove = vi.fn()
    serveWindowsRecoveryProof(child, attemptId, prove)
    child.emit(event)
    child.emit('message', challenge)
    expect(prove).not.toHaveBeenCalled()
    expect(child.eventNames()).toEqual([])
  })

  it.each([{ attemptId: otherAttemptId }, { nonce: 'arbitrary plaintext' }, { extra: true }])(
    'stops after rejecting a challenge with %j',
    (invalidFields) => {
      const { child, respond } = pipe()
      const prove = vi.fn()
      serveWindowsRecoveryProof(child, attemptId, prove)
      child.emit('message', { ...challenge, ...invalidFields })
      child.emit('message', challenge)
      expect(prove).not.toHaveBeenCalled()
      expect(respond).not.toHaveBeenCalled()
      expect(child.eventNames()).toEqual([])
    }
  )

  it('keeps native failure details out of the reply and rejects immediately', async () => {
    const { child, respond } = pipe()
    serveWindowsRecoveryProof(child, attemptId, () => {
      throw Object.assign(new Error('private detail'), { code: 'EBUSY' })
    })
    await expect(requestWindowsRecoveryProof(attemptId)).rejects.toMatchObject(
      proofFailure('unknown')
    )
    expect(respond.mock.calls[0][0]).toMatchObject({
      diagnostic: { code: 'live-proof-failed', detail: 'unknown' }
    })
    expect(JSON.stringify(respond.mock.calls)).not.toContain('private detail')
  })

  it.each([
    { code: 'live-proof-failed', detail: 'encrypt-failed' },
    { code: 'live-proof-failed', detail: 'profile-read-failed', systemCode: 'EBUSY' },
    { code: 'profile-verification-failed' }
  ] as const)('preserves the allowlisted owner diagnostic $code $detail', async (diagnostic) => {
    const { child, backend, respond } = pipe()
    serveWindowsRecoveryProof(child, attemptId, () => {
      throw new CredentialIdentityError('windows-profile-key-unavailable', undefined, diagnostic)
    })
    await expect(requestWindowsRecoveryProof(attemptId)).rejects.toMatchObject({
      ...unavailable,
      diagnostic
    })
    expect(respond.mock.calls[0][0]).toHaveProperty('diagnostic', diagnostic)
    expect(respond.mock.calls[0][0]).not.toHaveProperty('encrypted')
    expect(backend.eventNames()).toEqual([])
    expect(child.eventNames()).toEqual([])
  })

  it.each([
    { bytes: 0, detail: 'invalid-response' },
    { bytes: MAX_PROOF_BYTES + 1, detail: 'proof-too-large' }
  ])('rejects a $bytes-byte proof at the owner', async ({ bytes, detail }) => {
    const { child, respond } = pipe()
    serveWindowsRecoveryProof(child, attemptId, () => Buffer.alloc(bytes))
    await expect(requestWindowsRecoveryProof(attemptId)).rejects.toMatchObject(proofFailure(detail))
    expect(respond.mock.calls[0][0]).not.toHaveProperty('encrypted')
  })

  it.each([
    ['another attempt', { attemptId: otherAttemptId }, 'challenge-mismatch'],
    ['replayed nonce', { nonce: '0'.repeat(64) }, 'challenge-mismatch'],
    ['unknown version', { protocolVersion: 2 }, 'invalid-response'],
    ['extra field', { extra: true }, 'invalid-response'],
    ['empty proof', { encrypted: '' }, 'invalid-response'],
    ['noncanonical base64', { encrypted: 'YQ' }, 'invalid-response']
  ])('rejects %s and releases the pipe', async (_, fields, detail) => {
    const { backend, send, respond } = pipe()
    const pending = requestWindowsRecoveryProof(attemptId)
    respond({
      ...send.mock.calls[0][0],
      kind: 'windows-recovery-proof',
      encrypted: 'YQ==',
      ...fields
    })
    await expect(pending).rejects.toMatchObject(proofFailure(detail))
    expect(backend.eventNames()).toEqual([])
  })

  it.each([
    { bytes: MAX_PROOF_BYTES + 1, encodedOverage: 0 },
    { bytes: MAX_PROOF_BYTES + 2, encodedOverage: 0 },
    { bytes: MAX_PROOF_BYTES + 3, encodedOverage: 4 }
  ])(
    'rejects a $bytes-byte proof with $encodedOverage extra base64 characters',
    async ({ bytes, encodedOverage }) => {
      const encrypted = Buffer.alloc(bytes).toString('base64')
      expect(encrypted).toHaveLength(maxEncodedLength + encodedOverage)
      const { backend, send, respond } = pipe()
      const pending = requestWindowsRecoveryProof(attemptId)
      respond({ ...send.mock.calls[0][0], kind: 'windows-recovery-proof', encrypted })
      await expect(pending).rejects.toMatchObject(proofFailure('proof-too-large'))
      expect(backend.eventNames()).toEqual([])
    }
  )

  const encryptFailure = { code: 'live-proof-failed', detail: 'encrypt-failed' }
  it.each([
    [
      'another attempt',
      { diagnostic: encryptFailure, attemptId: otherAttemptId },
      'challenge-mismatch'
    ],
    ['replayed nonce', { diagnostic: encryptFailure, nonce: '0'.repeat(64) }, 'challenge-mismatch'],
    ['old failed proof', { encrypted: null }, 'invalid-response'],
    ['legacy failure code', { diagnostic: { code: 'live-proof-failed' } }, 'invalid-response'],
    [
      'unknown detail',
      { diagnostic: { ...encryptFailure, detail: 'private native text' } },
      'invalid-response'
    ],
    [
      'transport detail from owner',
      { diagnostic: { ...encryptFailure, detail: 'ipc-timeout' } },
      'invalid-response'
    ],
    ['extra success field', { diagnostic: encryptFailure, encrypted: 'YQ==' }, 'invalid-response'],
    ['peer retry flag', { diagnostic: encryptFailure, retryable: true }, 'invalid-response'],
    [
      'nested peer retry flag',
      { diagnostic: { ...encryptFailure, retryable: true } },
      'invalid-response'
    ],
    [
      'unrelated system code',
      { diagnostic: { ...encryptFailure, systemCode: 'EBUSY' } },
      'invalid-response'
    ],
    [
      'unrecognized system code',
      {
        diagnostic: {
          ...encryptFailure,
          detail: 'profile-read-failed',
          systemCode: 'private native text'
        }
      },
      'invalid-response'
    ]
  ])('rejects a failure response with %s', async (_, fields, detail) => {
    const { backend, send, respond } = pipe()
    const pending = requestWindowsRecoveryProof(attemptId)
    respond({ ...send.mock.calls[0][0], kind: 'windows-recovery-proof', ...fields })
    await expect(pending).rejects.toMatchObject(proofFailure(detail))
    expect(backend.eventNames()).toEqual([])
  })

  it.each([
    ['initial disconnect', 'ipc-disconnected'],
    ['disconnect', 'ipc-disconnected'],
    ['timeout', 'ipc-timeout'],
    ['send throw', 'ipc-send-failed'],
    ['send callback error', 'ipc-send-failed']
  ])('classifies %s and cleans up on failure', async (failure, detail) => {
    vi.useFakeTimers()
    const { backend, send } = pipe(failure !== 'initial disconnect')
    if (failure === 'send throw')
      send.mockImplementation(() => {
        throw new Error('closed')
      })
    if (failure === 'send callback error')
      send.mockImplementation((_, callback) => {
        callback?.(new Error('closed'))
        return false
      })
    const pending = requestWindowsRecoveryProof(attemptId)
    if (failure === 'disconnect') backend.emit('disconnect')
    if (failure === 'timeout') {
      vi.advanceTimersByTime(2_999)
      expect(backend.listenerCount('message')).toBe(1)
      expect(backend.listenerCount('disconnect')).toBe(1)
      vi.advanceTimersByTime(1)
    }
    await expect(pending).rejects.toMatchObject(proofFailure(detail))
    expect(backend.eventNames()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['ipc-timeout', { encrypted: 'YQ==' }],
    ['challenge-mismatch', { encrypted: 'YQ==', nonce: '0'.repeat(64) }],
    ['invalid-response', { encrypted: 'YQ' }]
  ])('classifies a late response as %s before the timer runs', async (detail, fields) => {
    const { backend, send, respond } = pipe()
    const now = vi.spyOn(performance, 'now').mockReturnValue(100)
    try {
      const pending = requestWindowsRecoveryProof(attemptId)
      now.mockReturnValue(3_100)
      respond({ ...send.mock.calls[0][0], kind: 'windows-recovery-proof', ...fields })
      await expect(pending).rejects.toMatchObject({
        diagnostic: { code: 'live-proof-failed', detail, elapsedMs: 3_000 }
      })
      expect(backend.eventNames()).toEqual([])
    } finally {
      now.mockRestore()
    }
  })
})
