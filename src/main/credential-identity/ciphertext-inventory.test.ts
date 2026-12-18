import { spawnSync } from 'node:child_process'
import { createCipheriv, createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readCredentialCiphertexts, verifyCredentialCiphertexts } from './ciphertext-inventory'
import { prepareCredentialValidation, selectStartupCredentialIdentity } from './bootstrap'
import { CredentialIdentityError } from './selection'
import { createCredentialAccess } from './access'
import { createNodeSecureStorageCipher } from './node-cipher'
import { resolveBootstrapConfigRoot, resolveElectronProfile } from '../storage/electron-profile'
import { SettingsDocumentStore } from '../settings/document-store'
import { decodeDeviceCredentialsDocument } from '../settings/device-credentials-codec'
import { TeamCredentialStore, TEAM_CREDENTIALS_FILE } from '../settings/team-credential-store'
import { readDurableJsonFile } from '@aipoch/durable-files'

const roots: string[] = []
const fixture = (): { configRoot: string; profilePath: string } => {
  const root = mkdtempSync(join(tmpdir(), 'credential-inventory-'))
  roots.push(root)
  const configRoot = join(root, 'config'),
    profilePath = join(root, 'profile')
  mkdirSync(configRoot)
  mkdirSync(profilePath)
  return { configRoot, profilePath }
}
const ref = (text: string): string => `enc:${Buffer.from(text).toString('base64')}`
afterEach(() => roots.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })))

describe('read-only ciphertext inventory', () => {
  it.each([23, 24])(
    'accepts a valid Windows cookie from Chromium schema v%i at startup',
    (version) => {
      const paths = fixture()
      const identity = { backend: 'windows-dpapi', appName: 'Open-Science' } as const
      const key = Buffer.alloc(32, 0x63)
      const nonce = Buffer.alloc(12, 0x42)
      const host = 'example.com'
      // Chromium v24 encrypts the binary SHA-256 domain digest before the cookie value.
      // Produce the record independently of the application's string encryption API.
      const plaintext = Buffer.concat([
        ...(version >= 24 ? [createHash('sha256').update(host).digest()] : []),
        Buffer.from('session-value')
      ])
      const producer = createCipheriv('aes-256-gcm', key, nonce)
      const encrypted = Buffer.concat([
        Buffer.from('v10'),
        nonce,
        producer.update(plaintext),
        producer.final(),
        producer.getAuthTag()
      ])
      const statePath = join(paths.profilePath, 'Local State')
      const state = JSON.stringify({
        os_crypt: { encrypted_key: Buffer.from('DPAPIfixture').toString('base64') }
      })
      writeFileSync(statePath, state)
      const cookiePath = join(paths.profilePath, 'Cookies')
      const db = new DatabaseSync(cookiePath)
      db.exec(
        'CREATE TABLE meta(key TEXT PRIMARY KEY, value INTEGER); CREATE TABLE cookies(host_key TEXT, encrypted_value BLOB)'
      )
      db.prepare('INSERT INTO meta VALUES (?, ?)').run('version', version)
      db.prepare('INSERT INTO cookies VALUES (?, ?)').run(host, encrypted)
      db.close()
      const original = readFileSync(cookiePath)
      // Only the OS key retrieval is injected, using its existing public dependency boundary.
      const cipher = createNodeSecureStorageCipher(identity, paths.profilePath, {
        readPassword: vi.fn(),
        unprotect: () => Buffer.from(key)
      })
      const recover = vi.fn()
      const access = createCredentialAccess({ identity, cipher, probe: vi.fn(), recover })
      let failure: unknown
      try {
        const inventory = readCredentialCiphertexts(paths)
        expect(inventory).toEqual([encrypted])
        try {
          verifyCredentialCiphertexts(inventory, (value) => access.decryptString(value))
        } catch (error) {
          failure = error
        }
        expect(readFileSync(cookiePath)).toEqual(original)
        expect(readFileSync(statePath, 'utf8')).toBe(state)
        expect(failure, 'valid cookie ciphertext must not block startup').toBeUndefined()
        expect(recover).not.toHaveBeenCalled()
      } finally {
        cipher.dispose()
        key.fill(0)
      }
    }
  )

  it('includes a retired literature credential in startup key validation', () => {
    const paths = fixture()
    writeFileSync(
      join(paths.configRoot, 'settings.json'),
      JSON.stringify({
        version: 1,
        connectors: { semanticScholarApiKeyRef: ref('retired-semantic-scholar-ciphertext') }
      })
    )
    expect(readCredentialCiphertexts(paths).map((value) => value.toString())).toContain(
      'retired-semantic-scholar-ciphertext'
    )
  })

  it('does not let an inactive journal bypass an unreadable application database', () => {
    const paths = fixture()
    const path = join(paths.configRoot, 'open-science.db')
    const original = Buffer.from('not a SQLite database')
    const journal = Buffer.alloc(28)
    writeFileSync(path, original)
    writeFileSync(`${path}-journal`, journal)
    expect(() => readCredentialCiphertexts(paths)).toThrow(
      expect.objectContaining({ reason: 'ciphertext-inventory-unavailable' })
    )
    expect(readFileSync(path)).toEqual(original)
    expect(readFileSync(`${path}-journal`)).toEqual(journal)
  })

  it.each([
    ['application', 'before journal sync'],
    ['cookies', 'before journal sync'],
    ['application', 'after spilling uncommitted pages'],
    ['cookies', 'after spilling uncommitted pages']
  ])('reads committed %s ciphertext after a writer exits %s', (store, stage) => {
    const paths = fixture()
    const path = join(
      store === 'application' ? paths.configRoot : paths.profilePath,
      store === 'application' ? 'open-science.db' : 'Cookies'
    )
    const table = store === 'application' ? 'ComputeCredential' : 'cookies'
    const column = store === 'application' ? 'ciphertext' : 'encrypted_value'
    const spill = stage === 'after spilling uncommitted pages'
    // Let SQLite create both crash states, without fabricating a journal header.
    const writer = spawnSync(process.execPath, [
      '--no-warnings',
      '-e',
      `
        const { DatabaseSync } = require('node:sqlite')
        const db = new DatabaseSync(process.argv[1])
        db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=5; PRAGMA cache_spill=${spill ? 'ON' : 'OFF'}')
        db.exec('CREATE TABLE ${table}(${column} BLOB, padding BLOB)')
        db.prepare('INSERT INTO ${table} VALUES (?, zeroblob(65536))').run(Buffer.from('committed-ciphertext'))
        db.exec('BEGIN IMMEDIATE')
        db.prepare('UPDATE ${table} SET ${column}=?, padding=randomblob(65536)').run(Buffer.from('uncommitted-ciphertext'))
        require('node:fs').writeSync(1, 'journal-written')
        process.kill(process.pid, 'SIGKILL')
        `,
      path
    ])
    expect(writer.error).toBeUndefined()
    expect(writer.stdout.toString()).toBe('journal-written')
    expect(writer.status).toBe(process.platform === 'win32' ? 1 : null)
    expect(writer.signal).toBe(process.platform === 'win32' ? null : 'SIGKILL')
    const original = readFileSync(path)
    const journal = readFileSync(`${path}-journal`)
    expect(journal.length).toBeGreaterThan(512)
    if (spill) expect(journal.subarray(0, 8).toString('hex')).toBe('d9d505f920a163d7')
    else {
      expect(journal.subarray(0, 12)).toEqual(Buffer.alloc(12))
      expect(journal.subarray(12, 28)).not.toEqual(Buffer.alloc(16))
    }

    // Establish the reported contrast using SQLite itself on an independent copy.
    const controlPath = join(paths.configRoot, 'control.db')
    copyFileSync(path, controlPath)
    copyFileSync(`${path}-journal`, `${controlPath}-journal`)
    const control = new DatabaseSync(controlPath, { readOnly: !spill })
    try {
      expect(control.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
      expect(
        Buffer.from(
          control.prepare(`SELECT ${column} FROM ${table}`).get()![column] as Uint8Array
        ).toString()
      ).toBe('committed-ciphertext')
    } finally {
      control.close()
    }

    const inspect = (): string[] | string => {
      try {
        return readCredentialCiphertexts(paths).map((value) => value.toString())
      } catch (error) {
        if (!(error instanceof CredentialIdentityError)) throw error
        return error.reason
      }
    }
    const first = inspect()
    const second = inspect()
    expect(readFileSync(path)).toEqual(original)
    expect(readFileSync(`${path}-journal`)).toEqual(journal)
    expect({ first, second }).toEqual({
      first: ['committed-ciphertext'],
      second: ['committed-ciphertext']
    })
  })

  it.each(['DELETE', 'PERSIST'])(
    'accepts an existing .open-science directory without renaming it after a completed %s transaction',
    (mode) => {
      const home = mkdtempSync(join(tmpdir(), 'credential-upgrade-home-'))
      roots.push(home)
      const appData = join(home, 'AppData', 'Roaming')
      const legacyProfile = join(appData, 'Open Science')
      mkdirSync(legacyProfile, { recursive: true })
      const configRoot = resolveBootstrapConfigRoot(home, true, {})
      expect(configRoot).toBe(join(home, '.open-science'))
      mkdirSync(configRoot)
      writeFileSync(
        join(configRoot, 'settings.json'),
        JSON.stringify({ version: 1, providers: [] })
      )
      const path = join(configRoot, 'open-science.db')
      const db = new DatabaseSync(path)
      // Only committed SQLite page writes are needed. This does not invent a historical app schema.
      db.exec(`PRAGMA journal_mode=${mode}; PRAGMA user_version=1; PRAGMA user_version=2`)
      db.close()
      const contents = (directory: string): Record<string, Buffer> =>
        Object.fromEntries(
          readdirSync(directory).map((name) => [name, readFileSync(join(directory, name))])
        )
      const original = contents(configRoot)
      if (mode === 'PERSIST') {
        expect(original['open-science.db-journal'].length).toBeGreaterThan(512)
        expect(original['open-science.db-journal'].subarray(0, 28)).toEqual(Buffer.alloc(28))
      }
      const preflight = (): string => {
        const selectedRoot = resolveBootstrapConfigRoot(home, true, {})
        const profilePath = resolveElectronProfile({
          appData,
          configRoot: selectedRoot,
          packaged: true,
          env: {}
        })
        // Renaming the configuration directory must not replace the Electron profile.
        expect(profilePath).toBe(legacyProfile)
        try {
          const identity = selectStartupCredentialIdentity({ platform: 'win32', packaged: true })
          prepareCredentialValidation(identity, { configRoot: selectedRoot, profilePath })
          return 'ready'
        } catch (error) {
          if (!(error instanceof CredentialIdentityError)) throw error
          return error.reason
        }
      }
      const beforeRename = preflight()
      expect(contents(configRoot)).toEqual(original)
      const backup = join(home, '.open-science.backup')
      renameSync(configRoot, backup)
      const afterRename = preflight()
      expect(afterRename).toBe('ready')
      expect(existsSync(configRoot)).toBe(false)
      expect(contents(backup)).toEqual(original)
      renameSync(backup, configRoot)
      const afterRestore = preflight()
      expect(contents(configRoot)).toEqual(original)
      expect(readdirSync(legacyProfile)).toEqual([])
      expect({ beforeRename, afterRename, afterRestore }).toEqual({
        beforeRename: 'ready',
        afterRename: 'ready',
        afterRestore: 'ready'
      })
    }
  )

  it.each(['DELETE', 'PERSIST'])(
    'reads committed profile cookies after a completed %s transaction',
    (mode) => {
      const paths = fixture()
      const directory = join(paths.profilePath, 'Network')
      mkdirSync(directory)
      const path = join(directory, 'Cookies')
      const db = new DatabaseSync(path)
      db.exec(`PRAGMA journal_mode=${mode}; CREATE TABLE cookies(encrypted_value BLOB)`)
      db.prepare('INSERT INTO cookies VALUES (?)').run(Buffer.from('legacy-cookie'))
      db.close()
      const before = Object.fromEntries(
        readdirSync(directory).map((name) => [name, readFileSync(join(directory, name))])
      )
      if (mode === 'PERSIST') {
        expect(before['Cookies-journal'].length).toBeGreaterThan(512)
        expect(before['Cookies-journal'].subarray(0, 28)).toEqual(Buffer.alloc(28))
      }
      expect(readCredentialCiphertexts(paths).map((value) => value.toString())).toEqual([
        'legacy-cookie'
      ])
      expect(
        Object.fromEntries(
          readdirSync(directory).map((name) => [name, readFileSync(join(directory, name))])
        )
      ).toEqual(before)
    }
  )

  it('finds refs in settings and the shared credentials document without rewriting either', () => {
    const paths = fixture()
    const settings = JSON.stringify({
      version: 2,
      providers: [{ keyRef: ref('old-provider') }],
      classification: { services: [{ keyRef: ref('classification-key') }] },
      speechServices: [{ keyRef: ref('speech-key') }],
      imageServices: [{ keyRef: ref('image-key') }],
      connectors: { customMcpServers: [{ envRefs: { TOKEN: ref('old-env') } }] }
    })
    const credentials = JSON.stringify({
      version: 1,
      credentials: [
        {
          id: 'oauth',
          displayName: 'OAuth',
          kind: 'oauth',
          resourceUri: 'https://example.com/mcp',
          transport: 'streamable_http',
          oauth: {},
          createdAt: 1,
          updatedAt: 1,
          stateRef: ref('old-oauth')
        }
      ]
    })
    writeFileSync(join(paths.configRoot, 'settings.json'), settings)
    writeFileSync(join(paths.configRoot, 'credentials.json'), credentials)
    expect(readCredentialCiphertexts(paths).map((b) => b.toString())).toEqual([
      'old-provider',
      'classification-key',
      'speech-key',
      'image-key',
      'old-env',
      'old-oauth'
    ])
    expect(readFileSync(join(paths.configRoot, 'settings.json'), 'utf8')).toBe(settings)
    expect(readFileSync(join(paths.configRoot, 'credentials.json'), 'utf8')).toBe(credentials)
  })

  it('reads encrypted cookies from the default profile and persisted partitions without opening Chromium', () => {
    const paths = fixture()
    for (const relative of ['Network', 'Partitions/accounts/Network']) {
      const directory = join(paths.profilePath, relative)
      mkdirSync(directory, { recursive: true })
      const db = new DatabaseSync(join(directory, 'Cookies'))
      db.exec('CREATE TABLE cookies(encrypted_value BLOB)')
      db.prepare('INSERT INTO cookies VALUES (?)').run(Buffer.from(`v10:${relative}`))
      db.close()
    }
    expect(readCredentialCiphertexts(paths).map((b) => b.toString())).toEqual([
      'v10:Network',
      'v10:Partitions/accounts/Network'
    ])
  })

  it('finds compute passwords, protected job fields, and request fingerprint keys', () => {
    const paths = fixture()
    const db = new DatabaseSync(join(paths.configRoot, 'open-science.db'))
    db.exec(
      'CREATE TABLE ComputeCredential(ciphertext BLOB); CREATE TABLE ComputeJob(command TEXT, sensitiveDataEncrypted INTEGER); CREATE TABLE ComputeAuthOperation(requestFingerprint TEXT)'
    )
    db.prepare('INSERT INTO ComputeCredential VALUES (?)').run(Buffer.from('compute-password'))
    db.prepare('INSERT INTO ComputeJob VALUES (?, 1)').run(
      'open-science:protected:v1:' + Buffer.from('command').toString('base64')
    )
    db.prepare('INSERT INTO ComputeAuthOperation VALUES (?)').run(
      JSON.stringify([1, Buffer.from('fingerprint-key').toString('base64'), 'digest'])
    )
    db.close()
    expect(readCredentialCiphertexts(paths).map((b) => b.toString())).toEqual([
      'compute-password',
      'command',
      'fingerprint-key'
    ])
  })

  it('blocks unreadable or malformed existing documents instead of treating them as empty', () => {
    const paths = fixture()
    writeFileSync(join(paths.configRoot, 'credentials.json'), '{broken')
    expect(() => readCredentialCiphertexts(paths)).toThrow(/recovery/i)
    expect(readFileSync(join(paths.configRoot, 'credentials.json'), 'utf8')).toBe('{broken')
  })

  it('does not restore or promote pending credential documents while probing', () => {
    const paths = fixture()
    writeFileSync(
      join(paths.configRoot, 'credentials.json.123.tmp'),
      JSON.stringify({ secretRef: ref('pending') })
    )
    expect(() => readCredentialCiphertexts(paths)).toThrow(/recovery/i)
    expect(readdirSync(paths.configRoot)).toEqual(['credentials.json.123.tmp'])
  })

  it('validates a recoverable device credential and skips a torn write to the same document', async () => {
    const paths = fixture()
    const path = join(paths.configRoot, 'credentials.json')
    const temporary = `${path}.1700000000000-1.tmp`
    const torn = `${path}.1700000001000-2.tmp`
    const credential = {
      id: 'fixture',
      displayName: 'Example',
      kind: 'api_key',
      secretRef: ref('only-copy'),
      createdAt: 1,
      updatedAt: 1
    }
    const document = { version: 1, credentials: [credential] }
    writeFileSync(temporary, JSON.stringify(document))
    writeFileSync(torn, '{"version":1,"credentials":[')

    const inventory = readCredentialCiphertexts(paths)
    expect(inventory).toEqual([Buffer.from('only-copy')])
    expect(existsSync(path)).toBe(false)
    expect(existsSync(temporary)).toBe(true)
    expect(existsSync(torn)).toBe(true)
    verifyCredentialCiphertexts(inventory, () => 'valid')
    await expect(readDurableJsonFile(path, decodeDeviceCredentialsDocument)).resolves.toEqual({
      status: 'found',
      value: document
    })
    expect(readFileSync(path, 'utf8')).toBe(JSON.stringify(document))
    expect(readdirSync(paths.configRoot)).toEqual(['credentials.json'])
  })

  it('inventories Team credentials without promoting them before key verification', async () => {
    const paths = fixture()
    const path = join(paths.configRoot, TEAM_CREDENTIALS_FILE)
    const temporary = `${path}.1700000000000-1.tmp`
    const document = {
      version: 1,
      serverUrl: 'https://team.example.test',
      installationId: 'fixture-installation',
      credentialRef: ref('team-session'),
      updatedAt: 1
    }
    const contents = JSON.stringify(document)
    writeFileSync(temporary, contents)
    expect(readCredentialCiphertexts(paths)).toEqual([Buffer.from('team-session')])
    expect(existsSync(path)).toBe(false)
    expect(readFileSync(temporary, 'utf8')).toBe(contents)

    await expect(new TeamCredentialStore(paths.configRoot).readDocument()).resolves.toEqual(
      document
    )
    expect(readFileSync(path, 'utf8')).toBe(contents)
    expect(readCredentialCiphertexts(paths)).toEqual([Buffer.from('team-session')])
  })

  it('waits for an active current-format writer and preserves its file', () => {
    const paths = fixture()
    const temporary = join(
      paths.configRoot,
      `settings.json.${process.pid}-12345678-1234-1234-1234-123456789abc.tmp`
    )
    const contents = JSON.stringify({ version: 2, githubTokenRef: ref('staged') })
    writeFileSync(temporary, contents)
    expect(() => readCredentialCiphertexts(paths)).toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({ reason: 'pending-document' })
      })
    )
    expect(readFileSync(temporary, 'utf8')).toBe(contents)
  })

  it('blocks on a non-file at a recognized recovery path', () => {
    const paths = fixture()
    const temporary = join(paths.configRoot, 'credentials.json.1700000000000-1.tmp')
    mkdirSync(temporary)
    expect(() => readCredentialCiphertexts(paths)).toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({ reason: 'unsupported-file' })
      })
    )
    expect(readdirSync(paths.configRoot)).toEqual(['credentials.json.1700000000000-1.tmp'])
  })

  it('retains a newer settings recovery document alongside a valid committed file', () => {
    const paths = fixture()
    const path = join(paths.configRoot, 'settings.json')
    const primary = '{"version":2}'
    const future = '{"version":999,"opaque":"retain"}'
    const temporary = `${path}.1700000000000-1.tmp`
    writeFileSync(path, primary)
    writeFileSync(temporary, future)
    expect(() => readCredentialCiphertexts(paths)).toThrow(/newer than supported/)
    expect(readFileSync(path, 'utf8')).toBe(primary)
    expect(readFileSync(temporary, 'utf8')).toBe(future)
  })

  it.each([true, false])(
    'validates the documents left by a crashed settings writer (committed file present: %s)',
    async (hasPrimary) => {
      const paths = fixture()
      const path = join(paths.configRoot, 'settings.json')
      const committed = JSON.stringify({ version: 2, githubTokenRef: ref('committed') })
      const staged = JSON.stringify({ version: 2, githubTokenRef: ref('staged') })
      if (hasPrimary) writeFileSync(path, committed)
      const writer = spawnSync(process.execPath, [
        '-e',
        `
        const { writeDurableJsonFile } = require(process.argv[1])
        writeDurableJsonFile(process.argv[2], process.argv[3], {
          rename: async (source) => {
            require('node:fs').writeSync(1, source)
            process.kill(process.pid, 'SIGKILL')
          }
        }).catch((error) => { console.error(error); process.exitCode = 2 })
        `,
        createRequire(import.meta.url).resolve('@aipoch/durable-files'),
        path,
        staged
      ])
      expect(writer.error).toBeUndefined()
      expect(writer.status).toBe(process.platform === 'win32' ? 1 : null)
      expect(writer.signal).toBe(process.platform === 'win32' ? null : 'SIGKILL')
      const temporary = writer.stdout.toString()
      expect(readFileSync(temporary, 'utf8')).toBe(staged)
      expect(existsSync(path)).toBe(hasPrimary)

      const inventory = readCredentialCiphertexts(paths)
      expect(inventory).toEqual(
        (hasPrimary ? ['committed', 'staged'] : ['staged']).map((value) => Buffer.from(value))
      )
      expect(() =>
        verifyCredentialCiphertexts(inventory, (value) => {
          if (value.toString() === 'staged') throw new Error('Wrong key')
          return 'valid'
        })
      ).toThrow(expect.objectContaining({ reason: 'decryption-failed' }))
      expect(readFileSync(temporary, 'utf8')).toBe(staged)
      expect(existsSync(path)).toBe(hasPrimary)

      verifyCredentialCiphertexts(inventory, () => 'valid')
      await expect(
        new SettingsDocumentStore(paths.configRoot).readExisting()
      ).resolves.toMatchObject({ githubTokenRef: ref(hasPrimary ? 'committed' : 'staged') })
      expect(readFileSync(path, 'utf8')).toBe(hasPrimary ? committed : staged)
      expect(existsSync(temporary)).toBe(false)
      expect(readCredentialCiphertexts(paths)).toEqual([
        Buffer.from(hasPrimary ? 'committed' : 'staged')
      ])
    }
  )

  it('preserves a classified native key failure through the complete ciphertext validation boundary', () => {
    const failure = new CredentialIdentityError('native-secret-operation-failed')
    expect(() =>
      verifyCredentialCiphertexts([Buffer.from('v10fixture')], () => {
        throw failure
      })
    ).toThrow(failure)
    try {
      verifyCredentialCiphertexts([Buffer.from('v10fixture')], () => {
        throw failure
      })
    } catch (error) {
      expect(error).toBe(failure)
    }
  })

  it('verifies selected-key decryption without encrypting, clearing refs, or trying another name', () => {
    const ciphertext = Buffer.from('old-ciphertext')
    const decrypt = vi.fn(() => {
      throw new Error('wrong key')
    })
    expect(() => verifyCredentialCiphertexts([ciphertext], decrypt)).toThrow(/recovery/i)
    expect(decrypt).toHaveBeenCalledTimes(1)
    expect(ciphertext.toString()).toBe('old-ciphertext')
  })
})

it('keeps the precise settings recovery path when JSON is malformed before Electron starts', () => {
  const paths = fixture()
  const path = join(paths.configRoot, 'settings.json')
  writeFileSync(path, '{broken')
  let error: unknown
  try {
    readCredentialCiphertexts(paths)
  } catch (failure) {
    error = failure
  }
  expect(error).toMatchObject({ name: 'SettingsDocumentReadError' })
  expect(String(error)).toContain(path)
  expect(String(error)).toMatch(/Invalid JSON.*Restore this file/s)
  expect(readFileSync(path, 'utf8')).toBe('{broken')
})

it('supports databases from before compute credentials were introduced without migrating them', () => {
  const paths = fixture()
  const db = new DatabaseSync(join(paths.configRoot, 'open-science.db'))
  db.exec('CREATE TABLE Session(id TEXT); CREATE TABLE ComputeJob(command TEXT)')
  db.prepare('INSERT INTO ComputeJob VALUES (?)').run('echo scientific-output')
  db.close()
  const before = readFileSync(join(paths.configRoot, 'open-science.db'))
  expect(readCredentialCiphertexts(paths)).toEqual([])
  expect(readFileSync(join(paths.configRoot, 'open-science.db'))).toEqual(before)
})

it('does not interpret ordinary names, prompts, command output, or legacy opaque fingerprints as ciphertext', () => {
  const paths = fixture()
  writeFileSync(
    join(paths.configRoot, 'settings.json'),
    JSON.stringify({
      version: 2,
      providers: [{ name: 'enc:normal label', keyRef: ref('real-key') }],
      customPrompt: 'literal open-science:protected:v1:example',
      classification: { services: [{ keyRef: ref('classification-key') }] },
      connectors: { customMcpServers: [{ name: 'enc:label', args: ['enc:argument'] }] }
    })
  )
  writeFileSync(
    join(paths.configRoot, 'credentials.json'),
    JSON.stringify({
      version: 1,
      credentials: [
        {
          id: 'key',
          kind: 'api_key',
          displayName: 'enc:name',
          secretRef: ref('real-device-key'),
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
  )
  const db = new DatabaseSync(join(paths.configRoot, 'open-science.db'))
  db.exec(
    'CREATE TABLE ComputeJob(command TEXT, sensitiveDataEncrypted INTEGER); CREATE TABLE ComputeAuthOperation(requestFingerprint TEXT)'
  )
  db.prepare('INSERT INTO ComputeJob VALUES (?, 0)').run(
    'echo open-science:protected:v1:user-output'
  )
  db.prepare('INSERT INTO ComputeAuthOperation VALUES (?)').run('legacy-opaque-fingerprint')
  db.close()
  expect(readCredentialCiphertexts(paths).map((b) => b.toString())).toEqual([
    'real-key',
    'classification-key',
    'real-device-key'
  ])
})

it.each([
  null,
  [],
  {},
  { version: 2, credentials: [] },
  { version: 1 },
  { version: 1, credentials: [{}] },
  {
    version: 1,
    credentials: [
      { id: 'x', displayName: 'Missing kind', secretRef: ref('old'), createdAt: 1, updatedAt: 1 }
    ]
  }
])('rejects unsupported credentials document shape without replacing it: %j', (value) => {
  const paths = fixture()
  const path = join(paths.configRoot, 'credentials.json')
  const contents = JSON.stringify(value)
  writeFileSync(path, contents)
  expect(() => readCredentialCiphertexts(paths)).toThrow(/recovery/i)
  expect(readFileSync(path, 'utf8')).toBe(contents)
})

it.each([null, [], {}, { version: 999 }, { version: 2, dataRoot: 'relative' }])(
  'preserves precise settings errors for invalid shape: %j',
  (value) => {
    const paths = fixture()
    const path = join(paths.configRoot, 'settings.json')
    const contents = JSON.stringify(value)
    writeFileSync(path, contents)
    expect(() => readCredentialCiphertexts(paths)).toThrow(path)
    expect(readFileSync(path, 'utf8')).toBe(contents)
  }
)

it('accepts historical settings version 1 without migration or rewriting', () => {
  const paths = fixture()
  const path = join(paths.configRoot, 'settings.json')
  const contents = JSON.stringify({ version: 1, providers: [{ keyRef: ref('legacy') }] })
  writeFileSync(path, contents)
  expect(readCredentialCiphertexts(paths).map((value) => value.toString())).toEqual(['legacy'])
  expect(readFileSync(path, 'utf8')).toBe(contents)
})

it('inventories managed compute accounts and Ray tokens and preserves interrupted credential updates for recovery', () => {
  const paths = fixture()
  const name = 'compute-hugging-face-account.json'
  const ciphertext = Buffer.from('compute-account')
  writeFileSync(
    join(paths.configRoot, name),
    JSON.stringify({
      version: 1,
      source: 'managed',
      sealed: 'open-science:protected:v1:' + ciphertext.toString('base64')
    })
  )
  const rayFile = 'compute-ray-tokens.json'
  const ray = Buffer.from('ray-test')
  writeFileSync(
    join(paths.configRoot, rayFile),
    JSON.stringify({
      version: 1,
      entries: [
        {
          endpoint: 'https://ray.test',
          sealed: 'open-science:protected:v1:' + ray.toString('base64')
        }
      ]
    })
  )
  expect(readCredentialCiphertexts(paths)).toEqual([ciphertext, ray])
  writeFileSync(join(paths.configRoot, rayFile + '.pending.tmp'), '{}')
  expect(() => readCredentialCiphertexts(paths)).toThrow()
  rmSync(join(paths.configRoot, rayFile + '.pending.tmp'))
  writeFileSync(join(paths.configRoot, name + '.pending.tmp'), '{}')
  expect(() => readCredentialCiphertexts(paths)).toThrow()
})
