import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  POST_UPDATE_RECLAIM_FILE,
  capturePostUpdateReclaimEntry,
  createStagingOwnershipMarker,
  provePostUpdateReclaim,
  readPostUpdateReclaimLedger,
  reclaimPostUpdateEntry,
  recordPostUpdateReclaim,
  type PostUpdateReclaimDeps,
  type PostUpdateReclaimEntry
} from './post-update-reclamation'
import {
  advanceInstallationUpdate,
  beginInstallationUpdate,
  bindInstallationExecutor,
  captureInstallationManifest,
  completeInstallationStartup,
  finishInstallationRecovery,
  installationStateDirectory,
  reclaimProvenInstallationArtifacts
} from './installation-protection'

vi.mock('../system-boot-identity', async (original) => ({
  ...(await original<typeof import('../system-boot-identity')>()),
  systemBootIdentity: () => 'windows-boot:12345678-1234-4321-8123-123456789abc'
}))

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const APPIMAGE_BYTES = Buffer.concat([
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0x41, 0x49, 0x02]),
  Buffer.from('payload')
])

type Channel = PostUpdateReclaimEntry['channel']

/** A supervised replacement after the executor swapped the bundles. */
type Fixture = {
  directory: string
  location: { installationRoot: string; stateRoot: string }
  stateDirectory: string
  staging: string
  stagingOwner: string
  backup: string
  executorDirectory: string
  record: {
    operationId: string
    installationRoot: string
    executor: { channel: string; directory: string; requestSha256: string }
  }
  writeBundle(path: string, content: string): void
}

function fixture(channel: Channel = 'supervised-mac'): Fixture {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'post-update-reclaim-')))
  directories.push(directory)
  const mac = channel === 'supervised-mac'
  const installationRoot = join(directory, mac ? 'Open-Science.app' : 'Open-Science.AppImage')
  const location = { installationRoot, stateRoot: join(directory, 'state') }
  const writeBundle = (path: string, content: string): void => {
    if (mac) {
      mkdirSync(join(path, 'Contents'), { recursive: true })
      writeFileSync(join(path, 'Contents', 'program'), content)
    } else writeFileSync(path, Buffer.concat([APPIMAGE_BYTES, Buffer.from(content)]))
  }
  writeBundle(installationRoot, 'new')
  const stateDirectory = installationStateDirectory(location)
  mkdirSync(stateDirectory, { recursive: true })
  const staging = mkdtempSync(join(directory, '.open-science-install-'))
  const stagingOwner = createStagingOwnershipMarker(staging)
  const backup = join(staging, 'previous.app')
  writeBundle(backup, 'old')
  const executorDirectory = mkdtempSync(join(stateDirectory, 'executor-'))
  const operationId = 'operation-1'
  const bytes = JSON.stringify({
    operationId,
    channel,
    stagingOwner,
    installationRoot,
    stagedBundle: join(staging, mac ? 'replacement.app' : 'replacement.AppImage'),
    backup,
    discard: join(staging, 'interrupted.app')
  })
  writeFileSync(join(executorDirectory, 'request.json'), bytes)
  writeFileSync(join(executorDirectory, 'result.json'), JSON.stringify({ outcome: 'installed' }))
  const requestSha256 = createHash('sha256').update(bytes).digest('hex')
  const record = {
    operationId,
    installationRoot,
    executor: { channel, directory: executorDirectory, requestSha256 }
  }
  return {
    directory,
    location,
    stateDirectory,
    staging,
    stagingOwner,
    backup,
    executorDirectory,
    record,
    writeBundle
  }
}

const macDeps = (overrides: PostUpdateReclaimDeps = {}): PostUpdateReclaimDeps => ({
  platform: 'darwin',
  // Windows can run the portable policy tests, but has no POSIX descriptor-relative clear.
  ...(process.platform === 'win32' && {
    clearBundleContents: async (path: string) => {
      for (const name of readdirSync(path)) rmSync(join(path, name), { recursive: true })
      return { removedBytes: 0, retainedEntries: 0 }
    }
  }),
  runningExecutables: () => [],
  inspectProcesses: vi.fn(async () => []),
  readBundleIdentifier: vi.fn(async () => 'com.aipoch.open-science'),
  executorSettled: () => true,
  ...overrides
})

function provenEntry(f: Fixture): PostUpdateReclaimEntry {
  const entry = capturePostUpdateReclaimEntry(f.stateDirectory, f.record)
  expect(entry).toBeDefined()
  return { ...entry!, proven: true }
}

describe('capturePostUpdateReclaimEntry', () => {
  it('records the exact staging sibling and executor bound to the request digest', () => {
    const f = fixture()
    expect(capturePostUpdateReclaimEntry(f.stateDirectory, f.record)).toMatchObject({
      operationId: 'operation-1',
      channel: 'supervised-mac',
      installationRoot: f.location.installationRoot,
      stagingDirectory: f.staging,
      executorDirectory: f.executorDirectory,
      proven: false
    })
  })

  it('records nothing for a shape this application did not create', () => {
    const f = fixture()
    const { executor } = f.record
    for (const record of [
      { ...f.record, executor: undefined },
      { ...f.record, executor: { ...executor, channel: 'supervised-deb' } },
      { ...f.record, executor: { ...executor, requestSha256: '0'.repeat(64) } },
      { ...f.record, operationId: 'other-operation' },
      { ...f.record, installationRoot: join(f.directory, 'Elsewhere.app') }
    ])
      expect(capturePostUpdateReclaimEntry(f.stateDirectory, record)).toBeUndefined()
    // An executor outside this installation's state directory is never adopted.
    expect(capturePostUpdateReclaimEntry(f.directory, f.record)).toBeUndefined()
  })

  it('rejects a request whose staging is not a private sibling of the installation', () => {
    const f = fixture()
    const staging = join(f.directory, 'Applications-backup')
    const bytes = JSON.stringify({
      operationId: f.record.operationId,
      channel: 'supervised-mac',
      installationRoot: f.location.installationRoot,
      stagedBundle: join(staging, 'replacement.app'),
      backup: join(staging, 'previous.app'),
      discard: join(staging, 'interrupted.app')
    })
    writeFileSync(join(f.executorDirectory, 'request.json'), bytes)
    const requestSha256 = createHash('sha256').update(bytes).digest('hex')
    expect(
      capturePostUpdateReclaimEntry(f.stateDirectory, {
        ...f.record,
        executor: { ...f.record.executor, requestSha256 }
      })
    ).toBeUndefined()
  })
})

describe('post-update ledger', () => {
  it('proves the completed operation and every earlier one, never a later one', () => {
    const f = fixture()
    const entry = capturePostUpdateReclaimEntry(f.stateDirectory, f.record)!
    recordPostUpdateReclaim(f.stateDirectory, { ...entry, operationId: 'earlier' })
    recordPostUpdateReclaim(f.stateDirectory, entry)
    recordPostUpdateReclaim(f.stateDirectory, { ...entry, operationId: 'later' })
    expect(provePostUpdateReclaim(f.stateDirectory, 'operation-1')).toBe(true)
    expect(
      readPostUpdateReclaimLedger(f.stateDirectory).map(({ operationId, proven }) => [
        operationId,
        proven
      ])
    ).toEqual([
      ['earlier', true],
      ['operation-1', true],
      ['later', false]
    ])
  })

  it('ignores corrupt or foreign ledger content', () => {
    const f = fixture()
    writeFileSync(join(f.stateDirectory, POST_UPDATE_RECLAIM_FILE), '{"schema":1,"entries":[{}]}')
    expect(readPostUpdateReclaimLedger(f.stateDirectory)).toEqual([])
    writeFileSync(join(f.stateDirectory, POST_UPDATE_RECLAIM_FILE), 'not json')
    expect(readPostUpdateReclaimLedger(f.stateDirectory)).toEqual([])
  })
})

describe('reclaimPostUpdateEntry', () => {
  it('removes the proven macOS rollback bundle, staging and executor but not the active bundle', async () => {
    const f = fixture()
    const deps = macDeps()
    await expect(
      reclaimPostUpdateEntry(
        provenEntry(f),
        { stateDirectory: f.stateDirectory, installationRoot: f.location.installationRoot },
        deps
      )
    ).resolves.toBe('reclaimed')
    expect(existsSync(f.staging)).toBe(false)
    expect(existsSync(f.executorDirectory)).toBe(false)
    expect(readFileSync(join(f.location.installationRoot, 'Contents', 'program'), 'utf8')).toBe(
      'new'
    )
    expect(deps.readBundleIdentifier).toHaveBeenCalledWith(f.backup)
    expect(deps.inspectProcesses).toHaveBeenCalledWith(f.backup)
  })

  it('keeps everything until the new version has proved it starts', async () => {
    const f = fixture()
    const entry = { ...provenEntry(f), proven: false }
    await expect(
      reclaimPostUpdateEntry(
        entry,
        { stateDirectory: f.stateDirectory, installationRoot: f.location.installationRoot },
        macDeps()
      )
    ).resolves.toBe('retained')
    expect(existsSync(f.backup)).toBe(true)
    expect(existsSync(f.executorDirectory)).toBe(true)
  })

  it.each([
    ['an occupied rollback bundle', { inspectProcesses: async () => [4242] }],
    [
      'unknown occupancy',
      {
        inspectProcesses: async () => {
          throw new Error('ps failed')
        }
      }
    ],
    ['an unsettled executor', { executorSettled: () => false }],
    ['another platform', { platform: 'linux' as const }]
  ])('retains files for %s', async (_name, overrides) => {
    const f = fixture()
    const outcome = await reclaimPostUpdateEntry(
      provenEntry(f),
      { stateDirectory: f.stateDirectory, installationRoot: f.location.installationRoot },
      macDeps(overrides)
    )
    expect(outcome).toBe('retained')
    expect(existsSync(f.executorDirectory) || existsSync(f.backup)).toBe(true)
  })

  it('never removes a bundle the current process is executing from', async () => {
    const f = fixture()
    const outcome = await reclaimPostUpdateEntry(
      provenEntry(f),
      { stateDirectory: f.stateDirectory, installationRoot: f.location.installationRoot },
      macDeps({
        runningExecutables: () => [join(f.backup, 'Contents', 'MacOS', 'Open-Science')]
      })
    )
    expect(outcome).toBe('retained')
    expect(existsSync(f.backup)).toBe(true)
  })

  it('leaves a bundle with a foreign identifier and any unexpected file untouched', async () => {
    const f = fixture()
    writeFileSync(join(f.staging, 'notes.txt'), 'user file')
    const outcome = await reclaimPostUpdateEntry(
      provenEntry(f),
      { stateDirectory: f.stateDirectory, installationRoot: f.location.installationRoot },
      macDeps({ readBundleIdentifier: async () => 'com.example.other' })
    )
    expect(outcome).toBe('abandoned')
    expect(existsSync(f.backup)).toBe(true)
    expect(existsSync(join(f.staging, 'notes.txt'))).toBe(true)
  })

  it('does not follow a recorded path that was replaced by another directory', async () => {
    const f = fixture()
    const entry = provenEntry(f)
    rmSync(f.staging, { recursive: true })
    mkdirSync(f.staging)
    f.writeBundle(join(f.staging, 'previous.app'), 'someone else')
    // Make inode reuse deterministic on every filesystem.
    const replacement = lstatSync(f.staging, { bigint: true })
    entry.stagingIdentity = { dev: String(replacement.dev), ino: String(replacement.ino) }
    const outcome = await reclaimPostUpdateEntry(
      entry,
      { stateDirectory: f.stateDirectory, installationRoot: f.location.installationRoot },
      macDeps()
    )
    expect(outcome).toBe('abandoned')
    expect(existsSync(join(f.staging, 'previous.app'))).toBe(true)
  })

  it('preserves both recorded directories for a legacy ledger without an ownership proof', async () => {
    const f = fixture()
    const { stagingOwner, ...legacy } = provenEntry(f)
    expect(stagingOwner).toBe(f.stagingOwner)
    writeFileSync(
      join(f.stateDirectory, POST_UPDATE_RECLAIM_FILE),
      JSON.stringify({ schema: 1, entries: [legacy] })
    )
    await reclaimProvenInstallationArtifacts(f.location, macDeps())
    expect(readFileSync(join(f.backup, 'Contents', 'program'), 'utf8')).toBe('old')
    expect(existsSync(join(f.executorDirectory, 'request.json'))).toBe(true)
  })

  it('protects the rollback files during a directory replacement at the occupancy check', async () => {
    const f = fixture()
    const entry = provenEntry(f)
    let renameError: string | undefined
    const outcome = await reclaimPostUpdateEntry(
      entry,
      { stateDirectory: f.stateDirectory, installationRoot: f.location.installationRoot },
      macDeps({
        inspectProcesses: async () => {
          try {
            renameSync(f.staging, join(f.directory, 'detached'))
          } catch (error) {
            renameError = (error as NodeJS.ErrnoException).code
            throw error
          }
          f.writeBundle(f.backup, 'replacement')
          return []
        }
      })
    )
    if (process.platform === 'win32' && renameError) {
      expect(['EPERM', 'EACCES', 'EBUSY']).toContain(renameError)
      expect(outcome).toBe('retained')
      expect(readFileSync(join(f.backup, 'Contents', 'program'), 'utf8')).toBe('old')
      return
    }
    expect(outcome).toBe('abandoned')
    expect(
      readFileSync(join(f.directory, 'detached', 'previous.app', 'Contents', 'program'), 'utf8')
    ).toBe('old')
    expect(readFileSync(join(f.backup, 'Contents', 'program'), 'utf8')).toBe('replacement')
  })

  it('abandons the entry when the installation moved', async () => {
    const f = fixture()
    const entry = { ...provenEntry(f), installationRoot: join(f.directory, 'Moved.app') }
    const outcome = await reclaimPostUpdateEntry(
      entry,
      { stateDirectory: f.stateDirectory, installationRoot: f.location.installationRoot },
      macDeps()
    )
    expect(outcome).toBe('abandoned')
    expect(existsSync(f.backup)).toBe(true)
  })

  it('removes a verified AppImage rollback image and keeps a non-AppImage file', async () => {
    const f = fixture('supervised-appimage')
    const deps: PostUpdateReclaimDeps = {
      platform: 'linux',
      runningExecutables: () => [f.location.installationRoot],
      inspectProcesses: async () => [],
      executorSettled: () => true
    }
    const context = {
      stateDirectory: f.stateDirectory,
      installationRoot: f.location.installationRoot
    }
    await expect(reclaimPostUpdateEntry(provenEntry(f), context, deps)).resolves.toBe('reclaimed')
    expect(existsSync(f.staging)).toBe(false)
    expect(existsSync(f.location.installationRoot)).toBe(true)

    const g = fixture('supervised-appimage')
    writeFileSync(g.backup, 'not an AppImage')
    await expect(
      reclaimPostUpdateEntry(
        provenEntry(g),
        { stateDirectory: g.stateDirectory, installationRoot: g.location.installationRoot },
        { ...deps, runningExecutables: () => [] }
      )
    ).resolves.toBe('abandoned')
    expect(readFileSync(g.backup, 'utf8')).toBe('not an AppImage')
  })
})

describe('installation protection integration', () => {
  it('records at completion, proves at verified startup and then reclaims', async () => {
    const f = fixture()
    // Recreate the pre-swap installation: the update record captures the old manifest.
    rmSync(f.location.installationRoot, { recursive: true })
    f.writeBundle(f.location.installationRoot, 'old')
    const target = join(f.directory, 'target.app')
    f.writeBundle(target, 'new')
    const configRoot = join(f.directory, 'config')
    const record = beginInstallationUpdate({
      ...f.location,
      runtime: { pid: process.pid, generation: 'test', configRoot },
      startupOptions: {
        configRoot,
        dataRoot: join(f.directory, 'data'),
        profilePath: join(f.directory, 'profile'),
        host: '127.0.0.1',
        port: 0,
        credentialStore: 'file'
      },
      currentVersion: '1.0.0',
      targetVersion: '2.0.0',
      targetManifest: captureInstallationManifest(target, '2.0.0'),
      inspectProcesses: () => []
    })
    advanceInstallationUpdate(f.location, record.operationId, 'stopping')
    advanceInstallationUpdate(f.location, record.operationId, 'stopped', true)
    advanceInstallationUpdate(f.location, record.operationId, 'handoff')
    const bytes = JSON.stringify({
      operationId: record.operationId,
      channel: 'supervised-mac',
      installationRoot: record.installationRoot,
      stagedBundle: join(f.staging, 'replacement.app'),
      stagingOwner: f.stagingOwner,
      backup: f.backup,
      discard: join(f.staging, 'interrupted.app')
    })
    const requestSha256 = createHash('sha256').update(bytes).digest('hex')
    writeFileSync(join(f.executorDirectory, 'request.json'), bytes)
    bindInstallationExecutor(f.location, record.operationId, {
      channel: 'supervised-mac',
      directory: f.executorDirectory,
      requestSha256
    })
    // The executor swapped the bundles and wrote its terminal receipt.
    rmSync(f.location.installationRoot, { recursive: true })
    f.writeBundle(f.location.installationRoot, 'new')
    writeFileSync(
      join(f.executorDirectory, 'result.json'),
      JSON.stringify({ operationId: record.operationId, requestSha256, outcome: 'installed' })
    )

    const deps = macDeps()
    finishInstallationRecovery(f.location, record.operationId, 'complete')
    expect(readPostUpdateReclaimLedger(f.stateDirectory)).toMatchObject([
      { operationId: record.operationId, proven: false, stagingDirectory: f.staging }
    ])
    // Before Runtime readiness the rollback copy is required.
    await reclaimProvenInstallationArtifacts(f.location, deps)
    expect(existsSync(f.backup)).toBe(true)

    completeInstallationStartup(f.location, record.operationId)
    await reclaimProvenInstallationArtifacts(f.location, deps)
    expect(existsSync(f.staging)).toBe(false)
    expect(existsSync(f.executorDirectory)).toBe(false)
    expect(existsSync(join(f.stateDirectory, POST_UPDATE_RECLAIM_FILE))).toBe(false)
    expect(readFileSync(join(f.location.installationRoot, 'Contents', 'program'), 'utf8')).toBe(
      'new'
    )
    expect(basename(f.staging)).toMatch(/^\.open-science-install-/)
  })
})
