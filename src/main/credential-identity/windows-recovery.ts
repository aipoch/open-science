import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { SecureStorageCipher } from './cipher-contract'
import { readCredentialCiphertexts, verifyCredentialCiphertexts } from './ciphertext-inventory'
import { CredentialIdentityError } from './identity-contract'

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
function cookieStoreId(path: string): string | undefined {
  const network = join(path, 'Network')
  const directory = lstatSync(network, { bigint: true, throwIfNoEntry: false })
  if (!directory) return undefined
  if (!directory.isDirectory() || !directory.ino) throw recoveryFailure()
  const file = lstatSync(join(network, 'Cookies'), { bigint: true, throwIfNoEntry: false })
  if (!file) return undefined
  if (!file.isFile() || !file.ino) throw recoveryFailure()
  return fingerprint(directoryId(path), String(directory.ino), String(file.dev), String(file.ino))
}

function recoveryFailure(): CredentialIdentityError {
  return new CredentialIdentityError('windows-profile-key-unavailable', undefined, {
    code: 'profile-changed'
  })
}

// Chromium updates unrelated Local State fields throughout the session.
function profileId(profilePath: string): string {
  const path = join(profilePath, 'Local State')
  if (statSync(path).size > 8 * 1024 * 1024) throw recoveryFailure()
  const state = JSON.parse(readFileSync(path, 'utf8'))
  const key = state?.os_crypt?.encrypted_key
  if (typeof key !== 'string' || !key) throw recoveryFailure()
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
  if (!cipher.isEncryptionAvailable()) throw recoveryFailure()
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

const proofSchema = z.strictObject({
  challenge: z.string(),
  marker: z.string(),
  profile: z.string(),
  config: z.string(),
  sessions: z.array(z.string())
})

export function createWindowsRecoveryOwner(
  paths: Paths,
  binding: ValidatedProfile,
  encrypt: (value: string) => Buffer
): { trackSession(path: string | null): void; prove(challenge: string): Buffer } {
  const { directory, marker } = binding
  const config = directoryId(paths.configRoot)
  if (directory !== directoryId(paths.profilePath) || (binding.config && binding.config !== config))
    throw recoveryFailure()
  // session-created can precede creation of the partition and its database.
  // Pin each identity on first observation. Never refresh an existing binding.
  const sessions = new Map<string, { directory?: string; store?: string }>()
  return {
    trackSession(path) {
      if (!path || sessions.has(path)) return
      try {
        sessions.set(path, { directory: existingDirectoryId(path), store: cookieStoreId(path) })
      } catch {
        // Unidentified partitions still require the ordinary on-disk check.
      }
    },
    prove(challenge) {
      const profile = profileId(paths.profilePath)
      if (directory !== directoryId(paths.profilePath) || config !== directoryId(paths.configRoot))
        throw recoveryFailure()
      const stores: string[] = []
      for (const [path, session] of sessions) {
        try {
          const directory = directoryId(path)
          session.directory ??= directory
          if (directory !== session.directory) continue
          session.store ??= cookieStoreId(path)
          if (session.store) stores.push(session.store)
        } catch {
          // A removed or inaccessible session grants no exception.
        }
      }
      return encrypt(JSON.stringify({ challenge, marker, profile, config, sessions: stores }))
    }
  }
}

export function readWindowsRecoveryInventory(
  paths: Paths,
  cipher: SecureStorageCipher,
  response: { challenge: string; encrypted: Buffer }
): Buffer[] {
  let proof: z.infer<typeof proofSchema>
  try {
    // Require authenticated v10 encryption. Legacy DPAPI records do not prove profile-key use.
    if (response.encrypted.subarray(0, 3).toString() !== 'v10') throw recoveryFailure()
    const profile = profileId(paths.profilePath)
    proof = proofSchema.parse(JSON.parse(cipher.decryptString(response.encrypted)))
    // The same DPAPI-unwrapped key must decrypt both the live Electron response
    // and the cold marker, even if both processes have since adopted another key.
    const marker = Buffer.from(proof.marker, 'base64')
    if (
      marker.subarray(0, 3).toString() !== 'v10' ||
      cipher.decryptString(marker) !== validationMarker ||
      proof.challenge !== response.challenge ||
      proof.profile !== profile ||
      proof.config !== directoryId(paths.configRoot)
    )
      throw recoveryFailure()
  } catch {
    throw recoveryFailure()
  }
  const current = readCredentialCiphertexts(paths, (path) => {
    const store = cookieStoreId(path)
    return store !== undefined && proof.sessions.includes(store)
  })
  // SQLite snapshots can take time. Reject replacement of the key or either directory mid-scan.
  try {
    if (
      proof.profile !== profileId(paths.profilePath) ||
      proof.config !== directoryId(paths.configRoot)
    )
      throw recoveryFailure()
  } catch {
    throw recoveryFailure()
  }
  return current
}
