import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SkillRegistry, type BundledSkill } from '@aipoch/skills'
import { zipSync, type Zippable } from 'fflate'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { netFetchStandard } from '../network-fetch'
import type { LabView } from '../../shared/lab'

vi.mock('../network-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../network-fetch')>()
  return {
    ...actual,
    netFetchStandard: vi.fn((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
  }
})
import { buildLabConnectionKey } from '../../shared/org-cases'
import type {
  OrgSkillDetail,
  OrgSkillLookup,
  OrgSkillReceipt,
  OrgSkillTicket,
  OrgSkillStatus,
  OrgSkillsRequest,
  OrgSkillsResponse
} from '../../shared/org-skills'
import type { OrgSkillApiRequest } from '../settings/lab-api'
import { SettingsRepository } from '../settings/repository'
import { SkillCatalogModule } from '../skills/catalog'
import {
  buildOrgSkillUpload,
  canShareLocalSkill,
  extractZip,
  localOrgSkillStatus,
  orgSkillContentDigest,
  orgSkillDescriptorDigest,
  orgSkillReceipt,
  readInstalledOrgSkillDigest,
  verifyOrgSkillPackage,
  type LocalOrgSkill
} from './package'
import { downloadOrgSkill, lookupOrgSkills, OrgSkillService } from './service'

// Golden test vectors copied verbatim from Lab server/internal/skills/package_test.go (TestSkillDigestV1).
const vector = {
  files: [
    { path: 'assets/𐀀.txt', text: '🔬' },
    { path: 'assets/.txt', text: '' },
    { path: 'SKILL.md', text: '---\nname: digest-study\ndescription: 密度\n---\n# 内容\n' },
    { path: 'scripts/café.py', text: '# script\n' }
  ],
  content_sha256: 'cc2237e0b31b70f2712c3702c2f4aebaa4c23317fcdfc50f910e975424a031c3',
  descriptor_fields: [
    'skl_digest',
    'digest-study',
    '1.2.3',
    '0000000000000000000000000000000000000000000000000000000000000000',
    'cc2237e0b31b70f2712c3702c2f4aebaa4c23317fcdfc50f910e975424a031c3',
    '分析 🔬',
    '',
    'Evidence Insight'
  ],
  descriptor_sha256: '826c11cdb569818ab4718a59f516a2fb0827dab3c5cf68b0485d35edf5da3db8'
}
const manifest = vector.files.find(({ path }) => path === 'SKILL.md')!.text
// Go archive/zip streaming fixture (data descriptor 0x0008, flat root SKILL.md) for the same files.
const zip = Buffer.from(
  'UEsDBBQACAAIAAAAAAAAAAAAAAAAAAAAAAAIAAAAU0tJTEwubWTS1dXlykvMTbVSSMlMTy0u0S0uKU2p5EpJLU4uyiwoyczPs1J4ur7t6a5lXCClygpP21qfrtvJBQgAAP//UEsHCCmnU+U9AAAAOAAAAFBLAwQUAAgICAAAAAAAAAAAAAAAAAAAAAAADgAAAGFzc2V0cy/ugIAudHh0AQAA//9QSwcIAAAAAAUAAAAAAAAAUEsDBBQACAgIAAAAAAAAAAAAAAAAAAAAAAAPAAAAYXNzZXRzL/CQgIAudHh0+jB/yhpAAAAA//9QSwcIq5YgmwsAAAAEAAAAUEsDBBQACAgIAAAAAAAAAAAAAAAAAAAAAAAQAAAAc2NyaXB0cy9jYWbDqS5weVJWKE4uyiwo4QIEAAD//1BLBwhGSajNDwAAAAkAAABQSwECFAAUAAgACAAAAAAAKadT5T0AAAA4AAAACAAAAAAAAAAAAAAAAAAAAAAAU0tJTEwubWRQSwECFAAUAAgICAAAAAAAAAAAAAUAAAAAAAAADgAAAAAAAAAAAAAAAABzAAAAYXNzZXRzL+6AgC50eHRQSwECFAAUAAgICAAAAAAAq5YgmwsAAAAEAAAADwAAAAAAAAAAAAAAAAC0AAAAYXNzZXRzL/CQgIAudHh0UEsBAhQAFAAICAgAAAAAAEZJqM0PAAAACQAAABAAAAAAAAAAAAAAAAAA/AAAAHNjcmlwdHMvY2Fmw6kucHlQSwUGAAAAAAQABADtAAAASQEAAAAA',
  'base64'
)
const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const origin = { serverUrl: 'https://lab.example.test', orgId: 'org_one', skillId: 'skl_digest' }
const scope = { ...origin, accountId: 'user_one' }
const currentView: LabView = { state: 'authenticated', ...scope }
const signal = new AbortController().signal
const timestamp = '2026-12-01T00:00:00Z'

function release(version = '1.2.3', bytes = zip, content = vector.content_sha256): OrgSkillDetail {
  const sha256 = hash(bytes)
  const skill = {
    id: origin.skillId,
    skill_name: 'digest-study',
    display_name: '研究 🔬',
    version,
    sha256,
    content_sha256: content,
    size_bytes: bytes.length,
    description: '',
    category: 'Tenant custom',
    updated_at: timestamp,
    created_at: timestamp,
    code: 'ABCD1234',
    changelog: 'Changes',
    owner: { id: 'user_one', display_name: 'Researcher' },
    can_update: true,
    can_delete: true,
    original_filename: 'skill.zip',
    summary: {
      file_count: 4,
      total_bytes: 64,
      has_scripts: true,
      author: '',
      license: 'MIT',
      files: [{ path: 'SKILL.md', size_bytes: Buffer.byteLength(manifest) }],
      files_truncated: false,
      skill_md_preview: '# Preview',
      preview_truncated: false,
      declared_version: ''
    }
  }
  return {
    ...skill,
    descriptor_sha256: orgSkillDescriptorDigest([
      skill.id,
      skill.skill_name,
      skill.version,
      skill.sha256,
      skill.content_sha256,
      skill.display_name,
      skill.description,
      skill.category
    ])
  }
}
const ticket = (skill = release(), attempt = 1): OrgSkillTicket => ({
  ...skill,
  url: `https://s3.example.test/skill.zip?signature=${attempt}`,
  expires_at: timestamp
})
const receipt = (overrides: Partial<OrgSkillReceipt> = {}): OrgSkillReceipt => ({
  ...orgSkillReceipt(origin, release()),
  installedContentSha256: vector.content_sha256,
  ...overrides
})
const local = (source: BundledSkill['source'], lab?: OrgSkillReceipt): LocalOrgSkill => ({
  skill: {
    id: `${source}-digest-study`,
    name: 'digest-study',
    source,
    sourceDir: '/unused',
    displayName: 'Digest study',
    description: '',
    updatedAt: timestamp
  },
  available: true,
  enabled: false,
  marker: lab ? { lab } : {}
})

describe('Lab Skill package wire format', () => {
  it('matches the unchanged Go digest-v1 vectors with NFC paths, non-BMP paths and an empty descriptor field', () => {
    const files = vector.files.map(({ path, text }) => ({
      relativePath: path.normalize('NFD'),
      content: Buffer.from(text)
    }))
    expect(orgSkillContentDigest(files)).toBe(vector.content_sha256)
    expect(orgSkillDescriptorDigest(vector.descriptor_fields)).toBe(vector.descriptor_sha256)
  })

  it('verifies the Go streaming ZIP with flat roots and data descriptors', () => {
    expect(zip.readUInt16LE(6) & 8).toBe(8)
    expect(
      verifyOrgSkillPackage(zip, ticket(), release()).map(({ relativePath }) => relativePath)
    ).toEqual(['SKILL.md', 'assets/.txt', 'assets/𐀀.txt', 'scripts/café.py'])
    expect(() =>
      verifyOrgSkillPackage(zip, { ...ticket(), size_bytes: zip.length + 1 }, release())
    ).toThrow('integrity')
    expect(() =>
      verifyOrgSkillPackage(zip, { ...ticket(), content_sha256: '0'.repeat(64) }, release())
    ).toThrow('integrity')
    expect(() =>
      verifyOrgSkillPackage(zip, { ...ticket(), skill_name: 'wrong-name' }, release())
    ).toThrow('integrity')
  })

  it('rejects hidden paths, traversal, duplicate case-folded names and claimed oversized entries', () => {
    const bytes = Buffer.from(manifest)
    const invalid: Zippable[] = [
      { 'SKILL.md': bytes, '.env': bytes },
      { 'SKILL.md': bytes, 'docs/../README.md': bytes },
      { 'SKILL.md': bytes, 'Docs/one.txt': bytes, 'docs/two.txt': bytes },
      { 'SKILL.md': bytes, 'assets/café.txt': bytes, 'assets/cafe\u0301.txt': bytes }
    ]
    for (const files of invalid) {
      expect(() => extractZip(Buffer.from(zipSync(files)))).toThrow('package-invalid')
    }
    const oversized = Buffer.from(zip)
    const central = oversized.readUInt32LE(oversized.length - 6)
    oversized.writeUInt32LE(51 * 1024 * 1024, central + 24)
    expect(() => extractZip(oversized)).toThrow('package-limit')
  })

  it.each([403, 404])(
    'renews the ticket after S3 returns %s without forwarding credentials',
    async (status) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(new Response(null, { status }))
        .mockResolvedValueOnce(new Response(Uint8Array.from(zip)))
      let attempt = 0
      const requestTicket = vi.fn(async () => ticket(release(), ++attempt))
      expect(await downloadOrgSkill(release(), requestTicket, signal, fetch)).toHaveLength(4)
      expect(requestTicket).toHaveBeenCalledTimes(2)
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([ticket().url, ticket(release(), 2).url])
      for (const [, init] of fetch.mock.calls) {
        expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' })
        expect(new Headers(init?.headers).has('authorization')).toBe(false)
        expect(new Headers(init?.headers).has('cookie')).toBe(false)
      }
    }
  )
})

describe('Organization Skill conflict policy', () => {
  const remote = {
    name: 'digest-study',
    source: origin,
    ownerId: scope.accountId,
    version: '1.2.4'
  }
  it('classifies built-ins, sources, authors, local changes and clean updates in priority order', () => {
    const state = (input?: LocalOrgSkill, changed = false): OrgSkillStatus['kind'] =>
      localOrgSkillStatus(input, remote, scope.accountId, changed).kind
    expect(state()).toBe('available')
    expect(state(local('featured'))).toBe('builtin')
    expect(
      localOrgSkillStatus(undefined, { ...remote, name: 'mcp-reserved' }, scope.accountId).kind
    ).toBe('builtin')
    for (const source of ['personal', 'imported'] as const) {
      expect(state(local(source, receipt({ orgId: 'org_other' })))).toBe('source-conflict')
      expect(state(local(source, receipt({ skillId: 'skl_recreated' })))).toBe('source-conflict')
      expect(state(local(source, receipt({ serverUrl: 'https://other.test' })))).toBe(
        'source-conflict'
      )
      expect(state(local(source, receipt()), true)).toBe('modified')
      expect(state(local(source, receipt()))).toBe('update')
      expect(state(local(source, receipt({ version: remote.version })))).toBe('installed')
    }
    expect(state(local('personal'))).toBe('personal')
    expect(state(local('imported'))).toBe('local-conflict')
    expect(
      localOrgSkillStatus(local('personal'), { ...remote, ownerId: 'other' }, scope.accountId).kind
    ).toBe('local-conflict')
    expect(canShareLocalSkill({ ...local('personal'), marker: { marketplace: {} } }, origin)).toBe(
      false
    )
    expect(canShareLocalSkill({ ...local('personal'), available: false }, origin)).toBe(false)
    expect(canShareLocalSkill(local('personal', receipt({ orgId: 'org_other' })), origin)).toBe(
      false
    )
  })
})

describe('Organization Skill service', () => {
  const cleanup: Array<() => unknown> = []
  afterEach(async () => {
    vi.unstubAllGlobals()
    for (const close of cleanup.splice(0).reverse()) await close()
  })

  type TestApp = {
    root: string
    catalog: SkillCatalogModule
    organizationSkill: Mock<
      (request: OrgSkillApiRequest, signal: AbortSignal) => Promise<Record<string, unknown>>
    >
    switchTo: (view: LabView) => void
    execute: (request: OrgSkillsRequest) => ReturnType<OrgSkillService['execute']>
    localFile: (source: 'personal' | 'imported', file: string) => string
    value: <A extends OrgSkillsRequest['action']>(
      request: Extract<OrgSkillsRequest, { action: A }>
    ) => Promise<OrgSkillsResponse[A]>
  }
  const setup = async (
    handlers: (request: OrgSkillApiRequest, signal: AbortSignal) => unknown,
    includeInternal = false
  ): Promise<TestApp> => {
    const root = await mkdtemp(join(tmpdir(), 'org-skill-test-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const builtinRoot = join(root, 'builtin')
    await mkdir(builtinRoot)
    const skills = includeInternal
      ? [
          {
            id: 'digest-study',
            name: 'Digest study',
            source: 'featured',
            exposure: 'internal',
            updatedAt: timestamp
          }
        ]
      : []
    await writeFile(join(builtinRoot, 'manifest.json'), JSON.stringify({ version: 1, skills }))
    if (includeInternal) {
      await mkdir(join(builtinRoot, 'digest-study'))
      await writeFile(join(builtinRoot, 'digest-study', 'SKILL.md'), manifest)
    }
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(root),
      storageRoot: root,
      skillRegistry: new SkillRegistry(builtinRoot),
      readMarketplaceSpecialists: async () => []
    })
    let view = currentView
    const organizationSkill = vi.fn(
      async (request, requestSignal) =>
        (await handlers(request, requestSignal)) as Record<string, unknown>
    )
    const service = new OrgSkillService({ getView: () => view, organizationSkill }, catalog, root)
    cleanup.push(() => service.dispose())
    return {
      root,
      catalog,
      organizationSkill,
      switchTo: (next: LabView) => {
        view = next
        service.handleLabViewChanged(next)
      },
      execute: <Request extends OrgSkillsRequest>(request: Request) =>
        service.execute(request, buildLabConnectionKey(currentView), signal),
      localFile: (source: 'personal' | 'imported', file: string) =>
        join(root, 'skills', source, 'digest-study', file),
      value: async <A extends OrgSkillsRequest['action']>(
        request: Extract<OrgSkillsRequest, { action: A }>
      ) => {
        const result = await service.execute(request, buildLabConnectionKey(currentView), signal)
        if (!result.ok) throw new Error(JSON.stringify(result))
        return result.value as OrgSkillsResponse[A]
      }
    }
  }

  it('batches lookup at 100 and identifies a silently omitted ID outside the initial page', async () => {
    const omitted = 'skl_100'
    const ids = Array.from({ length: 205 }, (_, index) => `skl_${index}`)
    const lookup = vi.fn(async (batch: string[]): Promise<OrgSkillLookup[]> =>
      batch
        .filter((id) => id !== omitted)
        .map((id) => ({ ...release(), id, owner_id: scope.accountId }))
    )
    const found = await lookupOrgSkills([...ids, ids[0]], lookup)
    expect(lookup.mock.calls.map(([batch]) => batch.length)).toEqual([100, 100, 5])
    expect(found.size).toBe(204)
    expect(found.has(omitted)).toBe(false)

    const setupResult = await setup((request) => {
      if (request.kind === 'lookup') return { items: [] }
      throw new Error('unexpected request')
    })
    await setupResult.catalog.createSkill({
      name: 'digest-study',
      description: 'Local',
      body: '# local'
    })
    await writeFile(
      setupResult.localFile('personal', '.source.json'),
      JSON.stringify({ lab: receipt() })
    )
    expect(await setupResult.value({ action: 'local' })).toMatchObject({
      'personal-digest-study': { share: 'share', status: { kind: 'removed' } }
    })
  })

  it.each(['personal', 'imported'] as const)(
    'blocks cross-organization receipts from both main-process entrypoints (%s)',
    async (source) => {
      const api = await setup((request) => {
        if (request.kind === 'detail') return { skill: release() }
        throw new Error('the conflicting package must not be downloaded')
      })
      const directory = api.localFile(source, '.')
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'SKILL.md'), manifest)
      await writeFile(
        join(directory, '.source.json'),
        JSON.stringify({ lab: receipt({ orgId: 'org_other' }) })
      )
      const request = { id: origin.skillId, descriptor: release().descriptor_sha256 }
      expect(await api.execute({ action: 'preview', ...request })).toEqual({
        ok: false,
        error: 'source-conflict'
      })
      expect(await api.execute({ action: 'install', ...request })).toEqual({
        ok: false,
        error: 'source-conflict'
      })
      expect(api.organizationSkill.mock.calls.map(([input]) => input.kind)).toEqual([
        'detail',
        'detail'
      ])
    }
  )

  it('stops downloads that would collide with an internal bundled Skill', async () => {
    const api = await setup((request) => {
      if (request.kind === 'detail') return { skill: release() }
      throw new Error('the conflicting package must not be downloaded')
    }, true)
    const request = { id: origin.skillId, descriptor: release().descriptor_sha256 }
    expect(await api.execute({ action: 'preview', ...request })).toEqual({
      ok: false,
      error: 'builtin'
    })
    expect(await api.execute({ action: 'install', ...request })).toEqual({
      ok: false,
      error: 'builtin'
    })
    expect(api.organizationSkill.mock.calls.map(([input]) => input.kind)).toEqual([
      'detail',
      'detail'
    ])
  })

  it('requires review for updates, respects remote concurrent changes, and installs exactly the bytes used for Diff', async () => {
    let current = release()
    const api = await setup((request) => {
      if (request.kind === 'detail') return { skill: current }
      if (request.kind === 'ticket') return ticket(current)
      throw new Error('unexpected request')
    })
    const fetch = vi.fn(async () => new Response(Uint8Array.from(zip)))
    vi.stubGlobal('fetch', fetch)
    const request = (): { id: string; descriptor: string } => ({
      id: origin.skillId,
      descriptor: current.descriptor_sha256
    })
    expect(await api.execute({ action: 'install', ...request() })).toMatchObject({
      ok: true,
      value: { id: 'imported-digest-study' }
    })
    const installed = JSON.parse(
      await readFile(api.localFile('imported', '.source.json'), 'utf8')
    ).lab
    expect(installed).toMatchObject(orgSkillReceipt(origin, current))
    const disk = await api.catalog.withHostSkillRead('imported-digest-study', (skill) =>
      readInstalledOrgSkillDigest(skill, api.root)
    )
    expect(installed.installedContentSha256).toBe(disk)
    await api.catalog.setSkillEnabled({ id: 'imported-digest-study', enabled: false })
    current = release('1.2.4')
    expect(await api.execute({ action: 'install', ...request() })).toEqual({
      ok: false,
      error: 'review-required'
    })
    const preview = await api.value({ action: 'preview', ...request() })
    const confirm = { action: 'install', token: preview.token, ...request() } as const
    current = release('1.2.5')
    expect(await api.execute(confirm)).toEqual({ ok: false, error: 'version-changed' })
    const nextPreview = await api.value({ action: 'preview', ...request() })
    await writeFile(api.localFile('imported', 'SKILL.md'), manifest + '\nLocal change')
    expect(
      await api.execute({ action: 'install', token: nextPreview.token, ...request() })
    ).toEqual({ ok: false, error: 'version-changed' })
    expect(await readFile(api.localFile('imported', 'SKILL.md'), 'utf8')).toContain('Local change')

    const modified = await api.value({ action: 'preview', ...request() })
    expect(modified.localChanges).toBe('modified')
    expect(
      await api.execute({ action: 'install', token: modified.token, ...request() })
    ).toMatchObject({ ok: true })
    expect(fetch).toHaveBeenCalledTimes(4)
    expect((await api.catalog.listSkills())[0]).toMatchObject({
      id: 'imported-digest-study',
      enabled: false
    })
  })

  it('aborts requests on connection changes and discards late results and old renderer keys', async () => {
    let requestSignal: AbortSignal | undefined
    const api = await setup((request, incoming) => {
      if (request.kind !== 'categories') throw new Error('unexpected request')
      requestSignal = incoming
      return new Promise((resolve) =>
        incoming.addEventListener('abort', () =>
          resolve({ dictionary: { code: 'skill_category', items: [] } })
        )
      )
    })
    const pending = api.execute({ action: 'categories' })
    expect(requestSignal?.aborted).toBe(false)
    api.switchTo({ ...currentView, orgId: 'org_two' })
    expect(requestSignal?.aborted).toBe(true)
    expect(await pending).toEqual({ ok: false, error: 'cancelled' })
    expect(await api.execute({ action: 'categories' })).toEqual({ ok: false, error: 'cancelled' })
    expect(api.organizationSkill).toHaveBeenCalledTimes(1)
  })

  it('reports upload progress and discards an upload result after cancellation', async () => {
    const started = Promise.withResolvers<AbortSignal>()
    const api = await setup((request, uploadSignal) => {
      if (request.kind === 'list') return { items: [], total: 0, page: 1, page_size: 20 }
      if (request.kind !== 'publish') throw new Error('unexpected request')
      request.onProgress(12, request.archive.length)
      return new Promise((resolve) => {
        uploadSignal.addEventListener('abort', () => resolve({ skill: release() }), { once: true })
        started.resolve(uploadSignal)
      })
    })
    await api.catalog.createSkill({ name: 'digest-study', description: 'Local', body: '# local' })
    const prepared = await api.value({ action: 'prepare', localId: 'personal-digest-study' })
    const pending = api.execute({
      action: 'publish',
      token: prepared.token,
      confirmed: true,
      fields: { display_name: 'Digest', description: '', version: '1.0.0' }
    })
    const uploadSignal = await started.promise
    expect(await api.value({ action: 'progress', token: prepared.token })).toEqual({
      sent: 12,
      total: prepared.sizeBytes
    })
    expect(await api.value({ action: 'cancel', token: prepared.token })).toBe(true)
    expect(uploadSignal.aborted).toBe(true)
    expect(await pending).toEqual({ ok: false, error: 'cancelled' })
    expect(await api.value({ action: 'progress', token: prepared.token })).toBeNull()
  })

  it('supersedes an in-flight prepare call instead of failing with upload-busy', async () => {
    let calls = 0
    const firstStarted = Promise.withResolvers<AbortSignal>()
    const api = await setup((request, incoming) => {
      if (request.kind !== 'list') throw new Error('unexpected request')
      calls += 1
      if (calls === 1) {
        firstStarted.resolve(incoming)
        return new Promise((_resolve, reject) => {
          incoming.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return { items: [], total: 0, page: 1, page_size: 20 }
    })
    await api.catalog.createSkill({ name: 'digest-study', description: 'Local', body: '# local' })
    const first = api.execute({ action: 'prepare', localId: 'personal-digest-study' })
    const firstSignal = await firstStarted.promise
    const second = await api.execute({ action: 'prepare', localId: 'personal-digest-study' })
    expect(firstSignal.aborted).toBe(true)
    expect(await first).toEqual({ ok: false, error: 'cancelled' })
    expect(second).toMatchObject({ ok: true, value: { skillName: 'digest-study' } })
  })

  it('omits a default category and preserves a stopped category, updating only an existing matching receipt', async () => {
    let current: OrgSkillDetail | undefined
    const api = await setup((request) => {
      if (request.kind === 'list')
        return {
          items: current ? [current] : [],
          total: Number(Boolean(current)),
          page: 1,
          page_size: 20
        }
      if (request.kind === 'publish') {
        expect(request.fields).not.toHaveProperty('category')
        expect(
          extractZip(Buffer.from(request.archive)).map(({ relativePath }) => relativePath)
        ).toEqual(['SKILL.md'])
        const archive = Buffer.from(request.archive)
        current = release(
          request.fields.version,
          archive,
          orgSkillContentDigest(extractZip(archive))
        )
        return { skill: current }
      }
      throw new Error('unexpected request')
    })
    const fields = { display_name: 'Digest', description: '', version: '1.0.0' }
    await api.catalog.createSkill({ name: 'digest-study', description: 'Local', body: '# local' })
    await writeFile(api.localFile('personal', '.env'), 'hidden')
    const prepared = await api.value({ action: 'prepare', localId: 'personal-digest-study' })
    await api.value({ action: 'publish', token: prepared.token, fields, confirmed: true })
    await expect(readFile(api.localFile('personal', '.source.json'))).rejects.toMatchObject({
      code: 'ENOENT'
    })

    const previous = {
      ...orgSkillReceipt(origin, current!),
      installedContentSha256: '0'.repeat(64)
    }
    await writeFile(api.localFile('personal', '.source.json'), JSON.stringify({ lab: previous }))
    const updated = await api.value({ action: 'prepare', localId: 'personal-digest-study' })
    await api.value({
      action: 'publish',
      token: updated.token,
      confirmed: true,
      fields: {
        ...fields,
        version: '1.0.1',
        category: current!.category
      }
    })
    const disk = await api.catalog.withHostSkillRead('personal-digest-study', (skill) =>
      readInstalledOrgSkillDigest(skill, api.root)
    )
    expect(
      JSON.parse(await readFile(api.localFile('personal', '.source.json'), 'utf8')).lab
    ).toMatchObject({ ...orgSkillReceipt(origin, current!), installedContentSha256: disk })
  })

  it('detects remote updates for receipt-less personal skills by owner, digest and updated_at without writing receipts', async () => {
    let remoteSkill = release('1.2.4')
    const api = await setup((request) => {
      if (request.kind === 'list')
        return {
          items:
            !request.filters.name || request.filters.name === remoteSkill.skill_name
              ? [remoteSkill]
              : [],
          total: 1,
          page: 1,
          page_size: 20
        }
      if (request.kind === 'lookup') return { items: [] }
      throw new Error('unexpected request')
    })
    await api.catalog.createSkill({ name: 'digest-study', description: 'Local', body: '# local' })
    const localDigest = await api.catalog.withHostSkillRead('personal-digest-study', (skill) =>
      readInstalledOrgSkillDigest(skill, api.root)
    )
    const future = new Date(Date.now() + 60_000).toISOString()
    const past = new Date(Date.now() - 60_000).toISOString()

    // 1. Matching raw or exported content digest stays 'personal' even if updated_at is newer.
    remoteSkill = { ...release('1.2.4', zip, localDigest!), updated_at: future }
    expect(await api.value({ action: 'local' })).toMatchObject({
      'personal-digest-study': {
        share: 'update',
        status: { kind: 'personal', localId: 'personal-digest-study', remoteId: origin.skillId }
      }
    })
    const exportedDigest = await api.catalog.withHostSkillRead(
      'personal-digest-study',
      async (skill) => (await buildOrgSkillUpload(skill, api.root, signal)).contentSha256
    )
    expect(exportedDigest).not.toBe(localDigest)
    remoteSkill = { ...release('0.0.1', zip, exportedDigest!), updated_at: future }
    expect(await api.value({ action: 'local' })).toMatchObject({
      'personal-digest-study': {
        share: 'update',
        status: { kind: 'personal', localId: 'personal-digest-study', remoteId: origin.skillId }
      }
    })

    // 2. Different digest + newer remote updated_at surfaces an update in both local() and list().
    remoteSkill = { ...release('1.2.4', zip, 'f'.repeat(64)), updated_at: future }
    expect(await api.value({ action: 'local' })).toMatchObject({
      'personal-digest-study': {
        share: 'update',
        status: {
          kind: 'update',
          localId: 'personal-digest-study',
          localSource: 'personal',
          offeredVersion: '1.2.4',
          remoteId: origin.skillId
        }
      }
    })
    const listed = await api.value({ action: 'list', q: '', category: '', page: 1 })
    expect(listed.statuses[origin.skillId]).toMatchObject({
      kind: 'update',
      localId: 'personal-digest-study',
      localSource: 'personal',
      offeredVersion: '1.2.4',
      remoteId: origin.skillId
    })

    // 3. Different digest + older remote updated_at (local unpublished edit) does not alert.
    remoteSkill = { ...release('1.2.4', zip, 'f'.repeat(64)), updated_at: past }
    expect(await api.value({ action: 'local' })).toMatchObject({
      'personal-digest-study': {
        share: 'update',
        status: { kind: 'personal', localId: 'personal-digest-study', remoteId: origin.skillId }
      }
    })
    await expect(readFile(api.localFile('personal', '.source.json'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
  })

  it('uses the proxy-aware runtime fetch by default when downloading organization Skill archives', async () => {
    vi.mocked(netFetchStandard).mockClear()
    const current = release('1.2.3')
    vi.stubGlobal('fetch', async () => new Response(zip))
    await downloadOrgSkill(current, async () => ticket(current), signal)
    expect(netFetchStandard).toHaveBeenCalledTimes(1)
    expect(netFetchStandard).toHaveBeenCalledWith(
      ticket(current).url,
      expect.objectContaining({ credentials: 'omit', redirect: 'error' })
    )
  })

  it('blocks reviewed updates when hidden local files exist before preview or before install', async () => {
    const current = release('1.2.4')
    vi.stubGlobal('fetch', async () => new Response(zip))
    const api = await setup((request) => {
      if (request.kind === 'detail') return { skill: current }
      if (request.kind === 'ticket') return ticket(current)
      throw new Error('unexpected request')
    })
    await api.catalog.createSkill({ name: 'digest-study', description: 'Local', body: '# local' })
    await writeFile(api.localFile('personal', '.env'), 'SECRET=1')

    expect(
      await api.execute({
        action: 'preview',
        id: current.id,
        descriptor: current.descriptor_sha256
      })
    ).toEqual({ ok: false, error: 'hidden-files', files: ['.env'] })
    expect(await readFile(api.localFile('personal', '.env'), 'utf8')).toBe('SECRET=1')

    await rm(api.localFile('personal', '.env'))
    const preview = await api.value({
      action: 'preview',
      id: current.id,
      descriptor: current.descriptor_sha256
    })
    await writeFile(api.localFile('personal', '.env'), 'SECRET=2')

    expect(
      await api.execute({
        action: 'install',
        id: current.id,
        descriptor: current.descriptor_sha256,
        token: preview.token
      })
    ).toEqual({ ok: false, error: 'hidden-files', files: ['.env'] })
    expect(await readFile(api.localFile('personal', '.env'), 'utf8')).toBe('SECRET=2')
  })

  it('rebinds a removed organization receipt on explicit republish and binds imported Skills while preserving provenance', async () => {
    let publishedSkill: OrgSkillDetail | undefined
    let publishCount = 0
    const api = await setup((request) => {
      if (request.kind === 'list')
        return {
          items: publishedSkill ? [publishedSkill] : [],
          total: publishedSkill ? 1 : 0,
          page: 1,
          page_size: 20
        }
      if (request.kind === 'lookup')
        return {
          items:
            publishedSkill && request.ids.includes(publishedSkill.id)
              ? [
                  {
                    ...publishedSkill,
                    owner_id: publishedSkill.owner.id
                  }
                ]
              : []
        }
      if (request.kind === 'publish') {
        publishCount += 1
        const archive = Buffer.from(request.archive)
        publishedSkill = {
          ...release(request.fields.version, archive, orgSkillContentDigest(extractZip(archive))),
          id: publishCount === 1 ? 'skl_first' : 'skl_rebound'
        }
        return { skill: publishedSkill }
      }
      throw new Error('unexpected request')
    })

    // Case A: Imported skill from GitHub preserves url/signature and binds lab receipt on share.
    const importedDir = api.localFile('imported', '.')
    await mkdir(importedDir, { recursive: true })
    await writeFile(join(importedDir, 'SKILL.md'), manifest)
    await writeFile(
      join(importedDir, '.source.json'),
      JSON.stringify({ url: 'https://github.com/example/repo', signature: 'sig_orig' })
    )
    const importedPrepared = await api.value({
      action: 'prepare',
      localId: 'imported-digest-study'
    })
    await api.value({
      action: 'publish',
      token: importedPrepared.token,
      confirmed: true,
      fields: { display_name: 'Digest', description: '', version: '1.0.0' }
    })
    const importedMarker = JSON.parse(await readFile(join(importedDir, '.source.json'), 'utf8'))
    expect(importedMarker).toMatchObject({
      url: 'https://github.com/example/repo',
      signature: 'sig_orig',
      lab: { skillId: 'skl_first', version: '1.0.0' }
    })
    expect(await api.value({ action: 'local' })).toMatchObject({
      'imported-digest-study': {
        share: 'update',
        status: { kind: 'installed', remoteId: 'skl_first' }
      }
    })

    // Case B: Removed release is explicitly republished and rebinds receipt to the new skillId.
    publishedSkill = undefined
    expect(await api.value({ action: 'local' })).toMatchObject({
      'imported-digest-study': { share: 'share', status: { kind: 'removed' } }
    })
    const republishPrepared = await api.value({
      action: 'prepare',
      localId: 'imported-digest-study'
    })
    await api.value({
      action: 'publish',
      token: republishPrepared.token,
      confirmed: true,
      fields: { display_name: 'Digest', description: '', version: '1.0.1' }
    })
    const reboundMarker = JSON.parse(await readFile(join(importedDir, '.source.json'), 'utf8'))
    expect(reboundMarker.lab).toMatchObject({ skillId: 'skl_rebound', version: '1.0.1' })
    const listed = await api.value({ action: 'list', q: '', category: '', page: 1 })
    expect(listed.statuses['skl_rebound']).toMatchObject({ kind: 'installed' })
  })
})
