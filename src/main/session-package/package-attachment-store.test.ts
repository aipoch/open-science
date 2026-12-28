import type { ManagedFileIdentity } from '../../shared/managed-file-versions'
import type { ManagedFileReadLease } from '../managed-file-versions/read-port'
import { createSessionAttachmentHandler } from './agent-attachments'
import { ManagedPreviewResources } from '../managed-preview-resources'
import {
  open,
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  readdir,
  rename,
  rm,
  symlink
} from 'node:fs/promises'
import { SKILL_IMPORT_LIMITS } from '@aipoch/skills/document'
import { SPECIALIST_PACKAGE_ARCHIVE_LIMITS } from '@aipoch/specialists'
import { zipSync } from 'fflate'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { afterEach, expect, it, vi, type Mock } from 'vitest'
import {
  PACKAGE_ATTACHMENT_FILE_LIMIT,
  PACKAGE_MAX_ENTRIES,
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  getPackageAttachmentReservedFileCount,
  getPackageIntroduction,
  packageAttachmentDraftFromIndex,
  pendingAttachmentPreviewId,
  packageAttachmentDeleteSchema,
  type PackageResourceKind,
  type PackageAttachmentPreview,
  packageAttachmentDraftNames,
  packageNoteFileDestination,
  resolvePackageNoteLink,
  type PackageAttachmentDraft,
  type PackageAttachmentIndex
} from '../../shared/package-attachment'
import type { PersistedChatSession, SessionSummary } from '../../shared/session-persistence'
import { createPackageAttachmentCommands } from './package-attachment-commands'
import {
  PackageAttachmentStore,
  type PreparedPackageResource,
  type ApprovedAttachmentVersion
} from './package-attachment-store'
import { snapshotPackageAttachments } from './package-attachment-snapshot'
import { readArchivePackageAttachments } from './archive'
import {
  beginPackageAttachmentTransfers,
  discardPackageAttachmentTransfers,
  forgetPackageAttachmentTransfer,
  recordPackageAttachmentTransfer
} from '../uploads/package-attachment-pending'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename), rm: vi.fn(fs.rm), writeFile: vi.fn(fs.writeFile) }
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

const fixtureWithIntroduction = async (
  introduction: string,
  introductionFormat?: 'html'
): Promise<
  Awaited<ReturnType<typeof fixture>> & {
    index: PackageAttachmentIndex
    note: PackageAttachmentIndex['files'][number]
  }
> => {
  const setup = await fixture()
  await setup.store.commit(identity, 'setup', {
    ...packageAttachmentDraftFromIndex(undefined),
    introduction,
    introductionFormat
  })
  const index = (await setup.store.read(identity))!
  return { ...setup, index, note: getPackageIntroduction(index)! }
}

const readStoredIndex = async (dir: string): Promise<PackageAttachmentIndex> =>
  JSON.parse(await readFile(join(dir, 'attachment.json'), 'utf8'))

async function addLegacyHtml(
  dir: string,
  index: PackageAttachmentIndex,
  bytes: Buffer,
  categoryId: string | null = null
): Promise<PackageAttachmentIndex['files'][number]> {
  const name = 'Introduction.HTML'
  const hidden = {
    id: 'att_legacy-html',
    name,
    originalName: name,
    categoryId,
    addedAt: getPackageIntroduction(index)!.addedAt,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    mimeType: 'text/html'
  }
  await writeFile(join(dir, name), bytes)
  await writeFile(
    join(dir, 'attachment.json'),
    JSON.stringify({ ...index, files: [...index.files, hidden] })
  )
  return hidden
}

async function stageAttachment(
  root: string,
  operationId: string,
  name: string,
  text: string
): Promise<PackageAttachmentDraft['files'][number]> {
  const pendingId = randomUUID()
  const path = join(root, name)
  const size = Buffer.byteLength(text)
  await writeFile(path, text)
  await recordPackageAttachmentTransfer(`pkg-${operationId}-${randomUUID()}`, {
    id: pendingId,
    sessionId: '.pending',
    path,
    name,
    originalName: name,
    size
  })
  return { pendingId, originalName: name, size, categoryId: null }
}

it('limits draft preview reads to the live export, session and staged bytes', async () => {
  const { root, store } = await fixture()
  const { commands } = createCommands(root, store)
  const operation = randomUUID()
  beginPackageAttachmentTransfers(operation, identity)
  try {
    const upload = await stageAttachment(root, operation, 'draft.csv', 'value\n42')
    const attachmentId = pendingAttachmentPreviewId(operation, upload.pendingId!)
    const expectedSha256 = createHash('sha256').update('value\n42').digest('hex')
    const request = { ...identity, attachmentId, expectedSha256 }
    expect(packageAttachmentDeleteSchema.safeParse(request).success).toBe(false)
    await expect(commands.read({ ...request, offset: 6, encoding: 'utf8' })).resolves.toMatchObject(
      { content: '42' }
    )
    await expect(
      commands.read({ ...request, relativePath: 'assets/data.json', expectedRevision: 1 })
    ).rejects.toThrow(/Invalid introduction path/)
    const preview = await store.openPreview(identity, attachmentId, expectedSha256)
    try {
      expect(Buffer.from(await preview.readRange(0, preview.size)).toString()).toBe('value\n42')
    } finally {
      await preview.close()
    }
    await expect(
      store.openPreview({ ...identity, sessionId: 'other' }, attachmentId, expectedSha256)
    ).rejects.toThrow(/unknown pending/i)
    await expect(commands.read({ ...request, expectedSha256: undefined })).rejects.toThrow(
      /changed/i
    )
    await expect(commands.read({ ...request, expectedSha256: '0'.repeat(64) })).rejects.toThrow(
      /changed/i
    )
    await writeFile(join(root, 'draft.csv'), 'value\n41')
    await expect(commands.read(request)).rejects.toThrow(/changed/i)
    await discardPackageAttachmentTransfers(operation)
    await expect(commands.read(request)).rejects.toThrow(/unknown pending/i)
  } finally {
    await discardPackageAttachmentTransfers(operation)
  }
})

it('hashes a pending file once across range reads and revokes it on discard', async () => {
  const { root, store } = await fixture()
  const operation = randomUUID()
  const page = 64 * 1024
  const content = 'a'.repeat(8 * page)
  beginPackageAttachmentTransfers(operation, identity)
  try {
    const upload = await stageAttachment(root, operation, 'large.txt', content)
    const id = pendingAttachmentPreviewId(operation, upload.pendingId!)
    const digest = createHash('sha256').update(content).digest('hex')
    const resources = new ManagedPreviewResources({
      resolvePath: vi.fn(),
      openPackageAttachment: () => store.openPreview(identity, id, digest)
    })
    const handle = await open(join(root, 'large.txt'), 'r')
    await handle.close()
    const reads = vi.spyOn(Object.getPrototypeOf(handle), 'read')
    try {
      const { id: resourceId } = await resources.acquire(1, {
        ...identity,
        source: 'packageAttachment',
        path: id + ':' + digest
      })
      const readPage = (begin: number): ReturnType<typeof resources.readRange> =>
        resources.readRange(1, { resourceId, begin, end: begin + page })
      await readPage(0)
      await readPage(page)
      expect(reads.mock.calls.reduce((total, call) => total + Number(call[2]), 0)).toBe(
        content.length + 2 * page
      )
      await writeFile(join(root, 'large.txt'), 'b'.repeat(content.length))
      await expect(readPage(0)).rejects.toThrow(/changed/i)
      await discardPackageAttachmentTransfers(operation, [upload.pendingId!])
      await expect(readPage(0)).rejects.toThrow(/unavailable|not available|unknown/i)
    } finally {
      reads.mockRestore()
      resources.releaseOwner(1)
    }
  } finally {
    await discardPackageAttachmentTransfers(operation)
  }
})

it.each(['discard', 'forget'])('cleans up staged archive members on %s', async (action) => {
  const { root, store } = await fixture()
  const { commands } = createCommands(root, store)
  const operation = randomUUID()
  const id = randomUUID()
  const name = 'method.zip'
  const path = join(root, name)
  const bytes = zip({ 'SKILL.md': skillManifest })
  await writeFile(path, bytes)
  beginPackageAttachmentTransfers(operation, identity)
  try {
    const transferId = `pkg-${operation}-${randomUUID()}`
    const staged = await recordPackageAttachmentTransfer(transferId, {
      id,
      name,
      originalName: name,
      path,
      size: bytes.length,
      sessionId: '.pending'
    })
    const request = {
      ...identity,
      attachmentId: pendingAttachmentPreviewId(operation, id),
      expectedSha256: staged.checksum!
    }
    await expect(commands.preparePreview({ ...request, inspectOnly: true })).resolves.toMatchObject(
      { archiveSupported: true }
    )
    expect(await readdir(root)).toEqual([name])
    await expect(commands.preparePreview(request)).resolves.toMatchObject({
      status: 'archive',
      reused: false
    })
    await expect(
      commands.read({ ...request, memberPath: 'SKILL.md', encoding: 'utf8' })
    ).resolves.toMatchObject({ content: skillManifest.toString() })
    if (action === 'forget') {
      await forgetPackageAttachmentTransfer(transferId, id)
      // The upload repository owns deletion of the original after a transfer abort.
      expect(await readdir(root)).toEqual([name])
    } else {
      await discardPackageAttachmentTransfers(operation, [id])
      expect(await readdir(root)).toEqual([])
    }
  } finally {
    await discardPackageAttachmentTransfers(operation)
  }
})

const htmlDraft = (
  index: PackageAttachmentIndex,
  introduction: string
): PackageAttachmentDraft => ({
  ...packageAttachmentDraftFromIndex(index),
  introductionFormat: 'html' as const,
  introduction
})

it('reserves hidden legacy capacity and switches a full attachment selection to HTML in one revision', async () => {
  const { root, dir, store, index: original, note } = await fixtureWithIntroduction('Previous')
  const ordinaryFiles = Array.from({ length: PACKAGE_ATTACHMENT_FILE_LIMIT - 2 }, (_, i) => ({
    ...note,
    id: `att_file-${i}`,
    name: `file-${i}.txt`,
    originalName: `file-${i}.txt`
  }))
  const full = { ...original, files: [...original.files, ...ordinaryFiles] }
  await Promise.all(ordinaryFiles.map(({ name }) => writeFile(join(dir, name), 'Previous')))
  const hidden = await addLegacyHtml(dir, full, Buffer.from('Previous'))
  const stored = { ...full, files: [...full.files, hidden] }
  const selection = await store.selection(identity, false)
  expect(selection.index).toEqual(full)
  expect(
    selection.index!.files.length + getPackageAttachmentReservedFileCount(selection, 'md')
  ).toBe(PACKAGE_ATTACHMENT_FILE_LIMIT)
  expect(getPackageAttachmentReservedFileCount(selection, 'html')).toBe(0)
  const operationId = randomUUID()
  const html = '<p>猫</p>'
  beginPackageAttachmentTransfers(operationId)
  try {
    const overflow = await stageAttachment(root, operationId, 'overflow.txt', 'Overflow')
    const draft = packageAttachmentDraftFromIndex(selection.index)
    await expect(
      store.commit(identity, operationId, { ...draft, files: [...draft.files, overflow] })
    ).rejects.toMatchObject({ name: 'ZodError', issues: [{ code: 'custom', path: [] }] })

    const pending = await stageAttachment(root, operationId, 'introduction.html', html)
    draft.introductionFormat = 'html'
    await expect(
      store.commit(identity, operationId, {
        ...draft,
        files: [...draft.files, pending]
      })
    ).rejects.toThrow('HTML introductions must be submitted as text.')
    expect(await store.read(identity)).toEqual(full)
    expect(await readStoredIndex(dir)).toEqual(stored)
    expect(await readFile(join(dir, 'introduction.md'), 'utf8')).toBe('Previous')
    expect(await readFile(join(dir, hidden.name), 'utf8')).toBe('Previous')

    const concurrent = await Promise.allSettled([
      store.commit(identity, operationId, { ...draft, introduction: html }),
      store.commit(identity, operationId, { ...draft, introduction: '<p>Stale</p>' })
    ])
    expect(concurrent).toMatchObject([
      { status: 'fulfilled' },
      { status: 'rejected', reason: { message: expect.stringMatching(/attachments changed/) } }
    ])
    const result = await store.selection(identity, false)
    expect(result.index).toMatchObject({ revision: full.revision + 1, introductionFormat: 'html' })
    expect(result.index!.files).toHaveLength(PACKAGE_ATTACHMENT_FILE_LIMIT - 1)
    const savedHtml = getPackageIntroduction(result.index)!
    expect(savedHtml).toMatchObject({
      name: 'introduction.html',
      mimeType: 'text/html'
    })
    expect(result.introduction).toBe(html)
    expect(result.reservedFileCount).toBeUndefined()
    expect(await readdir(dir)).not.toContain(hidden.name)
    expect(savedHtml.id).toBe(hidden.id)
    expect(await readdir(dir)).not.toContain('.legacy-introduction')
    const snapshot = join(root, 'converted-snapshot')
    await snapshotPackageAttachments(root, identity, snapshot)
    expect(await readdir(join(snapshot, 'attachment'))).not.toContain('.legacy-introduction')
    await expect(readFile(join(dir, 'introduction.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(root, pending.originalName), 'utf8')).resolves.toBe(html)

    const cleared = htmlDraft(result.index!, '')
    cleared.files = cleared.files.filter(({ id }) => id !== savedHtml.id)
    await store.commit(identity, operationId, cleared)
    expect(await store.read(identity)).toMatchObject({
      revision: full.revision + 2,
      introductionFormat: 'html',
      files: ordinaryFiles
    })
    await expect(readFile(join(dir, 'introduction.html'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await discardPackageAttachmentTransfers(operationId)
  }
})

it('rejects selected introduction bytes that do not match the stored checksum', async () => {
  const { dir, store } = await fixtureWithIntroduction('original')
  await writeFile(join(dir, 'introduction.md'), 'modified')
  await expect(store.selection(identity, false)).rejects.toThrow(/checksum|changed/i)
})

it('reads verified 8 MiB HTML and rejects oversized edits or same-length tampering', async () => {
  const suffix = '猫</p>'
  const original =
    '<p>' + '"'.repeat(PACKAGE_INTRODUCTION_HTML_MAX_BYTES - 3 - Buffer.byteLength(suffix)) + suffix
  expect(Buffer.byteLength(original)).toBe(PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
  const { root, dir, store, index, note } = await fixtureWithIntroduction(original, 'html')
  const { commands } = createCommands(root, store)
  const request = {
    ...identity,
    attachmentId: note.id,
    expectedSha256: note.sha256,
    maxBytes: PACKAGE_INTRODUCTION_HTML_MAX_BYTES
  }
  const base64 = { ...request, encoding: 'base64' as const }
  const read = await commands.read(base64)
  expect(read).toMatchObject({
    encoding: 'base64',
    size: PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
    truncated: false
  })
  expect(Buffer.from(read.content, 'base64').toString('utf8') === original).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThan(16 * 1024 * 1024)
  await expect(commands.read({ ...base64, expectedSha256: '0'.repeat(64) })).rejects.toThrow(
    /changed/
  )
  const introduction = original + 'a'
  expect(introduction.length).toBeLessThan(PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
  expect(Buffer.byteLength(introduction)).toBe(PACKAGE_INTRODUCTION_HTML_MAX_BYTES + 1)
  const draft = packageAttachmentDraftFromIndex(index)
  await expect(store.commit(identity, 'oversized', { ...draft, introduction })).rejects.toThrow(
    'Package description is too large.'
  )
  await expect(
    store.commit(identity, 'html-pages', {
      ...draft,
      introductionPages: [{ offset: 0, end: 1, text: '' }]
    })
  ).rejects.toThrow(/pages require Markdown/)
  expect(await store.read(identity)).toEqual(index)
  const path = join(dir, note.name)
  expect((await readFile(path, 'utf8')) === original).toBe(true)
  const tail = { ...request, offset: note.size - Buffer.byteLength(suffix) }
  await expect(commands.read(tail)).resolves.toMatchObject({ content: suffix, truncated: false })

  const replacement = original.replace('猫', '鳥')
  expect(Buffer.byteLength(replacement)).toBe(note.size)
  await writeFile(path, replacement)
  expect(await store.read(identity)).toEqual(index)
  await expect(commands.read(tail)).rejects.toThrow(/changed/i)
  await expect(commands.read(base64)).rejects.toThrow(/changed/i)
})

it('prepares a changed format privately and publishes it only after successful delivery', async () => {
  const { root, dir, store, index: previous } = await fixtureWithIntroduction('Prior Markdown')
  const draft = htmlDraft(previous, '<p>New HTML</p>')
  const failed = (await store.commit(identity, 'failed', draft, 'stage-format-change'))!
  expect(await store.read(identity)).toEqual(previous)
  await expect(store.commit(identity, 'concurrent', draft)).rejects.toThrow(/being exported/)
  await expect(
    store.removeFolder(
      identity,
      { categoryIds: new Set(['cat_data']), remainingCategories: [], attachmentIds: new Set() },
      previous.revision
    )
  ).rejects.toThrow(/being exported/)
  await failed.discard()
  expect(await store.read(identity)).toEqual(previous)
  expect(await readFile(join(dir, 'introduction.md'), 'utf8')).toBe('Prior Markdown')
  await expect(readFile(join(dir, 'introduction.html'))).rejects.toMatchObject({ code: 'ENOENT' })

  const success = (await store.commit(identity, 'success', draft, 'stage-format-change'))!
  const snapshot = join(root, 'prepared-snapshot')
  await snapshotPackageAttachments(root, identity, snapshot, [], identity, success)
  expect(await readFile(join(snapshot, 'attachment/introduction.html'), 'utf8')).toBe(
    '<p>New HTML</p>'
  )
  expect(await store.read(identity)).toEqual(previous)
  await success.publish()
  expect((await store.read(identity))?.revision).toBe(previous.revision + 1)
  await expect(readFile(join(dir, 'introduction.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(dir, 'introduction.html'), 'utf8')).toBe('<p>New HTML</p>')
  expect(await readdir(dir)).not.toContain('introduction')
})

it.each(['file', 'index'])(
  'recovers interrupted %s publication without touching development history',
  async (step) => {
    const { root, dir, store, index } = await fixtureWithIntroduction('Saved Markdown')
    const hidden = await addLegacyHtml(dir, index, Buffer.from('Original'))
    const history = join(dir, '.legacy-introduction')
    await mkdir(history)
    await writeFile(join(history, 'original.html'), 'Unrelated')
    const draft = htmlDraft(index, '<p>Replacement HTML</p>')
    const prepared = (await store.commit(identity, 'replace', draft, 'stage-format-change'))!
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(rename).mockImplementation(async (source, target) => {
      if (
        step === 'file'
          ? target === join(dir, 'introduction.html')
          : source === join(dir, '.commit.json')
      )
        throw new Error('Interrupted publication')
      return actual.rename(source, target)
    })
    try {
      await expect(prepared.publish()).rejects.toThrow('Interrupted publication')
      if (step === 'file') expect(await readFile(join(dir, hidden.name), 'utf8')).toBe('Original')
    } finally {
      vi.mocked(rename).mockImplementation(actual.rename)
    }
    expect(await new PackageAttachmentStore(root).read(identity)).toEqual(prepared.index)
    expect(await readFile(join(history, 'original.html'), 'utf8')).toBe('Unrelated')
    expect(await readdir(dir)).not.toContain(hidden.name)
    expect(await readFile(join(dir, 'introduction.html'), 'utf8')).toBe(draft.introduction)
  }
)

it('reads legacy HTML only as a verified writable editor source and clears it only on publication', async () => {
  const { dir, store, index } = await fixtureWithIntroduction('MD')
  const bytes = Buffer.from('旧 HTML')
  const hidden = await addLegacyHtml(dir, index, bytes)
  const source = { id: hidden.id, sha256: hidden.sha256 }
  expect(await store.selection(identity, false)).toMatchObject({
    index,
    introduction: 'MD',
    legacyHtmlSource: source
  })
  expect((await store.selection(identity, true)).legacyHtmlSource).toBeUndefined()
  await expect(store.locate(identity, hidden.id)).rejects.toThrow(/Unknown/)
  const read = (): Promise<Buffer> => store.readLegacyHtml(identity, index.revision, source)
  expect(await read()).toEqual(bytes)
  await expect(store.readLegacyHtml(identity, index.revision + 1, source)).rejects.toThrow()
  await expect(
    store.readLegacyHtml(identity, index.revision, { ...source, id: 'att_other' })
  ).rejects.toThrow()
  await expect(
    store.readLegacyHtml(identity, index.revision, { ...source, sha256: '0'.repeat(64) })
  ).rejects.toThrow()
  const draft = htmlDraft(index, '')
  const cancelled = (await store.commit(identity, 'cancel', draft, 'stage-format-change'))!
  await cancelled.discard()
  expect(await read()).toEqual(bytes)
  const success = (await store.commit(identity, 'clear', draft, 'stage-format-change'))!
  await success.publish()
  expect(await store.read(identity)).toMatchObject({ introductionFormat: 'html', files: [] })
  expect(await readdir(dir)).toEqual(['attachment.json'])
})

it.each(['oversize', 'invalid UTF-8', 'same-size change', 'missing'])(
  'rejects %s legacy HTML without replacing it',
  async (failure) => {
    const { dir, store, index } = await fixtureWithIntroduction('MD')
    const bytes =
      failure === 'oversize'
        ? Buffer.alloc(PACKAGE_INTRODUCTION_HTML_MAX_BYTES + 1)
        : Buffer.from([failure === 'invalid UTF-8' ? 255 : 65])
    const hidden = await addLegacyHtml(dir, index, bytes)
    const path = join(dir, hidden.name)
    if (failure === 'same-size change') await writeFile(path, 'B')
    if (failure === 'missing') await rm(path)
    await expect(store.readLegacyHtml(identity, index.revision, hidden)).rejects.toThrow()
    await expect(
      store.commit(identity, 'invalid', htmlDraft(index, ''), 'stage-format-change')
    ).rejects.toThrow()
    expect(await store.read(identity)).toEqual(index)
    expect((await readStoredIndex(dir)).files).toContainEqual(hidden)
  }
)

it('preserves a hidden legacy introduction across unrelated attachment edits and omits it from exports', async () => {
  const markdown = 'Prior Markdown'
  const { root, dir, store, index: previous, note } = await fixtureWithIntroduction(markdown)
  const legacyHtml = Buffer.from('<p>Legacy HTML\r\n猫</p>')
  const target = { ...note, id: 'att_target', name: 'notes.txt' }
  await writeFile(join(dir, target.name), markdown)
  const hidden = await addLegacyHtml(dir, { ...previous, files: [note, target] }, legacyHtml)
  expect((await store.remove(identity, target.id, previous.revision)).files).toEqual(previous.files)
  expect((await readStoredIndex(dir)).files).toEqual([note, hidden])
  expect(await readFile(join(dir, hidden.name))).toEqual(legacyHtml)

  const { index } = await store.selection(identity, false)
  expect(index?.introductionFormat).toBeUndefined()
  expect(index?.files).toEqual(previous.files)
  const draft = packageAttachmentDraftFromIndex(index)
  draft.introductionFormat = 'md'
  const operationId = randomUUID()
  const text = 'New results'
  beginPackageAttachmentTransfers(operationId)
  try {
    const pending = await stageAttachment(root, operationId, 'results.txt', text)
    const category = { id: 'cat_results', name: 'Results' }
    draft.categories.push(category)
    draft.files.push({ ...pending, categoryId: category.id })
    await expect(
      store.commit(identity, operationId, draft, 'stage-format-change')
    ).resolves.toBeUndefined()

    const blockedSnapshot = join(root, 'blocked-snapshot')
    await mkdir(join(blockedSnapshot, 'attachment'), { recursive: true })
    await writeFile(join(blockedSnapshot, 'attachment', note.name), 'Existing destination')
    await expect(snapshotPackageAttachments(root, identity, blockedSnapshot)).rejects.toMatchObject(
      {
        code: 'EEXIST'
      }
    )
    expect(await readStoredIndex(dir)).toMatchObject({
      revision: draft.baseRevision + 1,
      files: expect.arrayContaining([note, hidden])
    })
    expect(await readFile(join(dir, hidden.name))).toEqual(legacyHtml)
    expect(await readFile(join(dir, note.name), 'utf8')).toBe(markdown)

    const snapshot = join(root, 'snapshot')
    const exported = await snapshotPackageAttachments(root, identity, snapshot)
    expect(exported?.files.map(({ name }) => name)).toEqual(['introduction.md', 'results.txt'])
    expect(exported?.categories).toEqual([expect.objectContaining({ name: category.name })])
    expect(exported?.files[1].categoryId).toBe(exported?.categories[0].id)
    expect((await readdir(join(snapshot, 'attachment'))).sort()).toEqual([
      'attachment.json',
      'introduction.md',
      'results.txt'
    ])
    expect(await readFile(join(snapshot, 'attachment/results.txt'), 'utf8')).toBe(text)
    expect(await readFile(join(snapshot, 'attachment/introduction.md'), 'utf8')).toBe(markdown)
    const reopened = new PackageAttachmentStore(root)
    expect(await reopened.read(identity)).toEqual(exported)
    expect(exported?.introductionFormat).toBeUndefined()
    expect((await readStoredIndex(dir)).files).toContainEqual(hidden)
    expect(await reopened.readLegacyHtml(identity, exported!.revision, hidden)).toEqual(legacyHtml)
  } finally {
    store.releaseExport(identity)
    await discardPackageAttachmentTransfers(operationId)
  }
})

it('keeps the saved introduction if cancellation arrives during draft staging', async () => {
  const { dir, store, index: before } = await fixtureWithIntroduction('Saved')
  const draft = htmlDraft(before, '<p>Draft</p>')
  vi.mocked(writeFile).mockRejectedValueOnce(
    Object.assign(new Error('disk full'), { code: 'ENOSPC' })
  )
  await expect(store.commit(identity, 'export', draft)).rejects.toThrow('disk full')
  expect(await store.read(identity)).toEqual(before)
  expect(await readFile(join(dir, 'introduction.md'), 'utf8')).toBe('Saved')
  const abort = new AbortController()
  async function* prepare(): AsyncGenerator<PreparedPackageResource> {
    yield { kind: 'connector' as const, id: 'catalog', name: 'Catalog' }
    abort.abort(new Error('cancelled during staging'))
  }
  await expect(
    store.commit(identity, 'export', draft, 'save', prepare(), abort.signal)
  ).rejects.toThrow('cancelled during staging')
  expect(await store.read(identity)).toEqual(before)
  expect(await readFile(join(dir, 'introduction.md'), 'utf8')).toBe('Saved')
  await expect(readFile(join(dir, 'introduction.html'))).rejects.toMatchObject({ code: 'ENOENT' })
})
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
  await store.commit(identity, 'op', { baseRevision: 0, files: [], categories: [] }, 'save', [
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
  await store.commit(identity, 'op', { baseRevision: 0, categories: [], files: [] }, 'save', [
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
    'lock-for-export'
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
    introduction: bytes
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
  await store.commit(identity, 'op', { baseRevision: 0, categories: [], files: [] }, 'save', [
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
      introduction: '[Methods attachment](' + destination + ')'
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
  await store.commit(identity, 'op', { baseRevision: 0, categories: [], files: [] }, 'save', [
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
  await store.commit(identity, 'export', { baseRevision: 0, categories: [], files: [] }, 'save', [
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
    introduction: 'old-first page'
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
    introduction: 'new-second page'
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
  await store.commit(identity, 'export', { baseRevision: 0, categories: [], files: [] }, 'save', [
    { ...specialist, archive: { fileName: 'analyst.zip', bytes: Buffer.from('legacy') } }
  ])
  const saved = (await store.read(identity))!
  const complete = Buffer.from('complete package')
  await store.commit(
    identity,
    'export',
    { baseRevision: saved.revision, categories: [], files: saved.files },
    'lock-for-export',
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
      introduction: sessionId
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
    introduction: 'before'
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
      introduction: 'before'
    })
    await rm(join(dir, 'introduction.md'))
    await writeFile(join(root, 'outside'), 'private')
    await symlink(join(root, 'outside'), join(dir, 'introduction.md'))
    await expect(store.selection(identity, false)).rejects.toThrow(/link/)
  }
)

it('rejects invalid and stale Markdown pages before applying an edit to the current source', async () => {
  const original = 'A'.repeat(600_000) + '尾页'
  const { dir, store, index, note } = await fixtureWithIntroduction(original)
  const path = join(dir, note.name)
  expect((await store.selection(identity, false)).introduction).toBeUndefined()
  const draft = packageAttachmentDraftFromIndex(index)
  const source = { id: note.id, sha256: note.sha256 }
  const edit = { offset: 65536, end: 131072, text: '修改', source }
  await expect(
    store.commit(identity, 'op', {
      ...draft,
      introductionPages: [{ offset: 1, end: note.size + 1, text: 'invalid', source }]
    })
  ).rejects.toThrow(/edit range/)
  expect(await store.read(identity)).toEqual(index)
  expect((await readFile(path, 'utf8')) === original).toBe(true)

  const replacement = 'B' + original.slice(1)
  await store.commit(identity, 'concurrent', { ...draft, introduction: replacement })
  const fresh = (await store.read(identity))!
  const updated = getPackageIntroduction(fresh)!
  expect(updated.id).toBe(note.id)
  const currentDraft = packageAttachmentDraftFromIndex(fresh)
  await expect(
    store.commit(identity, 'op', { ...currentDraft, introductionPages: [edit] })
  ).rejects.toThrow(/description changed/)
  expect((await readFile(path, 'utf8')) === replacement).toBe(true)
  await store.commit(identity, 'op', {
    ...currentDraft,
    introductionPages: [{ ...edit, source: { id: updated.id, sha256: updated.sha256 } }]
  })
  expect(await readFile(path, 'utf8')).toBe(
    replacement.slice(0, edit.offset) + edit.text + replacement.slice(edit.end)
  )
})

const skillManifest = Buffer.from('---\nname: demo-skill\ndescription: A test skill\n---\n# Demo')
const connector = Buffer.from(JSON.stringify({ mcpServers: { demo: { command: 'node' } } }))
const zip = (entries: Record<string, Uint8Array>): Uint8Array => zipSync(entries, { level: 0 })
const emptyAssets = (count: number): Record<string, Uint8Array> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`data/${i}.txt`, new Uint8Array()]))

async function previewFixture(
  bytes: Uint8Array,
  kind?: PackageResourceKind,
  name = 'fixture.zip',
  originalName = name
): Promise<
  Awaited<ReturnType<typeof fixture>> & {
    commands: ReturnType<typeof createCommands>['commands']
    request: Parameters<ReturnType<typeof createCommands>['commands']['preparePreview']>[0]
    prepare: () => Promise<PackageAttachmentPreview>
    index: PackageAttachmentIndex
  }
> {
  const { root, dir, store } = await fixture()
  const { commands } = createCommands(root, store)
  const file = {
    id: 'att_fixture',
    name,
    originalName,
    categoryId: null,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    mimeType: 'application/zip',
    addedAt: new Date().toISOString(),
    ...(kind && { resource: { id: 'fixture', kind, name: 'Fixture' } })
  }
  const index: PackageAttachmentIndex = {
    ...identity,
    schemaVersion: 1,
    revision: 1,
    categories: [],
    files: [file]
  }
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, name), bytes)
  await writeFile(join(dir, 'attachment.json'), JSON.stringify(index))
  const request = { ...identity, attachmentId: file.id, expectedSha256: file.sha256 }
  const prepare = (): Promise<PackageAttachmentPreview> => commands.preparePreview(request)
  return { root, dir, store, commands, request, prepare, index }
}

const wrappedConnector = zip({ 'connector/config.json': connector })
const embeddedSkill = { 'skills/demo-skill/SKILL.md': skillManifest }
const specialistZip = zip({
  'manifest.json': Buffer.from(
    JSON.stringify({
      schema_version: 1,
      id: 'demo-specialist',
      version: '1.0.0',
      exported_with_app_version: '1.0.0'
    })
  ),
  'specialist.json': Buffer.from(
    JSON.stringify({
      name: 'demo-specialist',
      description: 'Test package',
      system_prompt: 'Review the evidence.',
      skill_ids: ['demo-skill'],
      connector_ids: []
    })
  ),
  ...embeddedSkill
})

it.each([
  ['legacy wrapped Connector', wrappedConnector, undefined, 'connector', 'connector/config.json'],
  ['indexed Connector', zip({ 'config.json': connector }), 'connector', 'connector', 'config.json'],
  ['Specialist with embedded Skill', specialistZip, undefined, 'specialist', 'specialist.json'],
  [
    'outer manifest with original case',
    zip({ 'a/b/c/sKiLl.MD': skillManifest, 'a/b/c/demo/SKILL.md': skillManifest }),
    undefined,
    'skill',
    'a/b/c/sKiLl.MD'
  ],
  [
    'Skill with unrelated binary JSON',
    zip({ 'data.json': Uint8Array.of(255), 'skill.md': skillManifest }),
    undefined,
    'skill',
    'skill.md'
  ]
] as const)('recognizes %s', async (_, bytes, hint, kind, entry) => {
  const { prepare, store } = await previewFixture(bytes, hint)
  await expect(prepare()).resolves.toMatchObject({ status: 'archive', kind, entry })
  await store.closePreviews()
})

it.each([
  ['ordinary ZIP', zip({ 'readme.txt': Buffer.from('Ordinary file') })],
  ['ambiguous ZIP', zip({ 'SKILL.md': skillManifest, 'connector.json': connector })],
  ['too many wrappers', zip({ 'a/b/c/d/SKILL.md': skillManifest })],
  [
    'nested example under invalid manifest',
    zip({ 'skill.md': Buffer.from('invalid'), 'examples/SKILL.md': skillManifest })
  ],
  [
    'malformed Specialist with embedded Skill',
    zip({
      'manifest.json': Buffer.from('{}'),
      'specialist.json': Buffer.from('{}'),
      ...embeddedSkill
    })
  ]
] as const)('leaves %s as an ordinary file', async (_, bytes) => {
  const { prepare } = await previewFixture(bytes)
  await expect(prepare()).resolves.toEqual({ status: 'file' })
})

it.each([
  ['skill', Buffer.from('broken')],
  ['connector', wrappedConnector],
  ['connector', zip({ 'config.json': connector, 'extra.txt': Buffer.from('extra') })]
] as const)('rejects invalid indexed %s packages', async (kind, bytes) => {
  const { prepare } = await previewFixture(bytes, kind)
  await expect(prepare()).resolves.toEqual({ status: 'invalid', kind })
})

it('recognizes ZIPs by either name and keeps a direct resource file intact', async () => {
  const direct = await previewFixture(connector, 'connector', 'direct.json')
  await expect(direct.prepare()).resolves.toEqual({ status: 'file', kind: 'connector' })
  for (const [name, original] of [
    ['stored.zip', 'original'],
    ['stored', 'original.ZIP']
  ]) {
    const { prepare, store } = await previewFixture(wrappedConnector, undefined, name, original)
    await expect(prepare()).resolves.toMatchObject({ status: 'archive', kind: 'connector' })
    await store.closePreviews()
  }
})

it('previews Skill assets above the Specialist member limit', async () => {
  const size = SPECIALIST_PACKAGE_ARCHIVE_LIMITS.fileBytes + 1
  const { prepare, store } = await previewFixture(
    zip({ 'SKILL.md': skillManifest, 'data/asset.bin': new Uint8Array(size) }),
    'skill'
  )
  await expect(prepare()).resolves.toMatchObject({
    status: 'archive',
    kind: 'skill',
    members: expect.arrayContaining([{ path: 'data/asset.bin', size }])
  })
  await store.closePreviews()
})

it('enforces the file count per Skill including nested examples', async () => {
  const { prepare } = await previewFixture(
    zip({
      'SKILL.md': skillManifest,
      'examples/SKILL.md': skillManifest,
      ...emptyAssets(SKILL_IMPORT_LIMITS.maxFiles - 1)
    }),
    'skill'
  )
  await expect(prepare()).resolves.toEqual({ status: 'invalid', kind: 'skill' })
}, 30000)

it('allows large manifests and more than 2,000 files only for legacy Skill ZIPs', async () => {
  const assets = emptyAssets(SPECIALIST_PACKAGE_ARCHIVE_LIMITS.fileCount)
  const legacy = await previewFixture(
    zip({ 'SKILL.md': Buffer.concat([skillManifest, Buffer.alloc(1024 * 1024, 65)]), ...assets })
  )
  const other = await previewFixture(zip({ 'connector.json': connector, ...assets }))
  await expect(legacy.prepare()).resolves.toMatchObject({
    status: 'archive',
    kind: 'skill',
    entry: 'SKILL.md'
  })
  await expect(other.prepare()).resolves.toEqual({ status: 'file' })
  await legacy.store.closePreviews()
}, 30000)

it('serializes preparation, verifies scoped reads and rebuilds same-size tampering', async () => {
  const { commands, request, prepare, dir, store } = await previewFixture(
    zip({ 'SKILL.md': skillManifest, 'references/details.txt': Buffer.from('Details') }),
    'skill'
  )
  const [first, second] = await Promise.all([prepare(), prepare()])
  expect(first).toMatchObject({
    status: 'archive',
    kind: 'skill',
    reused: false,
    entry: 'SKILL.md'
  })
  expect(second).toMatchObject({ status: 'archive', kind: 'skill', reused: true })
  const read = (): ReturnType<typeof commands.read> =>
    commands.read({ ...request, memberPath: 'references/details.txt' })
  await expect(read()).resolves.toMatchObject({ content: 'Details' })
  await expect(commands.read({ ...request, memberPath: '../attachment.json' })).rejects.toThrow()
  await expect(
    commands.read({ ...request, expectedSha256: '0'.repeat(64), memberPath: 'SKILL.md' })
  ).rejects.toThrow(/changed/)
  const cache = (await readdir(dir)).find((name) => name.includes(request.attachmentId))!
  await writeFile(join(dir, cache, 'references/details.txt'), 'Changed')
  await expect(read()).rejects.toThrow(/changed/i)
  await expect(prepare()).resolves.toMatchObject({ reused: false })
  await expect(read()).resolves.toMatchObject({ content: 'Details' })
  await store.closePreviews()
})

it('excludes derived files from snapshots and retires them on close', async () => {
  const { root, dir, index, store, prepare } = await previewFixture(specialistZip)
  await expect(prepare()).resolves.toMatchObject({ status: 'archive' })
  const snapshot = join(root, 'snapshot')
  await snapshotPackageAttachments(root, identity, snapshot)
  expect((await readdir(join(snapshot, 'attachment'))).sort()).toEqual([
    'attachment.json',
    'fixture.zip'
  ])
  expect(await store.read(identity)).toEqual(index)
  await store.closePreviews()
  expect((await readdir(dir)).filter((name) => name.startsWith('.attachment-preview-'))).toEqual([])
})

it.each(['cat_old', 'cat_new'])(
  'deletes only the reviewed branch after moving a child and deleting %s',
  async (categoryId) => {
    const { dir, store, index, note } = await fixtureWithIntroduction('sample')
    const old = { id: 'cat_old', name: 'Old', createdAt: note.addedAt }
    const destination = { ...old, id: 'cat_new', name: 'New' }
    const child = { ...old, id: 'cat_child', name: 'Child', parentId: old.id }
    const file = {
      ...note,
      id: 'att_data',
      name: 'data.csv',
      originalName: 'data.csv',
      categoryId: child.id
    }
    await writeFile(join(dir, file.name), 'sample')
    await writeFile(
      join(dir, 'attachment.json'),
      JSON.stringify({
        ...index,
        categories: [old, child, destination],
        files: [note, file]
      })
    )
    const moved = { ...child, parentId: destination.id }
    const movedOut = categoryId === old.id
    const folder = {
      categoryIds: new Set(movedOut ? [old.id] : [destination.id, child.id]),
      remainingCategories: movedOut ? [destination, moved] : [old],
      attachmentIds: new Set(movedOut ? [] : [file.id])
    }
    await store.removeFolder(identity, folder, index.revision)
    const saved = await store.read(identity)
    expect(saved?.categories).toEqual(expect.arrayContaining(folder.remainingCategories))
    expect(saved?.categories).toHaveLength(folder.remainingCategories.length)
    expect(saved?.files).toEqual(movedOut ? [note, file] : [note])
    expect(saved?.revision).toBe(index.revision + 1)
  }
)

it('deletes one reviewed subtree in one revision, preserving moved files, notes and same-name siblings', async () => {
  const { dir, store, index: initial, note } = await fixtureWithIntroduction('Keep this')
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
  const hidden = await addLegacyHtml(dir, index, Buffer.from('Keep this'), files[0].categoryId)
  for (const file of files) await writeFile(join(dir, file.name), 'Keep this')
  const folder = {
    categoryIds: new Set(['cat_first', 'cat_batch']),
    remainingCategories: [categories[0], categories[1], categories[3]],
    attachmentIds: new Set(['att_0', 'att_1'])
  }
  await expect(store.removeFolder(identity, folder, 0)).rejects.toThrow(/changed/)
  for (const id of [note.id, hidden.id]) {
    await expect(
      store.removeFolder(identity, { ...folder, attachmentIds: new Set(['att_0', id]) }, 1)
    ).rejects.toThrow(/selection is unavailable/)
  }
  expect(await store.read(identity)).toEqual(index)
  const next = await store.removeFolder(identity, folder, 1)
  expect(next?.revision).toBe(2)
  expect(next?.categories.map((c) => c.id)).toEqual(['cat_a', 'cat_b', 'cat_second'])
  expect(next?.files).toEqual([note, files[2], { ...files[3], categoryId: null }])
  await expect(readFile(join(dir, '1.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(dir, '3.txt'), 'utf8')).toBe('Keep this')
  expect(await readFile(join(dir, hidden.name), 'utf8')).toBe('Keep this')
  expect((await readStoredIndex(dir)).files).toContainEqual({
    ...hidden,
    categoryId: null
  })
})

it('checks the shared archive entry budget before staging introduction assets', async () => {
  const { root, store, index } = await fixtureWithIntroduction('Before', 'html')
  const op = randomUUID()
  beginPackageAttachmentTransfers(op)
  try {
    const report = await stageAttachment(root, op, 'report.txt', 'Report')
    // Six metadata files and the introduction entry leave space for these assets alone.
    const folderUploads = Array.from({ length: PACKAGE_MAX_ENTRIES - 7 }, (_, i) => ({
      pendingId: randomUUID(),
      path: `assets/${i}.png`,
      size: 1
    }))
    const draft = htmlDraft(index, 'After')
    draft.files.push(report)
    draft.folderUploads = folderUploads
    await expect(store.commit(identity, op, draft, 'stage-format-change')).rejects.toThrow(
      'Session package exceeds the entry limit.'
    )
    expect(await store.read(identity)).toEqual(index)
  } finally {
    await discardPackageAttachmentTransfers(op)
  }
})

it('publishes an introduction directory atomically and pins asset reads to the selected generation', async () => {
  const { root, store, index } = await fixtureWithIntroduction('<p>Before</p>', 'html')
  const op = randomUUID()
  beginPackageAttachmentTransfers(op)
  try {
    const asset = await stageAttachment(root, op, 'data.json', '{"value":7}')
    const draft = {
      ...htmlDraft(index, '<p>After</p>'),
      folderUploads: [{ path: 'assets/data.json', pendingId: asset.pendingId!, size: asset.size }]
    }
    const prepared = await store.commit(identity, op, draft, 'stage-format-change')
    expect(prepared).toBeDefined()
    expect(await store.read(identity)).toEqual(index)
    const dest = join(root, 'out')
    await snapshotPackageAttachments(root, identity, dest, [], identity, prepared)
    const archive = await readArchivePackageAttachments(dest)
    expect(archive).toEqual(prepared!.index)
    expect(JSON.parse(await readFile(join(dest, 'attachment/attachment.json'), 'utf8'))).toEqual(
      archive
    )
    expect(archive.schemaVersion).toBe(1)
    expect(await readdir(join(dest, 'attachment'))).not.toContain('introduction.html')
    expect(await readFile(join(dest, 'attachment/introduction/assets/data.json'), 'utf8')).toBe(
      '{"value":7}'
    )
    await prepared!.discard()
    expect(await store.read(identity)).toEqual(index)
    const replacement = await store.commit(identity, op, draft, 'stage-format-change')
    await replacement!.publish()
    const reopened = new PackageAttachmentStore(root)
    const saved = (await reopened.read(identity))!
    const file = saved.files[0]
    const dir = join(root, 'uploads/attachment', identity.projectId, identity.sessionId)
    expect((await readdir(dir)).sort()).toEqual(['attachment.json', 'introduction'])
    for (const relativePath of [
      '../data.json',
      'assets/%252e%252e/x.json',
      'assets/.env.json',
      'assets/missing.json'
    ])
      await expect(
        reopened.readPreview(identity, file.id, file.sha256, {
          relativePath,
          expectedRevision: saved.revision
        })
      ).rejects.toThrow()
    expect(saved.files.map((f) => f.name)).toEqual(['introduction.html'])
    expect(
      await reopened.readPreview(identity, file.id, file.sha256, {
        expectedRevision: saved.revision,
        relativePath: 'assets/data.json'
      })
    ).toMatchObject({ content: Buffer.from('{"value":7}').toString('base64') })
    await expect(reopened.readPreview(identity, file.id, '0'.repeat(64), {})).rejects.toThrow()
    const next = await stageAttachment(root, op, 'data.json', '{"value":9}')
    await reopened.commit(identity, op, {
      ...htmlDraft(saved, '<p>After</p>'),
      folderUploads: [{ path: 'assets/data.json', pendingId: next.pendingId!, size: next.size }]
    })
    const changed = (await reopened.read(identity))!
    await expect(
      reopened.readPreview(identity, file.id, file.sha256, {
        expectedRevision: saved.revision,
        relativePath: 'assets/data.json'
      })
    ).rejects.toThrow(/changed/)
    expect(
      (
        await reopened.readPreview(identity, file.id, file.sha256, {
          expectedRevision: changed.revision,
          relativePath: 'assets/data.json',
          offset: 2,
          maxBytes: 3
        })
      ).content
    ).toBe(Buffer.from('val').toString('base64'))
    await reopened.commit(identity, op, {
      ...htmlDraft(changed, '<p>Empty</p>'),
      folderUploads: []
    })
    await expect(reopened.readPreview(identity, file.id, file.sha256, {})).rejects.toThrow()
  } finally {
    await discardPackageAttachmentTransfers(op)
  }
})

it('keeps a legacy introduction filename conflict readable but requires resolution before editing', async () => {
  const { root, dir, index, note } = await fixtureWithIntroduction('Before')
  const name = 'introduction'
  const conflict = { ...note, id: 'att_old', name, originalName: name }
  await writeFile(join(dir, name), 'Before')
  const legacy = { ...index, files: [note, conflict] }
  await writeFile(join(dir, 'attachment.json'), JSON.stringify(legacy))
  const store = new PackageAttachmentStore(root)
  const draft = packageAttachmentDraftFromIndex(legacy)
  await store.commit(identity, 'keep', draft)
  const dest = join(root, 'share')
  await snapshotPackageAttachments(root, identity, dest)
  expect(await readStoredIndex(join(dest, 'attachment'))).toMatchObject({ schemaVersion: 1 })
  const saved = (await store.read(identity))!
  await expect(
    store.commit(identity, 'edit', {
      ...packageAttachmentDraftFromIndex(saved),
      introduction: 'After'
    })
  ).rejects.toThrow(/reserved/)
  expect(await readFile(join(dir, note.name), 'utf8')).toBe('Before')
  const resolved = await store.remove(identity, conflict.id, saved.revision, conflict.sha256)
  await store.commit(identity, 'edit', {
    ...packageAttachmentDraftFromIndex(resolved),
    introduction: 'After'
  })
  await snapshotPackageAttachments(root, identity, join(root, 'resolved'))
  expect(await readFile(join(root, 'resolved/attachment/introduction.md'), 'utf8')).toBe('After')
})

it('keeps an entry-only folder across edits, upgrades legacy copies and switches back to flat files', async () => {
  const { dir, root, store, index } = await fixtureWithIntroduction('Flat')
  const name = 'introduction.md'
  const folder = join(dir, 'introduction')
  await store.commit(identity, 'folder', {
    ...packageAttachmentDraftFromIndex(index),
    folderUploads: []
  })
  expect(await readdir(dir)).not.toContain(name)
  expect(await readdir(folder)).toEqual([name])
  const selection = await store.selection(identity, false)
  expect(selection.introductionPaths).toEqual([])
  await store.commit(identity, 'edit', {
    ...packageAttachmentDraftFromIndex(selection.index),
    introduction: 'Edited'
  })
  expect(await readFile(join(folder, name), 'utf8')).toBe('Edited')
  await writeFile(join(dir, name), 'Edited')
  await store.commit(
    identity,
    'upgrade',
    packageAttachmentDraftFromIndex(await store.read(identity))
  )
  expect(await readdir(dir)).not.toContain(name)
  const changed = (await store.read(identity))!
  await store.commit(identity, 'switch', { ...htmlDraft(changed, 'HTML'), folderUploads: [] })
  expect(await readdir(folder)).toEqual(['introduction.html'])
  const html = (await store.read(identity))!
  const flat = await store.commit(
    identity,
    'flat',
    { ...htmlDraft(html, 'New'), folderUploads: null },
    'stage-format-change'
  )
  const out = join(root, 'flat')
  await snapshotPackageAttachments(root, identity, out, [], identity, flat)
  expect(await readFile(join(out, 'attachment/introduction.html'), 'utf8')).toBe('New')
  expect(await readFile(join(folder, 'introduction.html'), 'utf8')).toBe('HTML')
  await flat!.publish()
  expect(await readdir(dir)).not.toContain('introduction')
  expect(await readFile(join(dir, 'introduction.html'), 'utf8')).toBe('New')
})

it('omits cleared introductions even when a folder was selected', async () => {
  const { root, store, index } = await fixtureWithIntroduction('Before', 'html')
  await store.commit(identity, randomUUID(), { ...htmlDraft(index, ''), folderUploads: [] })
  expect(getPackageIntroduction(await store.read(identity))).toBeUndefined()
  expect(await snapshotPackageAttachments(root, identity, join(root, 'empty'))).toBeNull()
})

it('preserves legacy HTML rendering on forwarding until the author edits the entry', async () => {
  const html = '<p>Visible content</p><script src="https://example.invalid/missing.js"></script>'
  const { root, dir, index } = await fixtureWithIntroduction(html, 'html')
  const legacy = index
  await writeFile(join(dir, 'attachment.json'), JSON.stringify(legacy))
  const dest = join(root, 'forwarded')
  await snapshotPackageAttachments(root, identity, dest)
  expect(await readStoredIndex(join(dest, 'attachment'))).toMatchObject({ schemaVersion: 1 })
  expect(await readFile(join(dest, 'attachment/introduction.html'), 'utf8')).toBe(html)
  const reopened = new PackageAttachmentStore(root)
  await reopened.commit(identity, 'edit', htmlDraft(legacy, '<p>Edited</p>'))
  const edited = join(root, 'edited')
  await snapshotPackageAttachments(root, identity, edited)
  expect(await readStoredIndex(join(edited, 'attachment'))).toMatchObject({ schemaVersion: 1 })
  expect(await readFile(join(edited, 'attachment/introduction.html'), 'utf8')).toBe('<p>Edited</p>')
})

it('reads a nested-only Markdown entry without changing v1 and rejects divergent copies', async () => {
  const { root, dir, note, index } = await fixtureWithIntroduction('Before')
  const folder = join(dir, 'introduction')
  await mkdir(join(folder, 'assets/图标'), { recursive: true })
  await rename(join(dir, note.name), join(folder, note.name))
  await writeFile(join(folder, 'assets/图标/logo.png'), 'image')
  const store = new PackageAttachmentStore(root)
  expect((await store.selection(identity, false)).introduction).toBe('Before')
  expect((await store.locate(identity, note.id)).path).toBe(join(folder, note.name))
  expect((await store.readPreview(identity, note.id, note.sha256, {})).content).toBe('Before')
  expect(
    (
      await store.readPreview(identity, note.id, note.sha256, {
        expectedRevision: index.revision,
        relativePath: 'assets/图标/logo.png'
      })
    ).content
  ).toBe(Buffer.from('image').toString('base64'))
  expect(await readStoredIndex(dir)).toEqual(index)
  const destination = join(root, 'nested')
  await snapshotPackageAttachments(root, identity, destination)
  expect(
    await readFile(join(destination, 'attachment/introduction/assets/图标/logo.png'), 'utf8')
  ).toBe('image')
  expect(await readdir(join(destination, 'attachment'))).not.toContain(note.name)
  await writeFile(join(dir, note.name), 'Before')
  const upgraded = join(root, 'upgraded')
  await snapshotPackageAttachments(root, identity, upgraded)
  expect(await readdir(join(upgraded, 'attachment'))).not.toContain(note.name)
  await writeFile(join(folder, note.name), 'After!')
  await expect(snapshotPackageAttachments(root, identity, join(root, 'mismatch'))).rejects.toThrow(
    /mismatch/
  )
})

it('publishes an approved batch once, preserving the current introduction and rejecting stale or locked writes', async () => {
  const { store, index, dir } = await fixtureWithIntroduction('Keep this')
  const item = (name: string): ApprovedAttachmentVersion => ({
    originalName: name,
    size: Buffer.byteLength(name),
    mimeType: 'text/plain',
    categoryId: null,
    checksum: createHash('sha256').update(name).digest('hex'),
    copyTo: async (dest: string) => writeFile(dest, name)
  })
  const append = (): Promise<PackageAttachmentIndex> =>
    store.appendVersions(identity, index, [item('a.txt'), item('b.txt')], () => {})
  await store.lockExport(identity)
  await expect(append()).rejects.toThrow(/exported/)
  store.releaseExport(identity)
  await expect(
    store.appendVersions(
      identity,
      index,
      [item('a.txt'), { ...item('b.txt'), checksum: '0'.repeat(64) }],
      () => {}
    )
  ).rejects.toThrow(/changed/)
  expect(await store.read(identity)).toEqual(index)
  await append()
  expect((await store.read(identity))?.revision).toBe(index.revision + 1)
  expect(await readFile(join(dir, 'introduction.md'), 'utf8')).toBe('Keep this')
  expect(await readFile(join(dir, 'b.txt'), 'utf8')).toBe('b.txt')
  await expect(append()).rejects.toThrow(/changed/)
})

it('limits the agent to committed metadata and exact versions with a single revocable approval', async () => {
  const { store, dir } = await fixtureWithIntroduction('Private introduction')
  const controller = new AbortController()
  const scope = {
    projectId: 'project',
    appSessionId: 'session',
    rootFrameId: 'root',
    agentFrameId: 'root',
    artifactRunId: 'run',
    messageBranchId: 'branch',
    runtimeSegmentId: 'segment',
    promptMessageId: 'prompt',
    assertActive: () => controller.signal.throwIfAborted()
  }
  const approve = vi.fn(async () => true)
  const changed = vi.fn()
  const openVersion = vi.fn(
    async ({ source, fileId }: ManagedFileIdentity, id: string): Promise<ManagedFileReadLease> => {
      const bytes = 'private bytes ' + id
      return {
        logicalFile: {
          source,
          id: fileId,
          projectId: 'project',
          sessionId: 'session',
          currentVersionId: 'v2'
        },
        version: {
          id,
          versionNumber: 1,
          filename: (id === 'conflict' ? 'v1' : id) + '.txt',
          checksum: createHash('sha256').update(bytes).digest('hex')
        },
        size: bytes.length,
        copyTo: (dest: string) => writeFile(dest, bytes, { flag: 'wx' }),
        close: async () => {},
        verifyUnchanged: async () => {}
      } as ManagedFileReadLease
    }
  )
  const handler = createSessionAttachmentHandler({
    store,
    approve,
    changed,
    session: async () => 'Lab',
    write: async (_, run) => run(),
    catalog: {
      readHostArtifactCatalog: async ({ versionId: id }) => [
        {
          ...identity,
          sessionId: id === 'foreign' ? 'another' : 'session',
          source: id === 'upload' ? 'upload' : 'artifact',
          sourceFileId: 'file-' + id,
          versionId: id!,
          filename: id + '.txt',
          sizeBytes: 1,
          sortAtMs: 1,
          createdAt: '',
          agentFrameId: null,
          rootFrameId: null
        }
      ]
    },
    versions: { openVersion, openProducerVersion: vi.fn(), openLatest: vi.fn() }
  })
  const add = (input: unknown): Promise<unknown> =>
    handler('add_session_attachment', input, scope, controller.signal)
  const list = (input: unknown): Promise<unknown> =>
    handler('list_session_attachments', input, scope, controller.signal)
  const file = (versionId: string): { source: { kind: string; versionId: string } } => ({
    source: { kind: versionId === 'upload' ? 'upload' : 'artifact', versionId }
  })
  const files = [file('v1'), file('upload'), file('v1')]
  for (const input of [
    { files, userConfirmed: true },
    { files, sessionId: 'another' },
    { files: [file('foreign')] },
    { files: [{ ...file('v1'), categoryId: 'cat_missing' }] },
    { files: [{ source: { kind: 'upload', versionId: 'v1' } }] }
  ])
    await expect(add(input)).rejects.toThrow()
  expect(approve).not.toHaveBeenCalled()
  approve.mockResolvedValueOnce(false)
  await expect(add({ files })).resolves.toMatchObject({ status: 'declined' })
  expect(changed).not.toHaveBeenCalled()
  await expect(list({})).resolves.toMatchObject({ total: 1, files: [{ kind: 'introduction' }] })
  await expect(add({ files })).resolves.toMatchObject({
    status: 'saved',
    revision: 2,
    added: [{ name: 'v1.txt' }, { name: 'upload.txt' }]
  })
  expect(await readFile(join(dir, 'v1.txt'), 'utf8')).toBe('private bytes v1')
  expect(approve).toHaveBeenLastCalledWith(
    'session',
    expect.objectContaining({
      files: [
        expect.objectContaining({ kind: 'artifact', version: 1 }),
        expect.objectContaining({ kind: 'upload' })
      ]
    }),
    expect.any(AbortSignal)
  )
  await expect(add({ files: [file('v1')] })).resolves.toMatchObject({ status: 'already_present' })
  await expect(add({ files: [file('conflict')] })).rejects.toThrow(/conflict/)
  expect(approve).toHaveBeenCalledTimes(2)
  const first = (await list({ limit: 1 })) as { nextCursor: string }
  expect(JSON.stringify(first)).not.toMatch(/Private introduction|sha256|checksum|\.json|path"/)
  await expect(list({ cursor: first.nextCursor })).resolves.toMatchObject({
    total: 3,
    files: [{ name: 'v1.txt' }, { name: 'upload.txt' }]
  })
  approve.mockImplementationOnce(async () => {
    await store.commit(identity, 'manual', {
      ...packageAttachmentDraftFromIndex(await store.read(identity)),
      introduction: 'User edit'
    })
    return true
  })
  await expect(add({ files: [file('v3')] })).rejects.toThrow(/changed/)
  await expect(list({ cursor: first.nextCursor })).rejects.toThrow(/stale/)
  approve.mockImplementationOnce(async () => {
    controller.abort()
    return true
  })
  await expect(add({ files: [file('v4')] })).rejects.toThrow()
  expect((await store.read(identity))?.files).toHaveLength(3)
  expect(changed).toHaveBeenCalledTimes(1)
})
