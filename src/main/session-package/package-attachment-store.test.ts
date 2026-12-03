import { mkdir, mkdtemp, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { PackageAttachmentStore } from './package-attachment-store'
import { snapshotPackageAttachments } from './package-attachment-snapshot'
import { readArchivePackageAttachments } from './archive'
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
it('writes opted-in resource packages flat and retains built-in references without files', async () => {
  const { root, dir, store } = await fixture()
  const connector = { kind: 'connector' as const, id: 'pubmed', name: 'PubMed' }
  const skill = { kind: 'skill' as const, id: 'my-skill', name: 'My Skill' }
  const bytes = Buffer.from('skill archive')
  await store.commit(identity, 'op', { baseRevision: 0, categories: [], files: [] }, false, [
    connector,
    { ...skill, archive: { fileName: 'my-skill.zip', bytes } }
  ])
  const stored = (await store.read(identity))!
  expect(stored.resourceReferences).toEqual([connector])
  expect(stored.files).toMatchObject([{ name: 'my-skill.zip', resource: skill }])
  expect(await readFile(join(dir, 'my-skill.zip'))).toEqual(bytes)

  await store.remove(identity, stored.files[0].id)
  const destination = join(root, 'snapshot')
  expect(await snapshotPackageAttachments(root, identity, destination)).toBeTruthy()
  await expect(readArchivePackageAttachments(destination)).resolves.toMatchObject({
    files: [],
    resourceReferences: [connector]
  })
})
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
  const headless = new PackageAttachmentStore(root)
  await headless.lockExport(identity)
  expect(JSON.parse(await readFile(join(dir, 'attachment.json'), 'utf8'))).toEqual(changed)
  headless.releaseExport(identity)
  expect(await headless.read(identity)).toEqual(changed)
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

it('streams edited Markdown pages while retaining untouched bytes and the original revision on invalid edits', async () => {
  const { dir, store } = await fixture()
  const original = 'A'.repeat(600_000) + '尾页'
  await store.commit(identity, 'op', {
    baseRevision: 0,
    files: [],
    categories: [],
    markdown: original
  })
  const selection = await store.selection(identity, false)
  expect(selection.markdown).toBeUndefined()
  const note = selection.index!.files[0]
  const draft = {
    baseRevision: 1,
    files: [note],
    categories: [],
    markdownPages: [{ offset: 65536, end: 131072, text: '修改' }]
  }
  await expect(
    store.commit(identity, 'op', {
      ...draft,
      markdownPages: [{ offset: 1, end: note.size + 1, text: 'invalid' }]
    })
  ).rejects.toThrow(/edit range/)
  expect(await readFile(join(dir, note.name), 'utf8')).toBe(original)
  await store.commit(identity, 'op', draft)
  expect(await readFile(join(dir, note.name), 'utf8')).toBe(
    original.slice(0, 65536) + '修改' + original.slice(131072)
  )
})
