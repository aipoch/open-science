import { literatureItemInputSchema } from '@aipoch/literature-library/item'
import { Prisma } from '@prisma/client'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { migrateApplicationDatabase } from '../database/migration-service'
import { createProjectDbClient } from '../projects/prisma-client'
import { LiteratureCatalog } from './catalog'

it.runIf(process.env.LITERATURE_COLLECTION_SCALE_PROFILE === '10000')(
  'measures search cost across 10000 collections',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'literature-collection-scale-'))
    const client = createProjectDbClient(root)
    const collectionCount = 10_000
    try {
      await migrateApplicationDatabase(client)
      const catalog = new LiteratureCatalog(async () => client)
      await client.$executeRaw`
        WITH RECURSIVE rows(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM rows LIMIT ${collectionCount})
        INSERT INTO "LiteratureCollection" ("id", "name", "nameKey", "description", "normalizedName", "normalizedDescription", "sortOrder", "createdAt", "updatedAt")
        SELECT
          'collection-scale-' || rows.i,
          'Benchmark collection ' || rows.i,
          'benchmark collection ' || rows.i,
          'Benchmark description ' || rows.i,
          'benchmark collection ' || rows.i,
          'benchmark description ' || rows.i,
          rows.i,
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP
        FROM rows
      `

      const query = 'benchmark'
      const measure = async <T>(
        run: () => Promise<T>
      ): Promise<{ result: T; durationMs: number }> => {
        const started = performance.now()
        const result = await run()
        return { result, durationMs: performance.now() - started }
      }
      const globalPage = await measure(() =>
        catalog.search({ scope: 'global-search', query, entryKind: 'collection', limit: 25 })
      )
      const globalCount = await measure(() =>
        catalog.search({
          scope: 'global-search',
          query,
          entryKind: 'collection',
          countOnly: true,
          limit: 25
        })
      )
      const collectionPage = await measure(() =>
        catalog.search({ scope: 'collections', query, limit: 25 })
      )

      expect(globalPage.result.totalCount).toBe(collectionCount)
      expect(globalPage.result.entries).toHaveLength(25)
      expect(globalPage.result.entries[0]).toMatchObject({ name: 'Benchmark collection 0' })
      expect(globalCount.result).toEqual({ entries: [], totalCount: collectionCount })
      expect(collectionPage.result.totalCount).toBe(collectionCount)
      expect(collectionPage.result.entries).toHaveLength(25)
      expect(collectionPage.result.entries[0]).toMatchObject({ name: 'Benchmark collection 0' })

      console.info(
        JSON.stringify({
          literatureCollectionBenchmark: {
            records: collectionCount,
            query,
            globalPageMs: Math.round(globalPage.durationMs),
            globalCountOnlyMs: Math.round(globalCount.durationMs),
            collectionPageMs: Math.round(collectionPage.durationMs),
            heapUsedMiB: Math.round((process.memoryUsage().heapUsed / 2 ** 20) * 10) / 10,
            rssMiB: Math.round((process.memoryUsage().rss / 2 ** 20) * 10) / 10
          }
        })
      )
    } finally {
      await client.$disconnect()
      await rm(root, { recursive: true, force: true })
    }
  },
  120_000
)

it('allows a small catalog write while a large library search is running', async () => {
  const root = await mkdtemp(join(tmpdir(), 'literature-capacity-'))
  const client = createProjectDbClient(root)
  try {
    await migrateApplicationDatabase(client)
    const catalog = new LiteratureCatalog(async () => client)
    const receipt = await catalog.transact({
      kind: 'create-item',
      item: literatureItemInputSchema.parse({
        itemType: 'journalArticle',
        title: 'Capacity reference',
        abstract:
          'A scientific abstract with detailed methods and observations. '.repeat(80) + ' ÉTUDE',
        creators: [
          { nameMode: 'person', givenName: 'Jane', familyName: 'Smith', creatorType: 'author' }
        ]
      })
    })
    if (receipt.kind !== 'item') throw new Error('Expected a reference')
    const { creators, ...template } = await client.literatureItem.findUniqueOrThrow({
      where: { id: receipt.id },
      include: { creators: true }
    })
    // Clone a public-command record to seed scale without tying this regression to derived columns.
    const n = 50000
    // Clone inside SQLite instead of serializing the large abstract 50,000 times through Prisma.
    // These column names come only from the Prisma scalar record, preserving derived search fields.
    const columns = Object.keys(template).filter((column) => column !== 'id')
    const identifiers = Prisma.join(columns.map((column) => Prisma.raw(`"${column}"`)))
    const sourceColumns = Prisma.join(columns.map((column) => Prisma.raw(`source."${column}"`)))
    const counts = await client.$transaction([
      client.$executeRaw`
        WITH RECURSIVE rows(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM rows LIMIT ${n})
        INSERT INTO "LiteratureItem" ("id", ${identifiers})
        SELECT 'row-' || rows.i, ${sourceColumns}
        FROM rows CROSS JOIN "LiteratureItem" AS source WHERE source."id" = ${receipt.id}
      `,
      client.$executeRaw`
        INSERT INTO "LiteratureItemCreator" ("itemId", "creatorId", "creatorType", "ordinal")
        SELECT "id", ${creators[0]!.creatorId}, 'author', 0
        FROM "LiteratureItem" WHERE "id" != ${receipt.id}
      `
    ])
    expect(counts).toEqual([n, n])
    await client.literatureItem.delete({ where: { id: receipt.id } })
    const start = performance.now()
    const search = catalog.search({ scope: 'library', query: 'ÉTUDE', limit: 25 })
    await new Promise((resolve) => setTimeout(resolve, 100))
    const write = catalog.transact({
      kind: 'create-item',
      item: literatureItemInputSchema.parse({ itemType: 'book', title: 'Concurrent new reference' })
    })
    const results = await Promise.allSettled([search, write])
    console.info(
      JSON.stringify({
        records: n,
        durationMs: performance.now() - start,
        outcomes: results.map((result) =>
          result.status === 'rejected'
            ? { status: result.status, error: String(result.reason) }
            : { status: result.status }
        )
      })
    )
    expect(results.filter(({ status }) => status === 'rejected')).toEqual([])
    expect(await search).toMatchObject({ totalCount: n })
  } finally {
    await client.$disconnect()
    await rm(root, { recursive: true, force: true })
  }
}, 120000)

it.each([false, true])(
  'waits for a valid read transaction before writing (notifications: %s)',
  async (notify) => {
    const root = await mkdtemp(join(tmpdir(), 'literature-transaction-wait-'))
    const client = createProjectDbClient(root)
    try {
      await migrateApplicationDatabase(client)
      const events: unknown[] = []
      const catalog = new LiteratureCatalog(
        async () => client,
        undefined,
        undefined,
        undefined,
        notify ? (event) => events.push(event) : undefined
      )
      let ready!: () => void
      const started = new Promise<void>((resolve) => {
        ready = resolve
      })
      // Match the single-connection search: a valid read may outlast Prisma's 2s acquire default.
      const read = client.$transaction(
        async (transaction) => {
          await transaction.$queryRaw`SELECT 1`
          ready()
          await new Promise((resolve) => setTimeout(resolve, 2500))
        },
        { timeout: 30_000 }
      )
      await started
      const write = catalog.transact({
        kind: 'create-item',
        item: literatureItemInputSchema.parse({ itemType: 'book', title: 'Queued reference' })
      })
      const results = await Promise.allSettled([read, write])
      expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled'])
      expect(await client.literatureItem.count()).toBe(1)
      expect(events).toHaveLength(notify ? 1 : 0)
    } finally {
      await client.$disconnect()
      await rm(root, { recursive: true, force: true })
    }
  }
)
