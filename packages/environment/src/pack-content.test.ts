import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { micromambaCacheLockKey } from './micromamba-cache'
import {
  pruneStalePackArchives,
  pruneVerifiedPackArchives,
  validateAndSeedPack
} from './pack-content'
import { withSharedCacheLock } from './pkgs-cache-lock'
import { pkgsCache, runtimePackDir } from './runtime-paths'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10))

const writePack = (root: string, packageBytes: string): { packDir: string; lockPath: string } => {
  const packDir = join(root, 'pack')
  const md5 = createHash('md5').update(packageBytes).digest('hex')
  const lockPath = join(packDir, 'python-3.12.lock')
  mkdirSync(packDir, { recursive: true })
  writeFileSync(lockPath, `@EXPLICIT\nhttps://host/win-64/package-1.0-0.conda#${md5}\n`)
  writeFileSync(join(packDir, 'package-1.0-0.conda'), packageBytes)
  return { packDir, lockPath }
}

describe('validateAndSeedPack', () => {
  it('replaces a corrupt cached archive and removes interrupted seed copies', async () => {
    const root = mkdtempSync(join(tmpdir(), 'os-pack-seed-atomic-'))
    const { packDir, lockPath } = writePack(root, 'verified package bytes')
    const cache = pkgsCache(root)
    mkdirSync(cache, { recursive: true })
    writeFileSync(join(cache, 'package-1.0-0.conda'), 'truncated')
    const interrupted = '.package-1.0-0.conda.123e4567-e89b-12d3-a456-426614174000.partial'
    writeFileSync(join(cache, interrupted), 'partial')
    writeFileSync(join(cache, 'urls.txt'), 'kept')

    await validateAndSeedPack(root, packDir, lockPath)

    await expect(readFile(join(cache, 'package-1.0-0.conda'), 'utf8')).resolves.toBe(
      'verified package bytes'
    )
    expect(readdirSync(cache).sort()).toEqual(['package-1.0-0.conda', 'urls.txt'])
  })

  it('waits for users of the physical legacy cache before publishing a tarball', async () => {
    const root = mkdtempSync(join(tmpdir(), 'os-pack-seed-lock-'))
    const packDir = join(root, 'pack')
    const packageFile = 'package-1.0-0.conda'
    const packageBytes = 'verified package bytes'
    const md5 = createHash('md5').update(packageBytes).digest('hex')
    const lockPath = join(packDir, 'python-3.12.lock')
    const destination = join(pkgsCache(root), packageFile)
    mkdirSync(packDir, { recursive: true })
    writeFileSync(lockPath, `@EXPLICIT\nhttps://host/win-64/${packageFile}#${md5}\n`, {
      flag: 'wx'
    })
    writeFileSync(join(packDir, packageFile), packageBytes)

    const key = micromambaCacheLockKey(pkgsCache(root))
    let releaseReader!: () => void
    let readerEntered!: () => void
    const release = new Promise<void>((resolve) => {
      releaseReader = resolve
    })
    const entered = new Promise<void>((resolve) => {
      readerEntered = resolve
    })
    const reader = withSharedCacheLock(key, async () => {
      readerEntered()
      await release
    })
    await entered

    const seed = validateAndSeedPack(root, packDir, lockPath)
    await tick()
    expect(existsSync(destination)).toBe(false)

    releaseReader()
    await Promise.all([reader, seed])
    await expect(readFile(destination, 'utf8')).resolves.toBe(packageBytes)
  })
})

describe('pruneStalePackArchives', () => {
  it('removes archives of retired pack versions and keeps their metadata', async () => {
    const root = mkdtempSync(join(tmpdir(), 'os-pack-prune-'))
    const write = (version: number, files: Record<string, string>): string => {
      const dir = runtimePackDir(root, version, 'win-64', 'python-3.12')
      mkdirSync(dir, { recursive: true })
      for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes)
      return dir
    }
    const retired = write(1, {
      'python-3.12.lock': 'lock',
      'path-budget.json': '{"maxEnvRelativePath":225}',
      'a-1.0-0.conda': '12345',
      'b-1.0-0.tar.bz2': '123'
    })
    const current = write(2, { 'python-3.12.lock': 'lock', 'a-1.0-0.conda': '12345' })
    const incoming = join(root, 'packs', '.incoming-x', 'pack')
    mkdirSync(incoming, { recursive: true })
    writeFileSync(join(incoming, 'a-1.0-0.conda'), 'staged')

    await expect(pruneStalePackArchives(root, [2, 3])).resolves.toBe(8)

    expect(readdirSync(retired).sort()).toEqual(['path-budget.json', 'python-3.12.lock'])
    expect(readdirSync(current).sort()).toEqual(['a-1.0-0.conda', 'python-3.12.lock'])
    expect(existsSync(join(incoming, 'a-1.0-0.conda'))).toBe(true)
  })

  it('treats a runtime without packs as nothing to remove', async () => {
    const root = mkdtempSync(join(tmpdir(), 'os-pack-prune-empty-'))
    await expect(pruneStalePackArchives(root)).resolves.toBe(0)
  })
})

describe('pruneVerifiedPackArchives', () => {
  it('removes only archives a byte-identical pkgs copy protects', async () => {
    const root = mkdtempSync(join(tmpdir(), 'os-pack-prune-verified-'))
    const packDir = join(root, 'pack')
    const pkgsDir = join(root, 'pkgs')
    mkdirSync(packDir, { recursive: true })
    mkdirSync(pkgsDir, { recursive: true })
    const files = {
      'a-1.0-0.conda': 'aaaa',
      'b-1.0-0.conda': 'bbbb',
      'c-1.0-0.conda': 'cccc',
      'd-1.0-0.conda': 'dddd'
    }
    const lock = ['@EXPLICIT']
    for (const [name, bytes] of Object.entries(files)) {
      writeFileSync(join(packDir, name), bytes)
      lock.push(`https://host/win-64/${name}#${createHash('md5').update(bytes).digest('hex')}`)
    }
    writeFileSync(join(packDir, 'python-3.12.lock'), `${lock.join('\n')}\n`)
    // Both copies of b agree with each other but not with the lock; c never reached pkgs.
    writeFileSync(join(pkgsDir, 'a-1.0-0.conda'), 'aaaa')
    writeFileSync(join(pkgsDir, 'b-1.0-0.conda'), 'xxxx')
    writeFileSync(join(packDir, 'b-1.0-0.conda'), 'xxxx')
    linkSync(join(packDir, 'd-1.0-0.conda'), join(pkgsDir, 'd-1.0-0.conda'))

    await expect(
      pruneVerifiedPackArchives(packDir, join(packDir, 'python-3.12.lock'), pkgsDir)
    ).resolves.toBe(4)
    expect(await readFile(join(pkgsDir, 'd-1.0-0.conda'), 'utf8')).toBe('dddd')

    expect(readdirSync(packDir).sort()).toEqual([
      'b-1.0-0.conda',
      'c-1.0-0.conda',
      'python-3.12.lock'
    ])
  })
})
