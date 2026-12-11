import type { SecureStorageCipher } from './cipher-contract'
import {
  readCredentialCiphertextInventory,
  readCredentialCiphertexts,
  verifyCredentialCiphertexts
} from './ciphertext-inventory'
import { selectLinuxCredentialBackend } from './linux-backend'
import { probeLinuxKWalletIdentity } from './linux-kwallet'
import { probeLinuxCredentialIdentity } from './linux-secret-service'
import { probeCredentialIdentity } from './probe'
import { credentialCipher, installCredentialAccess } from './runtime'
import {
  CredentialIdentityError,
  selectCredentialIdentity,
  type CredentialIdentity
} from './selection'
import { validateWindowsProfileKey } from './windows-profile-key'

export const selectStartupCredentialIdentity = (
  options: Omit<
    Parameters<typeof selectCredentialIdentity>[0],
    'probe' | 'linuxProbe' | 'linuxBackend'
  >
): CredentialIdentity => {
  const linuxBackend =
    options.platform === 'linux' && options.credentialStore !== 'file'
      ? selectLinuxCredentialBackend(options.linuxPasswordStore)
      : undefined
  return selectCredentialIdentity({
    ...options,
    probe: probeCredentialIdentity,
    linuxBackend,
    linuxProbe:
      linuxBackend && linuxBackend !== 'gnome_libsecret'
        ? () => probeLinuxKWalletIdentity(linuxBackend)
        : probeLinuxCredentialIdentity
  })
}

// The entire inventory is read before Electron can initialize a profile or create a missing key.
export const prepareCredentialValidation = (
  identity: CredentialIdentity,
  paths: { configRoot: string; profilePath: string },
  preloadedCiphertexts?: readonly Buffer[],
  options?: { allowLockedWindowsCookies?: boolean; platform?: NodeJS.Platform }
): ((cipher: SecureStorageCipher, recover: (error: CredentialIdentityError) => void) => void) => {
  const { ciphertexts, lockedCookies } =
    identity.backend === 'file'
      ? { ciphertexts: [] as Buffer[], lockedCookies: false }
      : preloadedCiphertexts
        ? { ciphertexts: [...preloadedCiphertexts], lockedCookies: false }
        : options?.allowLockedWindowsCookies
          ? readCredentialCiphertextInventory({
              ...paths,
              allowLockedWindowsCookies: true,
              platform: options.platform
            })
          : { ciphertexts: readCredentialCiphertexts(paths), lockedCookies: false }
  if (identity.backend === 'windows-dpapi')
    validateWindowsProfileKey({
      profilePath: paths.profilePath,
      hasCiphertexts: ciphertexts.length > 0 || lockedCookies
    })
  if ('exists' in identity && !identity.exists && (ciphertexts.length || lockedCookies))
    throw new CredentialIdentityError('key-missing-for-existing-ciphertext')
  if (identity.backend === 'mac-keychain' && !identity.exists) {
    // Electron's native network service can use OSCrypt without going through the JS cipher.
    // Before the first await/profile write, unconfirmed selection needs metadata evidence that
    // the selected key either exists or is definitely absent. This never calls safeStorage.
    const result = probeCredentialIdentity(identity.appName)
    if (result.status !== 'exists' && result.status !== 'not-found')
      throw new CredentialIdentityError(`initialization-probe-${result.status}`, {
        appName: identity.appName,
        ...result
      })
  }
  return (cipher, recover) => {
    installCredentialAccess({
      identity,
      cipher,
      probe:
        identity.backend === 'linux-kwallet'
          ? () => probeLinuxKWalletIdentity(identity.passwordStore, identity.wallet)
          : identity.backend === 'linux-secret-service'
            ? probeLinuxCredentialIdentity
            : probeCredentialIdentity,
      recover
    })
    if (identity.backend === 'linux-secret-service' || identity.backend === 'linux-kwallet')
      credentialCipher(cipher).isEncryptionAvailable()
    verifyCredentialCiphertexts(ciphertexts, (value) =>
      credentialCipher(cipher).decryptString(value)
    )
  }
}
