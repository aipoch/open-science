import { createHash } from 'node:crypto'
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultFileDurability } from '@aipoch/durable-files'

import {
  copyFileWithinBudget,
  copyOpenFileWithinBudget,
  digestFileWithinBudget,
  digestInlineContent,
  type FileDigest,
  inlineDecodedSize,
  readFilePageAndDigest,
  readVerifiedFilePage,
  observeFile,
  sameFileObservation,
  writeInlineWithinBudget
} from './bounded-file-io'
import { withFileIoPacing } from './file-io-pacing'
import { ResourceBudgetExceededError } from './resource-budget'

let root: string | undefined

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('bounded file IO', () => {
  it.each(['dev', 'ino'] as const)(
    'retains distinct 64-bit %s values that Number aliases',
    async (field) => {
      root = await mkdtemp(join(tmpdir(), 'bounded-file-identity-'))
      const source = join(root, 'source')
      await writeFile(source, 'verified bytes')
      const stats = await stat(source, { bigint: true })
      const first = 9007199254740992n
      const second = first + 1n
      expect(Number(first)).toBe(Number(second))
      const admitted = observeFile(Object.assign(stats, { [field]: first }))
      const replacement = observeFile(Object.assign(stats, { [field]: second }))
      expect(sameFileObservation(admitted, replacement)).toBe(false)
      expect(admitted[field === 'dev' ? 'device' : 'inode']).toBe(first.toString())
      expect(replacement[field === 'dev' ? 'device' : 'inode']).toBe(second.toString())
    }
  )

  it('stops a streaming copy at the file limit', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const source = join(root, 'source')
    await writeFile(source, '0123456789')

    await expect(copyFileWithinBudget(source, join(root, 'target'), 5)).rejects.toBeInstanceOf(
      ResourceBudgetExceededError
    )
    await expect(readFile(join(root, 'target'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('removes a partial copy when the caller aborts', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const source = join(root, 'source')
    const target = join(root, 'target')
    await writeFile(source, '0123456789')
    const controller = new AbortController()
    controller.abort()

    await expect(copyFileWithinBudget(source, target, 10, controller.signal)).rejects.toMatchObject(
      {
        name: 'AbortError'
      }
    )
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not remove a pre-existing target when exclusive creation fails', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const source = join(root, 'source')
    const target = join(root, 'target')
    await writeFile(source, 'replacement')
    await writeFile(target, 'existing')

    await expect(copyFileWithinBudget(source, target, 32)).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(readFile(target, 'utf8')).resolves.toBe('existing')
  })

  it('batches large imports without dropping the tail or increasing paced bursts', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const source = join(root, 'source')
    const content = Buffer.alloc(1024 * 1024 + 1, 7)
    content[content.length - 1] = 42
    await writeFile(source, content)
    const handle = await open(source, 'r')
    try {
      const copy = (target: string, chunks: number[]): Promise<FileDigest> =>
        copyOpenFileWithinBudget(
          handle,
          target,
          content.length,
          undefined,
          (chunk) => chunks.push(chunk.length),
          { recheckedSizeBytes: content.length }
        )
      const normal: number[] = []
      const paced: number[] = []
      const reads = vi.spyOn(handle, 'read')
      const digest = await copy(join(root, 'normal'), normal)
      expect(digest.checksum).toBe(createHash('sha256').update(content).digest('hex'))
      expect(reads).toHaveBeenCalledTimes(1)
      reads.mockRestore()
      const pacedTarget = join(root, 'paced')
      await expect(
        withFileIoPacing(
          async () => undefined,
          () => copy(pacedTarget, paced)
        )
      ).resolves.toEqual(digest)
      expect(normal.length).toBeLessThan(paced.length)
      expect(Math.max(...paced)).toBeLessThanOrEqual(64 * 1024)
    } finally {
      await handle.close()
    }
  })

  it('uses a size hint without truncating verification or relaxing pacing and budgets', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const source = join(root, 'source')
    const content = Buffer.alloc(1024 * 1024 + 1, 7)
    await writeFile(source, content)
    const sizeHint = 512 * 1024
    const digest = (limit: number): Promise<FileDigest> =>
      digestFileWithinBudget(source, limit, undefined, sizeHint)
    const expected = {
      sizeBytes: content.length,
      checksum: createHash('sha256').update(content).digest('hex')
    }
    await expect(digest(content.length)).resolves.toEqual(expected)
    const bursts: number[] = []
    await expect(
      withFileIoPacing(
        async (bytes) => {
          bursts.push(bytes)
        },
        () => digest(content.length)
      )
    ).resolves.toEqual(expected)
    expect(bursts.reduce((total, bytes) => total + bytes, 0)).toBe(content.length)
    expect(Math.max(...bursts)).toBeLessThanOrEqual(64 * 1024)
    await expect(digest(content.length - 1)).rejects.toBeInstanceOf(ResourceBudgetExceededError)
  })

  it('leaves an open source handle owned by the caller after a budget failure', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const source = join(root, 'source')
    const target = join(root, 'target')
    await writeFile(source, '0123456789')
    const sourceHandle = await open(source, 'r')

    try {
      // Even when the size hint fits exactly, the next byte must still be charged.
      await expect(
        copyOpenFileWithinBudget(sourceHandle, target, 5, undefined, undefined, 5)
      ).rejects.toBeInstanceOf(ResourceBudgetExceededError)
      await expect(
        copyOpenFileWithinBudget(sourceHandle, target, 5, undefined, undefined, {
          recheckedSizeBytes: 5
        })
      ).rejects.toBeInstanceOf(ResourceBudgetExceededError)
      await expect(sourceHandle.stat()).resolves.toMatchObject({ size: 10 })
      await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await sourceHandle.close()
    }
  })

  it('leaves an open source handle owned by the caller after cancellation', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const source = join(root, 'source')
    const target = join(root, 'target')
    await writeFile(source, '0123456789')
    const sourceHandle = await open(source, 'r')
    const controller = new AbortController()
    controller.abort()

    try {
      await expect(
        copyOpenFileWithinBudget(sourceHandle, target, 10, controller.signal)
      ).rejects.toMatchObject({ name: 'AbortError' })
      await expect(sourceHandle.stat()).resolves.toMatchObject({ size: 10 })
      await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await sourceHandle.close()
    }
  })

  it('preserves an existing target when copying from an open source handle', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const source = join(root, 'source')
    const target = join(root, 'target')
    await writeFile(source, 'replacement')
    await writeFile(target, 'existing')
    const sourceHandle = await open(source, 'r')

    try {
      await expect(copyOpenFileWithinBudget(sourceHandle, target, 32)).rejects.toMatchObject({
        code: 'EEXIST'
      })
      await expect(sourceHandle.stat()).resolves.toMatchObject({ size: 11 })
      await expect(readFile(target, 'utf8')).resolves.toBe('existing')
    } finally {
      await sourceHandle.close()
    }
  })

  it('writes UTF-8 inline content in chunks without splitting surrogate pairs', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const target = join(root, 'target')
    const content = `${'a'.repeat(16 * 1024 - 1)}😀tail`

    const digest = await writeInlineWithinBudget(target, content, 'utf8', 32 * 1024)

    expect(await readFile(target, 'utf8')).toBe(content)
    expect(digest.sizeBytes).toBe(Buffer.byteLength(content))
  })

  it('decodes multiline base64 across chunk boundaries', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const target = join(root, 'target')
    const bytes = Buffer.from('x'.repeat(128 * 1024))
    const encoded = bytes.toString('base64')
    const wrapped = encoded.replace(/.{73}/gu, (line) => `${line}\n`)

    expect(inlineDecodedSize(encoded, 'base64')).toBe(bytes.byteLength)
    expect(inlineDecodedSize(wrapped, 'base64')).toBe(bytes.byteLength)
    const digest = await writeInlineWithinBudget(target, wrapped, 'base64', bytes.byteLength)
    expect(digestInlineContent(wrapped, 'base64')).toEqual(digest)

    expect(await readFile(target)).toEqual(bytes)
    expect(digest.sizeBytes).toBe(bytes.byteLength)
  })

  it('hashes the whole file while retaining only the requested prefix', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const source = join(root, 'source')
    await writeFile(source, 'abcdefghij')

    await expect(readFilePageAndDigest(source, 2, 4)).resolves.toMatchObject({
      page: Buffer.from('cdef'),
      sizeBytes: 10,
      offset: 2,
      returnedBytes: 4,
      truncated: true
    })
  })

  it('reads bounded pages only while the verified file observation remains stable', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-io-'))
    const source = join(root, 'source')
    const replacement = join(root, 'replacement')
    const displaced = join(root, 'displaced')
    await writeFile(source, 'abcdefghij')
    const verified = await readFilePageAndDigest(source, 0, 0)

    await expect(readVerifiedFilePage(source, 4, 3, verified.observation)).resolves.toMatchObject({
      page: Buffer.from('efg'),
      offset: 4,
      returnedBytes: 3,
      truncated: true
    })

    await writeFile(replacement, '0123456789')
    await rename(source, displaced)
    await rename(replacement, source)
    await expect(readVerifiedFilePage(source, 4, 3, verified.observation)).rejects.toThrow(
      /changed since verification/u
    )
  })
})

describe('clone-first file copy', () => {
  const sha256 = (bytes: Buffer | string): string =>
    createHash('sha256').update(bytes).digest('hex')

  beforeEach(() => {
    // The clone path is disabled on Windows, where libuv cannot clone; force it on so every
    // platform exercises it. copyFile(EXCL | FICLONE) still performs a real copy there.
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const fixture = async (content: Buffer | string): Promise<{ source: string; target: string }> => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-clone-'))
    const source = join(root, 'source')
    await writeFile(source, content)
    return { source, target: join(root, 'target') }
  }

  it('returns the size and checksum of the bytes written to the target', async () => {
    const content = Buffer.alloc(200 * 1024, 7)
    const { source, target } = await fixture(content)
    const progress: number[] = []

    const digest = await copyFileWithinBudget(source, target, content.byteLength, undefined, (n) =>
      progress.push(n)
    )

    const written = await readFile(target)
    expect(written).toEqual(content)
    expect(digest).toEqual({ sizeBytes: written.byteLength, checksum: sha256(written) })
    expect(progress.at(-1)).toBe(content.byteLength)
  })

  it('reuses a stable expected digest after a clone', async () => {
    const content = Buffer.alloc(200 * 1024, 7)
    const { source, target } = await fixture(content)
    const sourceStat = await stat(source, { bigint: true })
    const expected = { sizeBytes: content.length, checksum: sha256(content) }

    await expect(
      copyFileWithinBudget(
        source,
        target,
        content.byteLength,
        undefined,
        undefined,
        undefined,
        sourceStat,
        undefined,
        expected
      )
    ).resolves.toEqual(expected)
    await expect(readFile(target)).resolves.toEqual(content)
  })

  it('syncs the verified clone by handle and the completed stream by path', async () => {
    const content = Buffer.alloc(2 * 1024 * 1024 + 17, 7)
    const { source, target } = await fixture(content)
    const syncFile = vi.fn(defaultFileDurability.syncFile)
    const copy = (path: string, onChunk?: (chunk: Buffer) => void): Promise<FileDigest> =>
      copyFileWithinBudget(source, path, content.length, undefined, undefined, onChunk, undefined, {
        syncFile
      })

    const digest = await copy(target)
    expect(digest).toEqual({ sizeBytes: content.length, checksum: sha256(content) })
    expect(syncFile).toHaveBeenCalledWith(
      target,
      expect.objectContaining({ sync: expect.any(Function) })
    )
    const streamed = join(root!, 'streamed')
    await expect(copy(streamed, () => undefined)).resolves.toEqual(digest)
    expect(syncFile).toHaveBeenCalledWith(streamed)
    expect(syncFile).toHaveBeenCalledTimes(2)
  })

  it.each(['grows', 'shrinks'])('checks mode and digest when a clone %s', async (change) => {
    const content = Buffer.alloc(64 * 1024 + 1, 7)
    const initialSize = content.length + (change === 'grows' ? -1 : 1)
    const { source, target } = await fixture(Buffer.alloc(initialSize))
    const before = await stat(source, { bigint: true })
    await writeFile(source, content)
    await chmod(source, 0o755)

    const digest = await copyFileWithinBudget(
      source,
      target,
      Math.max(initialSize, content.length),
      undefined,
      undefined,
      undefined,
      before,
      defaultFileDurability
    )
    expect(digest).toEqual({ sizeBytes: content.length, checksum: sha256(content) })
    if (process.platform !== 'win32' && typeof process.umask === 'function') {
      expect((await stat(target)).mode & 0o7777).toBe(0o666 & ~process.umask())
    }
  })

  it('gives the target a freshly created file mode instead of the source mode', async () => {
    const { source, target } = await fixture('read-only source')
    await chmod(source, 0o444)

    await copyFileWithinBudget(source, target, 64)

    expect((await stat(target)).mode & 0o200).toBe(0o200)
    if (process.platform !== 'win32' && typeof process.umask === 'function') {
      expect((await stat(target)).mode & 0o777).toBe(0o666 & ~process.umask())
    }
  })

  it('rejects an over-budget source before creating the target', async () => {
    const { source, target } = await fixture('0123456789')

    await expect(copyFileWithinBudget(source, target, 5)).rejects.toBeInstanceOf(
      ResourceBudgetExceededError
    )
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('never replaces a pre-existing target', async () => {
    const { source, target } = await fixture('replacement')
    await writeFile(target, 'existing')

    await expect(copyFileWithinBudget(source, target, 32)).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(readFile(target, 'utf8')).resolves.toBe('existing')
  })

  it('attributes target-side failures to the target path like the stream copy', async () => {
    const { source, target } = await fixture('replacement')
    await writeFile(target, 'existing')
    const blocked = join(root!, 'not-a-directory')
    await writeFile(blocked, 'file')

    await expect(copyFileWithinBudget(source, target, 32)).rejects.toMatchObject({
      code: 'EEXIST',
      path: target
    })
    const nested = join(blocked, 'target')
    await expect(copyFileWithinBudget(source, nested, 32)).rejects.toMatchObject({ path: nested })
    await expect(readFile(blocked, 'utf8')).resolves.toBe('file')
  })

  it('keeps a pre-existing target when the source disappears before the copy', async () => {
    const { source, target } = await fixture('replacement')
    await writeFile(target, 'existing')
    await rm(source)

    await expect(copyFileWithinBudget(source, target, 32)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(target, 'utf8')).resolves.toBe('existing')
  })

  it('does not create a target when the caller has already aborted', async () => {
    const { source, target } = await fixture('0123456789')
    const controller = new AbortController()
    controller.abort()

    await expect(copyFileWithinBudget(source, target, 10, controller.signal)).rejects.toMatchObject(
      { name: 'AbortError' }
    )
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('removes the copied target when the caller aborts while it is being verified', async () => {
    const { source, target } = await fixture(Buffer.alloc(512 * 1024, 1))
    const controller = new AbortController()

    await expect(
      copyFileWithinBudget(source, target, 512 * 1024, controller.signal, () => controller.abort())
    ).rejects.toMatchObject({ name: 'AbortError' })
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('removes the copied target when a progress observer fails', async () => {
    const { source, target } = await fixture('0123456789')

    await expect(
      copyFileWithinBudget(source, target, 10, undefined, () => {
        throw new Error('observer failed')
      })
    ).rejects.toThrow('observer failed')
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('streams when the caller observes source chunks', async () => {
    const { source, target } = await fixture('chunked bytes')
    const chunks: Buffer[] = []

    const digest = await copyFileWithinBudget(source, target, 64, undefined, undefined, (chunk) =>
      chunks.push(chunk)
    )

    expect(Buffer.concat(chunks).toString('utf8')).toBe('chunked bytes')
    expect(digest).toEqual({ sizeBytes: 13, checksum: sha256('chunked bytes') })
  })

  it('streams a non-regular source and removes the target when it cannot be read', async () => {
    root = await mkdtemp(join(tmpdir(), 'bounded-file-clone-'))
    const source = join(root, 'directory')
    const target = join(root, 'target')
    await mkdir(source)

    await expect(copyFileWithinBudget(source, target, 64)).rejects.toBeTruthy()
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
