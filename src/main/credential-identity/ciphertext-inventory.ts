import { PROTECTED_STRING_PREFIX } from './protected-string-format'
import {
  decodeRayTokenDocument,
  rayTokenFileName,
  rayTokenDocumentMaxBytes
} from './ray-token-document'
import { computeAccountFileNames, decodeComputeAccountDocument } from './compute-account-document'
import { decodeDeviceCredentialsDocument } from '../settings/device-credentials-codec'
import { DEVICE_CREDENTIAL_RESOURCE_LIMITS } from '../settings/device-credential-resource-limits'
import { validateSettingsDocumentShape } from '../settings/document-shape'
import { settingsDocumentReadError } from '../settings/document-read-error'
import { SETTINGS_RESOURCE_LIMITS } from '../settings/settings-resource-limits'
import {
  decodeTeamCredentialDocument,
  TEAM_CREDENTIALS_FILE,
  teamCredentialDocumentMaxBytes
} from './team-credential-document'
import { isRecoverableDurableJsonTemporaryFile } from '@aipoch/durable-files'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  type BigIntStats
} from 'node:fs'
import { join } from 'node:path'
import { withReadOnlySqliteSnapshot as database } from './sqlite-snapshot'
import { CredentialIdentityError } from './selection'
import {
  CredentialInventoryFailure,
  credentialSystemCode,
  type InventoryDiagnostic
} from './diagnostic'

const computeAccountInventoryMaxBytes = 64 * 1024 * 1024
const credentialDocumentLimits = {
  'settings.json': SETTINGS_RESOURCE_LIMITS.documentBytes,
  'credentials.json': DEVICE_CREDENTIAL_RESOURCE_LIMITS.documentBytes,
  [TEAM_CREDENTIALS_FILE]: teamCredentialDocumentMaxBytes,
  [computeAccountFileNames['hugging-face']]: computeAccountInventoryMaxBytes,
  [computeAccountFileNames.modal]: computeAccountInventoryMaxBytes,
  [rayTokenFileName]: rayTokenDocumentMaxBytes
}

const documentState = (path: string): BigIntStats | undefined =>
  lstatSync(path, { bigint: true, throwIfNoEntry: false })

const sameDocumentState = (initial: BigIntStats, current: BigIntStats | undefined): boolean =>
  current !== undefined &&
  current.isFile() &&
  initial.dev === current.dev &&
  initial.ino === current.ino &&
  initial.size === current.size &&
  initial.mtimeNs === current.mtimeNs &&
  initial.ctimeNs === current.ctimeNs

const changedDocument = (): CredentialInventoryFailure =>
  new CredentialInventoryFailure('read-files', 'source-changed', 'Credential document changed')

const readDocument = (path: string, initial: BigIntStats, maxBytes: number): string => {
  if (!initial.isFile())
    throw new CredentialInventoryFailure(
      'read-files',
      'unsupported-file',
      'Invalid credential file'
    )
  if (initial.size > BigInt(maxBytes))
    throw new CredentialInventoryFailure(
      'read-files',
      'too-large',
      'Credential document is too large'
    )

  const fd = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  )
  try {
    if (!sameDocumentState(initial, fstatSync(fd, { bigint: true }))) throw changedDocument()
    const bytes = Buffer.allocUnsafe(Number(initial.size))
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!count) throw changedDocument()
      offset += count
    }
    if (
      !sameDocumentState(initial, fstatSync(fd, { bigint: true })) ||
      !sameDocumentState(initial, documentState(path))
    )
      throw changedDocument()
    return bytes.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

// Read the original documents directly: the normal durable store may promote crash-recovery temps
// or sanitize fields. Neither action is allowed before the selected key proves it can read them.
const readCiphertexts = (
  options: { configRoot: string; profilePath?: string },
  identifyLiveSession?: (path: string) => boolean | InventoryDiagnostic['lockedStore']
): Buffer[] => {
  const values: Buffer[] = []
  let lockedStore: InventoryDiagnostic['lockedStore']
  let source: InventoryDiagnostic['source'] = 'configuration'
  let stage: InventoryDiagnostic['stage'] = 'read-files'
  function fail(reason: InventoryDiagnostic['reason'], message: string): never {
    throw new CredentialInventoryFailure(stage, reason, message)
  }
  const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
  const collectRef = (value: unknown, prefix = 'enc:'): void => {
    if (typeof value !== 'string' || !value.startsWith(prefix)) return
    const encoded = value.slice(prefix.length)
    const bytes = Buffer.from(encoded, 'base64')
    if (!bytes.length || bytes.toString('base64') !== encoded)
      fail('invalid-ciphertext', 'Invalid ciphertext reference')
    values.push(bytes)
  }
  const collectDocument = (contents: string, name: string): void => {
    if (name === TEAM_CREDENTIALS_FILE) {
      collectRef(decodeTeamCredentialDocument(contents).credentialRef)
      return
    }
    if (name === rayTokenFileName) {
      for (const { sealed } of decodeRayTokenDocument(contents).entries)
        collectRef(sealed, PROTECTED_STRING_PREFIX)
      return
    }
    if (name !== 'settings.json' && name !== 'credentials.json') {
      const account = decodeComputeAccountDocument(contents)
      if (account.source === 'managed') collectRef(account.sealed, PROTECTED_STRING_PREFIX)
      return
    }
    const value: unknown =
      name === 'credentials.json' ? decodeDeviceCredentialsDocument(contents) : JSON.parse(contents)
    if (name === 'settings.json') validateSettingsDocumentShape(value)
    const document = record(value)
    if (name === 'credentials.json') {
      for (const item of list(document.credentials)) {
        const credential = record(item)
        if (credential.kind === 'api_key' || credential.kind === 'token')
          collectRef(credential.secretRef)
        if (credential.kind === 'oauth') {
          collectRef(credential.clientSecretRef)
          collectRef(credential.stateRef)
        }
      }
      return
    }
    collectRef(document.githubTokenRef)
    for (const provider of list(document.providers)) collectRef(record(provider).keyRef)
    for (const service of list(record(document.classification).services))
      collectRef(record(service).keyRef)
    for (const service of list(document.speechServices)) collectRef(record(service).keyRef)
    for (const service of list(document.imageServices)) collectRef(record(service).keyRef)
    const connectors = record(document.connectors)
    collectRef(connectors.ncbiApiKeyRef)
    collectRef(connectors.openAlexApiKeyRef)
    // Retain retired refs in the startup inventory until an explicit migration removes them from
    // settings.json. They are no longer exposed or writable, but skipping them could select a new
    // credential identity before the encrypted legacy value is safely discarded.
    collectRef(connectors.semanticScholarApiKeyRef)
    for (const item of list(connectors.customMcpServers)) {
      const server = record(item)
      for (const ref of Object.values(record(server.envRefs))) collectRef(ref)
      for (const ref of Object.values(record(server.headerRefs))) collectRef(ref)
      collectRef(server.oauthClientSecretRef)
      collectRef(server.oauthRef)
    }
  }
  const collectJob = (row: Record<string, unknown>): void => {
    if (row.sensitiveDataEncrypted !== 1) return
    for (const field of [
      'intent',
      'command',
      'environment',
      'remoteWorkdir',
      'stdoutTail',
      'stderrTail',
      'lastPollError',
      'harvestError'
    ])
      collectRef(row[field], PROTECTED_STRING_PREFIX)
    for (const field of [
      'resourceRequest',
      'inputManifest',
      'outputManifest',
      'harvestConfig',
      'remoteHandle',
      'leftOnRemote'
    ]) {
      const value = row[field]
      if (typeof value !== 'string') continue
      const container: unknown = JSON.parse(value)
      if (Array.isArray(container)) {
        if (container.length === 2 && container[0] === 'open-science:protected-json:v1')
          collectRef(container[1], PROTECTED_STRING_PREFIX)
      } else {
        const object = record(container)
        if (Object.keys(object).length === 1)
          collectRef(object['open-science:protected-json:v1'], PROTECTED_STRING_PREFIX)
      }
    }
  }
  try {
    if (existsSync(options.configRoot)) {
      const entries = readdirSync(options.configRoot).sort()
      for (const [name, maxBytes] of Object.entries(credentialDocumentLimits)) {
        source = name === 'settings.json' ? 'settings' : 'credentials'
        stage = 'read-files'
        const path = join(options.configRoot, name)
        const temporaryFiles = (names: string[]): string[] =>
          names.filter((entry) => {
            const candidate = process.platform === 'win32' ? entry.toLowerCase() : entry
            return candidate.startsWith(`${name}.`) && candidate.endsWith('.tmp')
          })
        const pending = temporaryFiles(entries)
        if (pending.some((entry) => !isRecoverableDurableJsonTemporaryFile(path, entry)))
          fail('pending-document', 'Pending credential document requires recovery')
        const primary = documentState(path)
        const candidates = pending.map((entry) => {
          const candidatePath = join(options.configRoot, entry)
          const state = documentState(candidatePath)
          if (!state) throw changedDocument()
          return { path: candidatePath, state, temporary: true }
        })
        const documents = primary
          ? [{ path, state: primary, temporary: false }, ...candidates]
          : candidates
        for (const document of documents) {
          stage = 'read-files'
          try {
            const contents = readDocument(document.path, document.state, maxBytes)
            stage = 'parse-document'
            collectDocument(contents, name)
          } catch (cause) {
            // An interrupted write can leave incomplete JSON. The durable store already skips
            // these candidates. Parse complete candidates with the same schema as committed files.
            if (document.temporary && cause instanceof SyntaxError) continue
            if (name === 'settings.json')
              throw settingsDocumentReadError(
                path,
                cause instanceof SyntaxError ? new Error('Invalid JSON.') : cause
              )
            if (cause instanceof CredentialInventoryFailure) throw cause
            if (stage === 'parse-document')
              fail(
                cause instanceof SyntaxError ? 'invalid-json' : 'invalid-document',
                'Invalid credential document'
              )
            throw cause
          }
        }
        if (pending.length) {
          stage = 'read-files'
          const currentPending = temporaryFiles(readdirSync(options.configRoot).sort())
          const currentPrimary = documentState(path)
          if (
            (primary
              ? !sameDocumentState(primary, currentPrimary)
              : currentPrimary !== undefined) ||
            currentPending.length !== pending.length ||
            pending.some((entry, index) => entry !== currentPending[index]) ||
            candidates.some(
              (candidate) => !sameDocumentState(candidate.state, documentState(candidate.path))
            )
          )
            throw changedDocument()
        }
      }
    }
    source = 'application-database'
    stage = 'read-database'
    database(join(options.configRoot, 'open-science.db'), (db) => {
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((row) => row.name)
      )
      if (tables.has('ComputeCredential')) {
        for (const row of db.prepare('SELECT ciphertext FROM ComputeCredential').iterate()) {
          if (!(row.ciphertext instanceof Uint8Array))
            fail('invalid-ciphertext', 'Invalid compute ciphertext')
          values.push(Buffer.from(row.ciphertext))
        }
      }
      if (tables.has('ComputeJob')) {
        for (const row of db.prepare('SELECT * FROM ComputeJob').iterate()) collectJob(row)
      }
      if (tables.has('ComputeAuthOperation')) {
        for (const row of db
          .prepare('SELECT requestFingerprint FROM ComputeAuthOperation')
          .iterate()) {
          // Older bookkeeping may contain an opaque fingerprint, with no protected key envelope.
          // Preserve it unchanged; only the versioned encrypted form contains an OSCrypt value.
          if (typeof row.requestFingerprint !== 'string' || !row.requestFingerprint.startsWith('['))
            continue
          const fingerprint: unknown = JSON.parse(row.requestFingerprint)
          if (
            !Array.isArray(fingerprint) ||
            fingerprint[0] !== 1 ||
            typeof fingerprint[1] !== 'string'
          )
            fail('invalid-ciphertext', 'Invalid compute credential fingerprint')
          collectRef(`enc:${fingerprint[1]}`)
        }
      }
    })
    if (options.profilePath === undefined) return values
    // Electron stores persistent partitions alongside its default profile. Opening either in
    // Chromium before this check can discard cookies which the newly selected key cannot decrypt.
    const profiles = [options.profilePath]
    source = 'browser-profile'
    stage = 'inspect-profile'
    const partitions = join(options.profilePath, 'Partitions')
    if (existsSync(partitions)) {
      for (const entry of readdirSync(partitions, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) fail('unsupported-file', 'Unverifiable profile partition')
        if (entry.isDirectory()) profiles.push(join(partitions, entry.name))
      }
    }
    for (const profile of profiles) {
      for (const relative of ['Cookies', 'Network/Cookies']) {
        source = 'cookies'
        stage = 'read-database'
        try {
          database(join(profile, relative), (db) => {
            for (const row of db
              .prepare('SELECT encrypted_value FROM cookies WHERE length(encrypted_value) > 0')
              .iterate()) {
              if (!(row.encrypted_value instanceof Uint8Array))
                fail('invalid-ciphertext', 'Invalid encrypted cookie')
              values.push(Buffer.from(row.encrypted_value))
            }
          })
        } catch (error) {
          // A verified Chromium session can hold its main database open on Windows.
          // Keep validating every readable store, including siblings in the same directory.
          if (
            error instanceof CredentialInventoryFailure &&
            error.stage === 'read-files' &&
            error.reason === 'operation-failed' &&
            error.systemCode === 'EBUSY' &&
            relative === 'Network/Cookies' &&
            identifyLiveSession
          ) {
            const match = identifyLiveSession(profile)
            if (match === true) continue
            if (match) lockedStore = match
          }
          throw error
        }
      }
    }
    return values
  } catch (error) {
    if (error instanceof Error && error.name === 'SettingsDocumentReadError') throw error
    const failure = error instanceof CredentialInventoryFailure ? error : undefined
    throw new CredentialIdentityError('ciphertext-inventory-unavailable', undefined, {
      code: 'inventory-failed',
      ...(lockedStore ? { lockedStore } : {}),
      source,
      stage: failure?.stage ?? stage,
      reason: failure?.reason ?? 'operation-failed',
      systemCode: failure?.systemCode ?? credentialSystemCode(error)
    })
  }
}

// Shared application credentials determine which profile key an older CLI requires. Cookies in
// an unselected browser profile keep their own key and must not be assigned to another profile.
export const readConfigurationCredentialCiphertexts = (configRoot: string): Buffer[] =>
  readCiphertexts({ configRoot })

// Startup always validates the complete inventory of the profile it will actually open.
export const readCredentialCiphertexts = (
  options: {
    configRoot: string
    profilePath: string
  },
  identifyLiveSession?: (path: string) => boolean | InventoryDiagnostic['lockedStore']
): Buffer[] => readCiphertexts(options, identifyLiveSession)

// This is a real secret-read phase, deliberately separate from metadata probing. The caller runs
// it only after Electron has bound OSCrypt to the selected identity, before any app/profile writer.
export const verifyCredentialCiphertexts = (
  ciphertexts: readonly Buffer[],
  decrypt: (value: Buffer) => string
): void => {
  try {
    for (const value of ciphertexts) decrypt(value)
  } catch (error) {
    if (error instanceof CredentialIdentityError) throw error
    throw new CredentialIdentityError('decryption-failed')
  }
}
