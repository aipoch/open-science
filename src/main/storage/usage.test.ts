import { stat, link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const directoryReadFailure = vi.hoisted(() => ({ path: undefined as string | undefined }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const readdir = vi.fn(
    async (
      path: Parameters<typeof actual.readdir>[0],
      options?: Parameters<typeof actual.readdir>[1]
    ) => {
      if (String(path) === directoryReadFailure.path) {
        throw Object.assign(new Error('permission denied while scanning storage'), {
          code: 'EACCES'
        })
      }
      return actual.readdir(path, options as never)
    }
  ) as unknown as typeof actual.readdir

  return { ...actual, stat: vi.fn(actual.stat), readdir }
})

import { availableBytes, computeStorageUsage } from './usage'
import { RELOCATABLE_DATA_DIRS } from './data-directories'
import {
  ARTIFACT_QUARANTINE_USAGE_CHILD,
  ARTIFACT_SAVED_USAGE_CHILD,
  STORAGE_USAGE_CATEGORY_KEYS
} from '../../shared/storage'

let dataRoot: string

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), 'ds-usage-'))
})

afterEach(async () => {
  vi.mocked(stat).mockReset()
  directoryReadFailure.path = undefined
  await rm(dataRoot, { recursive: true, force: true })
})

// Writes a file of exactly `bytes` size at `path`, creating parent dirs as needed.
const writeSized = async (path: string, bytes: number): Promise<void> => {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, Buffer.alloc(bytes))
}

describe('computeStorageUsage', () => {
  it('includes shared PDF bytes and literature checkpoints in the total', async () => {
    await writeSized(join(dataRoot, 'content', 'blobs', 'paper'), 125)
    await writeSized(join(dataRoot, 'literature', 'citation-styles', 'custom.csl'), 20)
    await writeSized(join(dataRoot, 'literature', 'batch-jobs.json'), 10)
    await writeSized(join(dataRoot, 'literature', 'batch-jobs.json.d', 'job.json.123.tmp'), 30)
    expect((await computeStorageUsage(dataRoot)).totalBytes).toBe(185)
  })

  it('counts PDF results and staging within the relocatable cache', async () => {
    await writeSized(join(dataRoot, 'pdf-structure', 'v1', 'cache', 'structure.json'), 50)
    await writeSized(
      join(dataRoot, 'pdf-structure', 'v1', 'cache', 'thumbnails', 'figure.png'),
      100
    )
    await writeSized(join(dataRoot, 'pdf-structure', 'v1', 'staging', 'input.pdf'), 25)
    const usage = await computeStorageUsage(dataRoot)
    expect(usage.categories.find(({ key }) => key === 'pdf-structure')).toEqual({
      key: 'pdf-structure',
      bytes: 175
    })
    expect(RELOCATABLE_DATA_DIRS).toContain('pdf-structure')
    expect(usage.totalBytes).toBe(175)
  })
  it('counts installed and partial model files together', async () => {
    await writeSized(
      join(dataRoot, 'models', 'pdf-tables', 'revisions', 'v1', 'detection.onnx'),
      100
    )
    await writeSized(
      join(dataRoot, 'models', 'pdf-tables', 'staging', 'v2', 'detection.onnx.part'),
      40
    )
    const usage = await computeStorageUsage(dataRoot)
    expect(usage.categories.find(({ key }) => key === 'models')).toEqual({
      key: 'models',
      bytes: 140
    })
    expect(usage.totalBytes).toBe(140)
  })
  it('counts Session cache downloads in the compute category and total', async () => {
    await writeSized(join(dataRoot, 'compute', 'session-cache', 'result.bin'), 125)

    const usage = await computeStorageUsage(dataRoot)

    expect(usage.categories.find((category) => category.key === 'compute')).toEqual({
      key: 'compute',
      bytes: 125
    })
    expect(usage.totalBytes).toBe(125)
  })

  it('includes legacy Notebook evidence in the Execution evidence category', async () => {
    await writeSized(join(dataRoot, 'execution-file-evidence', 'project-1', 'current.bin'), 125)
    await writeSized(join(dataRoot, 'notebook-file-evidence', 'project-1', 'legacy.bin'), 75)

    const usage = await computeStorageUsage(dataRoot)

    expect(usage.categories.find((category) => category.key === 'execution-file-evidence')).toEqual(
      {
        key: 'execution-file-evidence',
        bytes: 200
      }
    )
    expect(usage.totalBytes).toBe(200)
  })

  it('sums per-category bytes and gives runtime a sorted children breakdown', async () => {
    await writeSized(join(dataRoot, 'artifacts', 'a.bin'), 100)
    await writeSized(join(dataRoot, 'delegation', 'project-1', 'frame.bin'), 75)
    await writeSized(join(dataRoot, 'uploads', 'b.bin'), 50)
    await writeSized(join(dataRoot, 'workspaces', 'session-1', 'repo', 'data.bin'), 25)
    await writeSized(join(dataRoot, 'execution-file-evidence', 'project-1', 'generation.bin'), 125)
    await writeSized(join(dataRoot, 'runtime', 'python', 'p.bin'), 200)
    await writeSized(join(dataRoot, 'runtime', 'r', 'r.bin'), 300)
    // notebooks/ left absent.

    const usage = await computeStorageUsage(dataRoot)

    expect(usage.categories).toEqual([
      { key: 'artifacts', bytes: 100 },
      { key: 'compute', bytes: 0 },
      { key: 'content', bytes: 0 },
      { key: 'delegation', bytes: 75 },
      { key: 'literature', bytes: 0 },
      { key: 'uploads', bytes: 50 },
      {
        key: 'runtime',
        bytes: 500,
        children: [
          { name: 'r', bytes: 300 },
          { name: 'python', bytes: 200 }
        ]
      },
      { key: 'notebooks', bytes: 0 },
      { key: 'models', bytes: 0 },
      { key: 'research-video-jobs', bytes: 0 },
      { key: 'research-video-presentations', bytes: 0 },
      { key: 'pdf-structure', bytes: 0 },
      { key: 'execution-file-evidence', bytes: 125 },
      {
        key: 'workspaces',
        bytes: 25,
        children: [{ name: 'session-1', bytes: 25 }]
      }
    ])
    expect(usage.totalBytes).toBe(875)
  })

  it('lists retained Session workspace directories by size, including empty ones', async () => {
    await writeSized(join(dataRoot, 'workspaces', 'smaller', 'data.bin'), 10)
    await writeSized(join(dataRoot, 'workspaces', 'larger', 'data.bin'), 20)
    await mkdir(join(dataRoot, 'workspaces', 'empty'), { recursive: true })

    const usage = await computeStorageUsage(dataRoot)
    const workspaces = usage.categories.find((category) => category.key === 'workspaces')

    expect(workspaces).toEqual({
      key: 'workspaces',
      bytes: 30,
      children: [
        { name: 'larger', bytes: 20 },
        { name: 'smaller', bytes: 10 },
        { name: 'empty', bytes: 0 }
      ]
    })
  })

  it('counts retained film sources and playable outputs', async () => {
    await writeSized(join(dataRoot, 'research-video-jobs', 'job', 'sources.zip'), 40)
    await writeSized(
      join(dataRoot, 'research-video-presentations', 'scope', 'job', 'output', 'player.html'),
      60
    )
    const usage = await computeStorageUsage(dataRoot)
    expect(usage.categories).toContainEqual({ key: 'research-video-jobs', bytes: 40 })
    expect(usage.categories).toContainEqual({ key: 'research-video-presentations', bytes: 60 })
    expect(usage.totalBytes).toBe(100)
  })

  it('estimates the move size over the copied paths, counting hard links once', async () => {
    await writeSized(join(dataRoot, 'uploads', 'project-1', 'dataset.csv'), 100)
    await mkdir(join(dataRoot, 'execution-file-evidence-blobs', 'ab'), { recursive: true })
    await link(
      join(dataRoot, 'uploads', 'project-1', 'dataset.csv'),
      join(dataRoot, 'execution-file-evidence-blobs', 'ab', 'blob.bin')
    )
    await writeSized(join(dataRoot, 'notebook-inputs', 'project-1', 'session-1', 'input.csv'), 30)
    await writeSized(join(dataRoot, 'notebooks', 'project-1', 'session-1', 'run.json'), 20)
    await writeSized(join(dataRoot, 'runtime', 'pkgs', 'cache.bin'), 400)
    await writeSized(join(dataRoot, 'runtime', 'provenance', 'environment-locks', 'lock.json'), 5)
    await writeSized(join(dataRoot, 'runtime', 'envs', 'default-python', 'p.bin'), 200)

    const usage = await computeStorageUsage(dataRoot)

    expect(usage.categories.find(({ key }) => key === 'notebooks')?.bytes).toBe(50)
    expect(usage.categories.find(({ key }) => key === 'execution-file-evidence')?.bytes).toBe(100)
    // uploads + its linked evidence blob (once) + inputs + notebooks + pkgs cache + provenance lock;
    // runtime envs are rebuilt at the new root, not copied.
    expect(usage.migratableBytes).toBe(100 + 30 + 20 + 400 + 5)
    expect(usage.totalBytes).toBe(100 + 30 + 20 + 400 + 5 + 200)
  })

  it('accounts for every relocatable data directory', () => {
    expect(STORAGE_USAGE_CATEGORY_KEYS.filter((key) => key !== 'runtime').sort()).toEqual(
      [...RELOCATABLE_DATA_DIRS].sort()
    )
  })

  it('labels default-python/-r as python/r and the shared pkgs cache as conda', async () => {
    await writeSized(join(dataRoot, 'runtime', 'envs', 'default-python', 'p.bin'), 200)
    await writeSized(join(dataRoot, 'runtime', 'envs', 'default-r', 'r.bin'), 300)
    await writeSized(join(dataRoot, 'runtime', 'envs', 'my-analysis', 'm.bin'), 50)
    await writeSized(join(dataRoot, 'runtime', 'pkgs', 'cache.bin'), 400)

    const usage = await computeStorageUsage(dataRoot)
    const runtime = usage.categories.find((c) => c.key === 'runtime')

    expect(runtime).toEqual({
      key: 'runtime',
      bytes: 950,
      children: [
        { name: 'conda', bytes: 400 },
        { name: 'r', bytes: 300 },
        { name: 'python', bytes: 200 },
        { name: 'my-analysis', bytes: 50 }
      ]
    })
  })

  it('labels reserved short default directories by their logical environment', async () => {
    await writeSized(join(dataRoot, 'runtime', 'envs', '.p', 'p.bin'), 200)
    await writeSized(join(dataRoot, 'runtime', 'envs', '.r', 'r.bin'), 300)

    const usage = await computeStorageUsage(dataRoot)
    const runtime = usage.categories.find((category) => category.key === 'runtime')

    expect(runtime?.children).toEqual([
      { name: 'r', bytes: 300 },
      { name: 'python', bytes: 200 }
    ])
  })

  it('combines inert legacy residue with the active short default in one usage row', async () => {
    await writeSized(join(dataRoot, 'runtime', 'envs', '.p', 'short.bin'), 200)
    await writeSized(join(dataRoot, 'runtime', 'envs', 'default-python', 'legacy.bin'), 50)

    const usage = await computeStorageUsage(dataRoot)
    const runtime = usage.categories.find((category) => category.key === 'runtime')

    expect(runtime?.children).toEqual([{ name: 'python', bytes: 250 }])
  })

  it('counts envs.lock toward the runtime total but does not show it as its own row', async () => {
    await writeSized(join(dataRoot, 'runtime', 'envs', 'default-python', 'p.bin'), 200)
    await writeSized(join(dataRoot, 'runtime', 'envs.lock', 'default-r.lock'), 10)

    const usage = await computeStorageUsage(dataRoot)
    const runtime = usage.categories.find((c) => c.key === 'runtime')

    expect(runtime?.children?.map((c) => c.name)).toEqual(['python'])
    // 200 (python) + 10 (hidden envs.lock) still in the total.
    expect(runtime?.bytes).toBe(210)
  })

  // BigInt stats keep NTFS file IDs exact, so inode dedup also holds on Windows.
  it('counts a package hard-linked from pkgs into an env once (attributed to conda, not the env)', async () => {
    // The shared package lives in the cache; the env hard-links it (as micromamba does) + 24B unique.
    await writeSized(join(dataRoot, 'runtime', 'pkgs', 'libbig.bin'), 1000)
    await mkdir(join(dataRoot, 'runtime', 'envs', 'default-r', 'lib'), { recursive: true })
    await link(
      join(dataRoot, 'runtime', 'pkgs', 'libbig.bin'),
      join(dataRoot, 'runtime', 'envs', 'default-r', 'lib', 'libbig.bin')
    )
    await writeSized(join(dataRoot, 'runtime', 'envs', 'default-r', 'unique.bin'), 24)

    const usage = await computeStorageUsage(dataRoot)
    const runtime = usage.categories.find((c) => c.key === 'runtime')

    // conda counts the shared 1000B once; r shows only its 24B unique; total = 1024 (matches `du`).
    expect(runtime).toEqual({
      key: 'runtime',
      bytes: 1024,
      children: [
        { name: 'conda', bytes: 1000 },
        { name: 'r', bytes: 24 }
      ]
    })
  })

  // The real layout: execution-evidence pool blobs are hard links of files under uploads/ and
  // artifacts/. Each row keeps its own bytes; the total counts the shared file once.
  it('counts a file hard-linked across categories once in the total but in each row', async () => {
    const upload = join(dataRoot, 'uploads', 'project-1', 'input.csv')
    const artifact = join(dataRoot, 'artifacts', 'project-1', 'session-1', 'out.bin')
    await writeSized(upload, 64 * 1024)
    await writeSized(artifact, 1000)
    const blobs = join(dataRoot, 'execution-file-evidence', 'project-1', 'blobs')
    await mkdir(blobs, { recursive: true })
    await link(upload, join(blobs, 'upload-blob'))
    await link(artifact, join(blobs, 'artifact-blob'))

    const usage = await computeStorageUsage(dataRoot)
    const bytesOf = (key: string): number | undefined =>
      usage.categories.find((category) => category.key === key)?.bytes

    expect(bytesOf('uploads')).toBe(64 * 1024)
    expect(bytesOf('artifacts')).toBe(1000)
    expect(bytesOf('execution-file-evidence')).toBe(64 * 1024 + 1000)
    expect(usage.totalBytes).toBe(64 * 1024 + 1000)
  })

  it('counts immutable Notebook input copies in the Notebooks row', async () => {
    await writeSized(join(dataRoot, 'notebooks', 'project-1', 'session-1', 'nb.json'), 30)
    await writeSized(join(dataRoot, 'notebook-inputs', 'project-1', 'session-1', 'data.csv'), 70)

    const usage = await computeStorageUsage(dataRoot)

    expect(usage.categories).toContainEqual({ key: 'notebooks', bytes: 100 })
    expect(usage.totalBytes).toBe(100)
  })

  it('counts the no-project fallback evidence blob pool in Execution evidence', async () => {
    await writeSized(join(dataRoot, 'execution-file-evidence', 'project-1', 'receipt.json'), 20)
    await writeSized(join(dataRoot, 'execution-file-evidence-blobs', 'blob'), 80)

    const usage = await computeStorageUsage(dataRoot)

    expect(usage.categories).toContainEqual({ key: 'execution-file-evidence', bytes: 100 })
    expect(usage.totalBytes).toBe(100)
  })

  it('shows artifact recovery quarantine as an Artifacts child only when it holds bytes', async () => {
    const realStat = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises'))
      .stat
    vi.mocked(stat).mockImplementation(async (path, options) => {
      const info = await realStat(path, options)
      return Object.assign(info, { ino: options?.bigint ? 0n : 0 })
    })
    const session = join(dataRoot, 'artifacts', 'project-1', 'session-1')
    await writeSized(join(session, 'figure.png'), 300)
    await writeSized(join(session, '.provenance', 'versions', 'v1', 'figure.png'), 200)

    expect((await computeStorageUsage(dataRoot)).categories).toContainEqual({
      key: 'artifacts',
      bytes: 500
    })

    await writeSized(
      join(session, '.provenance', '.quarantine', 'staging-invalid', 'artifact-1', 'v2', 'x.bin'),
      40
    )
    await writeSized(
      join(session, '.provenance', '.quarantine', 'recovered-unlinked', 'artifact-2', 'v3', 'y'),
      10
    )

    const usage = await computeStorageUsage(dataRoot)

    expect(usage.categories).toContainEqual({
      key: 'artifacts',
      bytes: 550,
      children: [
        { name: ARTIFACT_SAVED_USAGE_CHILD, bytes: 500 },
        { name: ARTIFACT_QUARANTINE_USAGE_CHILD, bytes: 50 }
      ]
    })
    expect(usage.totalBytes).toBe(550)
  })

  it('includes loose top-level files under runtime alongside its subdirectory children', async () => {
    await writeSized(join(dataRoot, 'runtime', 'python', 'p.bin'), 200)
    await writeSized(join(dataRoot, 'runtime', 'lockfile'), 10)

    const usage = await computeStorageUsage(dataRoot)
    const runtime = usage.categories.find((c) => c.key === 'runtime')

    expect(runtime).toEqual({
      key: 'runtime',
      bytes: 210,
      children: [{ name: 'python', bytes: 200 }]
    })
  })

  it('tolerates an empty or missing data root without throwing', async () => {
    const missingRoot = join(dataRoot, 'does-not-exist')

    const usage = await computeStorageUsage(missingRoot)

    expect(usage.categories).toEqual([
      { key: 'artifacts', bytes: 0 },
      { key: 'compute', bytes: 0 },
      { key: 'content', bytes: 0 },
      { key: 'delegation', bytes: 0 },
      { key: 'literature', bytes: 0 },
      { key: 'uploads', bytes: 0 },
      { key: 'runtime', bytes: 0, children: [] },
      { key: 'notebooks', bytes: 0 },
      { key: 'models', bytes: 0 },
      { key: 'research-video-jobs', bytes: 0 },
      { key: 'research-video-presentations', bytes: 0 },
      { key: 'pdf-structure', bytes: 0 },
      { key: 'execution-file-evidence', bytes: 0 },
      { key: 'workspaces', bytes: 0 }
    ])
    expect(usage.totalBytes).toBe(0)
  })

  it('rejects an incomplete scan instead of reporting an unreadable category as zero bytes', async () => {
    await writeSized(join(dataRoot, 'artifacts', 'result.bin'), 100)
    directoryReadFailure.path = join(dataRoot, 'artifacts')

    await expect(computeStorageUsage(dataRoot)).rejects.toMatchObject({ code: 'EACCES' })
  })
})

describe('availableBytes', () => {
  it('returns a positive finite number for an existing path', async () => {
    const bytes = await availableBytes(tmpdir())

    expect(Number.isFinite(bytes)).toBe(true)
    expect(bytes).toBeGreaterThan(0)
  })
})
