import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DurableJsonRecoveryBarrierError } from '@aipoch/durable-files'
import { OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID } from '../../shared/skill-marketplace'
import {
  buildSkillMarketplaceSourceId,
  SkillMarketplaceSourceRepository,
  toSkillMarketplaceSourceView,
  type StoredSkillMarketplaceSource
} from './source-repository'

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createRepo(): Promise<{ dir: string; repo: SkillMarketplaceSourceRepository }> {
  const dir = await mkdtemp(join(tmpdir(), 'skill-marketplace-sources-'))
  tempRoots.push(dir)
  return { dir, repo: new SkillMarketplaceSourceRepository(dir) }
}

const sampleSource = (
  overrides: Partial<StoredSkillMarketplaceSource> = {}
): StoredSkillMarketplaceSource => ({
  id: buildSkillMarketplaceSourceId('github', 'https://github.com/acme/skills', 'main'),
  kind: 'github',
  name: 'Acme Skills',
  url: 'https://github.com/acme/skills',
  ref: 'main',
  trust: 'user-approved',
  createdAt: '2026-12-01T00:00:00.000Z',
  ...overrides
})

describe('SkillMarketplaceSourceRepository', () => {
  it('starts empty, builds deterministic IDs, and persists sources across instances', async () => {
    const { dir, repo } = await createRepo()
    expect(await repo.list()).toEqual([])

    const id1 = buildSkillMarketplaceSourceId('github', 'https://github.com/acme/skills', 'main')
    const id2 = buildSkillMarketplaceSourceId('github', 'https://github.com/acme/skills', 'main')
    const id3 = buildSkillMarketplaceSourceId('github', 'https://github.com/acme/skills', 'v2')
    expect(id1).toBe(id2)
    expect(id1).not.toBe(id3)
    expect(id1).toMatch(/^github-[a-f0-9]{24}$/)

    const source = sampleSource({ id: id1, authTokenRef: 'encrypted-blob' })
    await repo.add(source)

    const reloaded = new SkillMarketplaceSourceRepository(dir)
    const listed = await reloaded.list()
    expect(listed).toEqual([source])
    expect(await reloaded.get(id1)).toEqual(source)

    const updated = sampleSource({ id: id1, name: 'Acme Renamed', authTokenRef: 'encrypted-blob' })
    await reloaded.add(updated)
    expect(await reloaded.list()).toEqual([updated])

    await reloaded.markRefreshed(id1, '2026-12-02T00:00:00.000Z')
    expect((await reloaded.get(id1))?.lastRefreshedAt).toBe('2026-12-02T00:00:00.000Z')

    await reloaded.remove(id1)
    expect(await reloaded.list()).toEqual([])
    expect(await reloaded.get(id1)).toBeUndefined()
  })

  it('serializes pin checks with writes and rejects replacement or downgrade', async () => {
    const { repo } = await createRepo()
    const pinned = sampleSource({
      kind: 'openscience-skill-json',
      trust: 'verified',
      keyId: 'key-1',
      publicKey: 'cHVi',
      keyFingerprint: 'a'.repeat(64)
    })
    const results = await Promise.allSettled([
      repo.add(pinned),
      repo.add({ ...pinned, publicKey: 'bmV3', keyFingerprint: 'b'.repeat(64) }),
      repo.add(sampleSource())
    ])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'rejected'])
    expect(await repo.list()).toEqual([pinned])
    await expect(
      repo.add(
        sampleSource({ id: 'missing-pin', kind: 'openscience-skill-json', trust: 'verified' })
      )
    ).rejects.toThrow()
    await repo.add({ ...pinned, name: 'Renamed' })
    expect((await repo.get(pinned.id))?.name).toBe('Renamed')
  })

  it('rejects official ID on add, get, and remove', async () => {
    const { repo } = await createRepo()
    expect(await repo.get(OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID)).toBeUndefined()
    await expect(
      repo.add(sampleSource({ id: OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID }))
    ).rejects.toThrow()
    await expect(repo.remove(OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID)).rejects.toThrow()
  })

  it('throws DurableJsonRecoveryBarrierError on corrupted config JSON', async () => {
    const { dir, repo } = await createRepo()
    await writeFile(join(dir, 'skill-marketplace-sources.json'), '{not-valid-json', 'utf8')
    await expect(repo.list()).rejects.toThrow(DurableJsonRecoveryBarrierError)
  })

  it('maps stored source to renderer view without leaking encrypted authTokenRef', () => {
    const skillHubView = toSkillMarketplaceSourceView(
      sampleSource({
        id: 'skillhub-123',
        kind: 'skillhub',
        name: 'SkillHub',
        url: 'https://api.skillhub.cn',
        ref: undefined,
        authTokenRef: 'cipher:secret-api-key',
        keyId: 'key-1',
        publicKey: 'cHVi',
        keyFingerprint: 'a'.repeat(64)
      })
    )
    expect(skillHubView).toEqual({
      id: 'skillhub-123',
      kind: 'skillhub',
      name: 'SkillHub',
      url: 'https://api.skillhub.cn',
      trust: 'user-approved',
      removable: true,
      hasAuthToken: true,
      keyId: 'key-1',
      keyFingerprint: 'a'.repeat(64),
      remoteSearch: true,
      supportsBatch: false
    })
    expect('authTokenRef' in skillHubView).toBe(false)
    expect('publicKey' in skillHubView).toBe(false)
  })
})
