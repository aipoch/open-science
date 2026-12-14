import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'

import type { FetchLike } from './github-import'
import { UserSkillRepository, type ImportOutcome } from './user-skill-repository'
import type { SkillReference } from './types'

const roots: string[] = []
const fixture = async (): Promise<{ root: string; repo: UserSkillRepository }> => {
  const root = await mkdtemp(join(tmpdir(), 'skill-integrity-'))
  roots.push(root)
  return { root, repo: new UserSkillRepository(root) }
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const document = (name = 'demo', body = 'original'): string =>
  `---\nname: ${name}\ndescription: Original description\n---\n${body}\n`
const zip = (files: Record<string, string>): Buffer =>
  Buffer.from(
    zipSync(
      Object.fromEntries(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)]))
    )
  )
const baseInput = { name: 'demo', description: 'Original description', body: 'original' }
const reference = (path: string, text = 'a,b\n1,2\n'): SkillReference => ({
  path,
  dataBase64: Buffer.from(text).toString('base64')
})

// Only the external GitHub transport is controlled. Both scan and import run their real owners.
const githubFetch =
  (sha: string, body: string, extraFiles: Record<string, string> = {}): FetchLike =>
  async (url) => {
    const files: Record<string, string> = {
      'SKILL.md': document('demo', body),
      'data.csv': 'a,b\n1,2\n',
      ...extraFiles
    }
    let payload: unknown
    let content = ''
    if (url.includes('/commits/')) payload = { sha }
    else if (url.includes('/git/trees/'))
      payload = { tree: [{ path: 'demo/SKILL.md', type: 'blob' }] }
    else if (url.includes('/contents/'))
      payload = Object.keys(files).map((name) => ({
        type: 'file',
        name,
        path: `demo/${name}`,
        download_url: `https://raw.githubusercontent.com/acme/skills/${sha}/demo/${name}`
      }))
    else if (url.startsWith('https://raw.githubusercontent.com/')) {
      const name = url.split('/').pop()!
      if (!(name in files)) throw new Error(`Unexpected GitHub file: ${url}`)
      content = files[name]
    } else if (/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+$/.test(url))
      payload = { default_branch: 'main' }
    else throw new Error(`Unexpected GitHub request: ${url}`)
    return {
      ok: true,
      status: 200,
      json: async () => payload,
      arrayBuffer: async () => new TextEncoder().encode(content).buffer
    }
  }

describe('reported Skill integrity regressions through UserSkillRepository', () => {
  it.each(['数据.csv', 'my data.csv'])(
    'saves a new reference named %s without losing it',
    async (name) => {
      const { root, repo } = await fixture()
      expect(await repo.createPersonal({ ...baseInput, references: [reference(name)] })).toBe(
        'personal-demo'
      )
      await expect(
        readFile(join(root, 'skills/personal/demo/references', name), 'utf8')
      ).resolves.toBe('a,b\n1,2\n')
    }
  )

  it.each(['数据.csv', 'my data.csv'])(
    'preserves an existing name-only reference %s on body save',
    async (name) => {
      const { root, repo } = await fixture()
      const id = await repo.createPersonal(baseInput)
      const references = join(root, 'skills/personal/demo/references')
      await mkdir(references)
      await writeFile(join(references, name), 'keep me')
      const names = await repo.withSkillReadLock(id, (skill) =>
        readdir(join(skill.sourceDir, 'references'))
      )
      expect(names).toEqual([name])
      await repo.updatePersonal(id, {
        ...baseInput,
        body: 'body edited',
        references: names!.map((path) => ({ path }))
      })
      expect(await repo.body(id)).toContain('body edited')
      await expect(readFile(join(references, name), 'utf8')).resolves.toBe('keep me')
    }
  )

  it('explicitly removing a reference still removes only that file', async () => {
    const { root, repo } = await fixture()
    const id = await repo.createPersonal({
      ...baseInput,
      references: [reference('keep.csv'), reference('delete.csv')]
    })
    await repo.updatePersonal(id, { ...baseInput, references: [{ path: 'keep.csv' }] })
    expect(await readdir(join(root, 'skills/personal/demo/references'))).toEqual(['keep.csv'])
  })

  it.each(['agent-home', 'zip', 'github'] as const)(
    'repairs a missing installed file when reimporting %s',
    async (source) => {
      const { root, repo } = await fixture()
      const home = join(root, 'external', 'demo')
      await mkdir(home, { recursive: true })
      await writeFile(join(home, 'SKILL.md'), document())
      await writeFile(join(home, 'data.csv'), 'a,b\n1,2\n')
      const bytes = zip({ 'demo/SKILL.md': document(), 'demo/data.csv': 'a,b\n1,2\n' })
      const identity = { source: 'agents' as const, slug: 'demo' }
      const importSkill = (): Promise<ImportOutcome> =>
        source === 'agent-home'
          ? repo.importAgentHomeSkill(home, identity)
          : source === 'zip'
            ? repo.importFromZip(bytes)
            : repo.importFromGitHub(
                'https://github.com/acme/skills/tree/main/demo',
                githubFetch('a'.repeat(40), 'original')
              )
      const first = await importSkill()
      expect(first).toEqual({ status: 'imported', id: 'imported-demo' })
      const installedFile = join(root, 'skills/imported/demo/data.csv')
      expect(await readFile(installedFile, 'utf8')).toBe('a,b\n1,2\n')
      expect((await importSkill()).status).toBe('unchanged')
      await rm(installedFile)
      if (source === 'agent-home') {
        const [match] = await repo.matchImportedAgentHomeSkills([
          { sourcePath: home, canonical: identity, aliases: [identity] }
        ])
        expect(match.identityImported).toBe(false)
      }
      const repaired = await importSkill()
      expect.soft(repaired).toEqual({ status: 'updated', id: first.id })
      await expect(readFile(installedFile, 'utf8')).resolves.toBe('a,b\n1,2\n')
    }
  )

  it('rechecks attachment conflicts inside the batch write and preserves ordinary ZIP repair', async () => {
    const { root, repo } = await fixture()
    const archive = zip({
      'demo/SKILL.md': document(),
      'demo/data.csv': 'archived bytes',
      'other/SKILL.md': document('other')
    })
    const { previews } = await repo.previewZip(archive)
    expect(previews.every((p) => !p.alreadyImported && !p.replaceableId)).toBe(true)

    // Another import, an edit and a newly authored same-name Skill land after the preview.
    await repo.importFromZip(archive, { subPath: 'demo' })
    const installed = join(root, 'skills/imported/demo/data.csv')
    await writeFile(installed, 'newer local bytes')
    const id = await repo.createPersonal({ ...baseInput, name: 'other', body: 'local personal' })

    const kept = await repo.importFromZipBatch(
      archive,
      previews.map(({ subPath }) => ({ subPath, preserveExisting: true }))
    )
    expect(kept).toEqual([
      { subPath: 'demo', error: 'A skill with this name already exists.' },
      { subPath: 'other', error: 'A skill with this name already exists.' }
    ])
    expect(await readFile(installed, 'utf8')).toBe('newer local bytes')
    expect(await repo.body(id)).toContain('local personal')
    expect((await repo.list()).map((item) => item.name).sort()).toEqual(['demo', 'other'])

    const [repaired] = await repo.importFromZipBatch(archive, [{ subPath: 'demo' }])
    expect(repaired.outcome).toEqual({ status: 'updated', id: 'imported-demo' })
    expect(await readFile(installed, 'utf8')).toBe('archived bytes')
    const [identical] = await repo.importFromZipBatch(archive, [
      { subPath: 'demo', preserveExisting: true }
    ])
    expect(identical.outcome).toEqual({ status: 'unchanged', id: 'imported-demo' })
  })

  it.each(['foreign-id', 'personal-victim'])(
    'ordinary wrapped ZIP cannot adopt external installation ID %s',
    async (externalId) => {
      const { repo } = await fixture()
      const victim = await repo.createPersonal({ ...baseInput, name: 'victim' })
      const result = await repo
        .importFromZip(
          zip({
            'wrapped/SKILL.md': document('external'),
            'wrapped/.specialist-package.json': JSON.stringify({
              id: externalId,
              version: '1.0.0',
              contentHash: 'external',
              standalone: false,
              ownerIds: ['absent-owner']
            })
          })
        )
        .then(
          (outcome) => ({ outcome }),
          (error: unknown) => ({ error })
        )
      const catalog = await repo.list()
      expect(await repo.body(victim)).toContain('original')
      // Either rejecting reserved metadata or stripping it is acceptable; accepting its identity is not.
      expect.soft(catalog.filter((skill) => skill.id === victim)).toHaveLength(1)
      if ('outcome' in result) {
        expect.soft(catalog.find((skill) => skill.name === 'external')?.id).toBe(result.outcome.id)
        await expect(repo.delete(result.outcome.id)).resolves.toBeUndefined()
      } else expect(String(result.error)).toMatch(/reserved|metadata/i)
      expect(await repo.body(victim)).toContain('original')
    }
  )

  it('archive-root metadata is already filtered', async () => {
    const { repo } = await fixture()
    const result = await repo.importFromZip(
      zip({
        'SKILL.md': document('external'),
        '.specialist-package.json': JSON.stringify({
          id: 'foreign-id',
          version: '1',
          contentHash: 'external',
          standalone: false,
          ownerIds: ['absent-owner']
        })
      })
    )
    expect((await repo.list())[0].id).toBe(result.id)
    await expect(repo.delete(result.id)).resolves.toBeUndefined()
  })

  it('ignores internal VCS metadata when importing a GitHub Skill', async () => {
    const { root, repo } = await fixture()
    const fetch = githubFetch('a'.repeat(40), 'github body', {
      '.gitignore': '*.log\n',
      '.github/workflows/ci.yml': 'name: ci\n'
    })

    await expect(
      repo.importFromGitHub('https://github.com/acme/skills/tree/main/demo', fetch)
    ).resolves.toEqual({
      status: 'imported',
      id: 'imported-demo'
    })
    await expect(
      readFile(join(root, 'skills', 'imported', 'demo', '.gitignore'))
    ).rejects.toMatchObject({
      code: 'ENOENT'
    })
    await expect(
      readFile(join(root, 'skills', 'imported', 'demo', '.github', 'workflows', 'ci.yml'))
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      readFile(join(root, 'skills', 'imported', 'demo', 'data.csv'), 'utf8')
    ).resolves.toBe('a,b\n1,2\n')
  })

  it('preserves local identity when the same GitHub source advances to another pinned commit', async () => {
    const { repo } = await fixture()
    const firstFetch = githubFetch('a'.repeat(40), 'revision A')
    const [firstCandidate] = await repo.scanRepo('acme/skills', firstFetch)
    expect(firstCandidate.url).toContain('a'.repeat(40))
    const first = await repo.importFromGitHub(firstCandidate.url, firstFetch)
    const secondFetch = githubFetch('b'.repeat(40), 'revision B')
    const [secondCandidate] = await repo.scanRepo('acme/skills', secondFetch)
    expect(secondCandidate.url).toContain('b'.repeat(40))
    expect.soft(secondCandidate.alreadyImported).toBe(false)
    const second = await repo.importFromGitHub(secondCandidate.url, secondFetch)
    expect.soft(second).toEqual({ status: 'updated', id: first.id })
    expect.soft(await repo.list()).toHaveLength(1)
    expect(await repo.body(first.id)).toContain('revision B')
  })

  it('does not label a same-named skill from another GitHub repository as already imported', async () => {
    const { repo } = await fixture()
    const fetch = githubFetch('a'.repeat(40), 'revision A')
    const [candidate] = await repo.scanRepo('acme/skills', fetch)
    await repo.importFromGitHub(candidate.url, fetch)
    const [other] = await repo.scanRepo('other/skills', fetch)
    expect(other.alreadyImported).toBe(false)
  })
})

describe('Skill integrity boundary controls', () => {
  it.each(['../evil.csv', 'C:\\evil.csv', '.', '..', 'CON.csv', 'bad:name.csv', 'trailing.'])(
    'rejects unsafe reference %s without changing the live package',
    async (path) => {
      const { root, repo } = await fixture()
      const id = await repo.createPersonal({ ...baseInput, references: [reference('keep.csv')] })
      const before = await repo.body(id)
      await expect(
        repo.updatePersonal(id, { ...baseInput, body: 'changed', references: [reference(path)] })
      ).rejects.toThrow()
      expect(await repo.body(id)).toBe(before)
      expect(await readFile(join(root, 'skills/personal/demo/references/keep.csv'), 'utf8')).toBe(
        'a,b\n1,2\n'
      )
    }
  )

  it.each(['agent-home', 'publish', 'github'] as const)(
    'rejects reserved metadata via %s before replacing existing data',
    async (source) => {
      const { root, repo } = await fixture()
      await repo.createPersonal(baseInput)
      const home = join(root, 'external')
      await mkdir(home)
      await writeFile(join(home, 'SKILL.md'), document())
      const metadata = JSON.stringify({
        id: 'foreign-id',
        version: '1',
        contentHash: 'untrusted',
        standalone: false,
        ownerIds: ['absent-owner']
      })
      await writeFile(join(home, '.specialist-package.json'), metadata)
      const transport = githubFetch('a'.repeat(40), 'original', {
        '.specialist-package.json': metadata
      })
      const operation =
        source === 'agent-home'
          ? repo.importAgentHomeSkill(home, { source: 'agents', slug: 'demo' })
          : source === 'publish'
            ? repo.publishPersonalDirectory('demo', home, true)
            : repo.importFromGitHub('https://github.com/acme/skills/tree/main/demo', transport)
      await expect(operation).rejects.toThrow(/reserved/i)
      expect((await repo.list()).map((skill) => skill.id)).toEqual(['personal-demo'])
      expect(await repo.body('personal-demo')).toContain('original')
    }
  )

  it.each(['zip', 'github'] as const)(
    'repairs a renamed %s installation and recognizes its normalized healthy copy',
    async (source) => {
      const { root, repo } = await fixture()
      await repo.createPersonal(baseInput)
      const bytes = zip({ 'wrapped/SKILL.md': document(), 'wrapped/data.csv': 'data' })
      const importSkill = (): Promise<ImportOutcome> =>
        source === 'zip'
          ? repo.importFromZip(bytes)
          : repo.importFromGitHub(
              'https://github.com/acme/skills/tree/main/demo',
              githubFetch('a'.repeat(40), 'original')
            )
      const first = await importSkill()
      expect(first.id).toBe('imported-demo-2')
      const dir = join(root, 'skills/imported/demo-2')
      const original = await readFile(join(dir, 'data.csv'), 'utf8')
      expect(await readFile(join(dir, 'SKILL.md'), 'utf8')).toContain('name: demo-2')
      expect((await importSkill()).status).toBe('unchanged')
      await writeFile(join(dir, 'data.csv'), 'corrupted')
      expect.soft(await importSkill()).toEqual({ status: 'updated', id: first.id })
      expect(await readFile(join(dir, 'data.csv'), 'utf8')).toBe(original)
      expect((await importSkill()).status).toBe('unchanged')
    }
  )

  it('refuses to choose between historical copies of the same GitHub source', async () => {
    const { root, repo } = await fixture()
    for (const [name, sha] of [
      ['demo', 'a'],
      ['demo-2', 'b']
    ]) {
      const dir = join(root, 'skills/imported', name)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'SKILL.md'), document(name, `historical ${sha}`))
      await writeFile(
        join(dir, '.source.json'),
        JSON.stringify({
          url: `https://github.com/acme/skills/tree/${sha.repeat(40)}/demo`,
          signature: sha.repeat(64)
        })
      )
    }
    await expect(
      repo.importFromGitHub(
        `https://github.com/acme/skills/tree/${'c'.repeat(40)}/demo`,
        githubFetch('c'.repeat(40), 'next')
      )
    ).rejects.toThrow(/multiple|ambiguous/i)
    expect((await repo.list()).map((skill) => skill.id).sort()).toEqual([
      'imported-demo',
      'imported-demo-2'
    ])
    expect(await repo.body('imported-demo')).toContain('historical a')
  })
})

it.each(['agent-home', 'zip', 'github'] as const)(
  'preserves historical Specialist metadata when %s reimport would repair the package',
  async (source) => {
    const { root, repo } = await fixture()
    const home = join(root, 'external')
    await mkdir(home)
    await writeFile(join(home, 'SKILL.md'), document())
    await writeFile(join(home, 'data.csv'), 'original data')
    const bytes = zip({ 'wrapped/SKILL.md': document(), 'wrapped/data.csv': 'original data' })
    const importSkill = (): Promise<ImportOutcome> =>
      source === 'agent-home'
        ? repo.importAgentHomeSkill(home, { source: 'agents', slug: 'demo' })
        : source === 'zip'
          ? repo.importFromZip(bytes)
          : repo.importFromGitHub(
              'https://github.com/acme/skills/tree/main/demo',
              githubFetch('a'.repeat(40), 'original')
            )
    await importSkill()
    const dir = join(root, 'skills/imported/demo')
    const metadata = JSON.stringify({
      id: 'imported-demo',
      version: '1',
      contentHash: 'owned',
      standalone: true,
      ownerIds: ['legitimate-owner']
    })
    await writeFile(join(dir, '.specialist-package.json'), metadata)
    await writeFile(join(dir, 'data.csv'), 'changed locally')
    await expect(importSkill()).rejects.toThrow(/Specialist/)
    expect(await readFile(join(dir, '.specialist-package.json'), 'utf8')).toBe(metadata)
    expect(await readFile(join(dir, 'data.csv'), 'utf8')).toBe('changed locally')
  }
)

describe('existing nonportable reference names', () => {
  it.skipIf(process.platform === 'win32').each(['CON.csv', 'trailing.'])(
    'allows a published package with %s to be edited without renaming its reference',
    async (name) => {
      const { root, repo } = await fixture()
      const source = join(root, 'draft')
      await mkdir(join(source, 'references'), { recursive: true })
      await writeFile(join(source, 'SKILL.md'), document())
      await writeFile(join(source, 'references', name), 'published bytes')
      const id = await repo.publishPersonalDirectory('demo', source)

      await repo.updatePersonal(id, {
        ...baseInput,
        body: 'edited after publishing',
        references: [{ path: name }]
      })
      expect(await repo.body(id)).toContain('edited after publishing')
      const file = join(root, 'skills', 'personal', 'demo', 'references', name)
      expect(await readFile(file, 'utf8')).toBe('published bytes')

      await expect(
        repo.updatePersonal(id, { ...baseInput, references: [reference(name, 'replacement')] })
      ).rejects.toThrow('Unsafe Skill reference filename')
      expect(await readFile(file, 'utf8')).toBe('published bytes')
      expect(await repo.body(id)).toContain('edited after publishing')
    }
  )

  it.each(['CON.csv', 'trailing.', '../SKILL.md', 'nested/file.csv'])(
    'does not accept an unproven name-only reference %s',
    async (name) => {
      const { root, repo } = await fixture()
      const id = await repo.createPersonal(baseInput)
      // A name-only request is not proof that a file already exists in references/.
      await expect(
        repo.updatePersonal(id, { ...baseInput, body: 'changed', references: [{ path: name }] })
      ).rejects.toThrow('Unsafe Skill reference filename')
      expect(await repo.body(id)).toContain('original')
      expect(await readdir(join(root, 'skills', 'personal', 'demo'))).toEqual(['SKILL.md'])
    }
  )
})

it.skipIf(process.platform === 'win32').each(['directory', 'symlink'] as const)(
  'does not treat an existing %s as a retained legacy reference file',
  async (kind) => {
    const { root, repo } = await fixture()
    const id = await repo.createPersonal(baseInput)
    const refsDir = join(root, 'skills', 'personal', 'demo', 'references')
    await mkdir(refsDir)
    const outside = join(root, 'outside.csv')
    await writeFile(outside, 'untouched')
    if (kind === 'directory') await mkdir(join(refsDir, 'CON.csv'))
    else await symlink(outside, join(refsDir, 'CON.csv'))
    await expect(
      repo.updatePersonal(id, { ...baseInput, body: 'changed', references: [{ path: 'CON.csv' }] })
    ).rejects.toThrow(/Unsafe Skill reference filename|symbolic link/)
    expect(await repo.body(id)).toContain('original')
    expect(await readFile(outside, 'utf8')).toBe('untouched')
  }
)
