import { writeDurableJsonFile } from '@aipoch/durable-files'
import { LiteratureBatchJobs } from '@aipoch/literature-discovery'
import type { LiteratureJobsResult } from '@aipoch/literature-discovery/jobs'
import { findLiteratureDuplicateGroups } from '@aipoch/literature-library'
import { literatureItemInputSchema } from '@aipoch/literature-library/item'
import { type LiteratureItemView } from '@aipoch/literature-library/contracts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { WEB_RPC_PROTOCOL_VERSION } from '../../shared/web-rpc-contract'
import { ApplicationEventHub } from '../application-events'
import { migrateApplicationDatabase } from '../database/migration-service'
import { createProjectDbClient } from '../projects/prisma-client'
import { startWebHttpServer } from '../web-service/http-server'
import { LiteratureCatalog } from './catalog'
import { discoveryJobOptions } from './discovery-adapters'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  protocol: { handle: vi.fn(), unhandle: vi.fn() },
  net: { fetch: vi.fn() }
}))
// Observe bytes at the durable-write boundary; atomic recovery is covered by the journal suite.
vi.mock('@aipoch/durable-files', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aipoch/durable-files')>()),
  writeDurableJsonFile: vi.fn(async () => undefined)
}))
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})
async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'literature-scale-'))
  cleanup.push(() => rm(path, { recursive: true, force: true }))
  return path
}
async function rpc(
  channel: 'literature:search' | 'literature:jobs' | 'literature:export-record',
  invoke: () => Promise<unknown>
): Promise<{ status: number; body: unknown }> {
  const dispatcher = { commandNames: () => [channel], invoke }
  const server = await startWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    applicationCommands: {
      localWeb: dispatcher,
      remoteWeb: { ...dispatcher, rejectedCommandNames: () => [] }
    },
    applicationEvents: new ApplicationEventHub(),
    bootstrap: {
      appName: 'Open-Science',
      appVersion: '0.0.0',
      configRoot: '/fake/root',
      platform: 'test',
      versions: { electron: '1', chrome: '1', node: '1' }
    }
  })
  cleanup.push(() => server.close())
  const response = await fetch(
    `http://127.0.0.1:${server.port}/rpc/${encodeURIComponent(channel)}`,
    {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
    }
  )
  return { status: response.status, body: await response.json() }
}

it.each(['library', 'global-search'] as const)(
  'opens a %s page containing long valid abstracts over Web RPC',
  async (scope) => {
    const client = createProjectDbClient(await directory())
    cleanup.push(() => client.$disconnect())
    await migrateApplicationDatabase(client)
    const catalog = new LiteratureCatalog(async () => client)
    const abstract = 'a'.repeat(180_000)
    const receipt = await catalog.transact({
      kind: 'create-item',
      item: literatureItemInputSchema.parse({
        itemType: 'journalArticle',
        title: 'Long abstract reference',
        abstract
      })
    })
    if (receipt.kind !== 'item') throw new Error('Expected a reference')
    const template = await client.literatureItem.findUniqueOrThrow({ where: { id: receipt.id } })
    // This regression covers reads over RPC; seed scale without 100 serialized catalog writes.
    await client.literatureItem.createMany({
      data: Array.from({ length: 99 }, () => ({ ...template, id: randomUUID() }))
    })
    const small = await rpc('literature:search', () => catalog.search({ scope, limit: 50 }))
    expect(small.status).toBe(200)
    const result = await rpc('literature:search', () => catalog.search({ scope, limit: 100 }))
    expect(result, JSON.stringify(result)).toMatchObject({ status: 200 })
    const ids: string[] = []
    let offset: number | undefined = 0
    do {
      const page = await catalog.search({ scope, limit: 100, offset })
      ids.push(...page.entries.flatMap((entry) => ('id' in entry ? [entry.id] : [])))
      offset = page.nextOffset
    } while (offset !== undefined)
    expect(new Set(ids).size).toBe(100)
    expect(ids).toHaveLength(100)
    expect((await catalog.get(ids[0]))?.item.abstract).toBe(abstract)
  },
  30_000
)

async function completedJob(count: number): Promise<{
  measured: { bytes: number; calls: number }
  result: LiteratureJobsResult
}> {
  const item = (id: string): LiteratureItemView => ({
    id,
    metadataRevision: 1,
    createdAt: 1,
    updatedAt: 1,
    attachments: [],
    collectionIds: [],
    projectIds: [],
    item: literatureItemInputSchema.parse({
      itemType: 'journalArticle',
      title: id,
      abstract: 'a'.repeat(8_000),
      identifiers: [{ scheme: 'doi', value: `10.1234/${id}` }]
    })
  })
  const onError = vi.fn()
  const jobs = new LiteratureBatchJobs({
    ...discoveryJobOptions,
    path: join(await directory(), 'jobs.json'),
    spacingMs: 0,
    onError,
    catalog: { get: async (id) => item(id) },
    metadata: {
      complete: async ({ itemId }) => ({
        mode: 'preview',
        reviewVersion: 1,
        provider: 'crossref',
        sourceUrl: 'https://crossref.org',
        item: item(itemId!),
        filled: [{ field: 'journal', value: 'Journal' }],
        conflicts: []
      }),
      applyReviewed: vi.fn()
    },
    fullText: { run: vi.fn() }
  })
  cleanup.push(() => jobs.close())
  const jobId = randomUUID()
  vi.mocked(writeDurableJsonFile).mockClear()
  let bytes = 0
  let calls = 0
  vi.mocked(writeDurableJsonFile).mockImplementation(async (target, contents) => {
    // Lazy readers use real fixture files; omit fsync here, not the written checkpoint data.
    await writeFile(target, contents)
    bytes += Buffer.byteLength(contents)
    calls++
    vi.mocked(writeDurableJsonFile).mockClear()
  })
  await jobs.run({
    action: 'create',
    mode: 'metadata',
    requestId: jobId,
    itemIds: Array.from({ length: count }, (_, index) => `reference-${index}`)
  })
  await vi.waitFor(
    async () => {
      expect(onError).not.toHaveBeenCalled()
      const summary = await jobs.run({ action: 'list' })
      expect(summary.summaries?.[0].state).toBe('review')
    },
    { timeout: 60_000, interval: 50 }
  )
  const result = await jobs.run({ action: 'get', jobId })
  // close drains the final durable checkpoint before measuring.
  await jobs.close()
  const measured = { bytes, calls }
  return { measured, result }
}

it('opens a completed maximum-size metadata review over Web RPC', async () => {
  const fixture = await completedJob(1000)
  expect(fixture.result.jobs[0].rows).toHaveLength(1000)
  expect(fixture.result.jobs[0].state).toBe('review')
  const result = await rpc('literature:jobs', async () => fixture.result)
  expect(result, JSON.stringify(result)).toMatchObject({ status: 200 })
}, 90_000)

it('avoids pairwise identity comparisons for conflicting candidates sharing metadata', () => {
  const measure = (count: number): number => {
    const candidates = Array.from({ length: count }, (_, index) => ({
      id: String(index),
      itemType: 'journalArticle',
      title: 'A shared title',
      issuedYear: 2024,
      creators: [{ creator: { familyName: 'Rivera', givenName: 'Alex', literalName: '' } }],
      identifiers: [{ scheme: 'doi', normalizedValue: `10.1234/${index}` }]
    }))
    // Count actual identifier membership probes, not wall-clock time or source text.
    const has = Set.prototype.has
    let comparisons = 0
    const spy = vi.spyOn(Set.prototype, 'has').mockImplementation(function (
      this: Set<unknown>,
      value
    ) {
      if (typeof value === 'string' && value.startsWith('10.1234/')) comparisons++
      return has.call(this, value)
    })
    let groups: ReturnType<typeof findLiteratureDuplicateGroups>
    try {
      groups = findLiteratureDuplicateGroups(candidates)
    } finally {
      spy.mockRestore()
    }
    expect(groups).toEqual([])
    return comparisons
  }
  const small = measure(500)
  const large = measure(1000)
  console.info('identity comparisons', { small, large })
  expect(large).toBeLessThan(Math.max(small * 2.5, 1000))
})

it('offers a lossless bounded export for an individually oversized reference', async () => {
  const client = createProjectDbClient(await directory())
  cleanup.push(() => client.$disconnect())
  await migrateApplicationDatabase(client)
  const catalog = new LiteratureCatalog(async () => client)
  const receipt = await catalog.transact({
    kind: 'create-item',
    item: literatureItemInputSchema.parse({
      itemType: 'journalArticle',
      title: 'Oversized reference',
      abstract: 'a'.repeat(10 * 1024 * 1024) + '😀'
    })
  })
  for (const scope of ['library', 'global-search'] as const) {
    await expect(catalog.search({ scope })).rejects.toThrow(
      'Literature reference exceeds the display budget: ' + receipt.id
    )
  }
  // Chunk requests must only slice the cached snapshot, not serialize and hash the record again.
  const fullRecordCodeUnits = 1024 * 1024
  const stringify = vi.spyOn(JSON, 'stringify')
  const hashUpdate = vi.spyOn(Object.getPrototypeOf(createHash('sha256')), 'update')
  const fullSerializations = (): number =>
    stringify.mock.results.filter(
      (result) => typeof result.value === 'string' && result.value.length > fullRecordCodeUnits
    ).length
  const fullHashes = (): number =>
    hashUpdate.mock.calls.filter(
      ([value]) => typeof value === 'string' && value.length > fullRecordCodeUnits
    ).length
  const first = await catalog.exportRecord({ itemId: receipt.id })
  expect((await rpc('literature:export-record', async () => first)).status).toBe(200)
  const chunks = [first.chunk]
  let next = first.nextOffset
  while (next !== undefined) {
    const page = await catalog.exportRecord({
      itemId: receipt.id,
      offset: next,
      digest: first.digest
    })
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(2 * 1024 * 1024)
    chunks.push(page.chunk)
    next = page.nextOffset
  }
  const item = (await catalog.get(receipt.id))!
  expect(JSON.parse(chunks.join(''))).toEqual(item)
  expect(fullSerializations()).toBe(1)
  expect(fullHashes()).toBe(1)
  // The completed transfer released its snapshot: replaying a chunk rebuilds the record once.
  const replay = await catalog.exportRecord({
    itemId: receipt.id,
    offset: 0,
    digest: first.digest
  })
  expect(replay.chunk).toBe(first.chunk)
  expect(fullSerializations()).toBe(2)
  expect(fullHashes()).toBe(2)
  await catalog.transact({
    kind: 'update-item',
    itemId: item.id,
    expectedMetadataRevision: item.metadataRevision,
    item: { ...item.item, title: 'Changed' }
  })
  await expect(
    catalog.exportRecord({ itemId: item.id, offset: first.nextOffset, digest: first.digest })
  ).rejects.toThrow('changed during export')
}, 60_000)

it('rejects a record changed between chunks by a writer outside the catalog', async () => {
  const client = createProjectDbClient(await directory())
  cleanup.push(() => client.$disconnect())
  await migrateApplicationDatabase(client)
  const catalog = new LiteratureCatalog(async () => client)
  const created = await catalog.transact({
    kind: 'create-item',
    item: literatureItemInputSchema.parse({
      itemType: 'journalArticle',
      title: 'Chunked reference',
      abstract: 'v'.repeat(300_000)
    })
  })
  const first = await catalog.exportRecord({ itemId: created.id })
  expect(first.nextOffset).toBeDefined()
  // This writer bypasses the catalog's snapshot invalidation, so the version check must reject it.
  await client.literatureItem.update({
    where: { id: created.id },
    data: { title: 'Changed by another writer', metadataRevision: { increment: 1 } }
  })
  await expect(
    catalog.exportRecord({
      itemId: created.id,
      offset: first.nextOffset!,
      digest: first.digest
    })
  ).rejects.toThrow('changed during export')
}, 60_000)

it.each([400, 1000])(
  'bounds logical checkpoint bytes for a %i-reference task',
  async (count) => {
    const fixture = await completedJob(count)
    console.info('checkpoint scale', { count, ...fixture.measured })
    expect(fixture.measured.bytes).toBeLessThan(count * 32 * 1024)
  },
  60_000
)

it('keeps a valid oversized reference available to workspace mentions', async () => {
  const { searchLiteratureMentionOptions } =
    await import('../../renderer/src/pages/workspace/literature-pdf-options')
  const client = createProjectDbClient(await directory())
  cleanup.push(() => client.$disconnect())
  await migrateApplicationDatabase(client)
  const catalog = new LiteratureCatalog(async () => client)
  const created = await catalog.transact({
    kind: 'create-item',
    item: literatureItemInputSchema.parse({
      itemType: 'journalArticle',
      title: 'Oversized mention reference',
      abstract: 'A'.repeat(10 * 1024 * 1024 + 1)
    })
  })
  vi.stubGlobal('window', {
    api: {
      literature: {
        exportRecord: (request: Parameters<LiteratureCatalog['exportRecord']>[0]) =>
          catalog.exportRecord(request),
        search: (request: Parameters<LiteratureCatalog['search']>[0]) => catalog.search(request)
      }
    }
  })
  try {
    const options = await searchLiteratureMentionOptions('Oversized mention reference')
    expect(options.map((option) => option.reference.itemId)).toEqual([created.id])
    expect(options[0].reference.item.abstract).toBe('A'.repeat(10 * 1024 * 1024 + 1))
  } finally {
    vi.unstubAllGlobals()
  }
})

it('counts matching oversized records without loading their metadata', async () => {
  const client = createProjectDbClient(await directory())
  cleanup.push(() => client.$disconnect())
  await migrateApplicationDatabase(client)
  const catalog = new LiteratureCatalog(async () => client)
  await catalog.transact({
    kind: 'create-item',
    item: literatureItemInputSchema.parse({
      itemType: 'journalArticle',
      title: 'Oversized count reference',
      abstract: 'A'.repeat(10 * 1024 * 1024 + 1)
    })
  })
  for (const scope of ['library', 'global-search'] as const) {
    expect(
      await catalog.search({ scope, query: 'Oversized count reference', countOnly: true })
    ).toEqual({ entries: [], totalCount: 1 })
  }
})

it('downloads complete metadata for an oversized reference retained in Trash', async () => {
  const client = createProjectDbClient(await directory())
  cleanup.push(() => client.$disconnect())
  await migrateApplicationDatabase(client)
  const catalog = new LiteratureCatalog(async () => client)
  const abstract = 'A'.repeat(10 * 1024 * 1024 + 1)
  const created = await catalog.transact({
    kind: 'create-item',
    item: literatureItemInputSchema.parse({
      itemType: 'journalArticle',
      title: 'Retained reference',
      abstract
    })
  })
  await catalog.transact({ kind: 'set-item-lifecycle', itemIds: [created.id], state: 'deleted' })
  await expect(catalog.search({ scope: 'library', lifecycle: 'deleted' })).rejects.toThrow(
    'display budget'
  )
  const chunks: string[] = []
  let offset = 0
  let digest: string | undefined
  for (;;) {
    const page = await catalog.exportRecord({ itemId: created.id, offset, digest })
    chunks.push(page.chunk)
    digest = page.digest
    if (page.nextOffset === undefined) break
    offset = page.nextOffset
  }
  const record = JSON.parse(chunks.join(''))
  expect(record.item.abstract).toBe(abstract)
  expect(record.deletedAt).toEqual(expect.any(Number))
  expect(await catalog.get(created.id)).toBeUndefined()
})
