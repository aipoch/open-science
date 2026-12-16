import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { PrismaClient } from '@prisma/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { literatureItemInputSchema } from '@aipoch/literature-library/contracts'
import { LiteratureCitationStyleLibrary } from '@aipoch/literature-citations/styles'
import {
  literatureOverviewSource,
  type LiteratureOverview,
  type LiteratureOverviewResult
} from '../../shared/literature-overview'
import type { TeamView } from '../../shared/team'
import { buildTeamConnectionKey } from '../../shared/team-cases'
import type {
  TeamLiteratureAttachment,
  TeamLiteratureItemDetail,
  TeamLiteratureSummary
} from '../../shared/team-literature'
import { migrateApplicationDatabase } from '../database/migration-service'
import { createProjectDbClient } from '../projects/prisma-client'
import { fetchTeamLiteratureBlob, TeamApi } from '../settings/team-api'
import { ContentRepository } from '../storage/content-repository'
import { LiteratureCatalog } from './catalog'
import { JournalAttributes } from './journal-attributes'
import { LiteratureOverviewService, LiteratureOverviewStore } from './overview'
import { digest, replaceTeamCacheFile } from './team-files'
import { toLocalLiteratureItem, toSharedLiteratureItem } from './team-metadata'
import { TeamLiteratureService, buildTeamLiteratureScopeKey } from './team-service'

const serverUrl = 'https://team.example.test'
const timestamp = '2026-12-08T12:00:00Z'
const org = 'organization_001'
const itemId = 'literature_001'
const signedIn: TeamView = {
  state: 'authenticated',
  serverUrl,
  orgId: org,
  accountId: 'account_001'
}
const person = { id: 'account_001', display_name: 'Team member' }
const json = (data: unknown, status = 200): Response => Response.json(data, { status })
const emptySummary: TeamLiteratureSummary = {
  quota_bytes: 1024,
  used_bytes: 0,
  max_attachment_bytes: 256,
  active_item_count: 0,
  trash_item_count: 0,
  collections: [],
  journal_datasets: [],
  citation_styles: []
}
const detail = (): TeamLiteratureItemDetail => ({
  item: {
    id: itemId,
    title: 'Shared bibliography',
    itemType: 'book',
    abstract: '',
    issued_text: '',
    issued_year: null,
    container_title: '',
    short_title: '',
    language: '',
    rights: '',
    url: '',
    accessed_at: null,
    citation_key: null,
    extra: '',
    creators: [],
    identifiers: [],
    collection_ids: [],
    type_fields: {},
    metadata_revision: 1,
    status: 'active',
    deleted_at: null,
    created_at: timestamp,
    updated_at: timestamp
  },
  owner: person,
  updated_by: person,
  user_state: {
    reading_status: 'read',
    rating: 5,
    personal_note: 'Team-only note',
    updated_at: timestamp
  },
  has_pdf: false,
  has_overview: false,
  retracted: false,
  can_delete: true,
  attachments: [],
  sources: [],
  publication_check: {},
  journal_binding: null,
  overviews: {}
})

function asset(bytes: Uint8Array | string): { sha256: string; size_bytes: number } {
  return { sha256: digest(bytes), size_bytes: Buffer.byteLength(bytes) }
}

function attachmentFor(bytes: string): TeamLiteratureAttachment {
  return {
    id: 'attachment_001',
    kind: 'supplement',
    title: 'Supplement',
    filename: 'supplement.txt',
    content_type: 'text/plain',
    page_count: null,
    created_at: timestamp,
    ...asset(bytes)
  }
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release()
})

async function fixture(
  fetch: typeof globalThis.fetch,
  download?: typeof globalThis.fetch
): Promise<{
  root: string
  db: PrismaClient
  service: TeamLiteratureService
  catalog: LiteratureCatalog
  journals: JournalAttributes
  citationStyles: LiteratureCitationStyleLibrary
  overviews: LiteratureOverviewStore
  contentRepository: ContentRepository
  changed: ReturnType<typeof vi.fn>
  changeView: (view: TeamView) => void
}> {
  const root = await mkdtemp(join(tmpdir(), 'team-literature-service-'))
  const db: PrismaClient = createProjectDbClient(root)
  cleanup.push(async () => {
    await db.$disconnect()
    await rm(root, { recursive: true, force: true })
  })
  await migrateApplicationDatabase(db)
  let view = signedIn
  const api = new TeamApi({ fetch })
  const contentRepository = new ContentRepository({
    storageRoot: root,
    getClient: async () => db,
    references: {
      findReferencedIds: async () => new Set<string>(),
      hasReferences: async () => false
    }
  })
  const catalog = new LiteratureCatalog(async () => db, undefined, contentRepository)
  const journals = new JournalAttributes(
    async () => db,
    undefined,
    () => service.getActiveTeamScopeKey()
  )
  const changed = vi.fn()
  const overviews = new LiteratureOverviewStore(
    () => join(root, 'study-snapshots'),
    () => service.getActiveTeamScopeKey()
  )
  const citationStyles = new LiteratureCitationStyleLibrary(join(root, 'local-styles'), {
    getTeamStylesDir: () => service.getActiveTeamStylesDir()
  })
  const uploadsDir = join(root, 'uploads')
  const service = new TeamLiteratureService({
    teamAccountOwner: {
      getView: () => view,
      teamLiterature: (request, signal) =>
        api.teamLiterature(serverUrl, 'test-token', request, signal)
    },
    getPrismaClient: async () => db,
    getStorageRoot: () => root,
    literatureCatalog: catalog,
    journalAttributes: journals,
    citationStyles,
    overviews,
    contentRepository,
    uploads: {
      resolveManagedUploadPath: async ({ path }) => {
        const resolved = resolve(path)
        const prefix = resolve(uploadsDir) + sep
        if (!resolved.startsWith(prefix)) throw new Error('outside managed uploads')
        return resolved
      }
    },
    onChanged: changed,
    download: (url, signal, activeServerUrl) =>
      fetchTeamLiteratureBlob(url, signal, activeServerUrl, download)
  })
  service.handleTeamViewChanged()
  cleanup.push(
    () => journals.dispose(),
    () => service.dispose()
  )
  return {
    root,
    db,
    service,
    catalog,
    journals,
    citationStyles,
    overviews,
    contentRepository,
    changed,
    changeView: (next: TeamView) => {
      view = next
      service.handleTeamViewChanged()
    }
  }
}

describe('Team literature service', () => {
  it('shares bibliographic fields and sanitized sources, probes by digest, and resumes without duplicate attachments', async () => {
    const bytes = 'Purchased supplement placeholder'
    const attachment = attachmentFor(bytes)
    const remote = detail()
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/items')) {
        const payload = JSON.parse(String(init?.body))
        expect(payload.item).toMatchObject({ title: 'Personal bibliography', itemType: 'book' })
        expect(payload.sources).toEqual([
          {
            provider: 'index',
            rawMetadata: { fields: [{ publicKey: 'shared value' }] }
          }
        ])
        expect(String(init?.body)).not.toMatch(
          /private|personalNote|readingStatus|rating|annotation/iu
        )
        return json({ ...remote, reused: remote.attachments.length > 0 }, 201)
      }
      if (new Headers(init?.headers).get('content-type') === 'application/json') {
        expect(JSON.parse(String(init?.body))).toMatchObject({
          kind: 'attachment',
          item_id: itemId,
          sha256: digest(bytes)
        })
        return json({ error: { code: 'BLOB_NOT_FOUND' } }, 409)
      }
      const multipart = await new Response(init?.body, { headers: init?.headers }).formData()
      expect(await (multipart.get('file') as File).text()).toBe(bytes)
      expect(multipart.get('provenance')).toBeNull()
      remote.attachments = [attachment]
      return json({ attachment, instant: false }, 201)
    })
    const { service, catalog, contentRepository, db, root } = await fixture(fetch)
    const local = literatureItemInputSchema.parse({
      itemType: 'book',
      title: 'Personal bibliography',
      personalNote: 'private text',
      rating: 4,
      typeFields: { reading_status: 'private state', edition: 'first' }
    })
    const {
      itemIds: [localItemId]
    } = await catalog.importLinkedItem(
      local,
      [
        {
          provider: 'index',
          rawMetadata: {
            fields: [{ publicKey: 'shared value', Pdf_Annotations: ['private markup'], rating: 5 }]
          }
        }
      ],
      async () => {}
    )
    const path = join(root, attachment.filename)
    await writeFile(path, bytes)
    await contentRepository.withPublishedContent(
      { sourcePath: path, contentType: 'text/plain' },
      (content) =>
        catalog.attachContent({
          itemId: localItemId,
          contentBlobId: content.id,
          kind: attachment.kind,
          title: attachment.title,
          filename: attachment.filename,
          contentType: attachment.content_type,
          sizeBytes: attachment.size_bytes,
          checksum: digest(bytes)
        })
    )
    const request = {
      action: 'shareFromLocal',
      localItemIds: [localItemId],
      includeAttachments: true
    } as const
    await expect(
      service.execute({ ...request, localItemIds: [localItemId] })
    ).resolves.toMatchObject({
      ok: true,
      data: { items: [{ localItemId, remoteItemId: itemId, attachmentsUploaded: 1 }] }
    })
    await expect(
      service.execute({ ...request, localItemIds: [localItemId] })
    ).resolves.toMatchObject({
      ok: true,
      data: { items: [{ reused: true, attachmentsUploaded: 0 }] }
    })
    expect(fetch).toHaveBeenCalledTimes(4)
    await expect(db.teamLiteratureLocalLink.findFirst()).resolves.toMatchObject({
      teamScopeKey: buildTeamLiteratureScopeKey(serverUrl, org),
      remoteItemId: itemId,
      localItemId
    })
    expect((await catalog.get(localItemId))?.item.personalNote).toBe('private text')
  })

  it('materializes concurrent requests once, links a project and syncs without replacing personal state', async () => {
    const remote = detail()
    const payload = 'Supplement bytes'
    const attachment = attachmentFor(payload)
    remote.attachments.push(attachment)
    const download = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' })
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
      return new Response(payload)
    })
    const fetch: typeof globalThis.fetch = async (url) =>
      new URL(String(url)).pathname.endsWith('/downloads')
        ? json({
            ...asset(payload),
            url: 'https://assets.example.test/file?signature=temporary',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            filename: attachment.filename
          })
        : json(remote)
    const { service, catalog, db } = await fixture(fetch, download)
    const project = await db.project.create({ data: { name: 'Current project' } })
    const request = {
      action: 'materializeToLocal' as const,
      itemId,
      projectId: project.id,
      includeAttachments: true
    }
    const [first, repeat] = await Promise.all([service.execute(request), service.execute(request)])
    if (!first.ok) throw new Error('Materialize failed: ' + first.error)
    expect(first.data).toMatchObject({ created: true, synced: false, syncedMetadataRevision: 1 })
    const { localItemId } = first.data
    expect(repeat).toMatchObject({ ok: true, data: { created: false, localItemId } })
    expect(download).toHaveBeenCalledTimes(1)
    const local = (await catalog.get(localItemId))!
    expect(local).toMatchObject({
      projectIds: [project.id],
      readingStatus: 'unread',
      item: { rating: 0, personalNote: '' },
      attachments: [{ title: 'Supplement', versions: [{ filename: 'supplement.txt' }] }]
    })
    await catalog.transact({
      kind: 'update-item',
      itemId: localItemId,
      expectedMetadataRevision: local.metadataRevision,
      item: { ...local.item, personalNote: 'Local-only note', rating: 3 }
    })
    remote.item.metadata_revision = 2
    remote.item.title = 'Revised remote title'
    await expect(service.execute({ action: 'get', itemId })).resolves.toMatchObject({
      ok: true,
      data: {
        cachedAttachmentIds: [attachment.id],
        localLink: { localItemId, syncedMetadataRevision: 1, hasRemoteUpdate: true }
      }
    })
    await expect(service.execute({ ...request, syncIfOutdated: true })).resolves.toMatchObject({
      ok: true,
      data: { localItemId, created: false, synced: true, syncedMetadataRevision: 2 }
    })
    expect((await catalog.get(localItemId))?.item).toMatchObject({
      title: 'Revised remote title',
      personalNote: 'Local-only note',
      rating: 3
    })
    expect(await db.literatureItem.count()).toBe(1)
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('syncs shared AI overviews, preserves their language and PDF evidence, and keeps local results', async () => {
    const remote = detail()
    const shareKey = 'local:sharer_001:4'
    const pdf = '%PDF-1.7 test content'
    const attachment: TeamLiteratureAttachment = {
      ...attachmentFor(pdf),
      kind: 'fullText',
      title: 'Paper',
      filename: 'paper.pdf',
      content_type: 'application/pdf'
    }
    remote.attachments = [attachment]
    type SharedView = NonNullable<TeamLiteratureItemDetail['overviews']>[string]
    const view = (
      language: string,
      sections: LiteratureOverview['sections'],
      updatedAt = timestamp
    ): SharedView => ({
      source_key: 'local:sharer_001:4',
      language,
      coverage: 'passages',
      attachment_id: attachment.id,
      model: 'team-model',
      sections,
      author: person,
      updated_at: updatedAt
    })
    const results = (value: string): LiteratureOverview['sections'] => ({
      question: null,
      population: null,
      methods: null,
      results: value,
      limitations: null
    })
    remote.has_overview = true
    remote.overviews = {
      [shareKey + ':zh-Hans']: {
        ...view('zh-Hans', results('Shared finding')),
        mind_map: {
          question: [
            {
              label: 'Shared question',
              detail: 'The question reported by the shared overview.',
              evidence: { kind: 'abstract', quote: 'A shared overview asks one bounded question.' }
            }
          ],
          population: [],
          methods: [],
          results: [],
          limitations: []
        }
      },
      // A non-text entry must not mask a usable copy in another language.
      [shareKey + ':en']: {
        ...view('en', results('Unreadable shape')),
        sections: [1]
      }
    }
    const fetch: typeof globalThis.fetch = async (url) =>
      new URL(String(url)).pathname.endsWith('/downloads')
        ? json({
            ...asset(pdf),
            url: 'https://assets.example.test/paper.pdf',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            filename: attachment.filename
          })
        : json(remote)
    const download = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response(pdf))
    const { service, catalog, db, overviews } = await fixture(fetch, download)
    const saved = await service.execute({ action: 'materializeToLocal', itemId })
    if (!saved.ok) throw new Error('Materialize failed: ' + saved.error)
    const { localItemId } = saved.data
    const read = async (language: string): Promise<LiteratureOverviewResult> => {
      const local = await catalog.get(localItemId)
      if (!local) throw new Error('Saved reference missing')
      return new LiteratureOverviewService({
        store: overviews,
        catalog: { get: (id) => catalog.get(id) },
        reader: {
          classificationEvidence: async () => ({ coverage: 'unavailable' as const, passages: [] })
        },
        infer: async () => ({ text: '', model: 'unused' })
      }).run({
        mode: 'read',
        includeShared: true,
        itemId: localItemId,
        expectedSourceKey: literatureOverviewSource(local).key,
        language
      })
    }
    await expect(read('zh-Hans')).resolves.toMatchObject({
      coverage: 'passages',
      sharedLanguage: 'zh-Hans',
      model: 'team-model',
      sections: results('Shared finding'),
      mindMap: { question: [{ label: 'Shared question', evidence: { kind: 'abstract' } }] }
    })
    const fallback = await read('en')
    expect(fallback).toMatchObject({
      sharedLanguage: 'zh-Hans',
      sections: results('Shared finding')
    })
    expect(fallback).not.toHaveProperty('attachmentVersionId')

    // No metadata revision changed. A new shared result still syncs along with the PDF.
    remote.overviews = {
      [shareKey + ':zh-Hans']: view('zh-Hans', results('Older finding')),
      'local:sharer_002:4:zh-Hans': {
        ...view('zh-Hans', results('Revised finding'), '2026-12-08T13:00:00Z'),
        source_key: 'local:sharer_002:4',
        mind_map: ['Invalid optional data']
      },
      [shareKey + ':en']: {
        ...view('en', results('English finding')),
        coverage: { label: 'Full article' },
        model: { name: 'team-model' },
        sections: ['English finding', 'Another paragraph']
      }
    }
    const sync = {
      action: 'materializeToLocal' as const,
      itemId,
      syncIfOutdated: true,
      includeAttachments: true
    }
    vi.spyOn(overviews, 'replaceShared').mockRejectedValueOnce(new Error('Write failed'))
    await expect(service.execute(sync)).resolves.toMatchObject({ ok: false })
    await expect(service.execute(sync)).resolves.toMatchObject({
      ok: true,
      data: { localItemId, created: false, synced: false }
    })
    expect(download).toHaveBeenCalledTimes(1)
    expect(await db.literatureItem.count()).toBe(1)
    const pdfVersion = (await catalog.get(localItemId))?.attachments[0].versions[0]
    expect(pdfVersion).toBeDefined()
    const revised = await read('zh-Hans')
    expect(revised).toMatchObject({
      sections: results('Revised finding'),
      attachmentVersionId: pdfVersion?.id
    })
    expect(revised).not.toHaveProperty('mindMap')
    await expect(read('en')).resolves.toMatchObject({
      sharedLanguage: 'en',
      sharedSections: [{ text: 'English finding' }, { text: 'Another paragraph' }]
    })

    // A result generated on this device is kept ahead of a newer shared copy.
    const generated = await catalog.get(localItemId)
    if (!generated) throw new Error('Saved reference missing')
    const sourceKey = literatureOverviewSource(generated).key
    await overviews.write(
      { itemId: localItemId, expectedSourceKey: sourceKey, language: 'zh-Hans' },
      {
        sourceKey,
        coverage: 'abstract',
        model: 'local-model',
        sections: results('Generated here')
      }
    )
    remote.overviews = {
      [shareKey + ':zh-Hans']: view('zh-Hans', results('Latest finding'), '2026-12-08T14:00:00Z')
    }
    await expect(service.execute({ action: 'materializeToLocal', itemId })).resolves.toMatchObject({
      ok: true
    })
    await expect(read('zh-Hans')).resolves.toMatchObject({
      model: 'local-model',
      sections: results('Generated here')
    })

    // A team metadata change moves the local source key; the shared copy follows it.
    remote.item.metadata_revision = 2
    await expect(
      service.execute({ action: 'materializeToLocal', itemId, syncIfOutdated: true })
    ).resolves.toMatchObject({ ok: true, data: { synced: true } })
    await expect(read('zh-Hans')).resolves.toMatchObject({
      model: 'team-model',
      sections: results('Latest finding')
    })
    remote.overviews = {
      [shareKey + ':zh-Hans']: {
        ...view('zh-Hans', results('Unreadable shape')),
        sections: [{ unrelated: 1 }]
      }
    }
    await expect(service.execute(sync)).resolves.toMatchObject({ ok: true })
    await expect(read('zh-Hans')).resolves.toMatchObject({ sections: results('Latest finding') })

    // When the remote overview is authoritatively cleared, remove the cached shared copy.
    remote.has_overview = false
    remote.overviews = {}
    await expect(service.execute(sync)).resolves.toMatchObject({ ok: true })
    await expect(read('zh-Hans')).resolves.toMatchObject({ issue: 'not-generated' })
  })

  it('scopes shared AI overviews to the active team and removes cached copies on permanent delete', async () => {
    const itemId = 'item_shared_scope'
    const base = detail()
    const remote: TeamLiteratureItemDetail = {
      ...base,
      item: { ...base.item, id: itemId },
      has_overview: true,
      overviews: {
        'local:sharer:1:zh-Hans': {
          source_key: 'local:sharer:1',
          language: 'zh-Hans',
          coverage: 'abstract',
          model: 'team-model',
          sections: {
            question: null,
            population: null,
            methods: null,
            results: 'Org A shared overview',
            limitations: null
          },
          author: person,
          updated_at: '2026-12-08T12:00:00Z'
        }
      }
    }
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/summary')) {
        return json({
          quota_bytes: 1024,
          used_bytes: 0,
          max_attachment_bytes: 1024,
          active_item_count: 0,
          trash_item_count: 0,
          collections: [],
          journal_datasets: [],
          citation_styles: []
        })
      }
      if (path.endsWith('/items')) return json({ total: 0, page: 1, page_size: 20, items: [] })
      if (init?.method === 'DELETE' && path.endsWith('/items/' + itemId)) return json({})
      return json(remote)
    }
    const { service, catalog, overviews, changeView } = await fixture(fetch)
    const saved = await service.execute({ action: 'materializeToLocal', itemId })
    if (!saved.ok) throw new Error('Materialize failed: ' + saved.error)
    const { localItemId } = saved.data
    const read = async (): Promise<LiteratureOverviewResult> => {
      const local = await catalog.get(localItemId)
      if (!local) throw new Error('Saved reference missing')
      return new LiteratureOverviewService({
        store: overviews,
        catalog: { get: (id) => catalog.get(id) },
        reader: {
          classificationEvidence: async () => ({ coverage: 'unavailable' as const, passages: [] })
        },
        infer: async () => ({ text: '', model: 'unused' })
      }).run({
        mode: 'read',
        includeShared: true,
        itemId: localItemId,
        expectedSourceKey: literatureOverviewSource(local).key,
        language: 'zh-Hans'
      })
    }

    await expect(read()).resolves.toMatchObject({
      sections: { results: 'Org A shared overview' }
    })

    // Switching to another org or signing out must not expose Org A's cached shared overview.
    changeView({
      state: 'authenticated',
      serverUrl,
      orgId: 'org_other',
      accountId: 'account_001'
    })
    await expect(read()).resolves.toMatchObject({ issue: 'not-generated' })
    changeView({ state: 'signedOut', serverUrl })
    await expect(read()).resolves.toMatchObject({ issue: 'not-generated' })

    // Switching back restores access until the remote item is permanently deleted.
    changeView(signedIn)
    await expect(read()).resolves.toMatchObject({
      sections: { results: 'Org A shared overview' }
    })
    await expect(
      service.execute({ action: 'delete', itemId, permanent: true })
    ).resolves.toMatchObject({ ok: true })
    await expect(read()).resolves.toMatchObject({ issue: 'not-generated' })
  })

  it.each([false, true])(
    'keeps saved metadata when a shared item is reimported (permanent: %s)',
    async (permanent) => {
      const remote = detail()
      const provider = { provider: 'pubmed', externalId: '12345', rawMetadata: {} }
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        if (init?.method === 'POST') {
          const payload = JSON.parse(String(init.body))
          expect(payload.duplicate_policy).toBe('update-existing')
          expect(payload.item).toMatchObject({
            container_title: 'Journal of Testing',
            issued_text: '2025-01-02',
            creators: [
              { creatorType: 'author', nameMode: 'person', givenName: 'Alex', familyName: 'Chen' }
            ],
            identifiers: expect.arrayContaining([
              { scheme: 'pmid', value: '12345', isPrimary: true }
            ]),
            type_fields: { volume: '10' }
          })
          remote.item = {
            ...remote.item,
            ...payload.item,
            collection_ids: [],
            metadata_revision: 2
          }
          remote.sources = payload.sources
          return json({ ...remote, reused: true, metadata_updated: true })
        }
        return json(remote)
      }
      const { catalog, service } = await fixture(fetch)
      const previous = literatureItemInputSchema.parse({
        itemType: 'journalArticle',
        title: 'Test paper',
        containerTitle: 'J Test',
        identifiers: [{ scheme: 'doi', value: '10.1234/test' }]
      })
      const {
        itemIds: [localItemId]
      } = await catalog.importItems([previous])
      const local = await catalog.get(localItemId)
      if (!local) throw new Error('Original reference missing')
      const corrected = literatureItemInputSchema.parse({
        ...previous,
        containerTitle: 'Journal of Testing',
        issuedText: '2025-01-02',
        issuedYear: 2025,
        creators: [
          { creatorType: 'author', nameMode: 'person', givenName: 'Alex', familyName: 'Chen' }
        ],
        identifiers: [...previous.identifiers, { scheme: 'pmid', value: '12345', isPrimary: true }],
        typeFields: { volume: '10' }
      })
      const saved = await catalog.applyMetadata({
        itemId: localItemId,
        expectedMetadataRevision: local.metadataRevision,
        item: corrected,
        source: provider
      })
      await expect(
        service.execute({
          action: 'shareFromLocal',
          localItemIds: [localItemId],
          duplicatePolicy: 'update-existing'
        })
      ).resolves.toMatchObject({
        ok: true,
        data: { items: [{ remoteItemId: itemId, metadataUpdated: true }] }
      })
      await catalog.transact({
        kind: 'set-item-lifecycle',
        itemIds: [localItemId],
        state: 'deleted'
      })
      if (permanent)
        await catalog.transact({ kind: 'delete-items-permanently', itemIds: [localItemId] })
      const imported = await service.execute({ action: 'materializeToLocal', itemId })
      if (!imported.ok) throw new Error('Reimport failed: ' + imported.error)
      expect(imported.data.localItemId).not.toBe(localItemId)
      expect((await catalog.get(imported.data.localItemId))?.item).toEqual(saved.item)
      expect(await catalog.sources(imported.data.localItemId)).toContainEqual(
        expect.objectContaining(provider)
      )
    }
  )

  it('rejects expired download tickets before contacting the blob store', async () => {
    const remote = detail()
    const payload = 'expired bytes'
    const attachment = attachmentFor(payload)
    remote.attachments = [attachment]
    const download = vi.fn<typeof globalThis.fetch>(async () => new Response(payload))
    const { service } = await fixture(
      async (url) =>
        new URL(String(url)).pathname.endsWith('/downloads')
          ? json({
              ...asset(payload),
              url: 'https://assets.example.test/file',
              expires_at: new Date(Date.now() - 1000).toISOString(),
              filename: attachment.filename
            })
          : json(remote),
      download
    )
    const result = await service.execute({
      action: 'ensureAttachmentCached',
      itemId,
      attachmentId: attachment.id
    })
    expect(download).not.toHaveBeenCalled()
    expect(result).toEqual({ ok: false, error: 'timeout' })
  })

  it('rejects corrupt downloads without publishing a cache file and reuses only verified bytes', async () => {
    const remote = detail()
    const payload = 'Good bytes'
    const attachment = attachmentFor(payload)
    remote.attachments = [attachment]
    const download = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('Fake bytes'))
      .mockResolvedValueOnce(new Response(payload))
      .mockResolvedValueOnce(new Response(payload))
    const fetch: typeof globalThis.fetch = async (url) =>
      new URL(String(url)).pathname.endsWith('/downloads')
        ? json({
            ...asset(payload),
            url: 'https://assets.example.test/file',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            filename: attachment.filename
          })
        : json(remote)
    const { service, root } = await fixture(fetch, download)
    const request = {
      action: 'ensureAttachmentCached' as const,
      itemId,
      attachmentId: attachment.id
    }
    await expect(service.execute(request)).resolves.toEqual({
      ok: false,
      error: 'invalid-download'
    })
    const directory = join(
      root,
      'team-literature',
      buildTeamLiteratureScopeKey(serverUrl, org),
      'blobs'
    )
    expect(await readdir(directory)).toEqual([])
    const path = join(directory, digest(payload))
    await expect(service.execute(request)).resolves.toMatchObject({
      ok: true,
      data: { filePath: path }
    })
    await service.execute(request)
    expect(download).toHaveBeenCalledTimes(2)
    await writeFile(path, 'Fake bytes')
    await expect(service.execute(request)).resolves.toMatchObject({ ok: true })
    expect(await readFile(path, 'utf8')).toBe(payload)
    expect(download).toHaveBeenCalledTimes(3)
  })

  it('rejects loopback HTTP download tickets when the team server uses HTTPS and allows them for HTTP loopback servers', async () => {
    const remote = detail()
    const payload = 'Loopback check bytes'
    const attachment = attachmentFor(payload)
    remote.attachments = [attachment]
    const download = vi.fn<typeof globalThis.fetch>(async () => new Response(payload))
    const fetch: typeof globalThis.fetch = async (url) => {
      if (String(url).includes('/downloads')) {
        return json({
          ...asset(payload),
          url: 'http://127.0.0.1:19000/blob?signature=local',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          filename: 'paper.pdf'
        })
      }
      return json(remote)
    }
    const { service, changeView } = await fixture(fetch, download)

    await expect(
      service.execute({ action: 'ensureAttachmentCached', itemId, attachmentId: attachment.id })
    ).resolves.toEqual({ ok: false, error: 'invalid-download' })
    expect(download).not.toHaveBeenCalled()

    changeView({
      ...signedIn,
      serverUrl: 'http://127.0.0.1:18082'
    })
    await expect(
      service.execute({ action: 'ensureAttachmentCached', itemId, attachmentId: attachment.id })
    ).resolves.toMatchObject({ ok: true, data: { sha256: attachment.sha256 } })
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('replaces existing stale cache files compatibly when Windows rename reports EEXIST or transient locks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'team-cache-replace-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const target = join(dir, 'cached-blob')
    const staged = join(dir, 'cached-blob.tmp')
    await writeFile(target, 'corrupt-bytes')
    await writeFile(staged, 'verified-bytes')

    let attempts = 0
    const removed: string[] = []
    const synced: string[] = []
    await replaceTeamCacheFile(staged, target, {
      wait: async () => undefined,
      syncFile: async (path) => {
        synced.push('file:' + path)
      },
      syncDirectory: async (path) => {
        synced.push('dir:' + path)
      },
      rm: async (path, options) => {
        removed.push(path)
        await rm(path, options)
      },
      rename: async (source, destination) => {
        attempts += 1
        if (attempts === 1) {
          const error = Object.assign(new Error('locked'), { code: 'EBUSY' })
          throw error
        }
        if (attempts === 2) {
          const error = Object.assign(new Error('exists'), { code: 'EEXIST' })
          throw error
        }
        const { rename: fsRename } = await import('node:fs/promises')
        await fsRename(source, destination)
      }
    })

    expect(attempts).toBe(3)
    expect(removed).toEqual([target])
    expect(synced).toEqual(['file:' + staged, 'dir:' + dir])
    expect(await readFile(target, 'utf8')).toBe('verified-bytes')
  })

  it.each([
    ['review', 'journalArticle'],
    ['standard', 'document']
  ] as const)(
    'round-trips local %s itemType through team %s metadata without leaking internal typeFields',
    (localType, wireType) => {
      const input = literatureItemInputSchema.parse({
        title: `Local ${localType} reference`,
        itemType: localType,
        typeFields: { volume: '12' }
      })
      const shared = toSharedLiteratureItem(input, undefined)
      expect(shared.itemType).toBe(wireType)
      expect(shared.type_fields).toMatchObject({
        volume: '12',
        openScienceLocalItemType: localType
      })

      const remote = detail()
      remote.item = {
        ...remote.item,
        itemType: shared.itemType,
        title: shared.title,
        type_fields: shared.type_fields ?? {}
      }

      const materialized = toLocalLiteratureItem(remote)
      expect(materialized.itemType).toBe(localType)
      expect(materialized.typeFields).toEqual({ volume: '12' })

      // Respect an explicit remote type change away from the mapped wire type.
      const reclassified = toLocalLiteratureItem({
        ...remote,
        item: { ...remote.item, itemType: 'book' }
      })
      expect(reclassified.itemType).toBe('book')
      expect(reclassified.typeFields).toEqual({ volume: '12' })

      // Legacy remote records without the marker still preserve existing local type on sync.
      const legacyRemote = {
        ...remote,
        item: { ...remote.item, type_fields: { volume: '12' } }
      }
      expect(toLocalLiteratureItem(legacyRemote, input).itemType).toBe(localType)
    }
  )

  it('cancels outstanding requests and hides links and styles on account or organization changes', async () => {
    const remote = detail()
    let release: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async (_url, init) => {
        release()
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
      })
      .mockImplementation(async () => json(remote))
    const { service, db, changed, changeView } = await fixture(fetch)
    const firstDir = service.getActiveTeamStylesDir()
    const local = await db.literatureItem.create({
      data: { itemType: 'book', title: 'Locally linked' }
    })
    await db.teamLiteratureLocalLink.create({
      data: {
        teamScopeKey: buildTeamLiteratureScopeKey(serverUrl, org),
        remoteItemId: itemId,
        localItemId: local.id
      }
    })
    const connectionKey = buildTeamConnectionKey(signedIn)
    const pending = service.execute({ action: 'summary', connectionKey })
    await started
    changeView({ ...signedIn, accountId: 'account_002' })
    await expect(pending).resolves.toEqual({ ok: false, error: 'cancelled' })
    expect(service.getActiveTeamStylesDir()).toBe(firstDir)
    await expect(service.execute({ action: 'get', itemId, connectionKey })).resolves.toEqual({
      ok: false,
      error: 'cancelled'
    })

    changeView({ ...signedIn, orgId: 'organization_002' })
    const result = await service.execute({ action: 'get', itemId })
    expect(result).toMatchObject({ ok: true, data: { cachedAttachmentIds: [] } })
    if (result.ok) expect(result.data.localLink).toBeUndefined()
    expect(service.getActiveTeamStylesDir()).not.toBe(firstDir)
    changeView({ state: 'signedOut', serverUrl })
    expect(service.getActiveTeamStylesDir()).toBeNull()
    await expect(service.execute({ action: 'summary' })).resolves.toEqual({
      ok: false,
      error: 'unavailable'
    })
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it('syncs journal bundles and inline CSL, removes missing resources and preserves other scopes', async () => {
    const timestampFields = { created_at: timestamp, updated_at: timestamp }
    const fields = [{ id: 'score', label: 'Score', kind: 'number', colors: {}, visible: true }]
    const bundle = gzipSync(
      JSON.stringify({
        format: 'open-science-journals',
        version: 1,
        dataset: { source: 'Journal metrics', year: 2031, fields },
        rows: [
          { row: 1, name: 'Imaginary Studies', issns: [], aliases: [], values: { score: '5' } }
        ]
      })
    )
    const remoteJournal = {
      id: 'journal_001',
      name: null,
      source: 'Journal metrics',
      year: 2031,
      fields,
      revision: 1,
      entry_count: 1,
      ...asset(bundle),
      ...timestampFields
    }
    const content = `<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text">
      <info><title>Style</title><id>https://example.test/style</id></info>
      <citation><layout><text variable="citation-number"/></layout></citation>
      <bibliography><layout><text variable="title"/></layout></bibliography>
    </style>`
    const style = {
      id: 'style_001',
      style_id: 'https://example.test/style',
      title: 'Style',
      summary: '',
      rights: '',
      ...asset(content),
      ...timestampFields
    }
    let summary: TeamLiteratureSummary = {
      ...emptySummary,
      journal_datasets: [remoteJournal],
      citation_styles: [style]
    }
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/summary')) return json(summary)
      if (url.searchParams.get('kind') === 'style') return json({ ...style, content })
      return json({
        ...asset(bundle),
        url: 'https://assets.example.test/bundle',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        filename: 'data.json.gz'
      })
    })
    const download = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response(new Uint8Array(bundle)))
    const { service, journals, citationStyles, changeView, db } = await fixture(fetch, download)
    await expect(service.execute({ action: 'syncTeamResources' })).resolves.toEqual({
      ok: true,
      data: { journalsSynced: 1, journalsRemoved: 0, stylesSynced: 1, stylesRemoved: 0 }
    })
    const firstStyles = service.getActiveTeamStylesDir()!
    expect(await readdir(firstStyles)).toEqual([digest(content) + '.csl'])
    expect(await journals.run({ action: 'list' })).toMatchObject({
      datasets: [{ scope: 'team', displaySource: 'Journal metrics', count: 1 }]
    })
    await expect(service.execute({ action: 'syncTeamResources' })).resolves.toEqual({
      ok: true,
      data: { journalsSynced: 0, journalsRemoved: 0, stylesSynced: 0, stylesRemoved: 0 }
    })
    expect(download).toHaveBeenCalledTimes(1)
    const journalCopy = { action: 'importJournalDatasetToLocal', remoteDatasetId: remoteJournal.id }
    const firstCopy = await service.execute(journalCopy)
    expect(firstCopy).toMatchObject({
      ok: true,
      data: { datasetId: expect.any(String), created: true }
    })
    if (!firstCopy.ok || !('datasetId' in firstCopy.data)) throw new Error('Journal copy failed')
    await expect(service.execute(journalCopy)).resolves.toEqual({
      ok: true,
      data: { datasetId: firstCopy.data.datasetId, created: false }
    })
    await expect(
      service.execute({ action: 'importCitationStyleToLocal', remoteStyleId: style.id })
    ).resolves.toEqual({ ok: true, data: { styleId: 'custom:' + digest(content) } })
    changeView({ ...signedIn, orgId: 'organization_002' })
    expect(await journals.run({ action: 'list' })).toMatchObject({
      datasets: [{ scope: 'local', source: 'Journal metrics', count: 1 }]
    })
    await service.execute({ action: 'syncTeamResources' })
    expect(await db.teamJournalDatasetLink.count()).toBe(2)
    summary = emptySummary
    await expect(service.execute({ action: 'syncTeamResources' })).resolves.toEqual({
      ok: true,
      data: { journalsSynced: 0, journalsRemoved: 1, stylesSynced: 0, stylesRemoved: 1 }
    })
    expect(await db.teamJournalDatasetLink.count()).toBe(1)
    expect(await readdir(firstStyles)).toEqual([digest(content) + '.csl'])
    changeView({ state: 'signedOut', serverUrl })
    expect(await citationStyles.list()).toContainEqual(
      expect.objectContaining({ id: 'custom:' + digest(content), source: 'custom' })
    )
  })

  it('returns the current remote detail on a metadata revision conflict', async () => {
    const current = detail()
    const { service } = await fixture(async () =>
      json(
        {
          error: {
            code: 'REVISION_CONFLICT',
            details: { current_item: current }
          }
        },
        409
      )
    )
    await expect(
      service.execute({
        action: 'patch',
        itemId,
        item: { title: 'Changed title' },
        expectedMetadataRevision: 1
      })
    ).resolves.toEqual({
      ok: false,
      error: 'REVISION_CONFLICT',
      conflict: { current_item: current }
    })
  })

  it('restricts attachment and citation style file uploads to managed upload paths', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      json({ attachment: attachmentFor('pdf-bytes'), instant: true }, 201)
    )
    const { root, service } = await fixture(fetch)
    const outsideFile = join(root, 'secret.txt')
    await writeFile(outsideFile, 'secret')
    await expect(
      service.execute({
        action: 'uploadAttachment',
        itemId,
        filePath: outsideFile,
        attachmentKind: 'supplement'
      })
    ).resolves.toEqual({ ok: false, error: 'local-file-unavailable' })
    await expect(
      service.execute({
        action: 'publishCitationStyle',
        filePath: outsideFile
      })
    ).resolves.toEqual({ ok: false, error: 'local-file-unavailable' })
    expect(fetch).not.toHaveBeenCalled()

    const stagedDir = join(root, 'uploads')
    await mkdir(stagedDir, { recursive: true })
    const stagedFile = join(stagedDir, 'supplement.txt')
    await writeFile(stagedFile, 'pdf-bytes')
    await expect(
      service.execute({
        action: 'uploadAttachment',
        itemId,
        filePath: stagedFile,
        attachmentKind: 'supplement'
      })
    ).resolves.toMatchObject({ ok: true, data: { instant: true } })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('prunes unreferenced cached blobs after attachment and permanent-item deletion while keeping shared blobs', async () => {
    const sharedBytes = '%PDF-1.4 shared-pdf'
    const uniqueBytes = '%PDF-1.4 unique-pdf'
    const itemOnlyBytes = '%PDF-1.4 item-only-pdf'
    const sharedAttachment = { ...attachmentFor(sharedBytes), id: 'att-shared' }
    const uniqueAttachment = { ...attachmentFor(uniqueBytes), id: 'att-unique' }
    const itemOnlyAttachment = { ...attachmentFor(itemOnlyBytes), id: 'att-item-only' }
    const baseFirst = detail()
    const firstItem = {
      ...baseFirst,
      item: { ...baseFirst.item, id: 'item-1' },
      attachments: [sharedAttachment, uniqueAttachment]
    }
    const baseSecond = detail()
    const secondItem = {
      ...baseSecond,
      item: { ...baseSecond.item, id: 'item-2' },
      attachments: [sharedAttachment, itemOnlyAttachment]
    }
    const items = new Map([
      [firstItem.item.id, firstItem],
      [secondItem.item.id, secondItem]
    ])
    const downloadPayloads = new Map([
      ['att-shared', sharedBytes],
      ['att-unique', uniqueBytes],
      ['att-item-only', itemOnlyBytes]
    ])
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const parsed = new URL(String(url))
      if (parsed.pathname.endsWith('/summary')) {
        return json({
          quota_bytes: 1024,
          used_bytes: 0,
          max_attachment_bytes: 1024,
          active_item_count: items.size,
          trash_item_count: 0,
          collections: [],
          journal_datasets: [],
          citation_styles: []
        })
      }
      if (parsed.pathname.endsWith('/items') && (!init?.method || init.method === 'GET')) {
        const status = parsed.searchParams.get('status') ?? 'active'
        const list = status === 'active' ? [...items.values()] : []
        return json({ items: list, total: list.length, page: 1, page_size: 100 })
      }
      if (parsed.pathname.endsWith('/downloads')) {
        const id = parsed.searchParams.get('id') ?? ''
        const bytes = downloadPayloads.get(id)!
        return json({
          ...asset(bytes),
          url: `https://storage.invalid/${id}`,
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          filename: `${id}.pdf`
        })
      }
      const itemMatch = parsed.pathname.match(/\/items\/([^/]+)$/)
      if (itemMatch && (!init?.method || init.method === 'GET')) {
        const found = items.get(itemMatch[1])
        return found ? json(found) : json({ error: { code: 'ITEM_NOT_FOUND' } }, 404)
      }
      if (itemMatch && init?.method === 'DELETE') {
        items.delete(itemMatch[1])
        return json({})
      }
      const delAssetMatch = parsed.pathname.match(/\/assets\/attachment\/([^/]+)$/)
      if (delAssetMatch && init?.method === 'DELETE') {
        for (const entry of items.values()) {
          entry.attachments = entry.attachments.filter(({ id }) => id !== delAssetMatch[1])
        }
        return json({})
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${parsed.pathname}`)
    }
    const download: typeof globalThis.fetch = async (url) => {
      const id = new URL(String(url)).pathname.slice(1)
      return new Response(downloadPayloads.get(id)!, { status: 200 })
    }
    const { root, service } = await fixture(fetch, download)
    const blobDir = join(
      root,
      'team-literature',
      buildTeamLiteratureScopeKey(serverUrl, org),
      'blobs'
    )

    // Cache all three blobs locally.
    await expect(
      service.execute({
        action: 'ensureAttachmentCached',
        itemId: 'item-1',
        attachmentId: 'att-shared'
      })
    ).resolves.toMatchObject({ ok: true })
    await expect(
      service.execute({
        action: 'ensureAttachmentCached',
        itemId: 'item-1',
        attachmentId: 'att-unique'
      })
    ).resolves.toMatchObject({ ok: true })
    await expect(
      service.execute({
        action: 'ensureAttachmentCached',
        itemId: 'item-2',
        attachmentId: 'att-item-only'
      })
    ).resolves.toMatchObject({ ok: true })
    expect((await readdir(blobDir)).sort()).toEqual(
      [sharedAttachment.sha256, uniqueAttachment.sha256, itemOnlyAttachment.sha256].sort()
    )

    // Deleting the unique attachment removes only its blob; shared and item-2 blobs remain.
    await expect(
      service.execute({ action: 'deleteAttachment', attachmentId: 'att-unique' })
    ).resolves.toMatchObject({ ok: true })
    expect((await readdir(blobDir)).sort()).toEqual(
      [sharedAttachment.sha256, itemOnlyAttachment.sha256].sort()
    )

    // Permanently deleting item-2 removes itemOnlyAttachment's blob while keeping sharedAttachment's
    // blob because item-1 still references it.
    await expect(
      service.execute({ action: 'delete', itemId: 'item-2', permanent: true })
    ).resolves.toMatchObject({ ok: true })
    expect(await readdir(blobDir)).toEqual([sharedAttachment.sha256])

    // Permanently deleting item-1 removes the last reference and clears the shared blob too.
    await expect(
      service.execute({ action: 'delete', itemId: 'item-1', permanent: true })
    ).resolves.toMatchObject({ ok: true })
    expect(await readdir(blobDir)).toEqual([])
  })

  it('records the post-patch metadata revision when sharing publication checks', async () => {
    const remote = detail()
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/items') && init?.method === 'POST') {
        return json({ ...remote, reused: false }, 201)
      }
      if (path.endsWith('/items/' + itemId) && init?.method === 'PATCH') {
        const patched = {
          ...remote,
          item: { ...remote.item, metadata_revision: 2 },
          publication_check: JSON.parse(String(init.body)).publication_check
        }
        return json(patched)
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${path}`)
    }
    const { service, catalog, db } = await fixture(fetch)
    const local = literatureItemInputSchema.parse({
      itemType: 'journalArticle',
      title: 'Checked paper'
    })
    const {
      itemIds: [localItemId]
    } = await catalog.importLinkedItem(
      local,
      [
        {
          provider: 'crossref-publication-check',
          rawMetadata: {
            doi: '10.1000/checked',
            checkedAt: 1700000000000,
            notices: []
          }
        }
      ],
      async () => {}
    )
    await expect(
      service.execute({
        action: 'shareFromLocal',
        localItemIds: [localItemId],
        collectionIds: [],
        includeAttachments: false,
        duplicatePolicy: 'update-existing'
      })
    ).resolves.toMatchObject({ ok: true })
    const link = await db.teamLiteratureLocalLink.findUnique({
      where: {
        teamScopeKey_remoteItemId: {
          teamScopeKey: buildTeamLiteratureScopeKey(serverUrl, org),
          remoteItemId: itemId
        }
      }
    })
    expect(link?.syncedMetadataRevision).toBe(2)
  })

  it('omits credential-bearing URLs from shared references and keeps public links intact', async () => {
    const remote = detail()
    const publicUrl = 'https://publisher.example.test/article?id=42#abstract'
    const signed = 'https://example.test/paper?X-Amz-Signature=private-signature'
    const requests: string[] = []
    const { catalog, service } = await fixture(async (_url, init) => {
      requests.push(String(init?.body))
      return json({ ...remote, reused: false })
    })
    const { itemIds } = await catalog.importLinkedItem(
      literatureItemInputSchema.parse({
        title: 'Sample',
        itemType: 'book',
        url: 'https://user:private-password@example.test/article',
        typeFields: { link: signed }
      }),
      [
        {
          provider: 'archive',
          sourceUrl: signed,
          rawMetadata: { links: [publicUrl, 'https://example.test/?access_token=private-token'] }
        },
        {
          provider: 'index',
          sourceUrl: publicUrl,
          rawMetadata: { url: 'https://example.test/#access_token=private-fragment' }
        }
      ],
      async () => {}
    )
    expect(
      await service.execute({
        action: 'shareFromLocal',
        localItemIds: itemIds,
        includeAttachments: false
      })
    ).toMatchObject({ ok: true })
    expect(requests).toHaveLength(1)
    expect(requests[0]).not.toContain('private-')
    const { item, sources } = JSON.parse(requests[0])
    expect(item).not.toHaveProperty('url')
    expect(
      sources.find((source: { provider: string }) => source.provider === 'archive')
    ).not.toHaveProperty('sourceUrl')
    expect(sources).toContainEqual(expect.objectContaining({ sourceUrl: publicUrl }))
    expect((await catalog.get(itemIds[0]))?.item.url).toContain('private-password')
    expect(
      toSharedLiteratureItem(
        literatureItemInputSchema.parse({ title: 'Public', itemType: 'book', url: publicUrl }),
        undefined
      ).url
    ).toBe(publicUrl)
  })

  it('strips private PDF downloadUrl metadata when sharing without attachments and keeps reused items marked for sync', async () => {
    const remote = detail()
    remote.item.metadata_revision = 3
    remote.item.title = 'Remote revised title'
    let sharedSources: unknown
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (init?.method === 'POST' && path.endsWith('/items')) {
        const body = JSON.parse(String(init.body))
        sharedSources = body.sources
        return json({ ...remote, reused: true, metadata_updated: false })
      }
      return json(remote)
    }
    const { catalog, db, service } = await fixture(fetch)
    const {
      itemIds: [localItemId]
    } = await catalog.importLinkedItem(
      literatureItemInputSchema.parse({
        title: 'Local outdated title',
        itemType: 'journalArticle'
      }),
      [
        {
          provider: 'agent-pdf',
          rawMetadata: {
            fullText: {
              license: 'cc-by',
              downloadUrl: 'https://private.example.test/file.pdf?token=secret-token'
            }
          }
        }
      ],
      async () => {}
    )

    await expect(
      service.execute({
        action: 'shareFromLocal',
        localItemIds: [localItemId],
        collectionIds: [],
        includeAttachments: false,
        duplicatePolicy: 'reuse'
      })
    ).resolves.toMatchObject({
      ok: true,
      data: { items: [{ localItemId, remoteItemId: itemId, reused: true }] }
    })

    // PDF acquisition downloadUrl must not be forwarded to the team server.
    expect(sharedSources).toEqual([
      {
        provider: 'agent-pdf',
        rawMetadata: { fullText: { license: 'cc-by' } }
      }
    ])

    // Reusing an unapplied remote record leaves syncedMetadataRevision at 0 so updates can sync.
    const scopeKey = buildTeamLiteratureScopeKey(serverUrl, org)
    const link = await db.teamLiteratureLocalLink.findUnique({
      where: { teamScopeKey_remoteItemId: { teamScopeKey: scopeKey, remoteItemId: itemId } }
    })
    expect(link?.syncedMetadataRevision).toBe(0)
    await expect(service.execute({ action: 'get', itemId })).resolves.toMatchObject({
      ok: true,
      data: { localLink: { localItemId, syncedMetadataRevision: 0, hasRemoteUpdate: true } }
    })
    await expect(
      service.execute({ action: 'materializeToLocal', itemId, syncIfOutdated: true })
    ).resolves.toMatchObject({
      ok: true,
      data: { localItemId, synced: true, syncedMetadataRevision: 3 }
    })
    expect((await catalog.get(localItemId))?.item.title).toBe('Remote revised title')

    // If the remote record advances later and the user reuses again, preserve revision 3.
    remote.item.metadata_revision = 4
    await expect(
      service.execute({
        action: 'shareFromLocal',
        localItemIds: [localItemId],
        collectionIds: [],
        includeAttachments: false,
        duplicatePolicy: 'reuse'
      })
    ).resolves.toMatchObject({ ok: true })
    const afterSecondReuse = await db.teamLiteratureLocalLink.findUnique({
      where: { teamScopeKey_remoteItemId: { teamScopeKey: scopeKey, remoteItemId: itemId } }
    })
    expect(afterSecondReuse?.syncedMetadataRevision).toBe(3)
  })
})
