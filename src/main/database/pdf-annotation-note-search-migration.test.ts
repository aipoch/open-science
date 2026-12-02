import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrismaClient } from '@prisma/client'
import { afterEach, expect, it } from 'vitest'

import { createDatabaseAtReleasedManifest } from '../../../test/fixtures/application-database'
import { LiteratureCatalog } from '../literature/catalog'
import { createProjectDbClient } from '../projects/prisma-client'
import {
  MIGRATION_MANIFEST,
  migrateApplicationDatabase,
  verifyCurrentApplicationSchema
} from './migration-service'

const migrationId = '0061_pdf_annotation_note_search'
const historicalManifest = MIGRATION_MANIFEST.filter(({ id }) => id < migrationId)
let root: string
let client: PrismaClient

afterEach(async () => {
  await client?.$disconnect()
  if (root) await rm(root, { recursive: true, force: true })
})

const checksum = 'a'.repeat(64)
const documentSelector = JSON.stringify({
  version: 1,
  selector: { kind: 'document-note', coordinateVersion: 1 }
})
const textSelector = JSON.stringify({
  version: 1,
  selector: {
    kind: 'text',
    exact: 'Метод',
    pageNumber: 1,
    pageRotation: 0,
    coordinateVersion: 1,
    extractorVersion: 'pdfjs-test',
    position: { start: 0, end: 5 },
    quads: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.1 }]
  }
})

async function seedHistoricalDatabase(): Promise<void> {
  root = await mkdtemp(join(tmpdir(), 'pdf-annotation-note-search-'))
  client = createProjectDbClient(root)
  await createDatabaseAtReleasedManifest(client, historicalManifest)
  await client.$executeRaw`INSERT INTO "Project" (id, name, updatedAt)
    VALUES ('project-1', 'Research', CURRENT_TIMESTAMP)`
  await client.$executeRaw`INSERT INTO "PdfAnnotationDocument" (id, checksum)
    VALUES ('document-1', ${checksum})`
  await client.$executeRaw`INSERT INTO "PdfAnnotationSourceBinding"
    (id, "documentId", "projectId", "sourceKind", "sourceFileId", "versionId", checksum, name, path)
    VALUES ('binding-1', 'document-1', 'project-1', 'upload-version', 'file-1', 'version-1',
      ${checksum}, 'paper.pdf', 'upload-version:version-1')`
  for (const row of [
    {
      id: 'pre-upgrade-note',
      kind: 'document-note',
      selectorJson: documentSelector,
      note: 'Метод'
    },
    {
      id: 'pre-upgrade-quote',
      kind: 'highlight',
      selectorJson: textSelector,
      note: ''
    }
  ])
    await client.$executeRaw`INSERT INTO "PdfAnnotation"
      ("documentId", id, "projectId", "sourceKind", "sourceFileId", "versionId", checksum,
        name, path, kind, "selectorJson", note, "createdAt", "updatedAt")
      VALUES ('document-1', ${row.id}, 'project-1', 'upload-version', 'file-1', 'version-1',
        ${checksum}, 'paper.pdf', 'upload-version:version-1', ${row.kind}, ${row.selectorJson},
        ${row.note}, 1700000000000, 1700000001000)`
}

it('backfills normalized note and quote search text for saved annotations', async () => {
  await seedHistoricalDatabase()
  const original = await client.$queryRaw<
    Array<{ id: string; note: string; selectorJson: string }>
  >`SELECT id, note, "selectorJson" FROM "PdfAnnotation" ORDER BY id`

  expect(await migrateApplicationDatabase(client)).toMatchObject({
    from: '0060_image_models',
    to: migrationId,
    applied: [migrationId]
  })
  expect(
    await client.$queryRaw<
      Array<{
        id: string
        note: string
        selectorJson: string
        normalizedNote: string
        normalizedQuote: string
      }>
    >`SELECT id, note, "selectorJson", "normalizedNote", "normalizedQuote"
      FROM "PdfAnnotation" ORDER BY id`
  ).toEqual([
    {
      ...original[0],
      normalizedNote: 'метод',
      normalizedQuote: ''
    },
    {
      ...original[1],
      normalizedNote: '',
      normalizedQuote: 'метод'
    }
  ])
  await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()

  const catalog = new LiteratureCatalog(async () => client)
  for (const query of ['Метод', 'метод', 'МЕТОД']) {
    const result = await catalog.search({ scope: 'global-search', entryKind: 'note', query })
    expect(result.totalCount).toBe(2)
    expect(result.entries.map((entry) => ('id' in entry ? entry.id : ''))).toEqual(
      expect.arrayContaining(['pre-upgrade-note', 'pre-upgrade-quote'])
    )
  }

  await client.$disconnect()
  client = createProjectDbClient(root)
  expect(await migrateApplicationDatabase(client)).toMatchObject({
    from: migrationId,
    to: migrationId,
    applied: []
  })
})
