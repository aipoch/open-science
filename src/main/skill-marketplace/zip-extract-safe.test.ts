import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { extractSkillFilesFromZip, listZipEntryPaths } from './zip-extract-safe'

const validSkillMd = '---\nname: bio-tool\ndescription: Analyze biological data.\n---\n\nUsage\n'

describe('extractSkillFilesFromZip', () => {
  it('extracts root-level SkillHub style archives and strips ignored files', () => {
    const zip = Buffer.from(
      zipSync({
        'skill.md': strToU8(validSkillMd),
        'references/guide.md': strToU8('# Reference'),
        '_meta.json': strToU8('{"slug":"bio-tool"}'),
        '.source.json': strToU8('{"injected":true}'),
        '.specialist-package.json': strToU8('{"injected":true}'),
        '.hidden/secret.txt': strToU8('hidden'),
        '__MACOSX/._SKILL.md': strToU8('resource')
      })
    )

    const files = extractSkillFilesFromZip(zip)
    expect(files.map((f) => f.relativePath)).toEqual([
      'SKILL.md',
      '_meta.json',
      'references/guide.md'
    ])
  })

  it('extracts single top-level folder archives when SKILL.md is nested one level deep', () => {
    const zip = Buffer.from(
      zipSync({
        'bio-tool/': new Uint8Array(),
        'bio-tool/scripts/': new Uint8Array(),
        'bio-tool/SKILL.md': strToU8(validSkillMd),
        'bio-tool/scripts/run.py': strToU8('print(1)')
      })
    )

    const files = extractSkillFilesFromZip(zip)
    expect(files.map((f) => f.relativePath)).toEqual(['SKILL.md', 'scripts/run.py'])
  })

  it.each(['../', '/root/', 'C:/root/', 'dir//', 'a/./', 'a\\b/'])(
    'rejects unsafe directory entries before skipping them (%s)',
    (name) => {
      const zip = Buffer.from(
        zipSync({ [name]: new Uint8Array(), 'SKILL.md': strToU8(validSkillMd) })
      )
      expect(() => listZipEntryPaths(zip)).toThrow(/Unsafe ZIP entry path/)
      expect(() => extractSkillFilesFromZip(zip)).toThrow(/Unsafe ZIP entry path/)
    }
  )

  it('extracts a targeted skill using explicit prefix from a Specialist multi-skill archive', () => {
    const zip = Buffer.from(
      zipSync({
        'specialist.json': strToU8('{"name":"demo"}'),
        'skills/first-skill/SKILL.md': strToU8(
          '---\nname: first-skill\ndescription: One\n---\n1\n'
        ),
        'skills/bio-tool/SKILL.md': strToU8(validSkillMd),
        'skills/bio-tool/notes.txt': strToU8('hello')
      })
    )

    const files = extractSkillFilesFromZip(zip, { prefix: 'skills/bio-tool' })
    expect(files.map((f) => f.relativePath)).toEqual(['SKILL.md', 'notes.txt'])
  })

  it('rejects zip-slip traversal paths, missing SKILL.md, and ambiguous multi-skill roots', () => {
    const traversalZip = Buffer.from(
      zipSync({
        'SKILL.md': strToU8(validSkillMd),
        '../escape.txt': strToU8('bad')
      })
    )
    expect(() => extractSkillFilesFromZip(traversalZip)).toThrow(/Unsafe ZIP entry path/)

    const missingManifest = Buffer.from(zipSync({ 'README.md': strToU8('no manifest') }))
    expect(() => extractSkillFilesFromZip(missingManifest)).toThrow(/SKILL\.md/)

    const multiSkill = Buffer.from(
      zipSync({
        'alpha/SKILL.md': strToU8('---\nname: alpha\ndescription: A\n---\nA\n'),
        'beta/SKILL.md': strToU8('---\nname: beta\ndescription: B\n---\nB\n')
      })
    )
    expect(() => extractSkillFilesFromZip(multiSkill)).toThrow(/multiple skills/)
  })

  it('lists ZIP entry paths while skipping macOS resource forks and rejecting unsafe paths', () => {
    const zip = Buffer.from(
      zipSync({
        'repo-main/skills/a/SKILL.md': strToU8(validSkillMd),
        'repo-main/skills/a/lib.py': strToU8('x = 1'),
        '__MACOSX/._repo-main': strToU8('meta')
      })
    )
    expect(listZipEntryPaths(zip)).toEqual([
      'repo-main/skills/a/SKILL.md',
      'repo-main/skills/a/lib.py'
    ])

    const traversal = Buffer.from(zipSync({ '../evil': strToU8('x') }))
    expect(() => listZipEntryPaths(traversal)).toThrow(/Unsafe ZIP entry path/)
  })
})
