import { createDatabaseAtReleasedManifest } from '../../../test/fixtures/application-database'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createProjectDbClient } from '../projects/prisma-client'
import { migrateApplicationDatabase, verifyCurrentApplicationSchema } from './migration-service'

it('adds empty smart storage while preserving ordinary collections, membership and descriptions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'smart-migration-'))
  const client = createProjectDbClient(root)
  try {
    await createDatabaseAtReleasedManifest(client)
    await client.$executeRaw`INSERT INTO "LiteratureItem" (id, "itemType", title, "updatedAt")
      VALUES ('paper', 'journalArticle', 'Existing paper', CURRENT_TIMESTAMP)`
    await client.$executeRaw`INSERT INTO "LiteratureCollection" (id, name, "nameKey", description, "createdAt", "updatedAt")
      VALUES ('ordinary', 'Existing', 'existing', 'Never interpret this as an AI rule', 1700000000000, 1700000000000)`
    await client.$executeRaw`INSERT INTO "LiteratureCollectionItem" ("collectionId", "itemId", "sortOrder")
      VALUES ('ordinary', 'paper', 3)`
    const before = await client.$queryRaw`SELECT * FROM "LiteratureCollection" ORDER BY id`
    for (const table of [
      'ClassificationUsage',
      'LiteratureSmartRunItem',
      'LiteratureSmartRun',
      'LiteratureSmartRuleRevision',
      'LiteratureSmartOverride',
      'LiteratureSmartAssessment',
      'LiteratureSmartCollection'
    ])
      await client.$executeRawUnsafe(`DROP TABLE "${table}"`)
    await client.$executeRawUnsafe(
      "DELETE FROM \"_open_science_migrations\" WHERE id IN ('0044_literature_smart_collections', '0045_literature_smart_pause_run', '0046_journal_attributes', '0047_session_replay', '0048_pdf_annotation_sharing')"
    )
    await client.sessionAuxiliaryTurnUsage.create({
      data: {
        sessionId: 'old-session',
        eventId: 'old-event',
        source: 'classification',
        frameworkId: 'codex',
        providerId: 'fixture',
        model: 'fixture',
        completedAtMs: 1700000000123n,
        inputTokens: 9n,
        outputTokens: 2n,
        cacheTokens: 0n
      }
    })
    expect(await migrateApplicationDatabase(client)).toMatchObject({
      applied: [
        '0044_literature_smart_collections',
        '0045_literature_smart_pause_run',
        '0046_journal_attributes',
        '0047_session_replay',
        '0048_pdf_annotation_sharing',
        '0049_pascalcase_table_names',
        '0050_literature_translation',
        '0051_literature_reading_status',
        '0052_literature_personal_note_search',
        '0053_literature_doi_identity',
        '0054_slurm_job_reliability',
        '0055_session_discussion_parent',
        '0056_compute_kubernetes_workspace',
        '0057_project_optimization_prompt',
        '0058_session_schedules',
        '0059_session_history',
        '0060_image_models',
        '0061_team_literature_links',
        '0062_literature_collection_search'
      ]
    })
    expect(
      await client.$queryRaw`SELECT "id", "name", "nameKey", "description", "parentId", "sortOrder",
        "createdAt", "updatedAt", "revision" FROM "LiteratureCollection" ORDER BY id`
    ).toEqual(before)
    expect(await client.literatureSmartCollection.count()).toBe(0)
    expect(await client.classificationUsage.findMany()).toMatchObject([
      {
        scenario: 'legacy-classification',
        sessionId: 'old-session',
        inputTokens: 9n,
        outputTokens: 2n,
        occurredAt: new Date(1700000000123),
        usageIncomplete: false
      }
    ])
    expect(
      await client.sessionAuxiliaryTurnUsage.count({ where: { source: 'classification' } })
    ).toBe(0)
    expect(
      await client.$queryRawUnsafe<{ name: string }[]>('PRAGMA table_info("LiteratureSmartRun")')
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'inputTokens' }),
        expect.objectContaining({ name: 'outputTokens' }),
        expect.objectContaining({ name: 'usageIncomplete' })
      ])
    )

    await verifyCurrentApplicationSchema(client)
    await expect(
      client.literatureSmartCollection.create({
        data: { collectionId: 'ordinary', scopeKind: 'unknown' }
      })
    ).rejects.toThrow()
    await client.literatureSmartCollection.create({
      data: { collectionId: 'ordinary', scopeKind: 'library' }
    })
    expect(
      await client.literatureSmartCollection.findUnique({ where: { collectionId: 'ordinary' } })
    ).toMatchObject({ evidenceMode: 'abstract', autoUpdate: false })
    await client.literatureSmartOverride.create({
      data: { collectionId: 'ordinary', itemId: 'paper', decision: 'include' }
    })
    await client.literatureSmartAssessment.create({
      data: {
        collectionId: 'ordinary',
        itemId: 'paper',
        ruleRevision: 1,
        inputDigest: 'digest',
        policyKey: 'policy',
        verdict: 'match',
        model: 'fixture',
        evidenceJson: JSON.stringify({ mode: 'abstract' })
      }
    })
    await client.literatureSmartRuleRevision.create({
      data: {
        collectionId: 'ordinary',
        revision: 1,
        description: '',
        inclusionCriteria: 'Original studies',
        exclusionCriteria: '',
        scopeKind: 'library',
        evidenceMode: 'abstract'
      }
    })
    await client.literatureSmartRun.create({
      data: {
        id: 'run',
        collectionId: 'ordinary',
        kind: 'refresh',
        state: 'completed',
        ruleRevision: 1,
        policyKey: 'policy',
        snapshotJson: JSON.stringify({ model: 'fixture' })
      }
    })
    expect(await migrateApplicationDatabase(client)).toMatchObject({ applied: [] })
    expect(await client.literatureSmartAssessment.findFirst()).toMatchObject({
      evidenceJson: '{"mode":"abstract"}'
    })
    expect(await client.literatureSmartRun.findFirst()).toMatchObject({
      snapshotJson: '{"model":"fixture"}'
    })
    expect(await client.literatureSmartOverride.findFirst()).toMatchObject({ decision: 'include' })
    await client.literatureItem.delete({ where: { id: 'paper' } })
    expect(await client.literatureSmartOverride.count()).toBe(0)
    await client.literatureCollection.delete({ where: { id: 'ordinary' } })
    expect(await client.literatureSmartCollection.count()).toBe(0)
    expect(await client.classificationUsage.findMany()).toMatchObject([
      {
        scenario: 'legacy-classification',
        sessionId: 'old-session',
        inputTokens: 9n,
        outputTokens: 2n,
        occurredAt: new Date(1700000000123),
        usageIncomplete: false
      }
    ])
    expect(
      await client.sessionAuxiliaryTurnUsage.count({ where: { source: 'classification' } })
    ).toBe(0)
    expect(
      await client.$queryRawUnsafe<{ name: string }[]>('PRAGMA table_info("LiteratureSmartRun")')
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'inputTokens' }),
        expect.objectContaining({ name: 'outputTokens' }),
        expect.objectContaining({ name: 'usageIncomplete' })
      ])
    )
  } finally {
    await client.$disconnect()
    await rm(root, { recursive: true, force: true })
  }
})

it('leaves pre-0045 automatic pause ownership unknown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'smart-pause-migration-'))
  const client = createProjectDbClient(root)
  try {
    await createDatabaseAtReleasedManifest(client)
    await client.$executeRaw`INSERT INTO "LiteratureCollection"
      (id, name, "nameKey", "createdAt", "updatedAt")
      VALUES ('paused', 'Paused', 'paused', 1700000000000, 1700000000000)`
    await client.$executeRaw`INSERT INTO "LiteratureSmartCollection"
      ("collectionId", "scopeKind", "autoUpdate", "automaticPauseReason")
      VALUES ('paused', 'library', 1, 'daily-limit')`
    await client.literatureSmartRuleRevision.create({
      data: {
        collectionId: 'paused',
        revision: 1,
        description: '',
        inclusionCriteria: 'Trials',
        exclusionCriteria: '',
        scopeKind: 'library',
        evidenceMode: 'abstract'
      }
    })
    await client.literatureSmartRun.create({
      data: {
        id: 'automatic-run',
        collectionId: 'paused',
        kind: 'refresh',
        state: 'interrupted',
        ruleRevision: 1,
        policyKey: 'fixture'
      }
    })
    await client.classificationUsage.create({
      data: {
        eventId: 'automatic-usage',
        collectionId: 'paused',
        runId: 'automatic-run',
        scenario: 'literature-automatic',
        providerId: 'fixture',
        model: 'fixture',
        occurredAt: new Date(),
        status: 'completed',
        inputTokens: 1n,
        outputTokens: 1n,
        usageIncomplete: false
      }
    })
    await client.$executeRawUnsafe(
      `DELETE FROM "_open_science_migrations" WHERE id >= '0045_literature_smart_pause_run'`
    )

    await migrateApplicationDatabase(client)

    await expect(
      client.literatureSmartCollection.findUniqueOrThrow({ where: { collectionId: 'paused' } })
    ).resolves.toMatchObject({ automaticPauseRunId: null })
  } finally {
    await client.$disconnect()
    await rm(root, { recursive: true, force: true })
  }
})
