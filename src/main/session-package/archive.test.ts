import {
  archivedAttachmentIndex,
  packageAttachmentFeatures,
  readArchivePackageAttachments,
  readPackageArchive,
  validatePackageDirectory,
  writePackageArchive,
  PACKAGE_REQUIRES_UPDATE
} from './archive'
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gunzipSync } from 'node:zlib'
import { Header, Pax, c } from 'tar'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionPackageService } from './service'
import { decodeAttachmentIndex } from './attachment-archive-index'
import { withPackageTransfer } from './transfer'
import { withFileIoPacing } from '../file-io-pacing'
import {
  packageInventoryEntrySchema,
  sessionPackagePreviewSchema
} from '../../shared/session-package'
import {
  compactLaneViews,
  indexPortableEvidence,
  installLaneLogs,
  readLoggedEvidence,
  portableEvidenceSchema,
  remapLogEvidence,
  type PortableEvidence
} from '../artifacts/execution-evidence-log'
import { executionEvidenceSchema, readExecutionEvidence } from './execution-evidence'
import * as storageUsage from '../storage/usage'
import { sha256 } from '../artifacts/provenance-canonical'
import { packageDiskReserveBytes } from './capacity'
import { MAX_UPLOAD_FILE_BYTES } from '../../shared/uploads'

const directories: string[] = []

it('bounds selected log records, their views and expanded generations when reading one activity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'evidence-budget-'))
  directories.push(root)
  const lane = 'execution-file-evidence/p/s'
  const key = lane + '/activity-small/evidence.json'
  const path = 'a'.repeat(800)
  const sum = sha256('input')
  const rows: [string, string, number][] = [[path, sum, 5]]
  const view = sha256(JSON.stringify(rows))
  const body = {
    activityId: 'small',
    activityKind: 'notebook-run',
    evidenceId: 'small-evidence',
    relations: []
  }
  const digest = sha256(JSON.stringify(body, null, 2) + '\n')
  const small = {
    version: 1 as const,
    activityId: 'small',
    pre: view,
    post: view,
    checksum: digest,
    detail: JSON.stringify(body)
  }
  const large = {
    ...small,
    activityId: 'large',
    detail: JSON.stringify({
      ...body,
      activityId: 'large',
      evidenceId: Array.from({ length: 4000 }, (_, i) => sha256(String(i))).join('')
    })
  }
  await installLaneLogs(root, [{ key: lane, views: { [view]: rows }, records: [large, small] }])
  expect((await readLoggedEvidence(root, key, digest, 2048)).toString()).toBe(
    JSON.stringify(body, null, 2) + '\n'
  )
  await expect(readLoggedEvidence(root, key, digest, 650)).rejects.toThrow(/limit/i)
  await expect(
    readLoggedEvidence(root, lane + '/activity-large/evidence.json', digest, 2048)
  ).rejects.toThrow(/read limit/)
  const log = join(root, lane, '.shadow-evidence', 'log.jsonl')
  const [largeLine, smallLine] = (await readFile(log, 'utf8')).trimEnd().split('\n')
  await writeFile(log, largeLine.slice(0, -64) + '0'.repeat(64) + '\n' + smallLine + '\n')
  await expect(readLoggedEvidence(root, key, digest, 2048)).rejects.toThrow(/Invalid portable/)
  const detail = JSON.stringify({
    ...body,
    relations: Array.from({ length: 30 }, () => ({ generation: [0, 0, 'g', 'now'] }))
  })
  const otherLane = lane + '2'
  await installLaneLogs(root, [
    { key: otherLane, views: { [view]: rows }, records: [{ ...small, detail }] }
  ])
  await expect(
    readLoggedEvidence(root, otherLane + '/activity-small/evidence.json', digest, 2048)
  ).rejects.toThrow(/read limit/)
  const tinyLane = lane + '4'
  const emptyView = sha256('[]')
  const rawBytes = Buffer.from(JSON.stringify(body, null, 2) + '\n')
  await installLaneLogs(root, [
    {
      key: tinyLane,
      views: { [emptyView]: [] },
      records: [{ ...small, pre: emptyView, post: emptyView }]
    }
  ])
  expect((await stat(join(root, tinyLane, '.shadow-evidence', 'log.jsonl'))).size).toBeGreaterThan(
    rawBytes.length
  )
  const tinyKey = tinyLane + '/activity-small/evidence.json'
  await expect(readLoggedEvidence(root, tinyKey, digest, rawBytes.length)).resolves.toEqual(
    rawBytes
  )
  await expect(readLoggedEvidence(root, tinyKey, digest, rawBytes.length - 1)).rejects.toThrow(
    /read limit/
  )
  const bombLane = lane + '3'
  await installLaneLogs(root, [
    {
      key: bombLane,
      views: { [view]: rows },
      records: [{ ...small, detail: JSON.stringify({ ...body, padding: 'x'.repeat(64 * 1024) }) }]
    }
  ])
  await expect(
    readLoggedEvidence(root, bombLane + '/activity-small/evidence.json', digest, 2048)
  ).rejects.toThrow(/2048|buffer|larger/i)
})

it('verifies source sidecars and view identities before mapping log evidence', () => {
  const path = 'data/result.csv'
  const checksum = sha256('data')
  const rows: [string, string, number][] = [[path, checksum, 4]]
  const view = sha256(JSON.stringify(rows))
  const prefix = 'execution-file-evidence/project/session'
  const original = {
    version: 1,
    activityId: 'run',
    evidenceId: 'evidence-run',
    activityKind: 'notebook-run',
    relations: [
      {
        generation: {
          generationId: 'gen',
          relativePath: path,
          checksum,
          sizeBytes: 4,
          contentStorageKey: prefix + '/activity-run/blobs/sha256-' + checksum,
          capturedAt: 'now'
        }
      }
    ]
  }
  const hash = sha256(JSON.stringify(original, null, 2) + '\n')
  const detail = JSON.stringify({ ...original, relations: [{ generation: [0, 0, 'gen', 'now'] }] })
  const lane: PortableEvidence[number] = {
    key: prefix,
    views: { [view]: rows },
    records: [{ version: 1, activityId: 'run', checksum: hash, pre: view, post: view, detail }]
  }
  expect(indexPortableEvidence([lane]).size).toBe(1)
  const bad = structuredClone(lane)
  bad.records[0].checksum = '0'.repeat(64)
  expect(() => indexPortableEvidence([bad])).toThrow()
  expect(() =>
    indexPortableEvidence([
      { ...lane, views: { [view]: { base: view, removed: [], changed: [] } } }
    ])
  ).toThrow()
  expect(
    portableEvidenceSchema.safeParse([
      { ...lane, views: { [view]: [[...rows[0], 'generation-id']] } }
    ]).success
  ).toBe(false)
  expect(() =>
    remapLogEvidence(
      [lane],
      { run: 'next', 'evidence-run': 'next-evidence', gen: 'next-gen' },
      sha256('manifest'),
      (value) => value,
      () => prefix
    )
  ).toThrow()
  const other = structuredClone(lane)
  const secondRows = Array.from({ length: 10 }, (_, i): [string, string, number] => [
    'data/' + i,
    checksum,
    4
  ])
  const second = sha256(JSON.stringify(secondRows))
  const thirdRows = secondRows.slice(1)
  const third = sha256(JSON.stringify(thirdRows))
  other.views = { [second]: secondRows, [third]: thirdRows }
  other.records[0] = { ...other.records[0], pre: second, post: third }
  expect(compactLaneViews(other).views[third]).toEqual({
    base: second,
    changed: [],
    removed: ['data/0']
  })
})

it('rejects cumulative expansion before creating an entry that exceeds free space', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'science-package-expansion-space-'))
  directories.push(directory)
  const chunks: Buffer[] = []
  for (const id of ['a', 'b']) {
    const header = Buffer.alloc(512)
    new Header({ path: `objects/${id.repeat(64)}`, type: 'File', size: 512 }).encode(header)
    chunks.push(header, Buffer.alloc(512))
  }
  const archive = join(directory, 'expansion.science')
  await writeFile(archive, Buffer.concat([...chunks, Buffer.alloc(1024)]))
  const capacity = vi
    .spyOn(storageUsage, 'availableBytes')
    .mockResolvedValue(packageDiskReserveBytes(1024) + 1024 - 1)
  const service = new SessionPackageService({
    storageRoot: directory,
    getClient: async () => {
      throw new Error('Application database must not be reached')
    }
  })
  await expect(service.inspect(archive)).rejects.toThrow('Not enough disk space')
  expect(capacity).toHaveBeenCalledTimes(1)
})

it('accepts 32 GiB inventory and execution evidence, rejecting one byte over', () => {
  const checksum = 'a'.repeat(64)
  const entry = { path: `objects/${checksum}`, kind: 'file', checksum, sizeBytes: 32 * 1024 ** 3 }
  const evidence = (sizeBytes: number): unknown => ({
    schemaVersion: 1,
    evidenceId: 'evidence',
    activityId: 'activity',
    activityKind: 'notebook-run',
    relations: [
      { generation: { generationId: 'generation', checksum, contentStorageKey: 'file', sizeBytes } }
    ]
  })
  expect(packageInventoryEntrySchema.safeParse(entry).success).toBe(true)
  expect(executionEvidenceSchema.safeParse(evidence(entry.sizeBytes)).success).toBe(true)
  expect(
    packageInventoryEntrySchema.safeParse({ ...entry, sizeBytes: entry.sizeBytes + 1 }).success
  ).toBe(false)
  expect(executionEvidenceSchema.safeParse(evidence(entry.sizeBytes + 1)).success).toBe(false)
})

it('deduplicates identical content objects in a self-contained package', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'science-package-content-dedupe-'))
  directories.push(directory)
  const session = JSON.stringify({ version: 2, session: { id: 'session' } })
  const records = JSON.stringify({ schemaVersion: 1, tables: {} })
  const readme = 'Content dedupe fixture'
  const content = Buffer.from('identical version bytes')
  const checksum = sha256(content)
  const objectPath = `objects/${checksum}`
  await mkdir(join(directory, 'objects'))
  await writeFile(join(directory, 'session.json'), session)
  await writeFile(join(directory, 'records.json'), records)
  await writeFile(join(directory, 'README.md'), readme)
  await writeFile(join(directory, objectPath), content)
  await writeFile(
    join(directory, 'manifest.json'),
    JSON.stringify({
      format: 'open-science-session',
      requiredFeatures: ['content-dedupe'],
      schemaVersion: 1,
      createdAt: 1,
      source: {
        projectId: 'project',
        sessionId: 'session',
        projectName: 'Research',
        title: 'Content dedupe'
      },
      inventory: [
        {
          path: 'session.json',
          kind: 'session',
          sizeBytes: Buffer.byteLength(session),
          checksum: sha256(session)
        },
        {
          path: 'records.json',
          kind: 'records',
          sizeBytes: Buffer.byteLength(records),
          checksum: sha256(records)
        },
        {
          path: 'README.md',
          kind: 'readme',
          sizeBytes: Buffer.byteLength(readme),
          checksum: sha256(readme)
        },
        {
          path: objectPath,
          kind: 'file',
          sizeBytes: content.byteLength,
          checksum,
          storageKey: 'artifacts/project/session/artifact/managed-versions/v1_result.csv'
        },
        {
          path: objectPath,
          kind: 'file',
          sizeBytes: content.byteLength,
          checksum,
          storageKey: 'artifacts/project/session/artifact/managed-versions/v2_result.csv'
        }
      ],
      excludedFiles: [],
      omissions: []
    })
  )
  const archive = join(directory, 'deduplicated.science')

  const progress = vi.fn()
  const digest = vi.fn()
  await writePackageArchive(directory, archive, undefined, progress, undefined, digest)
  const archiveBytes = await readFile(archive)
  expect(archiveBytes[3]! & 0x10).toBe(0x10)
  expect(archiveBytes.subarray(10, archiveBytes.indexOf(0, 10)).toString('latin1')).toBe(
    'AIPOCH Open-Science session package. Guide: https://github.com/aipoch/open-science/blob/main/README.md#open-a-science-package-with-an-agent'
  )
  expect(digest).toHaveBeenCalledExactlyOnceWith({
    sizeBytes: archiveBytes.length,
    checksum: sha256(archiveBytes)
  })
  const totalBytes =
    (await stat(join(directory, 'manifest.json'))).size +
    Buffer.byteLength(session + records + readme) +
    content.byteLength
  const updates = progress.mock.calls.map(([update]) => update)
  expect(updates[0]).toEqual({ phase: 'compressing', completedBytes: 0, totalBytes })
  expect(updates.at(-1)).toEqual({ phase: 'compressing', completedBytes: totalBytes, totalBytes })
  expect(
    updates.some(({ completedBytes }) => completedBytes > 0 && completedBytes < totalBytes)
  ).toBe(true)
  const extracted = join(directory, 'extracted')
  const manifest = await readPackageArchive(archive, extracted)

  expect(manifest.requiredFeatures).toContain('content-dedupe')
  expect(manifest.inventory.filter((entry) => entry.storageKey).map((entry) => entry.path)).toEqual(
    [objectPath, objectPath]
  )
  await expect(readdir(join(extracted, 'objects'))).resolves.toEqual([checksum])
  await expect(readFile(join(extracted, objectPath))).resolves.toEqual(content)
  let readBytes = 0
  await withFileIoPacing(
    async (bytes) => {
      readBytes += bytes
    },
    () => validatePackageDirectory(extracted)
  )
  expect(readBytes).toBe(
    Buffer.byteLength(session) +
      Buffer.byteLength(records) +
      Buffer.byteLength(readme) +
      content.length * (process.platform === 'win32' ? 2 : 1)
  )
  // Export may omit optional objects; default import validation and required aliases stay strict.
  const keys = manifest.inventory.flatMap((entry) => (entry.storageKey ? [entry.storageKey] : []))
  await rm(join(extracted, objectPath))
  await expect(validatePackageDirectory(extracted)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(
    validatePackageDirectory(extracted, undefined, undefined, undefined, new Set([keys[0]]))
  ).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(
    validatePackageDirectory(extracted, undefined, undefined, undefined, new Set(keys))
  ).resolves.toEqual(manifest)
  await writeFile(join(extracted, objectPath), content)
  // Reusing object bytes must not accept an alias that claims different content.
  manifest.inventory[manifest.inventory.length - 1].checksum = 'b'.repeat(64)
  await writeFile(join(extracted, 'manifest.json'), JSON.stringify(manifest))
  await expect(validatePackageDirectory(extracted)).rejects.toThrow('duplicate entries')
})

it('bounds the reconstructed size of content-dedupe aliases', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'science-package-content-dedupe-limit-'))
  directories.push(directory)
  const checksum = 'a'.repeat(64)
  const objectPath = `objects/${checksum}`
  await writeFile(
    join(directory, 'manifest.json'),
    JSON.stringify({
      format: 'open-science-session',
      requiredFeatures: ['content-dedupe'],
      schemaVersion: 1,
      createdAt: 1,
      source: {
        projectId: 'project',
        sessionId: 'session',
        projectName: 'Research',
        title: 'Oversized reconstruction'
      },
      inventory: Array.from({ length: 9 }, (_, index) => ({
        path: objectPath,
        kind: 'file',
        sizeBytes: 32 * 1024 ** 3,
        checksum,
        storageKey: `artifacts/project/session/artifact/managed-versions/v${index}_result.csv`
      })),
      excludedFiles: [],
      omissions: []
    })
  )

  await expect(validatePackageDirectory(directory)).rejects.toThrow('reconstructed content limit')
})

it.each(['base-256', 'pax'])(
  'accepts a 32 GiB %s header but rejects its truncated body',
  async (encoding) => {
    const directory = await mkdtemp(join(tmpdir(), 'science-package-large-header-'))
    directories.push(directory)
    // Exercise header decoding and truncation independently of the runner's free disk space.
    vi.spyOn(storageUsage, 'availableBytes').mockResolvedValue(64 * 1024 ** 3)
    const entry = { path: `objects/${'a'.repeat(64)}`, type: 'File' as const, size: 32 * 1024 ** 3 }
    const header = Buffer.alloc(512)
    new Header({ ...entry, size: encoding === 'pax' ? 0 : entry.size }).encode(header)
    const pax =
      encoding === 'pax'
        ? new Pax({ path: entry.path, size: entry.size }).encode()!
        : Buffer.alloc(0)
    const archive = join(directory, 'truncated.science')
    await writeFile(archive, Buffer.concat([pax, header, Buffer.alloc(1024)]))
    const service = new SessionPackageService({
      storageRoot: directory,
      getClient: async () => {
        throw new Error('Application database must not be reached')
      }
    })
    await expect(service.inspect(archive)).rejects.toThrow('Truncated input')
  }
)

// NTFS extension may reserve the full length; keep this sparse metadata probe on POSIX hosts.
it.skipIf(process.platform === 'win32')(
  'rejects an archive over 256 GiB before reading its contents',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'science-package-archive-limit-'))
    directories.push(directory)
    const archive = join(directory, 'oversized.science')
    const handle = await open(archive, 'wx')
    try {
      await handle.truncate(256 * 1024 ** 3 + 1)
    } finally {
      await handle.close()
    }
    const service = new SessionPackageService({
      storageRoot: directory,
      getClient: async () => {
        throw new Error('Application database must not be reached')
      }
    })
    await expect(service.inspect(archive)).rejects.toThrow('exceeds the archive limit')
  }
)

it('cancels while decompressed output is waiting for its I/O budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'science-package-paced-extract-'))
  directories.push(directory)
  await mkdir(join(directory, 'objects'))
  const name = `objects/${'a'.repeat(64)}`
  await writeFile(join(directory, name), Buffer.alloc(2 * 1024 ** 2))
  const archive = join(directory, 'source.science')
  await c({ cwd: directory, file: archive, gzip: true }, [name])
  const controller = new AbortController()
  let read!: () => void
  const reading = new Promise<void>((resolve) => {
    read = resolve
  })
  let slow = false
  const service = new SessionPackageService({
    storageRoot: directory,
    getClient: async () => {
      throw new Error('Application database must not be reached')
    }
  })
  const pending = withPackageTransfer(
    () => service.inspect(archive, controller.signal),
    () => (slow ? 1 : 64 * 1024 ** 2),
    () => {
      slow = true
      read()
    }
  )
  const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await reading
  controller.abort()
  await cancelled
  expect((await stat(archive)).isFile()).toBe(true)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

it.each([
  { path: './manifest.json', type: 'File', size: 0 },
  { path: '../escaped', type: 'File', size: 0 },
  { path: 'attachment/introduction/../outside.png', type: 'File', size: 0 },
  {
    path: 'attachment/introduction/assets/x.js',
    type: 'SymbolicLink',
    linkpath: 'session.json',
    size: 0
  },
  { path: 'attachment/introduction/assets/x.js', type: 'File', size: MAX_UPLOAD_FILE_BYTES + 1 },
  { path: 'attachment/introduction/introduction.html', type: 'File', size: 8 * 1024 ** 2 + 1 },
  { path: 'attachment/introduction/.resources/x.png', type: 'File', size: 0 },
  { path: 'attachment/introduction/styles/%2e%2e/x.css', type: 'File', size: 0 },
  { path: '/absolute', type: 'File', size: 0 },
  { path: `objects/${'a'.repeat(64)}`, type: 'SymbolicLink', linkpath: '../../escaped', size: 0 },
  { path: `objects/${'a'.repeat(64)}`, type: 'Link', linkpath: 'session.json', size: 0 },
  { path: `objects/${'a'.repeat(64)}`, type: 'File', size: 32 * 1024 ** 3 + 1 },
  { path: 'records.json', type: 'File', size: 256 * 1024 ** 2 + 1 },
  { path: 'manifest.json', type: 'File', size: 8 * 1024 ** 2 + 1 }
] as const)(
  'rejects an unsafe archive entry before touching the application database: $type $path',
  async (entry) => {
    const directory = await mkdtemp(join(tmpdir(), 'science-package-hostile-'))
    directories.push(directory)
    const buffer = Buffer.alloc(512)
    new Header(entry).encode(buffer)
    const archive = join(directory, 'unsafe.science')
    await writeFile(archive, Buffer.concat([buffer, Buffer.alloc(1024)]))
    const service = new SessionPackageService({
      storageRoot: directory,
      getClient: async () => {
        throw new Error('Application database must not be reached')
      }
    })
    await expect(service.inspect(archive)).rejects.toThrow(
      entry.path.startsWith('./')
        ? 'Session package archive members must not start with "./". Member: ./manifest.json'
        : 'unsafe, duplicate or oversized entry'
    )
  }
)

it('does not leave earlier extracted entries after a later unsafe ./ member', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'science-package-unsafe-order-'))
  directories.push(directory)
  const safe = Buffer.alloc(512)
  const unsafe = Buffer.alloc(512)
  new Header({ path: 'session.json', type: 'File', size: 0 }).encode(safe)
  new Header({ path: './manifest.json', type: 'File', size: 0 }).encode(unsafe)
  const archive = join(directory, 'unsafe-order.science')
  await writeFile(archive, Buffer.concat([safe, unsafe, Buffer.alloc(1024)]))

  const extracted = join(directory, 'extracted')
  await expect(readPackageArchive(archive, extracted)).rejects.toThrow(
    'Session package archive members must not start with "./". Member: ./manifest.json'
  )
  await expect(stat(join(extracted, 'session.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('reports a dot-slash member without echoing an unsafe member name', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'science-package-member-diagnostic-'))
  directories.push(directory)
  const buffer = Buffer.alloc(512)
  new Header({ path: './private key=not-a-real-secret', type: 'File', size: 0 }).encode(buffer)
  const archive = join(directory, 'unsafe-member.science')
  await writeFile(archive, Buffer.concat([buffer, Buffer.alloc(1024)]))
  const extracted = join(directory, 'extracted')
  const result = expect(readPackageArchive(archive, extracted)).rejects
  await result.toThrow(
    'Session package archive members must not start with "./". Member: <unsafe archive member name; re-export the package>'
  )
  await result.not.toThrow('not-a-real-secret')
})

it('rejects duplicate archive entries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'science-package-duplicate-'))
  directories.push(directory)
  const header = Buffer.alloc(512)
  new Header({ path: 'session.json', type: 'File', size: 0 }).encode(header)
  const archive = join(directory, 'duplicate.science')
  await writeFile(archive, Buffer.concat([header, header, Buffer.alloc(1024)]))
  const service = new SessionPackageService({
    storageRoot: directory,
    getClient: async () => {
      throw new Error('Application database must not be reached')
    }
  })
  await expect(service.inspect(archive)).rejects.toThrow('unsafe, duplicate or oversized entry')
})

it('normalizes only a valid legacy Notebook evidence owner', () => {
  const legacy = {
    schemaVersion: 1,
    evidenceId: 'notebook-file-evidence-run-1',
    runId: 'run-1',
    relations: []
  }
  expect(readExecutionEvidence(legacy)).toMatchObject({
    activityId: 'run-1',
    activityKind: 'notebook-run'
  })
  expect(() => readExecutionEvidence({ ...legacy, evidenceId: 'unrelated' })).toThrow()
  expect(() => readExecutionEvidence({ ...legacy, activityKind: 'compute-job' })).toThrow()
  expect(() => readExecutionEvidence(null)).toThrow()
})

// Unknown future members may precede the compatibility header; none may be extracted.
it.each(
  [
    { schemaVersion: 2 },
    { schemaVersion: 1, requiredFeatures: ['future-capability'] },
    { schemaVersion: 1, requiredFeatures: ['literature', 'ro-crate', 'future-capability'] }
  ].flatMap((header) => [true, false].map((manifestFirst) => ({ header, manifestFirst })))
)(
  'requires an update before accepting future package $header (manifest first: $manifestFirst)',
  async ({ header, manifestFirst }) => {
    const directory = await mkdtemp(join(tmpdir(), 'science-package-future-'))
    directories.push(directory)
    await writeFile(
      join(directory, 'manifest.json'),
      JSON.stringify({ format: 'open-science-session', ...header })
    )
    await mkdir(join(directory, 'future'))
    await writeFile(join(directory, 'future', 'metadata.json'), '{}')
    const archive = join(directory, 'future.science')
    await c(
      { cwd: directory, file: archive, gzip: true },
      manifestFirst ? ['manifest.json', 'future'] : ['future', 'manifest.json']
    )
    const extracted = join(directory, 'extracted')
    await expect(readPackageArchive(archive, extracted)).rejects.toThrow(PACKAGE_REQUIRES_UPDATE)
    await expect(stat(join(extracted, 'future'))).rejects.toMatchObject({ code: 'ENOENT' })
    const getClient = vi.fn(async () => {
      throw new Error('Application database must not be reached')
    })
    const service = new SessionPackageService({ storageRoot: directory, getClient })
    try {
      await expect(service.importFrom(archive)).rejects.toThrow(PACKAGE_REQUIRES_UPDATE)
      expect(getClient).not.toHaveBeenCalled()
    } finally {
      await service.close()
    }
  }
)

it.each([
  { format: 'another-format', schemaVersion: 2 },
  { format: 'open-science-session', schemaVersion: '2' },
  { format: 'open-science-session', schemaVersion: 1, requiredFeatures: [123] },
  { format: 'open-science-session', schemaVersion: 1 }
])(
  'does not label malformed, foreign or unsupported undeclared entries as a newer package: %j',
  async (header) => {
    const directory = await mkdtemp(join(tmpdir(), 'science-package-invalid-header-'))
    directories.push(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(header))
    await writeFile(join(directory, 'future.json'), '{}')
    const archive = join(directory, 'invalid.science')
    await c({ cwd: directory, file: archive, gzip: true }, ['future.json', 'manifest.json'])
    const result = readPackageArchive(archive, join(directory, 'extracted'))
    await expect(result).rejects.toThrow()
    await expect(result).rejects.not.toThrow(PACKAGE_REQUIRES_UPDATE)
    await expect(stat(join(directory, 'extracted', 'future.json'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
  }
)

async function attachmentArchiveFixture(requiredFeatures = ['attachment']): Promise<{
  directory: string
  manifest: { source: { projectId: string; sessionId: string }; inventory: { path: string }[] }
}> {
  const directory = await mkdtemp(join(tmpdir(), 'package-attachments-'))
  directories.push(directory)
  const inventory = []
  for (const [path, kind] of [
    ['README.md', 'readme'],
    ['session.json', 'session'],
    ['records.json', 'records']
  ]) {
    await writeFile(join(directory, path), '{}')
    inventory.push({ path, kind, sizeBytes: 2, checksum: sha256('{}') })
  }
  const source = {
    projectId: 'project',
    sessionId: 'session',
    projectName: 'Research',
    title: 'Attachments'
  }
  const manifest = {
    format: 'open-science-session',
    schemaVersion: 1,
    requiredFeatures,
    createdAt: 1,
    source,
    inventory,
    excludedFiles: [],
    omissions: []
  }
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  await mkdir(join(directory, 'attachment'))
  return { directory, manifest }
}

it('round trips flat Unicode package attachments outside the inventory and verifies their bytes', async () => {
  const { directory, manifest } = await attachmentArchiveFixture()
  const { source } = manifest
  const contents = Buffer.from([0xff, 0x71])
  const name = '测量.json'
  await writeFile(join(directory, 'attachment', name), contents)
  await writeFile(
    join(directory, 'attachment', 'attachment.json'),
    JSON.stringify({
      schemaVersion: 1,
      projectId: source.projectId,
      sessionId: source.sessionId,
      revision: 1,
      categories: [],
      files: [
        {
          id: 'att_1',
          name,
          originalName: name,
          categoryId: null,
          size: contents.length,
          sha256: sha256(contents),
          mimeType: 'application/octet-stream',
          addedAt: new Date().toISOString()
        }
      ]
    })
  )
  const archive = join(directory, 'export.science')
  await writePackageArchive(directory, archive)
  const extracted = join(directory, 'extracted')
  expect(await readPackageArchive(archive, extracted)).toEqual(manifest)
  expect(await readFile(join(extracted, 'attachment', name))).toEqual(contents)
  await writeFile(join(extracted, 'attachment', name), 'xx')
  await expect(validatePackageDirectory(extracted)).rejects.toThrow(/checksum/)
  await writeFile(
    join(extracted, 'manifest.json'),
    JSON.stringify({ ...manifest, requiredFeatures: [] })
  )
  await expect(validatePackageDirectory(extracted)).rejects.toThrow(/declaration/)
})

it('checks both legacy introduction files before projecting the selected one and rejects dual-file writes', async () => {
  const { directory: root, manifest } = await attachmentArchiveFixture()
  const attachment = join(root, 'attachment')
  const files = await Promise.all(
    ['md', 'html'].map(async (extension) => {
      const name = `introduction.${extension}`
      const bytes = Buffer.from(`content ${extension}`)
      await writeFile(join(attachment, name), bytes)
      return {
        id: `att_${extension}`,
        name,
        originalName: name,
        categoryId: null,
        size: bytes.length,
        sha256: sha256(bytes),
        mimeType: 'text/plain',
        addedAt: new Date(0).toISOString()
      }
    })
  )
  const { projectId, sessionId } = manifest.source
  const index = { schemaVersion: 1 as const, projectId, sessionId, revision: 1, categories: [] }
  const indexPath = join(attachment, 'attachment.json')
  const selected = { ...index, files, introductionFormat: 'html' as const }
  expect(packageAttachmentFeatures(selected)).toEqual([
    'attachment',
    'attachment-introduction-html-v1'
  ])
  for (const candidate of [
    { ...index, files },
    { ...selected, introductionFormat: 'md' as const },
    { ...selected, files: [{ ...files[1], name: 'report.html' }] }
  ])
    expect(packageAttachmentFeatures(candidate)).toEqual(['attachment'])
  const writeIndex = (filesToWrite: typeof files, introductionFormat?: 'html'): Promise<void> =>
    writeFile(indexPath, JSON.stringify({ ...index, files: filesToWrite, introductionFormat }))
  await writeIndex(files)
  const archive = join(root, 'legacy.science')
  await expect(writePackageArchive(root, archive)).rejects.toThrow(/introduction/i)
  await c({ file: archive, gzip: true, cwd: root }, [
    'manifest.json',
    ...manifest.inventory.map(({ path }) => path),
    'attachment/attachment.json',
    ...files.map(({ name }) => 'attachment/' + name)
  ])
  const extracted = join(root, 'extracted')
  await readPackageArchive(archive, extracted)
  await expect(readArchivePackageAttachments(extracted)).resolves.toMatchObject({
    files: [files[0]]
  })
  const declareHtml = (enabled: boolean): Promise<void> =>
    writeFile(
      join(root, 'manifest.json'),
      JSON.stringify({
        ...manifest,
        requiredFeatures: enabled
          ? ['attachment', 'attachment-introduction-html-v1']
          : ['attachment']
      })
    )
  await declareHtml(true)
  await expect(validatePackageDirectory(root)).rejects.toThrow(/HTML introduction declaration/)
  await declareHtml(false)
  await writeIndex(files, 'html')
  await expect(validatePackageDirectory(root)).rejects.toThrow(/HTML introduction declaration/)
  await expect(writePackageArchive(root, archive)).rejects.toThrow(/HTML introduction declaration/)
  await declareHtml(true)
  await expect(validatePackageDirectory(root)).resolves.toBeDefined()
  await expect(readArchivePackageAttachments(root)).resolves.toMatchObject({
    introductionFormat: 'html',
    files: [files[1]]
  })
  await writeFile(join(attachment, files[0].name), 'content XX')
  await expect(validatePackageDirectory(root)).rejects.toThrow(/checksum or size mismatch/)
  await rm(join(attachment, files[1].name))
  await writeFile(join(attachment, files[0].name), 'content md')
  await writeIndex([files[0]], 'html')
  await expect(validatePackageDirectory(root)).rejects.toThrow(/HTML introduction declaration/)
  await declareHtml(false)
  await expect(validatePackageDirectory(root)).resolves.toBeDefined()
  await expect(readArchivePackageAttachments(root)).resolves.toMatchObject({
    introductionFormat: 'html',
    files: []
  })
  await writeIndex(files, 'html')
  await expect(validatePackageDirectory(root)).rejects.toThrow(/incomplete/)
})

it('round trips an attachment index containing only resource references', async () => {
  const { directory, manifest } = await attachmentArchiveFixture([
    'attachment',
    'attachment-resources-v1'
  ])
  const { source } = manifest
  const index = JSON.stringify({
    schemaVersion: 1,
    projectId: source.projectId,
    sessionId: source.sessionId,
    revision: 1,
    categories: [],
    files: [],
    resourceReferences: [{ kind: 'connector', id: 'pubmed', name: 'PubMed' }]
  })
  await writeFile(join(directory, 'attachment', 'attachment.json'), index)
  const archive = join(directory, 'export.science')
  await writePackageArchive(directory, archive)
  const extracted = join(directory, 'extracted')
  expect(await readPackageArchive(archive, extracted)).toEqual(manifest)
  expect(await readdir(join(extracted, 'attachment'))).toEqual(['attachment.json'])
  expect(await readFile(join(extracted, 'attachment', 'attachment.json'), 'utf8')).toEqual(index)
})

const directoryFeature = 'attachment-introduction-directory-v1'
const htmlFeature = 'attachment-introduction-html-v1'
type IntroductionMember = { path: string; size: number; sha256: string; mimeType: string }
async function introductionArchiveFixture(format: 'md' | 'html'): Promise<
  Awaited<ReturnType<typeof attachmentArchiveFixture>> & {
    wire: { introduction: { format: string; entry: string; files: IntroductionMember[] } }
    indexPath: string
    introduction: string
    repack: () => Promise<string>
  }
> {
  const requiredFeatures = ['attachment', directoryFeature]
  if (format === 'html') requiredFeatures.push(htmlFeature)
  const { directory, manifest } = await attachmentArchiveFixture(requiredFeatures)
  const { projectId, sessionId } = manifest.source
  const introduction = join(directory, 'attachment/introduction')
  await mkdir(introduction)
  const member = async (
    path: string,
    bytes: string,
    mimeType: string
  ): Promise<IntroductionMember> => {
    await writeFile(join(introduction, path), bytes)
    return { path, size: Buffer.byteLength(bytes), sha256: sha256(bytes), mimeType }
  }
  const entry =
    format === 'html'
      ? await member('introduction.html', '<h1>Notes</h1>', 'text/html')
      : await member('introduction.md', '# Notes', 'text/markdown')
  const files = [entry]
  if (format === 'html') {
    await mkdir(join(introduction, 'assets'))
    files.push(await member('assets/测量 10%.json', '{"n":1}', 'application/json'))
  }
  const wire = {
    schemaVersion: 2,
    projectId,
    sessionId,
    revision: 2,
    categories: [],
    files: [],
    introduction: { format, entry: entry.path, files }
  }
  const indexPath = join(directory, 'attachment/attachment.json')
  await writeFile(indexPath, JSON.stringify(wire))
  const repack = async (): Promise<string> => {
    const file = join(directory, 'incoming.science')
    await c({ cwd: directory, file, gzip: true }, [
      'manifest.json',
      ...manifest.inventory.map(({ path }) => path),
      'attachment'
    ])
    return file
  }
  return { directory, manifest, wire, indexPath, introduction, repack }
}

it.each(['md', 'html'] as const)(
  'round trips a %s introduction directory without business files',
  async (format) => {
    const { directory, manifest, wire, repack } = await introductionArchiveFixture(format)
    const extracted = join(directory, 'extracted')
    expect(await readPackageArchive(await repack(), extracted)).toEqual(manifest)
    const index = await readArchivePackageAttachments(extracted)
    expect(index).toMatchObject({
      introductionFormat: format,
      files: [{ name: wire.introduction.entry, id: expect.stringMatching(/^att_[a-zA-Z0-9-]+$/) }],
      introductionAssets: wire.introduction.files.slice(1)
    })
    expect(packageAttachmentFeatures(index)).toEqual(
      format === 'html'
        ? ['attachment', directoryFeature, htmlFeature]
        : ['attachment', directoryFeature]
    )
    expect(archivedAttachmentIndex(index)).toEqual(wire)
    const archive = join(directory, 'export.science')
    await writePackageArchive(extracted, archive)
    const final = join(directory, 'final')
    await readPackageArchive(archive, final)
    expect(await readArchivePackageAttachments(final)).toEqual(index)
    for (const member of wire.introduction.files)
      expect(sha256(await readFile(join(final, 'attachment/introduction', member.path)))).toBe(
        member.sha256
      )
  }
)

it('rejects a special introduction member skipped by the tar parser', async () => {
  const { directory, repack } = await introductionArchiveFixture('html')
  const header = Buffer.alloc(512)
  new Header({
    path: 'attachment/introduction/assets/skipped.txt',
    type: 'SparseFile',
    size: 0
  }).encode(header)
  const archive = join(directory, 'special.science')
  await writeFile(archive, Buffer.concat([header, gunzipSync(await readFile(await repack()))]))
  await expect(readPackageArchive(archive, join(directory, 'special'))).rejects.toThrow(/unsafe/)
})

it('rejects an extracted introduction asset replaced after streaming and before publication', async () => {
  const { directory, repack } = await introductionArchiveFixture('html')
  const extracted = join(directory, 'replaced')
  const asset = join(extracted, 'attachment/introduction/assets/测量 10%.json')
  const verified = vi.fn()
  let replaced = false
  const read = readPackageArchive(
    await repack(),
    extracted,
    undefined,
    (progress) => {
      if (replaced || progress.importStage !== 'verify-archive') return
      renameSync(asset, join(directory, 'original.json'))
      writeFileSync(asset, '{"n":2}')
      replaced = true
    },
    verified
  )
  await expect(read).rejects.toThrow(/changed during import/)
  expect(replaced).toBe(true)
  expect(verified).not.toHaveBeenCalled()
  await expect(stat(asset)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('rejects equal-size changes and undeclared descendants in an introduction directory', async () => {
  const { directory, introduction, repack } = await introductionArchiveFixture('html')
  await writeFile(join(introduction, 'assets/测量 10%.json'), '{"n":2}')
  await expect(readPackageArchive(await repack(), join(directory, 'bad'))).rejects.toThrow(
    /checksum/
  )
  await expect(writePackageArchive(directory, join(directory, 'bad.science'))).rejects.toThrow(
    /mismatch/
  )
  await writeFile(join(introduction, 'assets/测量 10%.json'), '{"n":1}')
  await mkdir(join(introduction, 'unused'))
  await expect(validatePackageDirectory(directory)).rejects.toThrow(/incomplete/)
  await rm(join(introduction, 'unused'), { recursive: true })
  await writeFile(join(introduction, 'assets/extra.txt'), 'extra')
  await expect(readPackageArchive(await repack(), join(directory, 'extra'))).rejects.toThrow(
    /incomplete/
  )
})

it('rejects non-UTF-8 HTML in an introduction directory even when its checksum matches', async () => {
  const { directory, introduction, wire, indexPath, repack } =
    await introductionArchiveFixture('html')
  const invalid = Buffer.from([0x80])
  const entry = wire.introduction.files[0]
  await writeFile(join(introduction, entry.path), invalid)
  entry.size = invalid.length
  entry.sha256 = sha256(invalid)
  await writeFile(indexPath, JSON.stringify(wire))
  await expect(readPackageArchive(await repack(), join(directory, 'bad-utf8'))).rejects.toThrow(
    /encoding|UTF-8/i
  )
  await expect(writePackageArchive(directory, join(directory, 'invalid.science'))).rejects.toThrow(
    /encoding|UTF-8/i
  )
})

it('checks introduction directory declarations, owner and portable metadata on input and output', async () => {
  const { directory, manifest, indexPath, wire } = await introductionArchiveFixture('html')
  const manifestPath = join(directory, 'manifest.json')
  const reject = async (): Promise<void> => {
    await expect(validatePackageDirectory(directory)).rejects.toThrow()
    await expect(
      writePackageArchive(directory, join(directory, 'invalid.science'))
    ).rejects.toThrow()
  }
  for (const requiredFeatures of [
    ['attachment', htmlFeature],
    ['attachment', directoryFeature],
    [directoryFeature, htmlFeature]
  ]) {
    await writeFile(manifestPath, JSON.stringify({ ...manifest, requiredFeatures }))
    await reject()
  }
  await writeFile(manifestPath, JSON.stringify(manifest))
  const { introduction } = wire
  const [entry, asset] = introduction.files
  for (const patch of [
    { sessionId: 'other' },
    { introductionFormat: 'html' },
    { introductionAssets: [] },
    { introduction: { ...introduction, entry: asset.path } },
    ...[
      [asset],
      [entry, entry, asset],
      [entry, { ...asset, id: 'att_asset' }],
      [entry, { ...asset, mimeType: 'text/html' }],
      [{ ...entry, mimeType: 'text/plain' }, asset]
    ].map((files) => ({ introduction: { ...introduction, files } }))
  ]) {
    await writeFile(indexPath, JSON.stringify({ ...wire, ...patch }))
    await reject()
  }
})

it('rejects new introduction fields in a flat v1 wire index', async () => {
  const { directory } = await attachmentArchiveFixture(['attachment', 'attachment-resources-v1'])
  for (const patch of [{ introduction: {} }, { introductionAssets: [] }]) {
    await writeFile(
      join(directory, 'attachment/attachment.json'),
      JSON.stringify({
        schemaVersion: 1,
        projectId: 'project',
        sessionId: 'session',
        revision: 1,
        categories: [],
        files: [],
        resourceReferences: [{ kind: 'connector', id: 'pubmed', name: 'PubMed' }],
        ...patch
      })
    )
    await expect(validatePackageDirectory(directory)).rejects.toThrow()
  }
})

it('keeps introduction identifiers and file slots separate from business files', async () => {
  const { wire } = await introductionArchiveFixture('html')
  const decoded = decodeAttachmentIndex(wire)
  const entry = decoded.files[0]
  const asset = decoded.introductionAssets![0]
  const files = Array.from({ length: 1001 }, (_, i) => ({
    ...entry,
    id: i === 0 ? entry.id : i === 1 ? asset.id : 'att_file-' + i,
    name: i + '.txt',
    originalName: i + '.txt'
  }))
  const full = decodeAttachmentIndex({ ...wire, files: files.slice(0, 1000) })
  expect(full.files).toHaveLength(1001)
  expect(full.files[1000].id).not.toEqual(entry.id)
  expect(full.introductionAssets![0].id).not.toEqual(asset.id)
  expect(
    packageAttachmentFeatures(decodeAttachmentIndex({ ...wire, files: files.slice(0, 50) }))
  ).not.toContain('attachment-capacity-v1')
  expect(packageAttachmentFeatures(full)).toContain('attachment-capacity-v1')
  expect(() => decodeAttachmentIndex({ ...wire, files })).toThrow()
  const legacy = {
    schemaVersion: 1,
    projectId: 'project',
    sessionId: 'session',
    revision: 1,
    categories: [],
    files
  }
  expect(() => decodeAttachmentIndex(legacy)).toThrow()
})

it('allows 1101 preview items only with the additional introduction slot', () => {
  const count = sessionPackagePreviewSchema.shape.packageAttachments.unwrap().shape.count
  expect(count.safeParse(1101).success).toBe(true)
  expect(count.safeParse(1102).success).toBe(false)
})
