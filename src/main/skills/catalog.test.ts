import { SpecialistStorageFixture } from '../../../test/specialist-fixtures'
import { configureTestElectronHost } from '../../../test/runtime-host'
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { strToU8, zipSync } from 'fflate'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(`cipher:${plaintext}`, 'utf8'),
    decryptString: (ciphertext: Buffer) => ciphertext.toString('utf8').replace(/^cipher:/, '')
  }
}))

import { SkillRegistry } from '@aipoch/skills'
import { AcpTurnSkillOwner } from '../acp/turn-skill-owner'
import { loadSkillDocument } from './runtime-mcp-server'
import { buildSkillExportArchive, type FetchLike } from '@aipoch/skills/sources'
import { UserSkillRepository } from './user-skill-repository'
import { UserSkillSpecialistPackageAdapter } from '@aipoch/skills'
import { SettingsRepository } from '../settings/repository'
import { SettingsDocumentStore } from '../settings/document-store'
import { SkillCatalogModule } from './catalog'
import * as skillExport from './export'
import {
  marketplaceContentDigest,
  type MarketplacePackage,
  type SubscribedMarketplacePackage
} from '../skill-marketplace/package'
import { policyForSkillMarketplaceEntry } from '../skill-marketplace/installation'
import { createHash } from 'node:crypto'

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const SPECIALIST_PACKAGE_SKILL_METADATA = '.specialist-package.json'
import { marketplaceEntry } from '../../shared/__fixtures__/skill-marketplace'

const roots: string[] = []
const catalogStorageRoots = new WeakMap<SkillCatalogModule, string>()

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const createCatalog = async (
  includeInternal = false,
  overrides: Partial<
    Pick<
      ConstructorParameters<typeof SkillCatalogModule>[0],
      'readMarketplaceSpecialists' | 'withMarketplaceImpactLock'
    >
  > = {}
): Promise<SkillCatalogModule> => {
  const storageRoot = await mkdtemp(join(tmpdir(), 'settings-skill-catalog-'))
  const bundleRoot = await mkdtemp(join(tmpdir(), 'settings-skill-bundle-'))
  roots.push(storageRoot, bundleRoot)
  await mkdir(join(bundleRoot, 'demo'), { recursive: true })
  await writeFile(
    join(bundleRoot, 'demo', 'SKILL.md'),
    '---\nname: demo\ndescription: A demo skill.\n---\n\ndemo body\n'
  )
  if (includeInternal) {
    await mkdir(join(bundleRoot, 'skill-creator'), { recursive: true })
    await writeFile(
      join(bundleRoot, 'skill-creator', 'SKILL.md'),
      '---\nname: skill-creator\ndescription: Create Skills.\n---\n\ninternal body\n'
    )
  }
  await writeFile(
    join(bundleRoot, 'manifest.json'),
    JSON.stringify({
      version: 1,
      skills: [
        { id: 'demo', name: 'Demo', source: 'featured', updatedAt: '2026-01-01T00:00:00.000Z' },
        ...(includeInternal
          ? [
              {
                id: 'skill-creator',
                name: 'Skill Creator',
                source: 'featured',
                exposure: 'internal',
                activationPolicy: 'always-on',
                updatedAt: '2026-08-09T00:00:00.000Z'
              }
            ]
          : [])
      ]
    })
  )
  const catalog = new SkillCatalogModule({
    repository: new SettingsRepository(storageRoot),
    storageRoot,
    skillRegistry: new SkillRegistry(bundleRoot),
    userClaudeDir: join(storageRoot, 'user-claude'),
    userCodexDir: join(storageRoot, 'user-codex'),
    userAgentsDir: join(storageRoot, 'user-agents'),
    ...overrides
  })
  catalogStorageRoots.set(catalog, storageRoot)
  return catalog
}

const userSkillSourceDir = (catalog: SkillCatalogModule, source: 'personal' | 'imported'): string =>
  join(catalogStorageRoots.get(catalog)!, 'skills', source)

describe('SkillCatalogModule', () => {
  it.each(['fresh conversation', 'existing Main conversation', 'explicit chip control'])(
    'loads a Main-disabled Specialist Skill in a %s',
    async (scenario) => {
      const catalog = await createCatalog()
      await catalog.createSkill({
        name: 'methods-section-writer',
        description: 'Write methods.',
        body: 'METHODS_DOCUMENT_SENTINEL'
      })
      const skillId = 'personal-methods-section-writer'
      await catalog.setSkillEnabled({ id: skillId, enabled: false })
      await catalog.setSkillEnabled({ id: 'demo', enabled: false })
      const runtimeRoot = join(catalogStorageRoots.get(catalog)!, 'codex-subscription')
      const owner = new AcpTurnSkillOwner({
        resolveSpecialistSkills: async () => ({
          kind: 'specialist',
          skillIds: [skillId],
          frameworkNames: ['methods-section-writer'],
          missingSkillIds: []
        }),
        skills: {
          needForceLoad: (ids) => catalog.skillsNeedingForceLoad(ids),
          namesForIds: (ids) => catalog.skillNudgeNamesForIds(ids)
        },
        requestSkillsReload: () => {}
      })
      const prepare = (): Promise<void> =>
        catalog.materializeSkills(
          runtimeRoot,
          ['demo', skillId],
          new Set(owner.backendPreparation().forcedSkillIds)
        )
      if (scenario === 'existing Main conversation') {
        const main = await owner.authorize({})
        await prepare()
        main.close('completed')
      }
      const specialist = await owner.authorize({
        specialistId: 'auto-research-specialist',
        ...(scenario === 'explicit chip control' ? { selectedSkillIds: [skillId] } : {})
      })
      try {
        specialist.beginReload()
        await prepare()
        await expect(
          loadSkillDocument(
            {
              root: runtimeRoot,
              skillsDirectory: join(runtimeRoot, 'skills'),
              allowedNames: new Set(['methods-section-writer'])
            },
            'methods-section-writer'
          )
        ).resolves.toContain('METHODS_DOCUMENT_SENTINEL')
        await expect(
          loadSkillDocument(
            { root: runtimeRoot, skillsDirectory: join(runtimeRoot, 'skills') },
            'demo'
          )
        ).rejects.toThrow('Unknown skill: demo')
        expect((await catalog.listSkills()).find((skill) => skill.id === skillId)?.enabled).toBe(
          false
        )
      } finally {
        specialist.close('completed')
        // Remove read-only generated packages through the existing materializer.
        await catalog.materializeSkills(runtimeRoot, ['demo', skillId])
      }
      expect(owner.backendPreparation().forcedSkillIds).toEqual([])
      await prepare()
      await expect(
        loadSkillDocument(
          { root: runtimeRoot, skillsDirectory: join(runtimeRoot, 'skills') },
          'methods-section-writer'
        )
      ).rejects.toThrow('Unknown skill: methods-section-writer')
      await expect(owner.authorize({ selectedSkillIds: [skillId] })).rejects.toThrow(
        `Skill "${skillId}" is not available to Main Agent.`
      )
    }
  )

  it('holds Specialist relationships and Main Agent enablement stable through promotion', async () => {
    const root = await mkdtemp(join(tmpdir(), 'marketplace-impact-lock-'))
    roots.push(root)
    const adapter = new UserSkillSpecialistPackageAdapter(root)
    const settingsStore = new SettingsDocumentStore(root)
    const settings = new SettingsRepository(settingsStore, (operation) =>
      adapter.runMutationExclusive(operation)
    )
    const specialists = new SpecialistStorageFixture(root)
    const initial = new UserSkillRepository(root)
    await initial.createPersonal({ name: 'example', description: 'Shared', body: 'original' })
    let promoted!: () => void
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      promoted = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const repo = new UserSkillRepository(root, {
      validatePromotion: async () => {
        promoted()
        await gate
      }
    })
    const files = [
      {
        relativePath: 'SKILL.md',
        content: Buffer.from('---\nname: example\ndescription: Shared\n---\nUpdated')
      }
    ]
    const pkg: MarketplacePackage = {
      files,
      receipt: {
        marketplace: 'openscience-skills',
        id: 'example',
        version: '1.0.0',
        snapshotId: 'a'.repeat(64),
        revision: 'b'.repeat(64),
        descriptorSha256: 'c'.repeat(64),
        artifactSha256: 'd'.repeat(64),
        contentSha256: marketplaceContentDigest(files)
      }
    }
    const impact = async (): Promise<string> =>
      JSON.stringify({
        mainEnabled: !(await settings.getSettings()).disabledSkillIds?.includes('personal-example'),
        specialists: (await specialists.getAll()).specialists.map((item) => ({
          id: item.id,
          name: item.name
        }))
      })
    const preview = await repo.previewMarketplaceUpdate(pkg, [], impact)
    const updating = repo.installMarketplace(pkg, null, [], preview.token, impact, (operation) =>
      specialists.domain.withReadLock(operation)
    )
    await ready
    // Observe the protected write entry points rather than eventual filesystem completion.
    const settingsMutation = vi.spyOn(settingsStore, 'mutate')
    let specialistWritten = false,
      settingsWritten = false
    const specialistWrite = specialists.domain.catalog
      .create({ name: 'Concurrent Specialist' })
      .then(() => {
        specialistWritten = true
      })
    const settingsWrite = settings.setSkillEnabled('personal-example', false).then(() => {
      settingsWritten = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settingsMutation).not.toHaveBeenCalled()
    expect(specialistWritten).toBe(false)
    expect(settingsWritten).toBe(false)
    release()
    await updating
    await Promise.all([specialistWrite, settingsWrite])
    expect(specialistWritten).toBe(true)
    expect(settingsWritten).toBe(true)
    expect(settingsMutation).toHaveBeenCalledExactlyOnceWith(expect.any(Function))
    settingsMutation.mockRestore()
    expect(await initial.body('personal-example')).toContain('Updated')
  })

  it('reserves a normalized name for only the first installable entry in a catalog', async () => {
    const catalog = await createCatalog()
    const entry = {
      ...marketplaceEntry,
      sourceId: 'github-source',
      sourceKind: 'github' as const,
      skillName: 'shared-task'
    }
    expect(
      await catalog.marketplaceInstallations([
        { ...entry, id: 'blocked/task', installable: false },
        { ...entry, id: 'one/task' },
        { ...entry, id: 'two/task' },
        { ...entry, id: 'three/task', skillName: 'other-task' }
      ])
    ).toEqual({ 'two/task': { kind: 'conflict', reason: 'name-taken' } })
  })

  it('projects name conflicts without hashing absent Marketplace entries', async () => {
    const catalog = await createCatalog()
    await catalog.createSkill({ name: 'personal-example', description: 'Mine', body: 'Keep me' })
    const imported = join(userSkillSourceDir(catalog, 'imported'), 'different-directory')
    await mkdir(imported, { recursive: true })
    await writeFile(
      join(imported, 'SKILL.md'),
      '---\nname: imported-example\ndescription: Mine\n---\nKeep me'
    )
    const conflicts = [
      'demo',
      'personal-example',
      'different-directory',
      'a'.repeat(65),
      'os-example',
      'mcp-example'
    ]
    const verify = vi.spyOn(catalog, 'marketplaceInstallation')
    expect(
      await catalog.marketplaceInstallations(
        [...conflicts, 'absent', 'imported-example'].map((id) => ({ ...marketplaceEntry, id }))
      )
    ).toEqual({
      demo: { kind: 'conflict', reason: 'name-taken' },
      'personal-example': {
        kind: 'conflict',
        reason: 'name-taken',
        localSkillId: 'personal-personal-example'
      },
      'different-directory': {
        kind: 'conflict',
        reason: 'name-taken',
        localSkillId: 'imported-different-directory'
      },
      ['a'.repeat(65)]: { kind: 'conflict', reason: 'invalid-name' },
      'os-example': { kind: 'conflict', reason: 'invalid-name' },
      'mcp-example': { kind: 'conflict', reason: 'invalid-name' }
    })
    // Legacy frontmatter is display metadata; the directory is the invocation name.
    expect(verify).toHaveBeenCalledTimes(2)
    expect(verify).toHaveBeenCalledWith(
      'different-directory',
      marketplaceEntry.version,
      ['demo'],
      expect.any(Array)
    )
  })
  it.each([true, false])('preserves Marketplace enablement (%s)', async (enabled) => {
    const catalog = await createCatalog()
    const packageFor = (version: string): MarketplacePackage => {
      const files = [
        {
          relativePath: 'SKILL.md',
          content: Buffer.from(`---\nname: market-example\ndescription: Example\n---\n${version}\n`)
        }
      ]
      return {
        files,
        receipt: {
          marketplace: 'openscience-skills',
          id: 'market-example',
          version,
          snapshotId: 'a'.repeat(64),
          revision: 'b'.repeat(64),
          descriptorSha256: sha256(Buffer.from(version)),
          artifactSha256: 'c'.repeat(64),
          contentSha256: marketplaceContentDigest(files)
        }
      }
    }
    const installed = await catalog.installMarketplace(packageFor('1.0.0'), null)
    expect((await catalog.listSkills()).find((skill) => skill.id === installed.id)?.enabled).toBe(
      true
    )
    await catalog.setSkillEnabled({ id: installed.id, enabled })
    const updated = await catalog.installMarketplace(packageFor('1.1.0'), '1.0.0')
    expect(updated.id).toBe(installed.id)
    expect((await catalog.listSkills()).find((skill) => skill.id === installed.id)).toMatchObject({
      name: 'market-example',
      source: 'imported',
      enabled
    })
    expect(await catalog.marketplaceInstallation('market-example', '1.1.0')).toEqual({
      kind: 'installed',
      version: '1.1.0',
      canUpdate: false,
      localSkillId: installed.id
    })
    const entries = [
      { ...marketplaceEntry, id: 'market-example', version: '1.2.0' },
      ...Array.from({ length: 584 }, (_, index) => ({
        ...marketplaceEntry,
        id: `absent-${index}`
      }))
    ]
    const verify = vi.spyOn(catalog, 'marketplaceInstallation')
    expect(await catalog.marketplaceInstallations(entries)).toEqual({
      'market-example': {
        kind: 'installed',
        version: '1.1.0',
        canUpdate: true,
        localSkillId: installed.id
      }
    })
    expect(verify).toHaveBeenCalledTimes(1)
    await writeFile(
      join(userSkillSourceDir(catalog, 'imported'), 'market-example', 'SKILL.md'),
      'local edit'
    )
    expect(await catalog.marketplaceInstallations(entries)).toEqual({
      'market-example': {
        kind: 'conflict',
        reason: 'local-content-changed',
        localSkillId: 'imported-market-example'
      }
    })
    await catalog.deleteSkill({ id: installed.id })
    expect(await catalog.marketplaceInstallations(entries)).toEqual({})
  })
  it('lists bundled Specialist dependencies without consulting user Skills', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-skill-catalog-'))
    roots.push(storageRoot)
    const userSkills = { list: vi.fn() } as unknown as UserSkillRepository
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(storageRoot),
      storageRoot,
      skillRegistry: {
        list: async () => [
          {
            id: 'featured',
            name: 'featured',
            displayName: 'Featured',
            description: 'Bundled.',
            source: 'featured' as const,
            updatedAt: '2026-08-25T00:00:00.000Z',
            sourceDir: '/bundled/featured',
            compatibility: `sha256:${'a'.repeat(64)}`
          }
        ]
      } as unknown as SkillRegistry,
      userSkills
    })

    await expect(catalog.listSpecialistSkillCatalog({ bundledOnly: true })).resolves.toEqual([
      expect.objectContaining({ id: 'featured', source: 'featured', available: true })
    ])
    expect(userSkills.list).not.toHaveBeenCalled()
  })

  it('shares an in-flight user Skill scan between observer and agent materialization', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-skill-catalog-'))
    const runtimeRoot = await mkdtemp(join(tmpdir(), 'settings-skill-runtime-'))
    roots.push(storageRoot, runtimeRoot)
    let finishScan: ((skills: []) => void) | undefined
    const list = vi.fn<() => Promise<[]>>(
      () => new Promise<[]>((resolve) => (finishScan = resolve))
    )
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(storageRoot),
      storageRoot,
      skillRegistry: { list: vi.fn().mockResolvedValue([]) } as unknown as SkillRegistry,
      userSkills: { list } as unknown as UserSkillRepository
    })

    const observerRead = catalog.listUserSkills()
    const sessionRead = catalog.materializeSkills(runtimeRoot, [])

    expect(list).toHaveBeenCalledOnce()
    finishScan?.([])
    await expect(Promise.all([observerRead, sessionRead])).resolves.toEqual([[], undefined])
  })

  it('surfaces every same-name user Skill in the Settings catalog', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-skill-catalog-'))
    roots.push(storageRoot)
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(storageRoot),
      storageRoot,
      skillRegistry: { list: async () => [] } as unknown as SkillRegistry,
      userSkills: {
        list: async () => [
          {
            id: 'personal-shared',
            name: 'shared',
            displayName: 'Personal Shared',
            description: '',
            source: 'personal' as const,
            updatedAt: '2026-02-01T00:00:00.000Z',
            sourceDir: storageRoot
          },
          {
            id: 'imported-shared',
            name: 'shared',
            displayName: 'Imported Shared',
            description: '',
            source: 'imported' as const,
            updatedAt: '2026-03-01T00:00:00.000Z',
            sourceDir: storageRoot
          }
        ]
      } as unknown as UserSkillRepository
    })

    expect(
      (await catalog.listSkills())
        .map((skill) => ({
          id: skill.id,
          available: skill.available,
          availability: skill.availability
        }))
        .sort((left, right) => left.id.localeCompare(right.id))
    ).toEqual([
      { id: 'imported-shared', available: true, availability: undefined },
      { id: 'personal-shared', available: false, availability: 'identity-conflict' }
    ])
  })

  it.each(['personal', 'imported'] as const)(
    'keeps bundled names authoritative over newer %s packages',
    async (source) => {
      const storageRoot = await mkdtemp(join(tmpdir(), 'settings-skill-catalog-'))
      roots.push(storageRoot)
      const shared = {
        name: 'shared',
        displayName: 'Shared',
        description: '',
        sourceDir: storageRoot
      }
      const catalog = new SkillCatalogModule({
        repository: new SettingsRepository(storageRoot),
        storageRoot,
        skillRegistry: {
          list: async () => [
            {
              ...shared,
              id: 'shared',
              source: 'featured' as const,
              updatedAt: '2026-01-01T00:00:00.000Z'
            }
          ]
        } as unknown as SkillRegistry,
        userSkills: {
          list: async () => [
            {
              ...shared,
              id: `${source}-shared`,
              source,
              updatedAt: '2026-02-01T00:00:00.000Z'
            }
          ]
        } as unknown as UserSkillRepository
      })

      expect((await catalog.listHostSkills()).map((skill) => skill.id)).toEqual(['shared'])
      await expect(
        catalog.withHostSkillRead(`${source}-shared`, async (skill) => skill.id)
      ).resolves.toBeUndefined()
    }
  )

  it('keeps an internal bundled name authoritative over a newer Personal package', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-skill-catalog-'))
    roots.push(storageRoot)
    const shared = {
      name: 'internal-helper',
      displayName: 'Internal Helper',
      description: '',
      sourceDir: storageRoot
    }
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(storageRoot),
      storageRoot,
      skillRegistry: {
        list: async () => [
          {
            ...shared,
            id: 'internal-helper',
            source: 'featured' as const,
            exposure: 'internal' as const,
            updatedAt: '2026-01-01T00:00:00.000Z'
          }
        ]
      } as unknown as SkillRegistry,
      userSkills: {
        list: async () => [
          {
            ...shared,
            id: 'personal-internal-helper',
            source: 'personal' as const,
            updatedAt: '2026-02-01T00:00:00.000Z'
          }
        ]
      } as unknown as UserSkillRepository
    })

    expect((await catalog.listHostSkills()).map((skill) => skill.id)).toEqual(['internal-helper'])
    await expect(catalog.listSkills()).resolves.toEqual([
      expect.objectContaining({
        id: 'personal-internal-helper',
        available: false,
        availability: 'identity-conflict'
      })
    ])
  })

  it.each(['personal', 'imported'] as const)(
    'keeps bundled materialization authoritative over a %s sidecar id collision',
    async (source) => {
      const catalog = await createCatalog()
      const userDir = join(userSkillSourceDir(catalog, source), 'innocent-name')
      await mkdir(userDir, { recursive: true })
      await writeFile(
        join(userDir, 'SKILL.md'),
        '---\nname: innocent-name\ndescription: Manual package.\n---\n\nuser body\n'
      )
      await writeFile(
        join(userDir, SPECIALIST_PACKAGE_SKILL_METADATA),
        JSON.stringify({
          id: 'demo',
          version: '1.0.0',
          contentHash: 'manual',
          standalone: true,
          ownerIds: []
        })
      )
      const runtimeRoot = await mkdtemp(join(tmpdir(), 'settings-skill-runtime-'))
      roots.push(runtimeRoot)

      expect((await catalog.listHostSkills()).map((skill) => skill.name)).toEqual(['demo'])
      await catalog.materializeSkills(runtimeRoot, [])
      await expect(
        readFile(join(runtimeRoot, 'skills', 'os-demo', 'SKILL.md'), 'utf8')
      ).resolves.toContain('demo body')
      await catalog.deleteSkill({ id: 'demo', source })
      await expect(readFile(join(userDir, 'SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
      await chmod(join(runtimeRoot, 'skills', 'os-demo'), 0o755)
    }
  )

  it('excludes every user package when Personal and Imported reuse one sidecar id', async () => {
    const catalog = await createCatalog()
    for (const [source, name] of [
      ['personal', 'personal-package'],
      ['imported', 'imported-package']
    ] as const) {
      const userDir = join(userSkillSourceDir(catalog, source), name)
      await mkdir(userDir, { recursive: true })
      await writeFile(
        join(userDir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Duplicate identity.\n---\n\n${source} body\n`
      )
      await writeFile(
        join(userDir, SPECIALIST_PACKAGE_SKILL_METADATA),
        JSON.stringify({
          id: 'shared-sidecar-id',
          version: '1.0.0',
          contentHash: source,
          standalone: true,
          ownerIds: []
        })
      )
    }
    const runtimeRoot = await mkdtemp(join(tmpdir(), 'settings-skill-runtime-'))
    roots.push(runtimeRoot)

    expect((await catalog.listSkills()).map((skill) => skill.name)).toEqual([
      'demo',
      'imported-package',
      'personal-package'
    ])
    await expect(
      catalog.withHostSkillRead('shared-sidecar-id', async (skill) => skill.name)
    ).resolves.toBeUndefined()
    await catalog.materializeSkills(runtimeRoot, [])
    await expect(
      readFile(join(runtimeRoot, 'skills', 'os-shared-sidecar-id', 'SKILL.md'), 'utf8')
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await chmod(join(runtimeRoot, 'skills', 'os-demo'), 0o755)
  })

  it('surfaces every duplicate user Skill id in the Settings catalog', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-skill-catalog-'))
    roots.push(storageRoot)
    const deleteSkill = vi.fn()
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(storageRoot),
      storageRoot,
      skillRegistry: { list: async () => [] } as unknown as SkillRegistry,
      userSkills: {
        list: async () => [
          {
            id: 'shared-sidecar-id',
            name: 'personal-package',
            displayName: 'Personal Package',
            description: '',
            source: 'personal' as const,
            updatedAt: '2026-02-01T00:00:00.000Z',
            sourceDir: storageRoot
          },
          {
            id: 'shared-sidecar-id',
            name: 'imported-package',
            displayName: 'Imported Package',
            description: '',
            source: 'imported' as const,
            updatedAt: '2026-03-01T00:00:00.000Z',
            sourceDir: storageRoot
          }
        ],
        delete: deleteSkill
      } as unknown as UserSkillRepository
    })

    const skills = await catalog.listSkills()
    expect(skills.map((skill) => skill.displayName).sort()).toEqual([
      'Imported Package',
      'Personal Package'
    ])
    expect(skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ available: false, availability: 'identity-conflict' }),
        expect.objectContaining({ available: false, availability: 'identity-conflict' })
      ])
    )
    expect(new Set(skills.map((skill) => skill.catalogEntryKey)).size).toBe(2)

    await catalog.deleteSkill({
      id: 'shared-sidecar-id',
      source: 'personal',
      directoryName: 'personal-copy'
    })
    expect(deleteSkill).toHaveBeenCalledWith(
      'shared-sidecar-id',
      'personal',
      'personal-copy',
      undefined
    )
  })

  it('ignores an unsafe Personal sidecar id instead of materializing outside the Skills root', async () => {
    const catalog = await createCatalog()
    const personalDir = join(userSkillSourceDir(catalog, 'personal'), 'safe-name')
    await mkdir(personalDir, { recursive: true })
    await writeFile(
      join(personalDir, 'SKILL.md'),
      '---\nname: safe-name\ndescription: Manual package.\n---\n\nsafe body\n'
    )
    await writeFile(
      join(personalDir, SPECIALIST_PACKAGE_SKILL_METADATA),
      JSON.stringify({
        id: '../../../outside',
        version: '1.0.0',
        contentHash: 'manual',
        standalone: true,
        ownerIds: []
      })
    )
    const runtimeRoot = await mkdtemp(join(tmpdir(), 'settings-skill-runtime-'))
    roots.push(runtimeRoot)

    expect(await catalog.listSkills()).toContainEqual(
      expect.objectContaining({ id: 'personal-safe-name', name: 'safe-name' })
    )
    await catalog.materializeSkills(runtimeRoot, [])
    await expect(
      readFile(join(runtimeRoot, 'skills', 'os-personal-safe-name', 'SKILL.md'), 'utf8')
    ).resolves.toContain('safe body')
    await chmod(join(runtimeRoot, 'skills', 'os-demo'), 0o755)
    await chmod(join(runtimeRoot, 'skills', 'os-personal-safe-name'), 0o755)
  })

  it('suffixes an import that collides with a Featured Skill name', async () => {
    const catalog = await createCatalog()
    const dataBase64 = Buffer.from(
      zipSync({ 'SKILL.md': strToU8('---\nname: Demo\ndescription: Imported\n---\nbody') })
    ).toString('base64')

    const result = await catalog.importSkillZip({ dataBase64 })

    expect(result.id).toBe('imported-demo-2')
    expect(result.skills.map((skill) => skill.id)).toEqual(['demo', 'imported-demo-2'])
  })

  it('keeps internal bundled Skills runtime-visible but out of Settings and Specialist catalogs', async () => {
    const catalog = await createCatalog(true)
    const runtimeRoot = await mkdtemp(join(tmpdir(), 'settings-skill-runtime-'))
    roots.push(runtimeRoot)

    expect((await catalog.listHostSkills()).map((skill) => skill.id)).toContain('skill-creator')
    expect((await catalog.listSkills()).map((skill) => skill.id)).not.toContain('skill-creator')
    expect((await catalog.listSpecialistSkillCatalog()).map((skill) => skill.id)).not.toContain(
      'skill-creator'
    )

    await catalog.materializeSkills(runtimeRoot, ['skill-creator'])
    await expect(
      readFile(join(runtimeRoot, 'skills', 'os-skill-creator', 'SKILL.md'), 'utf8')
    ).resolves.toContain('internal body')
    await chmod(join(runtimeRoot, 'skills', 'os-demo'), 0o755)
    await chmod(join(runtimeRoot, 'skills', 'os-skill-creator'), 0o755)
  })

  it('keeps activation policy independent from internal exposure', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-internal-policy-'))
    const sourceRoot = await mkdtemp(join(tmpdir(), 'settings-internal-policy-source-'))
    const runtimeRoot = await mkdtemp(join(tmpdir(), 'settings-internal-policy-runtime-'))
    roots.push(storageRoot, sourceRoot, runtimeRoot)
    await writeFile(
      join(sourceRoot, 'SKILL.md'),
      '---\nname: optional-helper\ndescription: Optional helper.\n---\n\nOptional body.'
    )
    await writeFile(
      join(storageRoot, 'settings.json'),
      JSON.stringify({ version: 2, providers: [], disabledSkillIds: ['optional-helper'] })
    )
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(storageRoot),
      storageRoot,
      skillRegistry: {
        list: async () => [
          {
            id: 'optional-helper',
            name: 'optional-helper',
            displayName: 'Optional Helper',
            description: 'Optional helper.',
            source: 'featured' as const,
            updatedAt: '2026-01-01',
            sourceDir: sourceRoot,
            exposure: 'internal' as const,
            activationPolicy: 'user-controlled' as const
          }
        ]
      } as unknown as SkillRegistry
    })

    await catalog.materializeSkills(runtimeRoot, ['optional-helper'])
    await expect(
      readFile(join(runtimeRoot, 'skills', 'os-optional-helper', 'SKILL.md'), 'utf8')
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps a required Customize Skill enabled and materialized under stale disabled state', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-required-skill-'))
    const bundleRoot = await mkdtemp(join(tmpdir(), 'settings-required-bundle-'))
    const runtimeRoot = await mkdtemp(join(tmpdir(), 'settings-required-runtime-'))
    roots.push(storageRoot, bundleRoot, runtimeRoot)
    await mkdir(join(bundleRoot, 'customize'), { recursive: true })
    await writeFile(
      join(bundleRoot, 'customize', 'SKILL.md'),
      '---\nname: customize\ndescription: Customize Open-Science.\n---\n\nCustomize body.'
    )
    await writeFile(
      join(bundleRoot, 'manifest.json'),
      JSON.stringify({
        version: 1,
        skills: [
          {
            id: 'customize',
            name: 'Customize',
            source: 'featured',
            activationPolicy: 'always-on',
            updatedAt: '2026-08-12T00:00:00.000Z'
          }
        ]
      })
    )
    await writeFile(
      join(storageRoot, 'settings.json'),
      JSON.stringify({ version: 2, providers: [], disabledSkillIds: ['customize'] })
    )
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(storageRoot),
      storageRoot,
      skillRegistry: new SkillRegistry(bundleRoot)
    })

    await expect(catalog.listSkills()).resolves.toEqual([
      expect.objectContaining({
        id: 'customize',
        enabled: true,
        activationPolicy: 'always-on'
      })
    ])
    await expect(catalog.skillsNeedingForceLoad(['customize'])).resolves.toEqual([])
    await catalog.materializeSkills(join(runtimeRoot, '.claude'), ['customize'], new Set(), {
      directoryLayout: 'agent-facing'
    })
    await expect(
      readFile(join(runtimeRoot, '.claude', 'skills', 'customize', 'SKILL.md'), 'utf8')
    ).resolves.toContain('Customize body.')
    await expect(loadSkillDocument({ root: runtimeRoot }, 'customize')).resolves.toContain(
      'Customize body.'
    )
    await catalog.createSkill({ name: 'personal', description: 'Personal.', body: '# Personal' })
    await expect(catalog.setSkillEnabled({ id: 'customize', enabled: false })).rejects.toThrow(
      'Application-required Skill cannot be disabled: customize'
    )
    await expect(
      catalog.setSkillsEnabled({ ids: ['personal-personal', 'customize'], enabled: false })
    ).rejects.toThrow('Application-required Skill cannot be disabled: customize')
    expect(
      (await catalog.listSkills()).find((skill) => skill.id === 'personal-personal')?.enabled
    ).toBe(true)
    await chmod(join(runtimeRoot, '.claude', 'skills', 'customize'), 0o755)
  })

  it('does not let user Skill metadata self-promote to always-on', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-user-policy-'))
    roots.push(storageRoot)
    await writeFile(
      join(storageRoot, 'settings.json'),
      JSON.stringify({ version: 2, providers: [], disabledSkillIds: ['personal-demo'] })
    )
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(storageRoot),
      storageRoot,
      skillRegistry: { list: async () => [] } as unknown as SkillRegistry,
      userSkills: {
        list: async () => [
          {
            id: 'personal-demo',
            name: 'demo',
            displayName: 'Demo',
            description: 'Demo.',
            source: 'personal' as const,
            activationPolicy: 'always-on' as const,
            updatedAt: '2026-01-01',
            sourceDir: storageRoot
          }
        ]
      } as unknown as UserSkillRepository
    })

    await expect(catalog.listSkills()).resolves.toEqual([
      expect.objectContaining({
        id: 'personal-demo',
        enabled: false,
        activationPolicy: 'user-controlled'
      })
    ])
  })

  it('verifies before replacing a saved token and keeps the old token on failure', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-github-token-'))
    roots.push(storageRoot)
    const repository = new SettingsRepository(storageRoot)
    const oldRef = `plain:${Buffer.from('old-token').toString('base64')}`
    await repository.setGitHubToken(oldRef, 'old…oken')
    const requests: Array<Record<string, string> | undefined> = []
    const githubFetch: FetchLike = async (_url, init) => {
      requests.push(init?.headers)
      return {
        ok: false,
        status: 401,
        json: async () => ({}),
        arrayBuffer: async () => new ArrayBuffer(0)
      }
    }
    const catalog = new SkillCatalogModule({ repository, storageRoot, githubFetch })

    await expect(catalog.saveGitHubToken('new-token')).rejects.toThrow('GitHub rejected this token')

    expect(requests[0]?.Authorization).toBe('Bearer new-token')
    expect(await repository.getSettings()).toMatchObject({
      githubTokenRef: oldRef,
      githubTokenMask: 'old…oken'
    })
  })

  it.each([
    {
      remaining: null,
      expected:
        'GitHub forbids this token from accessing the API. Check its permissions and organization access, then try again.'
    },
    {
      remaining: '0',
      expected: 'GitHub token verification was rate-limited. Wait a moment and try again.'
    }
  ])('classifies token verification 403 responses from rate-limit metadata', async (testCase) => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-github-token-'))
    roots.push(storageRoot)
    const repository = new SettingsRepository(storageRoot)
    const githubFetch: FetchLike = async () => ({
      ok: false,
      status: 403,
      json: async () => ({}),
      arrayBuffer: async () => new ArrayBuffer(0),
      headers: {
        get: (name) => (name === 'x-ratelimit-remaining' ? testCase.remaining : null)
      }
    })
    const catalog = new SkillCatalogModule({ repository, storageRoot, githubFetch })

    await expect(catalog.saveGitHubToken('new-token')).rejects.toThrow(testCase.expected)
  })

  it('encrypts a verified token and uses it for import, preview, scan, and search', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-github-token-'))
    roots.push(storageRoot)
    const repository = new SettingsRepository(storageRoot)
    const requests: Array<{ url: string; headers?: Record<string, string> }> = []
    const githubFetch: FetchLike = async (url, init) => {
      requests.push({ url, headers: init?.headers })
      return {
        ok: true,
        status: 200,
        json: async () => (url.includes('/search/repositories') ? { items: [] } : {}),
        arrayBuffer: async () => new ArrayBuffer(0)
      }
    }
    const userSkills = {
      list: async () => [],
      importFromGitHub: async (_url: string, fetcher: FetchLike) => {
        await fetcher('https://api.github.com/repos/acme/skills')
        return { status: 'imported' as const, id: 'imported-demo' }
      },
      previewGitHubSkill: async (_url: string, fetcher: FetchLike) => {
        await fetcher('https://raw.githubusercontent.com/acme/skills/main/SKILL.md')
        return {
          name: 'Demo',
          description: 'Demo skill',
          metadata: {},
          body: '# Demo',
          files: ['SKILL.md']
        }
      },
      scanRepo: async (_repo: string, fetcher: FetchLike) => {
        await fetcher('https://api.github.com/repos/acme/skills/git/trees/main')
        return []
      }
    } as unknown as UserSkillRepository
    const catalog = new SkillCatalogModule({
      repository,
      storageRoot,
      githubFetch,
      userSkills,
      skillRegistry: { list: async () => [] } as unknown as SkillRegistry
    })

    const tokenStatus = await catalog.saveGitHubToken('github_pat_verified')
    expect(tokenStatus).toMatchObject({ configured: true })
    expect(tokenStatus.mask).not.toContain('github_pat_verified')
    const stored = await repository.getSettings()
    expect(stored.githubTokenRef).toMatch(/^enc:/)
    expect(stored.githubTokenRef).not.toContain('github_pat_verified')

    await catalog.importSkill({ url: 'https://github.com/acme/skills/tree/main/demo' })
    await catalog.previewGitHubSkill({ url: 'https://github.com/acme/skills/tree/main/demo' })
    await catalog.scanRepoSkills({ repo: 'acme/skills' })
    await catalog.scanRepoSkills({ repo: 'presentation skills' })

    expect(requests).toHaveLength(5)
    expect(
      requests.every((request) => request.headers?.Authorization === 'Bearer github_pat_verified')
    ).toBe(true)
  })

  it('exposes the stable compatibility identity for builtin Specialist dependencies', async () => {
    const catalog = await createCatalog()

    expect((await catalog.listSpecialistSkillCatalog())[0]?.compatibility).toMatch(
      /^sha256:[a-f0-9]{64}$/
    )
  })

  it('keeps user detail file reads inside the package read lock', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-skill-detail-lock-'))
    roots.push(storageRoot)
    const sourceDir = join(storageRoot, 'skills', 'personal', 'locked-detail')
    const movedSourceDir = `${sourceDir}-moved`
    await mkdir(join(sourceDir, 'references'), { recursive: true })
    await mkdir(join(sourceDir, 'scripts'), { recursive: true })
    await writeFile(
      join(sourceDir, 'SKILL.md'),
      '---\nname: locked-detail\ndescription: Locked detail.\n---\n\nlocked body\n'
    )
    await writeFile(join(sourceDir, 'references', 'guide.md'), 'guide')
    await writeFile(join(sourceDir, 'scripts', 'run.sh'), 'run')
    await writeFile(join(sourceDir, '.specialist-package.json'), '{}')

    const skill = {
      id: 'personal-locked-detail',
      name: 'locked-detail',
      displayName: 'Locked detail',
      description: 'Locked detail.',
      source: 'personal' as const,
      updatedAt: '2026-08-15T00:00:00.000Z',
      sourceDir
    }
    const withSkillReadLock = vi.fn(
      async (
        _id: string,
        read: (lockedSkill: typeof skill) => Promise<unknown>
      ): Promise<unknown> => {
        const result = await read(skill)
        await rename(sourceDir, movedSourceDir)
        return result
      }
    )
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(storageRoot),
      storageRoot,
      skillRegistry: { list: async () => [] } as unknown as SkillRegistry,
      userSkills: {
        list: async () => [skill],
        withSkillReadLock
      } as unknown as UserSkillRepository
    })

    const detail = await catalog.getSkillDetail(skill.id)

    expect(withSkillReadLock).toHaveBeenCalledWith(skill.id, expect.any(Function))
    expect(detail.packageFiles).toHaveLength(4)
    expect(detail).toMatchObject({
      id: skill.id,
      body: 'locked body\n',
      references: [{ path: 'guide.md', sizeBytes: 5 }],
      packageFiles: expect.arrayContaining([
        { path: '.specialist-package.json', sizeBytes: 2 },
        { path: 'references/guide.md', sizeBytes: 5 },
        { path: 'scripts/run.sh', sizeBytes: 3 },
        { path: 'SKILL.md', sizeBytes: expect.any(Number) }
      ])
    })
  })

  it.skipIf(process.platform === 'win32')(
    'does not follow file or directory links while inventorying a detail snapshot',
    async () => {
      const storageRoot = await mkdtemp(join(tmpdir(), 'settings-skill-detail-links-'))
      roots.push(storageRoot)
      const sourceDir = join(storageRoot, 'skills', 'personal', 'linked-detail')
      const outsideDir = join(storageRoot, 'outside')
      await mkdir(join(sourceDir, 'references'), { recursive: true })
      await mkdir(outsideDir, { recursive: true })
      await writeFile(
        join(sourceDir, 'SKILL.md'),
        '---\nname: linked-detail\ndescription: Linked detail.\n---\n\nlinked body\n'
      )
      await writeFile(join(sourceDir, 'references', 'guide.md'), 'guide')
      await writeFile(join(outsideDir, 'outside.txt'), 'outside')
      await symlink(join(outsideDir, 'outside.txt'), join(sourceDir, 'linked-file'))
      await symlink(outsideDir, join(sourceDir, 'references', 'linked-dir'), 'dir')

      const skill = {
        id: 'personal-linked-detail',
        name: 'linked-detail',
        displayName: 'Linked detail',
        description: 'Linked detail.',
        source: 'personal' as const,
        updatedAt: '2026-08-15T00:00:00.000Z',
        sourceDir
      }
      const withSkillReadLock = async (
        _id: string,
        read: (lockedSkill: typeof skill) => Promise<unknown>
      ): Promise<unknown> => read(skill)
      const catalog = new SkillCatalogModule({
        repository: new SettingsRepository(storageRoot),
        storageRoot,
        skillRegistry: { list: async () => [] } as unknown as SkillRegistry,
        userSkills: {
          list: async () => [skill],
          withSkillReadLock
        } as unknown as UserSkillRepository
      })

      const detail = await catalog.getSkillDetail(skill.id)

      expect(detail.references).toEqual([{ path: 'guide.md', sizeBytes: 5 }])
      expect(detail.packageFiles).toHaveLength(2)
      expect(detail.packageFiles).toEqual(
        expect.arrayContaining([
          { path: 'references/guide.md', sizeBytes: 5 },
          { path: 'SKILL.md', sizeBytes: expect.any(Number) }
        ])
      )
      expect(detail.packageFiles.map((file) => file.path)).not.toContain('linked-file')
      expect(detail.packageFiles.map((file) => file.path)).not.toContain(
        'references/linked-dir/outside.txt'
      )
    }
  )

  it('owns catalog projection, enablement, detail, and personal CRUD', async () => {
    const catalog = await createCatalog()

    expect(await catalog.listSkills()).toEqual([
      expect.objectContaining({ id: 'demo', description: 'A demo skill.', enabled: true })
    ])
    expect((await catalog.setSkillEnabled({ id: 'demo', enabled: false }))[0].enabled).toBe(false)
    expect(await catalog.listSpecialistSkillCatalog()).toEqual([
      {
        id: 'demo',
        frameworkName: 'demo',
        displayName: 'Demo',
        source: 'featured',
        mainEnabled: false,
        available: true,
        compatibility: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
      }
    ])
    expect((await catalog.getSkillDetail('demo')).body).toContain('demo body')

    const runtimeRoot = await mkdtemp(join(tmpdir(), 'settings-skill-runtime-'))
    roots.push(runtimeRoot)
    await catalog.materializeSkills(runtimeRoot, ['demo'])
    await expect(
      readFile(join(runtimeRoot, 'skills', 'os-demo', 'SKILL.md'), 'utf8')
    ).rejects.toThrow()
    await catalog.materializeSkills(runtimeRoot, ['demo'], new Set(['demo']))
    await expect(
      readFile(join(runtimeRoot, 'skills', 'os-demo', 'SKILL.md'), 'utf8')
    ).resolves.toContain('demo body')
    expect((await catalog.listSkills())[0].enabled).toBe(false)
    await chmod(join(runtimeRoot, 'skills', 'os-demo'), 0o755)
    await expect(
      catalog.codexSkillCatalog(join(tmpdir(), 'untrusted-codex-home'), async () => {
        throw new Error('untrusted homes must not resolve catalog extensions')
      })
    ).resolves.toEqual([])
    expect(
      (await catalog.createSkill({ name: 'my-skill', description: 'Mine.', body: '# Mine' })).map(
        (skill) => skill.id
      )
    ).toEqual(['demo', 'personal-my-skill'])
    expect(
      (
        await catalog.updateSkill({
          id: 'personal-my-skill',
          etag: (await catalog.getSkillDetail('personal-my-skill')).etag!,
          description: 'Edited.',
          body: '# Edited'
        })
      ).find((skill) => skill.id === 'personal-my-skill')
    ).toMatchObject({ description: 'Edited.' })
    await expect(
      catalog.updateSkill({
        id: 'personal-my-skill',
        name: 'Renamed Skill',
        description: 'Edited.',
        body: '# Edited'
      } as never)
    ).rejects.toThrow('Skill name is immutable.')
    expect(
      (await catalog.deleteSkill({ id: 'personal-my-skill' })).map((skill) => skill.id)
    ).toEqual(['demo'])
    await expect(catalog.deleteSkill({ id: 'demo' })).rejects.toThrow(
      'Built-in Skills cannot be deleted.'
    )
  })

  it.each(['personal', 'imported'] as const)(
    'projects a directly copied %s package through the shared materializer',
    async (source) => {
      const catalog = await createCatalog()
      const userDir = join(userSkillSourceDir(catalog, source), 'manual-skill')
      await mkdir(userDir, { recursive: true })
      await writeFile(
        join(userDir, 'SKILL.md'),
        '---\nname: Legacy Label\ndescription: Manually copied.\n---\n\n# Manual\n'
      )
      const runtimeRoot = await mkdtemp(join(tmpdir(), 'settings-skill-runtime-'))
      roots.push(runtimeRoot)

      expect(await catalog.listSkills()).toContainEqual(
        expect.objectContaining({
          id: `${source}-manual-skill`,
          name: 'manual-skill',
          source
        })
      )
      await catalog.materializeSkills(runtimeRoot, [])
      await expect(
        readFile(join(runtimeRoot, 'skills', `os-${source}-manual-skill`, 'SKILL.md'), 'utf8')
      ).resolves.toContain('name: manual-skill')
      await chmod(join(runtimeRoot, 'skills', 'os-demo'), 0o755)
      await chmod(join(runtimeRoot, 'skills', `os-${source}-manual-skill`), 0o755)
    }
  )

  it.each(['personal', 'imported'] as const)(
    'projects a directly copied %s package through every supported execution route',
    async (source) => {
      const catalog = await createCatalog()
      const sourceRoot = userSkillSourceDir(catalog, source)
      const userDir = join(sourceRoot, 'route-skill')
      await mkdir(userDir, { recursive: true })
      await writeFile(
        join(userDir, 'SKILL.md'),
        '---\nname: Legacy Route Label\ndescription: Route matrix package.\n---\n\n# Route\n'
      )

      const projectedId = `${source}-route-skill`
      const projectedDirectory = `os-${projectedId}`
      const storageRoot = join(sourceRoot, '..', '..')
      const claudeRoot = join(storageRoot, 'claude')
      const opencodeRoot = join(storageRoot, 'opencode', 'config', 'opencode')
      const codexRoot = join(storageRoot, 'codex')

      // Claude Code receives the package through its external read-only projection boundary.
      await catalog.materializeSkills(claudeRoot, [])
      await expect(
        readFile(join(claudeRoot, 'skills', projectedDirectory, 'SKILL.md'), 'utf8')
      ).resolves.toContain('name: route-skill')

      // OpenCode receives the same canonical projection in its isolated app-owned config root.
      await catalog.materializeSkills(opencodeRoot, [])
      await expect(
        readFile(join(opencodeRoot, 'skills', projectedDirectory, 'SKILL.md'), 'utf8')
      ).resolves.toContain('name: route-skill')

      // Both Codex Responses descriptor injection and the Codex Bridge selector consume the
      // materialized Codex home, but exercise distinct final catalog interfaces.
      await catalog.materializeSkills(codexRoot, [])
      const projectedFile = join(codexRoot, 'skills', projectedDirectory, 'SKILL.md')
      await expect(catalog.codexSkillDescriptorsForIds([projectedId], codexRoot)).resolves.toEqual([
        { name: 'route-skill', path: projectedFile }
      ])
      await expect(catalog.codexSkillCatalog(codexRoot)).resolves.toContainEqual({
        name: 'route-skill',
        description: 'Route matrix package.',
        path: projectedFile
      })

      for (const root of [claudeRoot, opencodeRoot, codexRoot]) {
        await chmod(join(root, 'skills', 'os-demo'), 0o755)
        await chmod(join(root, 'skills', projectedDirectory), 0o755)
      }
    }
  )

  it('changes Imported and Personal Skill enablement as one batch', async () => {
    const catalog = await createCatalog()
    await catalog.createSkill({ name: 'personal', description: 'Personal.', body: '# Personal' })
    await catalog.importSkillZip({
      dataBase64: Buffer.from(
        zipSync({
          'SKILL.md': strToU8('---\nname: imported\ndescription: Imported.\n---\n# Imported')
        })
      ).toString('base64')
    })

    const skills = await catalog.setSkillsEnabled({
      ids: ['personal-personal', 'imported-imported'],
      enabled: false
    })

    expect(Object.fromEntries(skills.map((skill) => [skill.id, skill.enabled]))).toEqual({
      demo: true,
      'imported-imported': false,
      'personal-personal': false
    })
  })

  it('rejects a bulk change containing a Featured Skill without changing eligible Skills', async () => {
    const catalog = await createCatalog()
    await catalog.createSkill({ name: 'personal', description: 'Personal.', body: '# Personal' })

    await expect(
      catalog.setSkillsEnabled({ ids: ['personal-personal', 'demo'], enabled: false })
    ).rejects.toThrow('Skill cannot be managed in bulk: demo')
    expect(
      Object.fromEntries((await catalog.listSkills()).map((skill) => [skill.id, skill.enabled]))
    ).toEqual({ demo: true, 'personal-personal': true })
  })

  it('reads authorized Connector descriptions from generated frontmatter and rejects invalid docs', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-connector-catalog-'))
    const bundleRoot = await mkdtemp(join(tmpdir(), 'settings-connector-bundle-'))
    roots.push(storageRoot, bundleRoot)
    await writeFile(join(bundleRoot, 'manifest.json'), JSON.stringify({ version: 1, skills: [] }))
    const skillsRoot = join(storageRoot, 'codex', 'skills')
    const docs = new Map([
      [
        'mcp-xt',
        '---\nname: mcp-xt\ndescription: Use XT records.\nsource: connector\n---\n\n# XT\n'
      ],
      [
        'mcp-wrong-name',
        '---\nname: mcp-another\ndescription: Wrong identity.\nsource: connector\n---\n'
      ],
      ['mcp-missing-description', '---\nname: mcp-missing-description\nsource: connector\n---\n'],
      [
        'mcp-wrong-source',
        '---\nname: mcp-wrong-source\ndescription: Wrong source.\nsource: featured\n---\n'
      ]
    ])
    await Promise.all(
      [...docs].map(async ([name, contents]) => {
        await mkdir(join(skillsRoot, name), { recursive: true })
        await writeFile(join(skillsRoot, name, 'SKILL.md'), contents)
      })
    )
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(storageRoot),
      storageRoot,
      skillRegistry: new SkillRegistry(bundleRoot)
    })

    await expect(
      catalog.codexSkillCatalog(
        join(storageRoot, 'codex'),
        [...docs.keys()].map((name) => ({ directory: name, name, source: 'connector' as const }))
      )
    ).resolves.toEqual([
      {
        name: 'mcp-xt',
        description: 'Use XT records.',
        path: join(skillsRoot, 'mcp-xt', 'SKILL.md'),
        source: 'connector'
      }
    ])
  })

  it('offers the film scene Skill from the same CodeBuddy projection used for explicit loading', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'film-skill-'))
    roots.push(storageRoot)
    const bundle = join(storageRoot, 'bundle')
    const resources = join(process.cwd(), 'resources', 'skills')
    const scene = (await new SkillRegistry(resources).list()).find((s) => s.id === '3d-assets')!
    await cp(scene.sourceDir, join(bundle, scene.id), { recursive: true })
    await writeFile(join(bundle, 'manifest.json'), JSON.stringify({ skills: [scene] }))
    const catalog = new SkillCatalogModule({
      storageRoot,
      repository: new SettingsRepository(storageRoot),
      skillRegistry: new SkillRegistry(bundle)
    })
    const root = join(storageRoot, 'codebuddy', 'skill-runtime')
    await catalog.createSkill({ name: 'my-scene', description: 'Test scene.', body: 'Scene' })
    const config = join(root, '.claude')
    await catalog.materializeSkills(config, [], new Set(), { directoryLayout: 'agent-facing' })
    try {
      const candidates = await catalog.codeBuddySkillCatalog(root)
      expect(candidates.map((s) => s.name)).toEqual(['3d-assets', 'my-scene'])
      expect(candidates[0].path).toBe(join(config, 'skills', scene.name, 'SKILL.md'))
      const owner = new AcpTurnSkillOwner({
        skills: {
          needForceLoad: (ids) => catalog.skillsNeedingForceLoad(ids),
          namesForIds: (ids) => catalog.skillNudgeNamesForIds(ids)
        },
        requestSkillsReload: vi.fn()
      })
      const turn = await owner.authorize({ selectedSkillIds: [scene.id] })
      try {
        const selectSkills = vi.fn(async () => [])
        const prepared = await turn.prepareProvider({
          frameworkId: 'codebuddy',
          promptText: '/3D Assets Create a scene.',
          selectionText: 'Create a scene.',
          codebuddy: { root, selectorAvailable: true, selectSkills }
        })
        expect(selectSkills).not.toHaveBeenCalled()
        expect(prepared.skillActivityInputs).toEqual([
          { name: scene.name, path: candidates[0].path }
        ])
        expect(prepared.skillScopeGuidance).toContain('references/film-frames.md')
      } finally {
        turn.close('completed')
      }
      await expect(
        readFile(join(config, 'skills', scene.name, 'references', 'film-frames.md'), 'utf8')
      ).resolves.toMatch(/\S/)
      await catalog.setSkillEnabled({ id: scene.id, enabled: false })
      expect((await catalog.codeBuddySkillCatalog(root)).map((s) => s.name)).toEqual(['my-scene'])
      expect(await catalog.codeBuddySkillCatalog(root, [], [])).toEqual([])
    } finally {
      await catalog.materializeSkills(config, [scene.id, 'personal-my-scene'], new Set(), {
        directoryLayout: 'agent-facing'
      })
    }
  })

  it('reads CodeBuddy selector candidates only from its isolated Skill projection', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-codebuddy-catalog-'))
    const bundleRoot = await mkdtemp(join(tmpdir(), 'settings-codebuddy-bundle-'))
    roots.push(storageRoot, bundleRoot)
    await writeFile(join(bundleRoot, 'manifest.json'), JSON.stringify({ version: 1, skills: [] }))
    const runtimeRoot = join(storageRoot, 'codebuddy', 'skill-runtime')
    const skillsRoot = join(runtimeRoot, '.claude', 'skills')
    await mkdir(join(skillsRoot, 'mcp-pubmed'), { recursive: true })
    await writeFile(
      join(skillsRoot, 'mcp-pubmed', 'SKILL.md'),
      '---\nname: mcp-pubmed\ndescription: Search PubMed.\nsource: connector\n---\n'
    )
    const catalog = new SkillCatalogModule({
      repository: new SettingsRepository(storageRoot),
      storageRoot,
      skillRegistry: new SkillRegistry(bundleRoot)
    })
    const connectors = [
      { directory: 'mcp-pubmed', name: 'mcp-pubmed', source: 'connector' as const }
    ]

    await expect(catalog.codeBuddySkillCatalog(runtimeRoot, connectors)).resolves.toEqual([
      {
        name: 'mcp-pubmed',
        description: 'Search PubMed.',
        path: join(skillsRoot, 'mcp-pubmed', 'SKILL.md'),
        source: 'connector'
      }
    ])
    await expect(
      catalog.codeBuddySkillCatalog(join(storageRoot, 'untrusted'), connectors)
    ).resolves.toEqual([])
  })

  it('forwards the package archive for the selected Personal Skill', async () => {
    const catalog = await createCatalog()
    await catalog.createSkill({
      name: 'my-skill',
      description: 'Mine.',
      body: '# Mine',
      references: [
        { path: 'example.txt', dataBase64: Buffer.from('example reference').toString('base64') }
      ]
    })
    const expected = await catalog.withHostSkillRead('personal-my-skill', (skill) =>
      buildSkillExportArchive(skill)
    )
    expect(expected).toBeDefined()
    const buildArchive = vi.spyOn(skillExport, 'buildSkillExportArchive')
    try {
      await expect(catalog.buildSkillExport('personal-my-skill')).resolves.toEqual(expected)
      expect(buildArchive).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'personal-my-skill' }),
        catalogStorageRoots.get(catalog)
      )
    } finally {
      buildArchive.mockRestore()
    }
  })

  it('refuses to export built-in and unknown Skills', async () => {
    const catalog = await createCatalog()

    await expect(catalog.buildSkillExport('demo')).rejects.toThrow(
      'Built-in Skills cannot be exported.'
    )
    await expect(catalog.buildSkillExport('missing')).rejects.toThrow('Unknown skill: missing')
  })

  it('owns active-framework agent-home discovery and batch import', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'settings-agent-home-catalog-'))
    const bundleRoot = await mkdtemp(join(tmpdir(), 'settings-agent-home-bundle-'))
    const userClaudeDir = await mkdtemp(join(tmpdir(), 'settings-agent-home-claude-'))
    const userAgentsDir = await mkdtemp(join(tmpdir(), 'settings-agent-home-agents-'))
    roots.push(storageRoot, bundleRoot, userClaudeDir, userAgentsDir)
    await writeFile(join(bundleRoot, 'manifest.json'), JSON.stringify({ version: 1, skills: [] }))
    const seed = async (home: string, slug: string): Promise<void> => {
      await mkdir(join(home, 'skills', slug), { recursive: true })
      await writeFile(
        join(home, 'skills', slug, 'SKILL.md'),
        `---\nname: ${slug}\ndescription: Test ${slug}\n---\nBody\n`
      )
    }
    await seed(userAgentsDir, 'shared')
    await seed(userClaudeDir, 'claude-only')
    const repository = new SettingsRepository(storageRoot)
    await repository.setAgentFramework('claude-code')
    const catalog = new SkillCatalogModule({
      repository,
      storageRoot,
      userClaudeDir,
      userAgentsDir,
      userCodexDir: join(storageRoot, 'user-codex'),
      skillRegistry: new SkillRegistry(bundleRoot)
    })

    expect(
      (await catalog.listAgentHomeSkills()).map(({ source, slug }) => ({ source, slug }))
    ).toEqual([
      { source: 'agents', slug: 'shared' },
      { source: 'claude', slug: 'claude-only' }
    ])
    expect(
      (
        await catalog.importAgentHomeSkills({
          skills: [{ source: 'agents', slug: 'shared' }]
        })
      ).results
    ).toEqual([{ source: 'agents', slug: 'shared', status: 'imported', id: 'imported-shared' }])

    const preview = await catalog.previewAgentHomeSkill({ source: 'claude', slug: 'claude-only' })
    expect(preview.sourceLabel).toBe('~/.claude/skills/claude-only')
    expect(JSON.stringify(preview)).not.toContain(userClaudeDir)

    expect(
      (
        await catalog.importAgentHomeSkills({
          skills: [{ source: 'agents', slug: '../escape' }]
        })
      ).results
    ).toEqual([
      {
        source: 'agents',
        slug: '../escape',
        error: 'Refusing to import installed skill with unsafe slug: ../escape'
      }
    ])
  })
})

describe('reported Skill integrity regressions through Settings APIs', () => {
  it('importing wrapped metadata cannot make an existing personal skill unavailable', async () => {
    const catalog = await createCatalog()
    await catalog.createSkill({ name: 'victim', description: 'Victim', body: 'Original victim' })
    const file = join(userSkillSourceDir(catalog, 'personal'), 'victim', 'SKILL.md')
    const original = await readFile(file, 'utf8')
    const bytes = zipSync({
      'wrapped/SKILL.md': strToU8('---\nname: external\ndescription: External\n---\nExternal body'),
      'wrapped/.specialist-package.json': strToU8(
        JSON.stringify({
          id: 'personal-victim',
          version: '1.0.0',
          contentHash: 'external',
          standalone: false,
          ownerIds: ['absent-owner']
        })
      )
    })
    const result = await catalog
      .importSkillZip({ dataBase64: Buffer.from(bytes).toString('base64') })
      .then(
        (outcome) => ({ outcome }),
        (error: unknown) => ({ error })
      )
    // The reported attack corrupts identity, not the original file bytes.
    expect(await readFile(file, 'utf8')).toBe(original)
    const skills = await catalog.listSkills()
    expect
      .soft(skills.find((skill) => skill.name === 'victim'))
      .toMatchObject({ id: 'personal-victim', available: true })
    if ('outcome' in result)
      expect
        .soft(skills.find((skill) => skill.name === 'external'))
        .toMatchObject({ id: result.outcome.id, available: true })
    else expect(String(result.error)).toMatch(/reserved|metadata/i)
    await expect(catalog.getSkillDetail('personal-victim')).resolves.toMatchObject({
      body: expect.stringContaining('Original victim')
    })
  })

  it('an old detail snapshot cannot overwrite a later save and delete its new attachment', async () => {
    const catalog = await createCatalog()
    await catalog.createSkill({
      name: 'draft',
      description: 'Original description',
      body: 'Original body',
      references: [{ path: 'old.csv', dataBase64: Buffer.from('old').toString('base64') }]
    })
    const old = await catalog.getSkillDetail('personal-draft')
    const oldEtag = old.etag!
    await catalog.updateSkill({
      ...{ etag: oldEtag },
      id: old.id,
      description: 'Newer description',
      body: 'Newer body',
      references: [
        { path: 'old.csv' },
        { path: 'new.csv', dataBase64: Buffer.from('new').toString('base64') }
      ]
    })
    const result = await catalog
      .updateSkill({
        ...{ etag: oldEtag },
        id: old.id,
        description: old.description,
        body: 'Old editor body edit',
        metadata: old.metadata,
        references: old.references.map(({ path }) => ({ path }))
      })
      .then(
        () => 'saved',
        () => 'rejected'
      )
    expect.soft(result).toBe('rejected')
    const latest = await catalog.getSkillDetail(old.id)
    expect.soft(latest.description).toBe('Newer description')
    expect.soft(latest.references.map(({ path }) => path)).toContain('new.csv')
    await expect(
      readFile(
        join(userSkillSourceDir(catalog, 'personal'), 'draft', 'references', 'new.csv'),
        'utf8'
      )
    ).resolves.toBe('new')
  })
})

describe('optimistic editor boundary', () => {
  it('accepts one of two saves with the same precondition, then accepts a freshly read edit', async () => {
    const catalog = await createCatalog()
    await catalog.createSkill({ name: 'concurrent', description: 'Initial', body: 'Initial' })
    const etag = (await catalog.getSkillDetail('personal-concurrent')).etag!
    const request = {
      id: 'personal-concurrent',
      etag,
      description: 'First',
      body: 'First'
    }
    const results = await Promise.allSettled([
      catalog.updateSkill(request),
      catalog.updateSkill({ ...request, description: 'Second', body: 'Second' })
    ])
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    const current = await catalog.getSkillDetail(request.id)
    const next = {
      ...request,
      etag: (await catalog.getSkillDetail(request.id)).etag!,
      body: 'Fresh edit'
    }
    await catalog.updateSkill(next)
    expect((await catalog.getSkillDetail(current.id)).body).toBe('Fresh edit')
  })

  it('preserves unconditional updates for clients that omit the etag', async () => {
    const catalog = await createCatalog()
    await catalog.createSkill({ name: 'missing-token', description: 'Original', body: 'Original' })
    await expect(
      catalog.updateSkill({
        id: 'personal-missing-token',
        description: 'Changed',
        body: 'Changed'
      } as never)
    ).resolves.toBeDefined()
    expect((await catalog.getSkillDetail('personal-missing-token')).body).toBe('Changed')
  })

  it('detects attachment-only changes even when SKILL.md is unchanged', async () => {
    const catalog = await createCatalog()
    await catalog.createSkill({
      name: 'attachment',
      description: 'Original',
      body: 'Original',
      references: [{ path: 'data.csv', dataBase64: Buffer.from('before').toString('base64') }]
    })
    const etag = (await catalog.getSkillDetail('personal-attachment')).etag!
    const file = join(
      userSkillSourceDir(catalog, 'personal'),
      'attachment',
      'references',
      'data.csv'
    )
    await writeFile(file, 'after')
    const request = {
      id: 'personal-attachment',
      etag,
      description: 'Changed',
      body: 'Changed'
    }
    await expect(catalog.updateSkill(request)).rejects.toThrow(/changed|reload/i)
    expect(await readFile(file, 'utf8')).toBe('after')
    expect((await catalog.getSkillDetail(request.id)).body).toBe('Original')
  })
})

it.each(['', null, 17])('rejects an invalid supplied etag %s without writing', async (etag) => {
  const catalog = await createCatalog()
  await catalog.createSkill({ name: 'invalid-etag', description: 'Original', body: 'Original' })
  await expect(
    catalog.updateSkill({
      id: 'personal-invalid-etag',
      description: 'Changed',
      body: 'Changed',
      etag
    } as never)
  ).rejects.toThrow(/etag/i)
  expect((await catalog.getSkillDetail('personal-invalid-etag')).body).toBe('Original')
})

it('returns an opaque etag with the detail and changes it after an unconditional save', async () => {
  const catalog = await createCatalog()
  await catalog.createSkill({ name: 'etag', description: 'Original', body: 'Original' })
  const before = await catalog.getSkillDetail('personal-etag')
  expect(before).toHaveProperty('etag', expect.stringMatching(/^".+"$/))
  expect(before).not.toHaveProperty('compatibility')
  await catalog.updateSkill({ id: before.id, description: 'New', body: 'New' } as never)
  const after = await catalog.getSkillDetail(before.id)
  expect(after.etag).not.toBe(before.etag)
  await catalog.updateSkill({
    id: before.id,
    description: 'Fresh',
    body: 'Fresh',
    etag: after.etag
  } as never)
  expect((await catalog.getSkillDetail(before.id)).body).toBe('Fresh')
})

// Windows cannot represent these historical POSIX basenames as ordinary files.
it.skipIf(process.platform === 'win32').each(['CON.csv', 'trailing.'])(
  'preserves a historical reference named %s through an editor save',
  async (name) => {
    const catalog = await createCatalog()
    await catalog.createSkill({ name: 'legacy', description: 'Original', body: 'Original body' })
    const refsDir = join(userSkillSourceDir(catalog, 'personal'), 'legacy', 'references')
    await mkdir(refsDir)
    await writeFile(join(refsDir, name), 'historical bytes')
    const detail = await catalog.getSkillDetail('personal-legacy')
    expect(detail.references).toEqual([{ path: name, sizeBytes: 16 }])

    await catalog.updateSkill({
      id: detail.id,
      etag: detail.etag,
      description: detail.description,
      body: 'Edited body',
      references: detail.references.map(({ path }) => ({ path }))
    })
    const updated = await catalog.getSkillDetail(detail.id)
    expect(updated.body).toContain('Edited body')
    expect(updated.references).toEqual(detail.references)
    expect(await readFile(join(refsDir, name), 'utf8')).toBe('historical bytes')

    await catalog.updateSkill({
      id: updated.id,
      etag: updated.etag,
      description: updated.description,
      body: updated.body,
      references: []
    })
    expect((await catalog.getSkillDetail(detail.id)).references).toEqual([])
    await expect(readFile(join(refsDir, name))).rejects.toMatchObject({ code: 'ENOENT' })
  }
)

await configureTestElectronHost(await import('electron'))

it('keeps host usage labels in previews and rechecks the opaque revision under the impact lock', async () => {
  let held = false
  let committing = false
  const catalog = await createCatalog(false, {
    readMarketplaceSpecialists: async () => {
      if (committing) expect(held).toBe(true)
      return []
    },
    withMarketplaceImpactLock: async (operation) => {
      held = true
      try {
        return await operation()
      } finally {
        held = false
      }
    }
  })
  await catalog.createSkill({ name: 'example', description: 'Original', body: 'original witness' })
  const directory = join(userSkillSourceDir(catalog, 'personal'), 'example')
  await writeFile(
    join(directory, '.specialist-package.json'),
    JSON.stringify({
      id: 'personal-example',
      version: '0.1.0',
      contentHash: 'd'.repeat(64),
      standalone: false,
      ownerIds: ['owner-without-profile']
    })
  )
  const files = [
    {
      relativePath: 'SKILL.md',
      content: Buffer.from('---\nname: example\ndescription: Updated\n---\nupdated witness')
    }
  ]
  const pkg: MarketplacePackage = {
    files,
    receipt: {
      marketplace: 'openscience-skills',
      id: 'example',
      version: '1.0.0',
      snapshotId: 'a'.repeat(64),
      revision: 'b'.repeat(64),
      descriptorSha256: 'c'.repeat(64),
      artifactSha256: 'd'.repeat(64),
      contentSha256: marketplaceContentDigest(files)
    }
  }
  const preview = await catalog.previewMarketplaceUpdate(pkg)
  expect(preview).toMatchObject({
    mainEnabled: true,
    specialists: [{ id: 'owner-without-profile', name: 'owner-without-profile' }]
  })
  await catalog.setSkillEnabled({ id: 'personal-example', enabled: false })
  committing = true
  await expect(catalog.installMarketplacePackage(pkg, null, preview.token)).rejects.toThrow(
    'conflict'
  )
  expect(await readFile(join(directory, 'SKILL.md'), 'utf8')).toContain('original witness')
  committing = false
  const fresh = await catalog.previewMarketplaceUpdate(pkg)
  expect(fresh.mainEnabled).toBe(false)
  committing = true
  expect(await catalog.installMarketplacePackage(pkg, null, fresh.token)).toMatchObject({
    status: 'updated'
  })
  expect(
    JSON.parse(await readFile(join(directory, '.specialist-package.json'), 'utf8')).ownerIds
  ).toEqual(['owner-without-profile'])
})

it('isolates subscribed source receipts per source and flags cross-source collisions as name-taken', async () => {
  const catalog = await createCatalog()
  const filesV1 = [
    {
      relativePath: 'SKILL.md',
      content: Buffer.from('---\nname: shared-skill\ndescription: Subscribed\n---\nv1\n')
    }
  ]
  const filesV2 = [
    {
      relativePath: 'SKILL.md',
      content: Buffer.from('---\nname: shared-skill\ndescription: Subscribed\n---\nv2\n')
    }
  ]
  const entrySourceA = {
    ...marketplaceEntry,
    id: 'owner/repo/shared-skill',
    remoteId: 'owner/repo/shared-skill',
    skillName: 'shared-skill',
    sourceId: 'github-source-a',
    sourceKind: 'github' as const,
    sourceName: 'Source A',
    version: '1.0.0'
  }
  const entrySourceB = {
    ...entrySourceA,
    sourceId: 'skillhub-source-b',
    sourceName: 'Source B',
    version: '1.0.0'
  }
  const pkgV1: SubscribedMarketplacePackage = {
    files: filesV1,
    receipt: {
      sourceId: entrySourceA.sourceId,
      remoteId: entrySourceA.remoteId,
      id: 'shared-skill',
      version: '1.0.0',
      descriptorSha256: 'a'.repeat(64),
      contentSha256: marketplaceContentDigest(filesV1)
    },
    policy: policyForSkillMarketplaceEntry(entrySourceA)
  }
  expect(await catalog.installMarketplace(pkgV1, null)).toMatchObject({
    id: 'imported-shared-skill',
    status: 'imported'
  })

  // Same source offering v2 updates cleanly; different source reports name-taken conflict.
  const projections = await catalog.marketplaceInstallations([
    { ...entrySourceA, version: '2.0.0' },
    entrySourceB
  ])
  expect(projections['owner/repo/shared-skill']).toMatchObject({
    kind: 'conflict',
    reason: 'name-taken',
    localSkillId: 'imported-shared-skill'
  })
  const sameSourceProjection = await catalog.marketplaceInstallations([
    { ...entrySourceA, version: '2.0.0' }
  ])
  expect(sameSourceProjection['owner/repo/shared-skill']).toMatchObject({
    kind: 'installed',
    version: '1.0.0',
    canUpdate: true,
    localSkillId: 'imported-shared-skill'
  })

  const pkgV2: SubscribedMarketplacePackage = {
    files: filesV2,
    receipt: {
      sourceId: entrySourceA.sourceId,
      remoteId: entrySourceA.remoteId,
      id: 'shared-skill',
      version: '2.0.0',
      descriptorSha256: 'b'.repeat(64),
      contentSha256: marketplaceContentDigest(filesV2)
    },
    policy: policyForSkillMarketplaceEntry(entrySourceA)
  }
  expect(await catalog.installMarketplace(pkgV2, '1.0.0')).toMatchObject({
    id: 'imported-shared-skill',
    status: 'updated'
  })
})
