import { mkdir, mkdtemp, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { PackageAttachmentStore } from './package-attachment-store'
import {
  beginPackageAttachmentTransfers,
  discardPackageAttachmentTransfers,
  recordPackageAttachmentTransfer
} from '../uploads/package-attachment-pending'
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
const identity = { projectId: 'project', sessionId: 'session' }
const fixture = async (): Promise<{ root: string; dir: string; store: PackageAttachmentStore }> => {
  const root = await mkdtemp(join(tmpdir(), 'package-attachment-store-'))
  roots.push(root)
  return {
    root,
    dir: join(root, 'uploads/attachment/project/session'),
    store: new PackageAttachmentStore(root)
  }
}
it('keeps opaque Markdown bytes and clears only the independent pending link', async () => {
  const { root, dir, store } = await fixture()
  const operation = randomUUID()
  const id = randomUUID()
  const bytes = Buffer.from([0xff, 0x00, 0x03])
  const path = join(root, 'pending')
  await writeFile(path, bytes)
  beginPackageAttachmentTransfers(operation)
  await recordPackageAttachmentTransfer(`pkg-${operation}-${randomUUID()}`, {
    id,
    size: 3,
    sessionId: '.pending',
    path,
    name: 'attachment.md',
    originalName: 'attachment.md'
  })
  await store.commit(
    identity,
    operation,
    {
      baseRevision: 0,
      files: [{ originalName: 'attachment.md', size: 3, pendingId: id, categoryId: null }],
      categories: []
    },
    true
  )
  await discardPackageAttachmentTransfers(operation)
  expect(await readFile(join(dir, 'attachment.md'))).toEqual(bytes)
  const index = (await store.read(identity))!
  await expect(store.remove(identity, index.files[0].id)).rejects.toThrow(/exported/)
  store.releaseExport(identity)
  await store.remove(identity, index.files[0].id)
  await expect(
    store.commit(identity, operation, { baseRevision: 1, categories: [], files: [] })
  ).rejects.toThrow(/changed/)
})
it('discards precommit bytes and rolls a durable replacement journal forward after restart', async () => {
  const { root, dir, store } = await fixture()
  await store.commit(identity, 'op', {
    baseRevision: 0,
    categories: [],
    files: [],
    markdown: 'before'
  })
  const index = (await store.read(identity))!
  const file = index.files[0]
  const incoming = join(dir, '.incoming')
  await mkdir(incoming)
  await writeFile(join(incoming, file.id), 'after')
  await new PackageAttachmentStore(root).read(identity)
  expect(await readFile(join(dir, file.name), 'utf8')).toBe('before')
  await mkdir(incoming)
  await writeFile(join(incoming, file.id), 'after')
  const changed = {
    ...index,
    revision: 2,
    files: [{ ...file, size: 5, sha256: createHash('sha256').update('after').digest('hex') }]
  }
  await writeFile(join(dir, '.commit.json'), JSON.stringify(changed))
  expect(await new PackageAttachmentStore(root).read(identity)).toEqual(changed)
  expect(await readFile(join(dir, file.name), 'utf8')).toBe('after')
})
it.skipIf(process.platform === 'win32')(
  'rejects a replaced symlink before reading Markdown after recovery',
  async () => {
    const { root, dir, store } = await fixture()
    await store.commit(identity, 'op', {
      baseRevision: 0,
      categories: [],
      files: [],
      markdown: 'before'
    })
    await rm(join(dir, 'attachment.md'))
    await writeFile(join(root, 'outside'), 'private')
    await symlink(join(root, 'outside'), join(dir, 'attachment.md'))
    await expect(store.selection(identity, false)).rejects.toThrow(/link/)
  }
)
