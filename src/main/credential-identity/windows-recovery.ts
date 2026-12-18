import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { SecureStorageCipher } from './cipher-contract'
import { readCredentialCiphertexts, verifyCredentialCiphertexts } from './ciphertext-inventory'
import { credentialSystemCode } from './diagnostic'
import { CredentialIdentityError } from './identity-contract'
import { MAX_PROOF_BYTES, windowsLiveProofFailure } from './recovery-inventory'

type Paths = { configRoot: string; profilePath: string }
const validationMarker = 'open-science:validated-windows-profile:v1'
type ValidatedProfile = Readonly<{ directory: string; config?: string; marker: string }>

function existingDirectoryId(path: string): string | undefined {
  try {
    return directoryId(path)
  } catch (error) {
    // On first run the backend may create the configuration directory after preflight.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

const fingerprint = (...parts: string[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex')

function directoryId(path: string): string {
  const canonical = realpathSync(path)
  const info = statSync(canonical, { bigint: true })
  if (!info.isDirectory() || !info.ino) throw recoveryFailure()
  return fingerprint(canonical.toLowerCase(), String(info.dev), String(info.ino))
}

// Windows Electron uses Network/Cookies. Metadata remains available when Chromium
// denies shared reads. Bind the actual file so a different locked file cannot inherit trust.
function cookieStoreIdentity(path: string): { directory: string; store: string } | undefined {
  const network = join(path, 'Network')
  const directory = lstatSync(network, { bigint: true, throwIfNoEntry: false })
  if (!directory) return undefined
  if (!directory.isDirectory() || !directory.ino) throw recoveryFailure()
  const file = lstatSync(join(network, 'Cookies'), { bigint: true, throwIfNoEntry: false })
  if (!file) return undefined
  if (!file.isFile() || !file.ino) throw recoveryFailure()
  const profile = directoryId(path)
  return {
    directory: profile,
    store: fingerprint(profile, String(directory.ino), String(file.dev), String(file.ino))
  }
}

type RecoveryFailureCode =
  | 'key-verification-failed'
  | 'profile-verification-failed'
  | 'profile-too-large'
  | 'profile-invalid-json'

function recoveryFailure(
  code: RecoveryFailureCode = 'profile-verification-failed'
): CredentialIdentityError {
  return new CredentialIdentityError('windows-profile-key-unavailable', undefined, {
    code
  })
}

// Chromium updates unrelated Local State fields throughout the session.
function profileId(profilePath: string): string {
  const path = join(profilePath, 'Local State')
  let contents: string
  try {
    if (statSync(path).size > 8 * 1024 * 1024) throw recoveryFailure('profile-too-large')
    contents = readFileSync(path, 'utf8')
  } catch (error) {
    if (error instanceof CredentialIdentityError) throw error
    throw new CredentialIdentityError('windows-profile-key-unavailable', undefined, {
      code: 'profile-read-failed',
      systemCode: credentialSystemCode(error)
    })
  }
  let state: { os_crypt?: { encrypted_key?: unknown } } | null
  try {
    state = JSON.parse(contents)
  } catch {
    throw recoveryFailure('profile-invalid-json')
  }
  const key = state?.os_crypt?.encrypted_key
  if (typeof key !== 'string' || !key) throw recoveryFailure('key-verification-failed')
  return fingerprint(directoryId(profilePath), key)
}

// Run under the bootstrap lease before opening Chromium, including when adopting a CLI owner.
// Keep only identities, never a long-lived copy of the key or an application credential list.
export function validateWindowsDesktopProfile(
  paths: Paths,
  ciphertexts: readonly Buffer[],
  cipher: SecureStorageCipher
): ValidatedProfile {
  const profile = profileId(paths.profilePath)
  const config = existingDirectoryId(paths.configRoot)
  if (!cipher.isEncryptionAvailable()) throw recoveryFailure('key-verification-failed')
  verifyCredentialCiphertexts(ciphertexts, (value) => cipher.decryptString(value))
  if (profileId(paths.profilePath) !== profile || existingDirectoryId(paths.configRoot) !== config)
    throw recoveryFailure()
  // Chromium may enable DPAPI auditing and rewrap the same AES key after startup.
  // Keep an authenticated v10 marker from the exact key that verified the cold inventory.
  return {
    directory: directoryId(paths.profilePath),
    config,
    marker: cipher.encryptString(validationMarker).toString('base64')
  }
}

const fingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/)
const proofSchema = z
  .strictObject({
    challenge: z.string(),
    marker: z.string(),
    profile: fingerprintSchema,
    config: fingerprintSchema,
    sessions: z.array(fingerprintSchema),
    // Optional diagnostic context only. Never grants or denies a store exemption.
    directories: z.array(fingerprintSchema).optional()
  })
  .refine(({ directories, sessions }) => !directories || directories.length === sessions.length)

export function createWindowsRecoveryOwner(
  paths: Paths,
  binding: ValidatedProfile,
  encrypt: (value: string) => Buffer
): { trackSession(path: string | null): void; prove(challenge: string): Buffer } {
  const { directory, marker } = binding
  const config = directoryId(paths.configRoot)
  if (directory !== directoryId(paths.profilePath) || (binding.config && binding.config !== config))
    throw recoveryFailure()
  const verifyBinding = (): void => {
    try {
      if (directory === directoryId(paths.profilePath) && config === directoryId(paths.configRoot))
        return
    } catch {
      // An unreadable directory cannot be verified.
    }
    throw recoveryFailure()
  }
  // session-created can precede creation of the partition and its database.
  // Pin each identity on first observation. Never refresh an existing binding.
  const sessions = new Map<string, { directory?: string; store?: string }>()
  return {
    trackSession(path) {
      if (!path || sessions.has(path)) return
      try {
        sessions.set(path, {
          directory: existingDirectoryId(path),
          store: cookieStoreIdentity(path)?.store
        })
      } catch {
        // Unidentified partitions still require the ordinary on-disk check.
      }
    },
    prove(challenge) {
      let profile: string
      try {
        profile = profileId(paths.profilePath)
      } catch (error) {
        if (
          error instanceof CredentialIdentityError &&
          error.diagnostic?.code === 'profile-read-failed'
        ) {
          verifyBinding()
          throw windowsLiveProofFailure('profile-read-failed', {
            systemCode: error.diagnostic.systemCode
          })
        }
        throw error
      }
      verifyBinding()
      const stores: string[] = []
      const directories: string[] = []
      for (const [path, session] of sessions) {
        try {
          const directory = directoryId(path)
          session.directory ??= directory
          if (directory !== session.directory) continue
          session.store ??= cookieStoreIdentity(path)?.store
          if (session.store) {
            stores.push(session.store)
            directories.push(directory)
          }
        } catch {
          // A removed or inaccessible session grants no exception.
        }
      }
      const proof = { challenge, marker, profile, config, sessions: stores }
      const detailed = JSON.stringify({ ...proof, directories })
      // v10 adds a prefix, nonce and tag. Keep the original capacity for large profiles.
      const plaintext =
        Buffer.byteLength(detailed) + 31 <= MAX_PROOF_BYTES ? detailed : JSON.stringify(proof)
      if (Buffer.byteLength(plaintext) + 31 > MAX_PROOF_BYTES)
        throw windowsLiveProofFailure('proof-too-large')
      try {
        return encrypt(plaintext)
      } catch {
        throw windowsLiveProofFailure('encrypt-failed')
      }
    }
  }
}

export function readWindowsRecoveryInventory(
  paths: Paths,
  cipher: SecureStorageCipher,
  response: { challenge: string; encrypted: Buffer }
): Buffer[] {
  // Require authenticated v10 encryption. Legacy DPAPI records do not prove profile-key use.
  if (response.encrypted.length > MAX_PROOF_BYTES) throw windowsLiveProofFailure('proof-too-large')
  if (response.encrypted.length <= 31 || response.encrypted.subarray(0, 3).toString() !== 'v10')
    throw windowsLiveProofFailure('invalid-response')
  let profile: string
  try {
    profile = profileId(paths.profilePath)
  } catch (error) {
    if (error instanceof CredentialIdentityError) throw error
    throw recoveryFailure()
  }
  let plaintext: string
  try {
    plaintext = cipher.decryptString(response.encrypted)
  } catch (error) {
    if (error instanceof CredentialIdentityError && error.diagnostic) throw error
    // A failed GCM tag alone cannot distinguish a different key from a damaged response.
    throw windowsLiveProofFailure('decrypt-failed')
  }
  let proof: z.infer<typeof proofSchema>
  try {
    proof = proofSchema.parse(JSON.parse(plaintext))
  } catch {
    throw windowsLiveProofFailure('invalid-response')
  }
  // The same DPAPI-unwrapped key must decrypt both the live Electron response
  // and the cold marker, even if both processes have since adopted another key.
  try {
    const marker = Buffer.from(proof.marker, 'base64')
    if (
      marker.toString('base64') !== proof.marker ||
      marker.subarray(0, 3).toString() !== 'v10' ||
      cipher.decryptString(marker) !== validationMarker
    )
      throw recoveryFailure('key-verification-failed')
  } catch (error) {
    if (error instanceof CredentialIdentityError && error.diagnostic) throw error
    throw recoveryFailure('key-verification-failed')
  }
  if (proof.challenge !== response.challenge) throw windowsLiveProofFailure('challenge-mismatch')
  try {
    if (proof.profile !== profile || proof.config !== directoryId(paths.configRoot))
      throw recoveryFailure()
  } catch {
    throw recoveryFailure()
  }
  const current = readCredentialCiphertexts(paths, (path) => {
    const identity = cookieStoreIdentity(path)
    if (!identity) return false
    if (proof.sessions.includes(identity.store)) return true
    if (!proof.directories) return false
    return proof.directories.includes(identity.directory) ? 'identity-changed' : 'unrecognized'
  })
  // SQLite snapshots can take time. Reject replacement of the key or either directory mid-scan.
  try {
    if (
      proof.profile !== profileId(paths.profilePath) ||
      proof.config !== directoryId(paths.configRoot)
    )
      throw recoveryFailure()
  } catch (error) {
    if (error instanceof CredentialIdentityError) throw error
    throw recoveryFailure()
  }
  return current
}
