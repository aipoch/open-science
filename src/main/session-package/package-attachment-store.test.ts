import { mkdir, mkdtemp, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { SKILL_IMPORT_LIMITS } from '@aipoch/skills/document'
import { buildDeterministicSpecialistZip } from '@aipoch/specialists/node'
import { SPECIALIST_PACKAGE_ARCHIVE_LIMITS } from '@aipoch/specialists'
import { zipSync } from 'fflate'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { afterEach, expect, it, vi, type Mock } from 'vitest'
import {
  packageAttachmentDraftNames,
  packageNoteFileDestination,
  resolvePackageNoteLink
} from '../../shared/package-attachment'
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

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rm: vi.fn(fs.rm) }
})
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
  store: PackageAttachmentStore,
  resources?: NonNullable<
    Parameters<
      typeof createPackageAttachmentCommands
    >[0]['sessionPackageService']['options']['resources']
  >
): {
  commands: ReturnType<typeof createPackageAttachmentCommands>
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
        options: { storageRoot: root, resources },
        packageAttachments: store
      }
    },
    { stageVerifiedDraft: vi.fn() },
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
it('opens only the expected attachment version and preserves its allowlisted MIME type', async () => {
  const { root, store } = await fixture()
  const operationId = randomUUID()
  const pendingId = randomUUID()
  const path = join(root, 'pending')
  const bytes = Buffer.from('A plain text attachment')
  await writeFile(path, bytes)
  beginPackageAttachmentTransfers(operationId)
  try {
    await recordPackageAttachmentTransfer(`pkg-${operationId}-${randomUUID()}`, {
      id: pendingId,
      sessionId: '.pending',
      path,
      name: 'results.txt',
      originalName: 'results.txt',
      size: bytes.length,
      mimeType: 'text/plain'
    })
    await store.commit(identity, operationId, {
      baseRevision: 0,
      categories: [],
      files: [{ pendingId, originalName: 'results.txt', size: bytes.length, categoryId: null }]
    })
    const [file] = (await store.read(identity))!.files
    await expect(store.openPreview(identity, file.id, '0'.repeat(64))).rejects.toThrow(/changed/)
    const preview = await store.openPreview(identity, file.id, file.sha256)
    try {
      expect(preview.mimeType).toBe('text/plain')
      expect(await preview.readRange(0, bytes.length)).toEqual(bytes)
    } finally {
      await preview.close()
    }
  } finally {
    await discardPackageAttachmentTransfers(operationId)
  }
})

it('checks resource status only for digest-verified imported attachments and inherited fork entries', async () => {
  const { root, dir, store } = await fixture()
  const matchAttachment = vi.fn().mockResolvedValue([{ name: 'Test', status: 'imported' }])
  const { commands, loadSession } = createCommands(root, store, { matchAttachment })
  const skill = { kind: 'skill' as const, id: 'test', name: 'Test' }
  const bytes = Buffer.from('---\nname: test\n---\nInstructions')
  await store.commit(identity, 'op', { baseRevision: 0, files: [], categories: [] }, false, [
    { ...skill, archive: { fileName: 'SKILL.md', bytes } }
  ])
  const index = (await store.read(identity))!
  const [file] = index.files
  const request = { ...identity, attachmentId: file.id, expectedSha256: file.sha256 }
  expect(await commands.resourceStatus(request)).toBeNull()
  const receipt = {
    importedAt: 1,
    importId: 'import',
    manifestChecksum: '0'.repeat(64),
    sourceProjectId: 'original',
    sourceSessionId: 'original'
  }
  let archivedAt: number | undefined
  loadSession.mockImplementation(async (projectId, sessionId) => ({
    ...session({ projectId, sessionId }),
    ...(sessionId === 'session'
      ? { packageOrigin: receipt, archivedAt }
      : { forkOrigin: receipt, branchSource: { sessionId: 'session' } })
  }))
  expect(await commands.resourceStatus(request)).toEqual({
    name: 'Test',
    kind: 'skill',
    sessionTitle: 'session',
    items: [{ name: 'Test', status: 'imported' }]
  })
  expect(matchAttachment).toHaveBeenCalledWith('skill', 'SKILL.md', bytes)
  const fork = { ...identity, sessionId: 'fork' }
  const forkDir = join(dirname(dir), fork.sessionId)
  await mkdir(forkDir)
  await writeFile(join(forkDir, file.name), bytes)
  await writeFile(join(forkDir, 'attachment.json'), JSON.stringify({ ...index, ...fork }))
  expect(await commands.resourceStatus({ ...request, ...fork })).toMatchObject({
    sessionTitle: 'session'
  })
  archivedAt = 2
  await expect(commands.resourceStatus(request)).rejects.toThrow('Session unavailable.')
  expect(await commands.resourceStatus({ ...request, ...fork })).toMatchObject({
    items: [{ name: 'Test', status: 'imported' }]
  })
  await writeFile(
    join(forkDir, 'attachment.json'),
    JSON.stringify({ ...index, ...fork, files: [{ ...file, id: 'att_added' }] })
  )
  expect(
    await commands.resourceStatus({ ...request, ...fork, attachmentId: 'att_added' })
  ).toBeNull()
  archivedAt = undefined
  await expect(
    commands.resourceStatus({ ...request, expectedSha256: '0'.repeat(64) })
  ).rejects.toThrow(/changed/)
  await writeFile(join(dir, file.name), Buffer.alloc(bytes.length))
  await expect(commands.resourceStatus(request)).rejects.toThrow(/changed/)
  expect(matchAttachment).toHaveBeenCalledTimes(3)
})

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

  await expect(store.remove(identity, stored.files[0].id, stored.revision - 1)).rejects.toThrow(
    /attachments changed/
  )
  expect(await readFile(join(dir, 'my-skill.zip'))).toEqual(bytes)
  await expect(store.remove(identity, stored.files[0].id, stored.revision)).resolves.toMatchObject({
    revision: stored.revision + 1,
    files: []
  })
  await expect(readFile(join(dir, 'my-skill.zip'))).rejects.toMatchObject({ code: 'ENOENT' })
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
    name: 'introduction.md',
    originalName: 'introduction.md'
  })
  await store.commit(
    identity,
    operation,
    {
      baseRevision: 0,
      files: [{ originalName: 'introduction.md', size: 3, pendingId: id, categoryId: null }],
      categories: []
    },
    true
  )
  await discardPackageAttachmentTransfers(operation)
  expect(await readFile(join(dir, 'introduction.md'))).toEqual(bytes)
  const index = (await store.read(identity))!
  await expect(store.remove(identity, index.files[0].id)).rejects.toThrow(/exported/)
  store.releaseExport(identity)
  await store.remove(identity, index.files[0].id)
  await expect(
    store.commit(identity, operation, { baseRevision: 1, categories: [], files: [] })
  ).rejects.toThrow(/changed/)
})

it('publishes a committed deletion even when byte cleanup must be retried', async () => {
  const { root, dir, store } = await fixture()
  const bytes = 'Attachment copied into a chat'
  await store.commit(identity, 'export', {
    baseRevision: 0,
    categories: [],
    files: [],
    markdown: bytes
  })
  const before = (await store.read(identity))!
  const original = join(dir, 'introduction.md')
  const copy = join(root, 'chat-copy.md')
  await writeFile(copy, await readFile(original))
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  let busy = true
  vi.mocked(rm).mockImplementation(async (path, options) => {
    if (path === original && busy) throw Object.assign(new Error('File is busy'), { code: 'EBUSY' })
    return fs.rm(path, options)
  })
  try {
    await expect(
      store.remove(identity, before.files[0].id, before.revision)
    ).resolves.toMatchObject({
      revision: before.revision + 1,
      files: []
    })
    await expect(store.read(identity)).resolves.toMatchObject({ files: [] })
    expect(await readFile(original, 'utf8')).toBe(bytes)
    busy = false
    await expect(store.read(identity)).resolves.toMatchObject({ files: [] })
    await expect(readFile(original)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(copy, 'utf8')).toBe(bytes)
  } finally {
    vi.mocked(rm).mockImplementation(fs.rm)
  }
})

it('exports a pending file under the same disambiguated name that the note used', async () => {
  const { root, store } = await fixture()
  await store.commit(identity, 'op', { baseRevision: 0, categories: [], files: [] }, false, [
    {
      kind: 'skill',
      id: 'methods',
      name: 'Methods',
      archive: { fileName: 'Methods.md', bytes: Buffer.from('Skill content') }
    }
  ])
  const before = (await store.read(identity))!
  const operation = randomUUID()
  const pendingId = randomUUID()
  const path = join(root, 'pending')
  const bytes = Buffer.from('Ordinary attachment content')
  const row = { originalName: 'methods.md', size: bytes.length, pendingId, categoryId: null }
  await writeFile(path, bytes)
  beginPackageAttachmentTransfers(operation)
  try {
    await recordPackageAttachmentTransfer('pkg-' + operation + '-' + randomUUID(), {
      ...row,
      id: pendingId,
      sessionId: '.pending',
      path,
      name: row.originalName
    })
    const destination = packageNoteFileDestination(
      packageAttachmentDraftNames(before, [row]).get(row)!
    )
    await store.commit(identity, operation, {
      baseRevision: before.revision,
      categories: [],
      files: [...before.files, row],
      markdown: '[Methods attachment](' + destination + ')'
    })
    const snapshot = join(root, 'snapshot')
    await snapshotPackageAttachments(root, identity, snapshot)
    const exported = (await readArchivePackageAttachments(snapshot))!
    const target = resolvePackageNoteLink(exported, destination)
    expect(target).toEqual({ file: expect.objectContaining({ originalName: row.originalName }) })
    if (target && 'file' in target) {
      expect(target.file.resource).toBeUndefined()
      expect(await readFile(join(snapshot, 'attachment', target.file.name))).toEqual(bytes)
    }
  } finally {
    await discardPackageAttachmentTransfers(operation)
  }
})

it('allocates distinct names when pending ordinary files compete for one canonical candidate', async () => {
  const { root, store } = await fixture()
  await store.commit(identity, 'op', { baseRevision: 0, categories: [], files: [] }, false, [
    {
      kind: 'skill',
      id: 'methods',
      name: 'Methods',
      archive: { fileName: 'Methods.md', bytes: Buffer.from('Skill content') }
    }
  ])
  const before = (await store.read(identity))!
  const operation = randomUUID()
  const firstId = randomUUID()
  const sharedName = `att_${firstId}-methods.md`
  const secondId = randomUUID()
  const rows = [
    { pendingId: firstId, originalName: 'methods.md', size: 3, categoryId: null },
    { pendingId: secondId, originalName: sharedName.toUpperCase(), size: 3, categoryId: null }
  ]
  const contents = ['one', 'two']
  beginPackageAttachmentTransfers(operation)
  try {
    for (const [i, row] of rows.entries()) {
      const path = join(root, row.pendingId)
      await writeFile(path, contents[i])
      await recordPackageAttachmentTransfer(`pkg-${operation}-${randomUUID()}`, {
        ...row,
        id: row.pendingId,
        sessionId: '.pending',
        path,
        name: row.originalName
      })
    }
    await store.commit(identity, operation, {
      baseRevision: before.revision,
      categories: [],
      files: [...before.files, ...rows]
    })
  } finally {
    await discardPackageAttachmentTransfers(operation)
  }
  const after = (await store.read(identity))!
  for (const [name, text] of [
    [sharedName, contents[0]],
    [`att_${secondId}-${sharedName.toUpperCase()}`, contents[1]]
  ]) {
    const link = resolvePackageNoteLink(after, packageNoteFileDestination(name))
    if (!link || !('file' in link)) throw new Error('Expected an ordinary attachment link')
    expect(link.file.resource).toBeUndefined()
    const { path } = await store.locate(identity, link.file.id)
    expect(await readFile(path, 'utf8')).toBe(text)
  }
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
  const removal = { ...identity, attachmentId: note.id, expectedSha256: note.sha256 }
  await expect(commands.delete(removal)).rejects.toThrow(/changed/i)
  await expect(
    commands.read({ ...version, expectedSha256: replacement.sha256, offset: 0 })
  ).resolves.toMatchObject({ content: 'new-' })
  await expect(
    commands.delete({ ...removal, expectedSha256: replacement.sha256 })
  ).resolves.toBeUndefined()
  await expect(store.read(identity)).resolves.toMatchObject({ files: [] })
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
    await rm(join(dir, 'introduction.md'))
    await writeFile(join(root, 'outside'), 'private')
    await symlink(join(root, 'outside'), join(dir, 'introduction.md'))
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

const skillManifest = Buffer.from('---\nname: large-skill\ndescription: A skill with assets\n---\n')
const emptyAssets = (count: number): Record<string, Uint8Array> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`data/${i}.txt`, new Uint8Array()]))

it('previews Skill assets above the Specialist member limit', async () => {
  const { store } = await fixture()
  const size = SPECIALIST_PACKAGE_ARCHIVE_LIMITS.fileBytes + 1
  const bytes = zipSync(
    { 'SKILL.md': skillManifest, 'data/asset.bin': new Uint8Array(size) },
    { level: 0 }
  )
  await store.commit(identity, 'preview', { baseRevision: 0, categories: [], files: [] }, false, [
    { id: 'large', kind: 'skill', name: 'Large', archive: { fileName: 'large.zip', bytes } }
  ])
  const index = (await store.read(identity))!
  const [file] = index.files
  const preview = await store.preparePreview(identity, file.id, file.sha256)
  expect(preview).toMatchObject({ status: 'archive', kind: 'skill', entry: 'SKILL.md' })
  if (preview.status !== 'archive') throw new Error('Expected archive preview')
  expect(preview.members).toContainEqual({ path: 'data/asset.bin', size })

  await store.closePreviews()
})

it('enforces the file count per Skill including nested examples', async () => {
  const { store } = await fixture()
  const bytes = zipSync(
    {
      'SKILL.md': skillManifest,
      'examples/SKILL.md': skillManifest,
      ...emptyAssets(SKILL_IMPORT_LIMITS.maxFiles - 1)
    },
    { level: 0 }
  )
  await store.commit(identity, 'preview', { baseRevision: 0, categories: [], files: [] }, false, [
    {
      id: 'oversized',
      kind: 'skill',
      name: 'Oversized',
      archive: { fileName: 'oversized.zip', bytes }
    }
  ])
  const [file] = (await store.read(identity))!.files
  await expect(store.preparePreview(identity, file.id, file.sha256)).resolves.toEqual({
    status: 'invalid',
    kind: 'skill'
  })
}, 30000)

it('allows large manifests and more than 2,000 files only for legacy Skill ZIPs', async () => {
  const { dir, store } = await fixture()
  const assets = emptyAssets(SPECIALIST_PACKAGE_ARCHIVE_LIMITS.fileCount)
  const legacy = zipSync(
    { 'SKILL.md': Buffer.concat([skillManifest, Buffer.alloc(1024 * 1024, 65)]), ...assets },
    { level: 0 }
  )
  const connector = zipSync(
    {
      'connector.json': Buffer.from(JSON.stringify({ mcpServers: { demo: { command: 'node' } } })),
      ...assets
    },
    { level: 0 }
  )
  await mkdir(dir, { recursive: true })
  const files = [legacy, connector].map((bytes, i) => ({
    id: `att_legacy-${i}`,
    name: `${i}.zip`,
    originalName: `${i}.zip`,
    categoryId: null,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    mimeType: 'application/zip',
    addedAt: new Date().toISOString()
  }))
  await writeFile(join(dir, files[0].name), legacy)
  await writeFile(join(dir, files[1].name), connector)
  await writeFile(
    join(dir, 'attachment.json'),
    JSON.stringify({ ...identity, schemaVersion: 1, revision: 1, categories: [], files })
  )
  await expect(store.preparePreview(identity, files[0].id, files[0].sha256)).resolves.toMatchObject(
    {
      status: 'archive',
      kind: 'skill',
      entry: 'SKILL.md'
    }
  )
  await expect(store.preparePreview(identity, files[1].id, files[1].sha256)).resolves.toEqual({
    status: 'file'
  })
  await store.closePreviews()
}, 30000)

it('opens and reuses scoped ZIP members without including derived files in the attachment snapshot', async () => {
  const { root, dir, store } = await fixture()
  const { commands } = createCommands(root, store)
  const zip = (entries: Record<string, string>): Uint8Array =>
    buildDeterministicSpecialistZip(
      Object.fromEntries(
        Object.entries(entries).map(([name, content]) => [name, Buffer.from(content)])
      )
    )
  const skill = '---\nname: demo-skill\ndescription: A test skill\n---\n# Demo'
  const connector = JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['demo.js'] } } })
  await store.commit(identity, 'preview', { baseRevision: 0, categories: [], files: [] }, false, [
    {
      id: 'skill',
      kind: 'skill',
      name: 'Skill',
      archive: {
        fileName: 'skill.zip',
        bytes: zip({ 'SKILL.md': skill, 'references/details.txt': 'Details' })
      }
    },
    {
      id: 'bad',
      kind: 'skill',
      name: 'Bad',
      archive: { fileName: 'bad.zip', bytes: Buffer.from('broken') }
    },
    {
      id: 'json',
      kind: 'connector',
      name: 'Connector',
      archive: { fileName: 'direct.json', bytes: Buffer.from(connector) }
    }
  ])
  const index = (await store.read(identity))!
  // Older packages may carry connector ZIPs and ordinary ZIPs without resource metadata.
  const untyped = [
    { name: 'connector.zip', bytes: zip({ 'connector/config.json': connector }) },
    { name: 'ordinary.zip', bytes: zip({ 'readme.txt': 'Ordinary file' }) },
    { name: 'ambiguous.zip', bytes: zip({ 'SKILL.md': skill, 'connector.json': connector }) },
    {
      name: 'specialist.zip',
      bytes: zip({
        'manifest.json': JSON.stringify({
          schema_version: 1,
          id: 'demo-specialist',
          version: '1.0.0',
          exported_with_app_version: '1.0.0'
        }),
        'specialist.json': JSON.stringify({
          name: 'demo-specialist',
          description: 'Test package',
          system_prompt: 'Review the evidence.',
          skill_ids: ['demo-skill'],
          connector_ids: []
        }),
        'skills/demo-skill/SKILL.md': skill
      })
    }
  ]
  for (const [i, { name, bytes }] of untyped.entries()) {
    await writeFile(join(dir, name), bytes)
    index.files.push({
      id: `att_legacy-${i}`,
      name,
      originalName: name,
      categoryId: null,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      mimeType: 'application/zip',
      addedAt: new Date().toISOString()
    })
  }
  await writeFile(join(dir, 'attachment.json'), JSON.stringify(index))
  const ref = (name: string): Parameters<typeof commands.preparePreview>[0] => {
    const file = index.files.find((entry) => entry.name === name)!
    return { ...identity, attachmentId: file.id, expectedSha256: file.sha256 }
  }
  const request = ref('skill.zip')
  const [first, second] = await Promise.all([
    commands.preparePreview(request),
    commands.preparePreview(request)
  ])
  expect(first).toMatchObject({
    status: 'archive',
    kind: 'skill',
    reused: false,
    entry: 'SKILL.md'
  })
  expect(second).toMatchObject({ status: 'archive', kind: 'skill', reused: true })
  await expect(
    commands.read({ ...request, memberPath: 'references/details.txt' })
  ).resolves.toMatchObject({ content: 'Details' })
  await expect(commands.read({ ...request, memberPath: '../attachment.json' })).rejects.toThrow()
  await expect(
    commands.read({ ...request, expectedSha256: '0'.repeat(64), memberPath: 'SKILL.md' })
  ).rejects.toThrow(/changed/)
  await expect(commands.preparePreview(ref('bad.zip'))).resolves.toEqual({
    status: 'invalid',
    kind: 'skill'
  })
  await expect(commands.preparePreview(ref('direct.json'))).resolves.toEqual({
    status: 'file',
    kind: 'connector'
  })
  await expect(commands.preparePreview(ref('connector.zip'))).resolves.toMatchObject({
    status: 'archive',
    kind: 'connector',
    entry: 'connector/config.json'
  })
  await expect(commands.preparePreview(ref('specialist.zip'))).resolves.toMatchObject({
    status: 'archive',
    kind: 'specialist',
    entry: 'specialist.json'
  })
  for (const name of ['ordinary.zip', 'ambiguous.zip'])
    await expect(commands.preparePreview(ref(name))).resolves.toEqual({ status: 'file' })

  const cache = (await readdir(dir)).find((name) => name.includes(request.attachmentId))!
  await writeFile(join(dir, cache, 'references/details.txt'), 'Changed')
  await expect(commands.read({ ...request, memberPath: 'references/details.txt' })).rejects.toThrow(
    /changed/i
  )
  await expect(commands.preparePreview(request)).resolves.toMatchObject({ reused: false })
  await expect(
    commands.read({ ...request, memberPath: 'references/details.txt' })
  ).resolves.toMatchObject({ content: 'Details' })

  const snapshot = join(root, 'snapshot')
  await snapshotPackageAttachments(root, identity, snapshot)
  expect((await readdir(join(snapshot, 'attachment'))).sort()).toEqual(
    ['attachment.json', ...index.files.map(({ name }) => name)].sort()
  )
  expect(await store.read(identity)).toEqual(index)
  await store.closePreviews()
  expect((await readdir(dir)).filter((name) => name.startsWith('.attachment-preview-'))).toEqual([])
})

it('deletes one reviewed subtree in one revision, preserving moved files, notes and same-name siblings', async () => {
  const { dir, store } = await fixture()
  await store.commit(identity, 'op', {
    baseRevision: 0,
    categories: [],
    files: [],
    markdown: 'Keep this'
  })
  const initial = (await store.read(identity))!
  const note = initial.files[0]
  const categories = [
    { id: 'cat_a', name: 'A' },
    { id: 'cat_b', name: 'B' },
    { id: 'cat_first', parentId: 'cat_a', name: 'Data' },
    { id: 'cat_second', parentId: 'cat_b', name: 'Data' },
    { id: 'cat_batch', parentId: 'cat_first', name: 'Batch' },
    // This empty folder has already been removed from the draft.
    { id: 'cat_empty', parentId: 'cat_batch', name: 'Empty' }
  ].map((c) => ({ ...c, createdAt: note.addedAt }))
  const files = ['cat_first', 'cat_batch', 'cat_second', 'cat_first'].map((categoryId, i) => ({
    ...note,
    categoryId,
    id: 'att_' + i,
    name: i + '.txt',
    originalName: i + '.txt'
  }))
  const index = { ...initial, categories, files: [note, ...files] }
  await writeFile(join(dir, 'attachment.json'), JSON.stringify(index))
  for (const file of files) await writeFile(join(dir, file.name), 'Keep this')
  const folder = {
    categoryId: 'cat_first',
    attachmentIds: new Set(['att_0', 'att_1'])
  }
  await expect(store.removeFolder(identity, folder, 0)).rejects.toThrow(/changed/)
  await expect(
    store.removeFolder(identity, { ...folder, attachmentIds: new Set(['att_0', note.id]) }, 1)
  ).rejects.toThrow()
  expect(await store.read(identity)).toEqual(index)
  const next = await store.removeFolder(identity, folder, 1)
  expect(next?.revision).toBe(2)
  expect(next?.categories.map((c) => c.id)).toEqual(['cat_a', 'cat_b', 'cat_second'])
  expect(next?.files).toEqual([note, files[2], { ...files[3], categoryId: null }])
  await expect(readFile(join(dir, '1.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(dir, '3.txt'), 'utf8')).toBe('Keep this')
})
