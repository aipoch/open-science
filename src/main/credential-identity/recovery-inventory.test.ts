import { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest'
import { CREDENTIAL_INVENTORY_MAX_AGE_MS } from './inventory-handoff'
import {
  recoveryCredentialInventoryOptions,
  requestWindowsRecoveryProof,
  serveWindowsRecoveryProof
} from './recovery-inventory'
import { CredentialIdentityError } from './identity-contract'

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
  const attemptId = 'a64f6d2b-5bc3-41fb-b63b-55ffb43af30b'
  const otherAttemptId = '4f2f5c14-4df5-4d89-a11e-2a7e6bdf3d7d'
  const unavailable = {
    name: 'CredentialIdentityError',
    reason: 'windows-profile-key-unavailable',
    diagnostic: { code: 'live-proof-failed' }
  }

  // Keep both IPC endpoints isolated from the Vitest worker's parent pipe.
  function pipe(): {
    child: ChildProcess
    backend: EventEmitter
    send: Mock<(message: object) => boolean>
    respond: Mock<(message: object) => boolean>
  } {
    const child = new ChildProcess()
    const backend = new EventEmitter()
    const send = vi.fn((message: object) => child.emit('message', message))
    vi.stubGlobal(
      'process',
      Object.create(process, {
        connected: { value: true },
        send: { value: send },
        once: { value: backend.once.bind(backend) },
        off: { value: backend.off.bind(backend) }
      })
    )
    const respond = vi.fn((message: object) => backend.emit('message', message))
    Object.assign(child, { connected: true, send: respond })
    return { child, backend, send, respond }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('answers once per child and binds a fresh challenge to the launch', async () => {
    const encrypted = Buffer.alloc(16 * 1024, 0xff)
    const prove = vi.fn(() => encrypted)
    const { child, backend, send, respond } = pipe()
    const stop = serveWindowsRecoveryProof(child, attemptId, prove)
    child.emit('message', { kind: 'progress', stage: 'credentials' })
    const first = await requestWindowsRecoveryProof(attemptId)
    expect(first.challenge).toMatch(
      new RegExp(`^open-science:windows-recovery:v1:${attemptId}:[0-9a-f]{64}$`)
    )
    expect(first.encrypted.equals(encrypted)).toBe(true)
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

  it('never encrypts malformed or cross-attempt requests and stops on disconnect', () => {
    const { child } = pipe()
    const prove = vi.fn()
    serveWindowsRecoveryProof(child, attemptId, prove)
    const request = {
      protocolVersion: 1,
      kind: 'windows-recovery-challenge',
      attemptId,
      nonce: 'a'.repeat(64)
    }
    child.emit('message', { ...request, attemptId: otherAttemptId })
    child.emit('message', { ...request, nonce: 'arbitrary plaintext' })
    child.emit('message', { ...request, extra: true })
    child.emit('disconnect')
    child.emit('message', request)
    expect(prove).not.toHaveBeenCalled()
    expect(child.eventNames()).toEqual([])
  })

  it('keeps native failure details out of the reply and rejects immediately', async () => {
    const { child, respond } = pipe()
    serveWindowsRecoveryProof(child, attemptId, () => {
      throw new Error('private detail')
    })
    await expect(requestWindowsRecoveryProof(attemptId)).rejects.toMatchObject(unavailable)
    expect(respond.mock.calls[0][0]).toMatchObject({ encrypted: null })
    expect(JSON.stringify(respond.mock.calls)).not.toContain('private detail')
  })

  it('returns an allowlisted proof failure classification for diagnosis', async () => {
    const { child, respond } = pipe()
    serveWindowsRecoveryProof(child, attemptId, () => {
      throw new CredentialIdentityError('windows-profile-key-unavailable', undefined, {
        code: 'profile-read-failed',
        systemCode: 'EBUSY'
      })
    })
    await expect(requestWindowsRecoveryProof(attemptId)).rejects.toMatchObject({
      diagnostic: { code: 'profile-read-failed' }
    })
    expect(respond.mock.calls[0][0]).toMatchObject({
      encrypted: null,
      failure: { code: 'profile-read-failed', systemCode: 'EBUSY' }
    })
  })

  it('preserves every shared system-code classification across the proof reply', async () => {
    const { child, respond } = pipe()
    serveWindowsRecoveryProof(child, attemptId, () => {
      throw new CredentialIdentityError('windows-profile-key-unavailable', undefined, {
        code: 'profile-read-failed',
        systemCode: 'EISDIR'
      })
    })
    await expect(requestWindowsRecoveryProof(attemptId)).rejects.toMatchObject({
      diagnostic: { code: 'profile-read-failed', systemCode: 'EISDIR' }
    })
    expect(respond.mock.calls[0][0]).toMatchObject({
      failure: { code: 'profile-read-failed', systemCode: 'EISDIR' }
    })
  })

  it.each([
    ['another attempt', { attemptId: otherAttemptId }],
    ['replayed nonce', { nonce: '0'.repeat(64) }],
    ['unknown version', { protocolVersion: 2 }],
    ['extra field', { extra: true }],
    ['empty proof', { encrypted: '' }],
    ['noncanonical base64', { encrypted: 'YQ' }],
    ['oversized proof', { encrypted: Buffer.alloc(16 * 1024 + 1).toString('base64') }]
  ])('rejects %s and releases the pipe', async (_, fields) => {
    const { backend, send, respond } = pipe()
    const pending = requestWindowsRecoveryProof(attemptId)
    respond({
      ...send.mock.calls[0][0],
      kind: 'windows-recovery-proof',
      encrypted: 'YQ==',
      ...fields
    })
    await expect(pending).rejects.toMatchObject(unavailable)
    expect(backend.eventNames()).toEqual([])
  })

  it.each(['disconnect', 'timeout', 'send error'])('fails closed on %s', async (failure) => {
    vi.useFakeTimers()
    const { backend, send } = pipe()
    if (failure === 'send error')
      send.mockImplementation(() => {
        throw new Error('closed')
      })
    const pending = requestWindowsRecoveryProof(attemptId)
    if (failure === 'disconnect') backend.emit('disconnect')
    if (failure === 'timeout') vi.advanceTimersByTime(3_000)
    await expect(pending).rejects.toMatchObject(unavailable)
    expect(backend.eventNames()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})
