import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import * as ciphertextInventory from './ciphertext-inventory'
import { createNodeSecureStorageCipher } from './node-cipher'
import {
  createWindowsRecoveryOwner,
  readWindowsRecoveryInventory,
  validateWindowsDesktopProfile
} from './windows-recovery'

const busy = vi.hoisted(() => new Set<string>())
const profileReadErrors = vi.hoisted(() => new Map<string, string>())
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    openSync(path: string, flags: number, mode?: number) {
      if (busy.has(path)) throw Object.assign(new Error('Busy'), { code: 'EBUSY' })
      return fs.openSync(path, flags, mode)
    },
    readFileSync(
      path: Parameters<typeof fs.readFileSync>[0],
      options?: Parameters<typeof fs.readFileSync>[1]
    ) {
      const code = typeof path === 'string' ? profileReadErrors.get(path) : undefined
      if (code) throw Object.assign(new Error('Local State read failed'), { code })
      return fs.readFileSync(path, options)
    }
  }
})

const cleanups: (() => void)[] = []
afterEach(() => {
  busy.clear()
  profileReadErrors.clear()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function addCookies(path: string, value: Buffer): string {
  mkdirSync(join(path, 'Network'), { recursive: true })
  const file = join(path, 'Network', 'Cookies')
  const db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE cookies (encrypted_value BLOB)')
    db.prepare('INSERT INTO cookies VALUES (?)').run(value)
  } finally {
    db.close()
  }
  return file
}

// Exercise the production Windows v10 format with a synthetic DPAPI unwrap on every OS.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'desktop-windows-recovery-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const configRoot = join(root, 'config')
  const profilePath = join(root, 'profile')
  mkdirSync(configRoot)
  mkdirSync(profilePath)
  const paths = { configRoot, profilePath }
  const state = join(profilePath, 'Local State')
  const localState = JSON.stringify({
    os_crypt: { encrypted_key: Buffer.from('DPAPItest').toString('base64') }
  })
  writeFileSync(state, localState)
  function cipher(key = 1): ReturnType<typeof createNodeSecureStorageCipher> {
    const value = createNodeSecureStorageCipher(
      { backend: 'windows-dpapi', appName: 'Open-Science' },
      profilePath,
      { readPassword: vi.fn(), unprotect: () => Buffer.alloc(32, key) }
    )
    cleanups.push(() => value.dispose())
    return value
  }
  const desktop = cipher()
  const file = addCookies(profilePath, desktop.encryptString('cookie'))
  const inventory = ciphertextInventory.readCredentialCiphertexts(paths)
  const binding = validateWindowsDesktopProfile(paths, inventory, desktop)
  const owner = createWindowsRecoveryOwner(paths, binding, desktop.encryptString)
  owner.trackSession(profilePath)
  const challenge = 'unique-launch'
  const response = { challenge, encrypted: owner.prove(challenge) }
  return { paths, file, cipher, desktop, owner, response, state, localState, inventory, binding }
}

it('recovers past one minute with locked live sessions and re-reads changed application credentials', () => {
  const { paths, file, cipher, desktop, owner } = fixture()
  const partition = join(paths.profilePath, 'Partitions', 'preview')
  busy.add(addCookies(partition, desktop.encryptString('preview')))
  owner.trackSession(partition)
  busy.add(file)
  expect(() => ciphertextInventory.readCredentialCiphertexts(paths)).toThrow(
    expect.objectContaining({
      diagnostic: expect.objectContaining({
        source: 'cookies',
        stage: 'read-files',
        systemCode: 'EBUSY'
      })
    })
  )
  const latest = desktop.encryptString('new-api-key')
  writeFileSync(
    join(paths.configRoot, 'settings.json'),
    JSON.stringify({
      version: 2,
      providers: [{ keyRef: 'enc:' + latest.toString('base64') }]
    })
  )
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60001)
  try {
    const child = cipher()
    const encrypted = owner.prove('new-attempt')
    const current = readWindowsRecoveryInventory(paths, child, {
      challenge: 'new-attempt',
      encrypted
    })
    expect(current).toEqual([latest])
    expect(child.decryptString(current[0])).toBe('new-api-key')
  } finally {
    now.mockRestore()
  }
})

it('keeps the original proof capacity and leaves ambiguous locked stores unclassified', () => {
  const { paths, owner, file, cipher, response } = fixture()
  const challenge = 'x'.repeat(
    16 * 1024 - response.encrypted.length + response.challenge.length + 30
  )
  const encrypted = owner.prove(challenge)
  expect(encrypted.length).toBeLessThanOrEqual(16 * 1024)
  busy.add(file)
  expect(readWindowsRecoveryInventory(paths, cipher(), { challenge, encrypted })).toEqual([])
  renameSync(file, file + '-old')
  writeFileSync(file, 'replacement')
  expect(() => readWindowsRecoveryInventory(paths, cipher(), { challenge, encrypted })).toThrow(
    expect.objectContaining({
      diagnostic: {
        code: 'inventory-failed',
        source: 'cookies',
        stage: 'read-files',
        reason: 'operation-failed',
        systemCode: 'EBUSY'
      }
    })
  )
})

it('binds a new Electron partition created on disk after session-created', () => {
  const { paths, desktop, owner, cipher } = fixture()
  const path = join(paths.profilePath, 'Partitions', 'late')
  owner.trackSession(path)
  busy.add(addCookies(path, desktop.encryptString('new')))
  const response = { challenge: 'next', encrypted: owner.prove('next') }
  expect(readWindowsRecoveryInventory(paths, cipher(), response)).toHaveLength(1)
  renameSync(path, path + '-old')
  addCookies(path, desktop.encryptString('replacement'))
  expect(() =>
    readWindowsRecoveryInventory(paths, cipher(), {
      challenge: 'later',
      encrypted: owner.prove('later')
    })
  ).toThrow()
})

it('does not exempt a locked legacy sibling or a replaced Network cookie file', () => {
  const { paths, file, cipher, response, owner } = fixture()
  const sibling = join(paths.profilePath, 'Cookies')
  writeFileSync(sibling, 'unknown')
  busy.add(sibling)
  expect(() => readWindowsRecoveryInventory(paths, cipher(), response)).toThrow()
  rmSync(sibling)
  renameSync(file, file + '-old')
  writeFileSync(file, 'unknown')
  busy.add(file)
  expect(() =>
    readWindowsRecoveryInventory(paths, cipher(), {
      challenge: 'later',
      encrypted: owner.prove('later')
    })
  ).toThrow(
    expect.objectContaining({
      diagnostic: expect.objectContaining({ lockedStore: 'identity-changed', systemCode: 'EBUSY' })
    })
  )
})

it('still checks an inactive partition and stops on a locked unknown cookie store', () => {
  const { paths, file, cipher, desktop, response } = fixture()
  busy.add(file)
  const extra = desktop.encryptString('inactive')
  const store = addCookies(join(paths.profilePath, 'Partitions', 'inactive'), extra)
  expect(readWindowsRecoveryInventory(paths, cipher(), response)).toEqual([extra])
  busy.add(store)
  expect(() => readWindowsRecoveryInventory(paths, cipher(), response)).toThrow(
    expect.objectContaining({
      diagnostic: expect.objectContaining({ lockedStore: 'unrecognized', systemCode: 'EBUSY' })
    })
  )
})

it('rejects a different key at cold validation and at recovery, replay and tampered responses', () => {
  const { paths, cipher, inventory, response } = fixture()
  expect(() => validateWindowsDesktopProfile(paths, inventory, cipher(2))).toThrow()
  const proofFailure = expect.objectContaining({
    diagnostic: { code: 'live-proof-failed', detail: 'decrypt-failed' }
  })
  expect(() => readWindowsRecoveryInventory(paths, cipher(2), response)).toThrow(proofFailure)
  expect(() =>
    readWindowsRecoveryInventory(paths, cipher(), { ...response, challenge: 'next' })
  ).toThrow(
    expect.objectContaining({
      diagnostic: { code: 'live-proof-failed', detail: 'challenge-mismatch' }
    })
  )
  response.encrypted[14] ^= 1
  expect(() => readWindowsRecoveryInventory(paths, cipher(), response)).toThrow(proofFailure)
})

it('classifies only the owner encryption call as an encryption failure', () => {
  const { paths, binding, state } = fixture()
  const encrypt = vi.fn(() => {
    throw new Error('synthetic encryption failure')
  })
  const owner = createWindowsRecoveryOwner(paths, binding, encrypt)
  expect(() => owner.prove('next')).toThrow(
    expect.objectContaining({ diagnostic: { code: 'live-proof-failed', detail: 'encrypt-failed' } })
  )
  expect(encrypt).toHaveBeenCalledOnce()
  encrypt.mockClear()
  expect(() => owner.prove('x'.repeat(16 * 1024))).toThrow(
    expect.objectContaining({
      diagnostic: { code: 'live-proof-failed', detail: 'proof-too-large' }
    })
  )
  writeFileSync(state, 'malformed JSON')
  expect(() => owner.prove('next')).toThrow(
    expect.objectContaining({ diagnostic: { code: 'profile-invalid-json' } })
  )
  expect(encrypt).not.toHaveBeenCalled()
})

it.each(['EBUSY', 'EACCES'])(
  'keeps %s tied to a Local State read of the original profile',
  (systemCode) => {
    const { paths, owner, state, localState, cipher, response } = fixture()
    profileReadErrors.set(state, systemCode)
    expect(() => owner.prove('next')).toThrow(
      expect.objectContaining({
        diagnostic: { code: 'live-proof-failed', detail: 'profile-read-failed', systemCode }
      })
    )
    expect(() => readWindowsRecoveryInventory(paths, cipher(), response)).toThrow(
      expect.objectContaining({ diagnostic: { code: 'profile-read-failed', systemCode } })
    )
    renameSync(paths.profilePath, paths.profilePath + '-old')
    mkdirSync(paths.profilePath)
    writeFileSync(state, localState)
    expect(() => owner.prove('next')).toThrow(
      expect.objectContaining({ diagnostic: { code: 'profile-verification-failed' } })
    )
  }
)

it.each([
  {
    label: 'a busy Local State file',
    diagnostic: { code: 'profile-read-failed', systemCode: 'EBUSY' }
  },
  {
    label: 'denied Local State access',
    diagnostic: { code: 'profile-read-failed', systemCode: 'EACCES' }
  },
  { label: 'invalid JSON', diagnostic: { code: 'profile-invalid-json' } },
  { label: 'a different profile key', diagnostic: { code: 'profile-verification-failed' } }
] as const)('rejects $label after reading the inventory', ({ diagnostic }) => {
  const { paths, cipher, response, state } = fixture()
  const child = cipher()
  const readInventory = ciphertextInventory.readCredentialCiphertexts
  const scan = vi
    .spyOn(ciphertextInventory, 'readCredentialCiphertexts')
    .mockImplementationOnce((...args) => {
      const current = readInventory(...args)
      if (diagnostic.code === 'profile-read-failed') {
        profileReadErrors.set(state, diagnostic.systemCode)
      } else if (diagnostic.code === 'profile-invalid-json') {
        writeFileSync(state, 'malformed JSON')
      } else {
        writeFileSync(state, JSON.stringify({ os_crypt: { encrypted_key: 'different key' } }))
      }
      return current
    })
  try {
    expect(() => readWindowsRecoveryInventory(paths, child, response)).toThrow(
      expect.objectContaining({ reason: 'windows-profile-key-unavailable', diagnostic })
    )
    expect(scan).toHaveBeenCalledOnce()
  } finally {
    scan.mockRestore()
  }
})

it('rejects legacy ciphertext and authenticated proof plaintext with malformed fields', () => {
  const { paths, desktop, cipher, response } = fixture()
  const original = JSON.parse(desktop.decryptString(response.encrypted))
  const malformed = [
    Buffer.from('legacy-proof'),
    desktop.encryptString('invalid JSON'),
    desktop.encryptString(JSON.stringify({ ...original, sessions: ['invalid fingerprint'] })),
    desktop.encryptString(JSON.stringify({ ...original, directories: 'invalid directories' })),
    desktop.encryptString(JSON.stringify({ ...original, directories: [] }))
  ]
  for (const encrypted of malformed)
    expect(() => readWindowsRecoveryInventory(paths, cipher(), { ...response, encrypted })).toThrow(
      expect.objectContaining({
        diagnostic: { code: 'live-proof-failed', detail: 'invalid-response' }
      })
    )
  const encrypted = desktop.encryptString(
    JSON.stringify({ ...original, marker: original.marker + '\n' })
  )
  expect(() => readWindowsRecoveryInventory(paths, cipher(), { ...response, encrypted })).toThrow(
    expect.objectContaining({ diagnostic: { code: 'key-verification-failed' } })
  )
})

it.each(['configRoot', 'profilePath'] as const)(
  'rejects replacement of %s at the same path',
  (field) => {
    const { paths, cipher, state, localState, owner, response } = fixture()
    renameSync(paths[field], paths[field] + '-old')
    mkdirSync(paths[field])
    writeFileSync(state, localState)
    expect(() => owner.prove('new')).toThrow()
    expect(() => readWindowsRecoveryInventory(paths, cipher(), response)).toThrow()
  }
)

it('cannot adopt a config directory swapped between cold validation and attachment', () => {
  const { paths, binding, desktop } = fixture()
  renameSync(paths.configRoot, paths.configRoot + '-old')
  mkdirSync(paths.configRoot)
  expect(() => createWindowsRecoveryOwner(paths, binding, desktop.encryptString)).toThrow()
})

it('accepts a DPAPI audit rewrap only when the cold and live AES keys agree', () => {
  const { paths, cipher, state, owner, response, binding, file } = fixture()
  busy.add(file)
  writeFileSync(
    state,
    JSON.stringify({
      os_crypt: {
        audit_enabled: true,
        encrypted_key: Buffer.from('DPAPIrewrapped').toString('base64')
      }
    })
  )
  expect(() => readWindowsRecoveryInventory(paths, cipher(), response)).toThrow()
  const next = { challenge: 'next', encrypted: owner.prove('next') }
  expect(readWindowsRecoveryInventory(paths, cipher(), next)).toEqual([])
  expect(() => readWindowsRecoveryInventory(paths, cipher(2), next)).toThrow()

  // Even if Electron and Node both adopt a new key, it cannot decrypt the cold marker.
  const changed = createWindowsRecoveryOwner(paths, binding, cipher(2).encryptString)
  changed.trackSession(paths.profilePath)
  const swapped = { challenge: 'swapped', encrypted: changed.prove('swapped') }
  expect(() => readWindowsRecoveryInventory(paths, cipher(2), swapped)).toThrow(
    expect.objectContaining({ diagnostic: { code: 'key-verification-failed' } })
  )
  writeFileSync(state, '{}')
  expect(() => owner.prove('missing')).toThrow()
  expect(() => readWindowsRecoveryInventory(paths, cipher(), next)).toThrow()
})

it('checks new readable sibling databases and rejects malformed files in a live session', () => {
  const { paths, file, cipher, desktop, response } = fixture()
  busy.add(file)
  const sibling = join(paths.profilePath, 'Cookies')
  const value = desktop.encryptString('new-sibling')
  const db = new DatabaseSync(sibling)
  try {
    db.exec('CREATE TABLE cookies (encrypted_value BLOB)')
    db.prepare('INSERT INTO cookies VALUES (?)').run(value)
  } finally {
    db.close()
  }
  expect(readWindowsRecoveryInventory(paths, cipher(), response)).toEqual([value])
  writeFileSync(sibling, 'invalid')
  expect(() => readWindowsRecoveryInventory(paths, cipher(), response)).toThrow(/recovery/)
})
