import { mkdir, mkdtemp, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultFileDurability } from '@aipoch/durable-files'
import { expect, it } from 'vitest'
import { ArtifactStorageAccess, resolveAllowedImportFilePath } from './storage-access'

it('requires a successful parent sync after the pending directory changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-parent-'))
  try {
    const metadata = join(root, '.metadata')
    await mkdir(metadata)
    const synced: string[] = []
    let fail = false
    const storage = new ArtifactStorageAccess(root, {
      syncFile: async () => undefined,
      syncDirectory: async (path) => {
        if (fail && path === root) throw new Error('parent sync failed')
        synced.push(path)
      }
    })
    const publish = (versionId: string, reusedPayload: boolean): Promise<void> =>
      storage.writeArtifactMetadata(root, 'report.md', { versionId }, { reusedPayload })
    await publish('first', false)
    await utimes(root, 1, 1)
    fail = true
    await expect(publish('second', true)).rejects.toThrow('parent sync failed')
    expect(await storage.readArtifactMetadata(root, 'report.md')).toMatchObject({
      versionId: 'first'
    })
    fail = false
    await publish('second', true)
    expect(synced).toEqual([root, metadata, root, metadata])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('moves the latest metadata when another writer replaces a pending route', async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-route-'))
  try {
    const pending = join(root, 'pending')
    const message = join(root, 'message')
    await mkdir(pending)
    await mkdir(join(message, '.metadata'), { recursive: true })
    const owner = new ArtifactStorageAccess(root, defaultFileDurability)
    const other = new ArtifactStorageAccess(root, defaultFileDurability)
    await owner.writeArtifactMetadata(pending, 'report.md', { versionId: 'v1' })
    expect((await owner.readArtifactMetadata(pending, 'report.md')).versionId).toBe('v1')
    await other.writeArtifactMetadata(pending, 'report.md', { versionId: 'v2' })
    await owner.moveArtifactMetadata(pending, message, 'report.md')
    expect((await owner.readArtifactMetadata(message, 'report.md')).versionId).toBe('v2')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('charges a pending file again when an equal-length replacement drops its version', async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-budget-'))
  try {
    const storage = new ArtifactStorageAccess(root, {
      syncFile: async () => undefined,
      syncDirectory: async () => undefined
    })
    const directory = join(root, '.metadata')
    const path = join(directory, 'report.md.json')
    const versioned = (): Promise<boolean> => storage.createBudgetRouteReader()(root, 'report.md')
    await mkdir(directory)
    await writeFile(path, '{"versionId":"v1"}')
    expect(await versioned()).toBe(true)
    const replacement = join(directory, 'replacement')
    await writeFile(replacement, '{"otherName":"v1"}')
    await rename(replacement, path)
    expect(await versioned()).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('does not transfer a recent filename across a swap of the session directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-entry-'))
  try {
    const session = join(root, 'session')
    const backup = join(root, 'backup')
    const run = join(session, 'run')
    const filename = 'report.md'
    await mkdir(join(run, '.metadata'), { recursive: true })
    await mkdir(join(run, filename))
    const storage = new ArtifactStorageAccess(root, {
      syncFile: async () => undefined,
      syncDirectory: async () => undefined
    })
    await storage.writeArtifactMetadata(
      run,
      'other.md',
      { versionId: 'v1' },
      { reusedPayload: false }
    )
    const resolve = (): Promise<string> => storage.resolveArtifactFilename(run, filename, true)
    await rename(session, backup)
    await mkdir(run, { recursive: true })
    await writeFile(join(run, filename), 'report')
    expect(await resolve()).toBe(filename)
    await rename(session, join(root, 'replacement'))
    await rename(backup, session)
    await expect(resolve()).rejects.toThrow('Artifact filename alias is unsupported.')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('drops a remembered filename when a fresh large listing shows a directory instead', async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-names-'))
  try {
    const storage = new ArtifactStorageAccess(root, {
      syncFile: async () => undefined,
      syncDirectory: async () => undefined
    })
    await Promise.all(Array.from({ length: 17 }, (_, i) => writeFile(join(root, String(i)), 'x')))
    const resolve = (name: string): Promise<string> =>
      storage.resolveArtifactFilename(root, name, true)
    await resolve('0')
    await rename(join(root, '0'), join(root, 'old'))
    await mkdir(join(root, '0'))
    await utimes(root, 1, 1)
    await resolve('1')
    await expect(resolve('0')).rejects.toThrow('Artifact filename alias is unsupported.')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps Literature read guidance separate from Artifact write guidance without changing allowed paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'source-context-'))
  try {
    await expect(
      resolveAllowedImportFilePath('missing.docx', [root], [root], 'literature')
    ).rejects.toThrow('Select an existing file')
    await expect(resolveAllowedImportFilePath('missing.docx', [root], [root])).rejects.toThrow(
      'write_artifact_file'
    )
    await writeFile(join(root, 'source.docx'), 'fixture')
    await expect(
      resolveAllowedImportFilePath('source.docx', [root], [root], 'literature')
    ).resolves.toBe(await realpath(join(root, 'source.docx')))
    await expect(
      resolveAllowedImportFilePath(
        join(root, 'source.docx'),
        [join(root, 'other')],
        [root],
        'literature'
      )
    ).rejects.toThrow('inside the current Notebook session or workspace')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('confines external absolute imports to unchanged granted folders without broadening relative or Literature access', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'artifact-grants-'))
  const root = await realpath(temporary)
  const granted = join(root, 'downloads')
  const workspace = join(root, 'workspace')
  const sibling = join(root, 'downloads-other')
  try {
    for (const directory of [join(granted, 'nested'), workspace, sibling])
      await mkdir(directory, { recursive: true })
    const source = join(granted, 'nested', 'file.txt')
    await writeFile(source, 'inside')
    const outside = join(sibling, 'secret.txt')
    await writeFile(outside, 'outside')
    const resolve = (path: string): Promise<string> =>
      resolveAllowedImportFilePath(path, [workspace], [workspace], 'artifact', [granted])
    await expect(resolve(source)).resolves.toBe(source)
    await expect(resolve(outside)).rejects.toThrow('outside allowed artifact import roots')
    await expect(resolve('../downloads/nested/file.txt')).rejects.toThrow(
      'outside allowed artifact import roots'
    )
    await expect(resolve('file.txt')).rejects.toThrow('does not exist')
    await expect(resolve(join(granted, 'missing.txt'))).rejects.toThrow('does not exist')
    await expect(resolve(join(granted, 'nested'))).rejects.toThrow('not a file')
    await expect(
      resolveAllowedImportFilePath(source, [workspace], [], 'literature', [granted])
    ).rejects.toThrow('inside the current Notebook session or workspace')
    // Directory links/junctions exercise containment on Windows without requiring file symlink privileges.
    await symlink(
      sibling,
      join(granted, 'escape'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await expect(resolve(join(granted, 'escape', 'secret.txt'))).rejects.toThrow(
      'outside allowed artifact import roots'
    )
    await rename(granted, join(root, 'original-downloads'))
    await symlink(sibling, granted, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(resolve(join(granted, 'secret.txt'))).rejects.toThrow(
      'outside allowed artifact import roots'
    )
    await expect(resolve(outside)).rejects.toThrow('outside allowed artifact import roots')
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})
