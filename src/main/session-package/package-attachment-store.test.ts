import { mkdir, mkdtemp, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { afterEach, expect, it, vi, type Mock } from 'vitest'
import type { PackageAttachmentApi } from '../../shared/package-attachment'
import type { PersistedChatSession, SessionSummary } from '../../shared/session-persistence'
import { createPackageAttachmentCommands } from './package-attachment-commands'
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
const session = (scope: typeof identity): PersistedChatSession => ({
  id: scope.sessionId,
  projectId: scope.projectId,
  title: scope.sessionId,
  cwd: '',
  status: 'idle',
  messages: [],
  createdAt: 1,
  updatedAt: 1
})
const createCommands = (
  root: string,
  store: PackageAttachmentStore
): {
  commands: PackageAttachmentApi
  loadSession: Mock<(projectId: string, sessionId: string) => Promise<PersistedChatSession>>
  loadSessionSummaries: Mock<() => Promise<SessionSummary[]>>
} => {
  const loadSession = vi.fn(async (projectId: string, sessionId: string) =>
    session({ projectId, sessionId })
  )
  const loadSessionSummaries = vi.fn(async (): Promise<SessionSummary[]> =>
    ['session', 'corrupt', 'imported', 'archived'].map((id) => ({
      id,
      projectId: 'project',
      title: `Summary for ${id}`,
      ...(id === 'archived' ? { archivedAt: 3 } : {}),
      number: 1,
      status: 'idle',
      presentedStatus: 'idle',
      pinned: false,
      revision: 1,
      activeMessageCount: 0,
      artifactCount: 0,
      filesRevision: 0,
      createdAt: 1,
      updatedAt: 1,
      needsStartupRecovery: false
    }))
  )
  const commands = createPackageAttachmentCommands(
    {
      projectRepository: { get: vi.fn().mockResolvedValue({ id: 'project' }) },
      sessionRepository: { loadSession, loadSessionSummaries },
      sessionPackageService: {
        options: { storageRoot: root },
        packageAttachments: store
      }
    },
    { stageLocalFile: vi.fn(), deleteUpload: vi.fn() },
    vi.fn()
  )
  return { commands, loadSession, loadSessionSummaries }
}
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

it('filters unchecked resources only from the export snapshot, retaining their local bytes', async () => {
  const { root, dir, store } = await fixture()
  const specialist = { kind: 'specialist' as const, id: 'analyst', name: 'Analyst' }
  const connector = { kind: 'connector' as const, id: 'builtin', name: 'Built-in' }
  const bytes = Buffer.from('local package')
  await store.commit(identity, 'export', { baseRevision: 0, categories: [], files: [] }, false, [
    connector,
    { ...specialist, archive: { fileName: 'analyst.zip', bytes } }
  ])
  const index = (await store.read(identity))!
  const excluded = ['specialist:analyst', 'connector:builtin']
  await store.commit(identity, 'export', {
    baseRevision: index.revision,
    categories: [],
    files: index.files,
    excludedResourceKeys: excluded
  })
  expect(await store.read(identity)).toEqual(index)
  expect(await readFile(join(dir, 'analyst.zip'))).toEqual(bytes)
  expect(
    await snapshotPackageAttachments(root, identity, join(root, 'hidden'), excluded)
  ).toBeNull()
  const snapshot = join(root, 'included')
  await snapshotPackageAttachments(root, identity, snapshot)
  await expect(readArchivePackageAttachments(snapshot)).resolves.toMatchObject({
    files: index.files,
    resourceReferences: [connector]
  })
})

it('binds all preview pages to the attachment version opened before a same-name replacement', async () => {
  const { root, store } = await fixture()
  await store.commit(identity, 'export', {
    baseRevision: 0,
    categories: [],
    files: [],
    markdown: 'old-first page'
  })
  const index = (await store.read(identity))!
  const note = index.files[0]
  const { commands } = createCommands(root, store)
  const version = { ...identity, attachmentId: note.id, expectedSha256: note.sha256, maxBytes: 4 }
  const first = await commands.read({ ...version, offset: 0 })
  expect(first.content).toBe('old-')
  await store.commit(identity, 'export', {
    baseRevision: index.revision,
    categories: [],
    files: index.files,
    markdown: 'new-second page'
  })
  await expect(commands.read({ ...version, offset: first.nextOffset })).rejects.toThrow(/reopen/i)
  const replacement = (await store.read(identity))!.files[0]
  expect(replacement.id).toBe(note.id)
  await expect(
    commands.read({ ...version, expectedSha256: replacement.sha256, offset: 0 })
  ).resolves.toMatchObject({ content: 'new-' })
})

it('replaces a legacy Specialist cache as one indexed package and retires its old bytes', async () => {
  const { root, dir, store } = await fixture()
  const specialist = { kind: 'specialist' as const, id: 'analyst', name: 'Analyst' }
  await store.commit(identity, 'export', { baseRevision: 0, categories: [], files: [] }, false, [
    { ...specialist, archive: { fileName: 'analyst.zip', bytes: Buffer.from('legacy') } }
  ])
  const saved = (await store.read(identity))!
  const complete = Buffer.from('complete package')
  await store.commit(
    identity,
    'export',
    { baseRevision: saved.revision, categories: [], files: saved.files },
    true,
    [
      {
        ...specialist,
        wholeSpecialistPackage: true,
        archive: { fileName: 'analyst.zip', bytes: complete }
      }
    ]
  )
  const destination = join(root, 'snapshot')
  await snapshotPackageAttachments(root, identity, destination)
  await expect(readArchivePackageAttachments(destination)).resolves.toMatchObject({
    files: [
      {
        id: saved.files[0].id,
        name: 'analyst.zip',
        resource: specialist,
        wholeSpecialistPackage: true
      }
    ]
  })
  await expect(readFile(join(dir, 'analyst.zip'))).resolves.toEqual(complete)
  await expect(readFile(join(destination, 'attachment', 'analyst.zip'))).resolves.toEqual(complete)
})

it('lists project attachments through summaries and skips only the broken Session index', async () => {
  const { root, dir, store } = await fixture()
  for (const sessionId of ['session', 'corrupt', 'imported', 'archived', 'missing']) {
    await store.commit({ ...identity, sessionId }, 'export', {
      baseRevision: 0,
      categories: [],
      files: [],
      markdown: sessionId
    })
  }
  await writeFile(join(dirname(dir), 'corrupt', 'attachment.json'), 'invalid')
  await mkdir(join(root, 'artifacts/project/imported/.session-package'), { recursive: true })
  const { commands, loadSession, loadSessionSummaries } = createCommands(root, store)
  const groups = await commands.list({ projectId: identity.projectId })
  expect(groups.map(({ title, readOnly }) => [title, readOnly]).sort()).toEqual([
    ['Summary for imported', true],
    ['Summary for session', false]
  ])
  expect(loadSessionSummaries).toHaveBeenCalledOnce()
  expect(loadSession).not.toHaveBeenCalled()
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
