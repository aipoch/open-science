import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  PACKAGE_NOTE_FILENAME,
  PACKAGE_MAX_ATTACHMENT_ENTRIES,
  formatPackageNoteLink,
  getPackageIntroduction,
  getPackageIntroductionFormat,
  isPackageIntroductionFilename,
  isPackageAttachmentName,
  packageAttachmentDraftNames,
  packageAttachmentDraftSchema,
  packageAttachmentIndexSchema,
  packageNotePageSchema,
  packageNoteFileDestination,
  packageNoteResourceDestination,
  resolvePackageNoteLink,
  safePackageAttachmentName
} from './package-attachment'

const web = process.env.AIPOCH_WEB
it.skipIf(!web).each(['assets', 'bootstrap', 'runtime'])(
  'keeps introduction-%s byte-identical to the Web runtime',
  (module) => {
    const name = `introduction-${module}.ts`
    const desktop = readFileSync(join(__dirname, name))
    const mirror = readFileSync(join(web!, 'lib/science-package', name))
    expect(desktop.equals(mirror)).toBe(true)
  }
)

const file = {
  id: 'att_1',
  name: '测量.csv',
  originalName: '测量.csv',
  categoryId: null,
  size: 3,
  sha256: 'a'.repeat(64),
  mimeType: 'text/csv',
  addedAt: '2026-12-02T08:09:00Z'
}
const index = {
  schemaVersion: 1 as const,
  projectId: 'p',
  sessionId: 's',
  revision: 1,
  categories: [],
  files: [file]
}

describe('portable package attachments', () => {
  it('accepts either a full introduction or Markdown pages as the draft source', () => {
    const draft = { baseRevision: 0, categories: [], files: [] }
    const introductionPages = [{ offset: 0, end: 3, text: 'Updated' }]
    expect(packageAttachmentDraftSchema.parse({ ...draft, introduction: '' })).toMatchObject({
      introduction: ''
    })
    expect(packageAttachmentDraftSchema.safeParse({ ...draft, introductionPages }).success).toBe(
      true
    )
    for (const source of [
      { introduction: '', introductionPages },
      { introductionFormat: 'html', introductionPages },
      { markdown: 'Legacy' },
      { markdownPages: introductionPages },
      { uploadedMarkdown: 'Legacy' }
    ]) {
      expect(packageAttachmentDraftSchema.safeParse({ ...draft, ...source }).success).toBe(false)
    }
  })

  it('selects only the indexed introduction format and reserves both filenames', () => {
    const md = { ...file, id: 'att_md', name: 'introduction.md' }
    const html = { ...file, id: 'att_html', name: 'introduction.html' }
    const both = { ...index, files: [file, md, html] }
    expect(getPackageIntroductionFormat(both)).toBe('md')
    expect(getPackageIntroduction(packageAttachmentIndexSchema.parse(both))).toEqual(md)
    expect(
      getPackageIntroduction(
        packageAttachmentIndexSchema.parse({ ...both, introductionFormat: 'html' })
      )
    ).toEqual(html)
    expect(
      getPackageIntroduction({ ...both, introductionFormat: 'html', files: [md] })
    ).toBeUndefined()
    expect(getPackageIntroduction({ ...both, files: [html] })).toBeUndefined()
    for (const introductionFormat of ['pdf', null]) {
      expect(packageAttachmentIndexSchema.safeParse({ ...both, introductionFormat }).success).toBe(
        false
      )
    }
    expect(isPackageIntroductionFilename('INTRODUCTION.HTML')).toBe(true)
    expect(isPackageAttachmentName('INTRODUCTION.HTML')).toBe(false)
    const legacy = { ...both, files: [md, { ...html, name: 'Introduction.HTML' }] }
    expect(getPackageIntroduction(packageAttachmentIndexSchema.parse(legacy))).toEqual(md)
    expect(
      packageAttachmentIndexSchema.safeParse({ ...legacy, introductionFormat: 'html' }).success
    ).toBe(false)
    expect(resolvePackageNoteLink(both, 'attachment/测量.csv')).toEqual({ file })
    expect(resolvePackageNoteLink(both, './attachment/introduction.html')).toBeUndefined()
    expect(resolvePackageNoteLink(both, './other/测量.csv')).toBeUndefined()
  })

  it.each(['md', 'html'] as const)(
    'allows 1000 ordinary files and counts introduction.%s against that limit',
    (introductionFormat) => {
      const files = Array.from({ length: 1000 }, (_, i) => ({
        ...file,
        id: `att_file-${i}`,
        name: `file-${i}.csv`
      }))
      const note = { ...file, name: `introduction.${introductionFormat}` }
      expect(packageAttachmentIndexSchema.safeParse({ ...index, files }).success).toBe(true)
      expect(
        packageAttachmentIndexSchema.safeParse({
          ...index,
          introductionFormat,
          files: [...files.slice(1), note]
        }).success
      ).toBe(true)
      expect(
        packageAttachmentIndexSchema.safeParse({
          ...index,
          introductionFormat,
          files: [...files, note]
        }).success
      ).toBe(false)
    }
  )

  it('requires archive filenames in NFC and permits an empty description page', () => {
    expect(isPackageAttachmentName('Cafe\u0301.txt')).toBe(false)
    expect(isPackageAttachmentName('Café.txt')).toBe(true)
    expect(packageNotePageSchema.safeParse({ offset: 0, end: 0, text: '' }).success).toBe(true)
    expect(packageNotePageSchema.safeParse({ offset: 1, end: 1, text: '' }).success).toBe(false)
  })

  it('accepts a nested folder index with repeated names under different parents', () => {
    const createdAt = file.addedAt
    const categories = [
      { id: 'cat_a', name: 'A', createdAt },
      { id: 'cat_b', name: 'B', createdAt },
      { id: 'cat_a-data', name: 'Data', parentId: 'cat_a', createdAt },
      { id: 'cat_b-data', name: 'Data', parentId: 'cat_b', createdAt }
    ]
    expect(packageAttachmentIndexSchema.parse({ ...index, categories }).categories).toEqual(
      categories
    )
    expect(
      packageAttachmentIndexSchema.safeParse({
        ...index,
        categories: [...categories, { ...categories[2], id: 'cat_duplicate' }]
      }).success
    ).toBe(false)
    expect(
      packageAttachmentIndexSchema.safeParse({
        ...index,
        categories: [{ ...categories[0], parentId: 'cat_a-data' }, ...categories.slice(1)]
      }).success
    ).toBe(false)
    const tooDeep = Array.from({ length: 5 }, (_, depth) => ({
      id: `cat_${depth}`,
      name: `Level ${depth}`,
      ...(depth ? { parentId: `cat_${depth - 1}` } : {}),
      createdAt
    }))
    expect(packageAttachmentIndexSchema.safeParse({ ...index, categories: tooDeep }).success).toBe(
      false
    )
  })

  it('escapes a literal label and encodes canonical filenames as a single path segment', () => {
    const destination = packageNoteFileDestination('测量 [A] (1)#%.csv')
    expect(destination).toBe('./%E6%B5%8B%E9%87%8F%20%5BA%5D%20%281%29%23%25.csv')
    expect(formatPackageNoteLink('测量 [A] *1*', destination)).toBe(
      `[测量 \\[A\\] \\*1\\*](${destination})`
    )
    expect(resolvePackageNoteLink(index, './%E6%B5%8B%E9%87%8F.csv')).toEqual({ file })
    expect(resolvePackageNoteLink(index, '测量.csv')).toEqual({ file })
  })

  it('resolves resource identities only in the supplied index, preferring packaged bytes', () => {
    const resource = { kind: 'skill', id: 'catalog/methods#1', name: 'Methods' } as const
    const destination = packageNoteResourceDestination(resource)
    expect(destination).toBe('./.resources/skill/catalog%2Fmethods%231')
    const snapshot = { ...file, resource }
    for (const prefix of ['', './', 'attachment/', './attachment/']) {
      const path = prefix + destination.slice(2)
      expect(resolvePackageNoteLink(index, path)).toBeUndefined()
      expect(resolvePackageNoteLink({ ...index, files: [snapshot] }, path)).toEqual({
        file: snapshot
      })
      expect(resolvePackageNoteLink({ ...index, resourceReferences: [resource] }, path)).toEqual({
        resource
      })
      expect(resolvePackageNoteLink(index, prefix + '测量.csv')).toEqual({ file })
    }
  })

  it.each([
    'attachment/attachment/测量.csv',
    'attachment/../测量.csv',
    './attachment//测量.csv',
    '../测量.csv',
    '%2e%2e%2f测量.csv',
    '/测量.csv',
    '测量.csv?x',
    '测量.csv#x',
    '%GG',
    'https://example.test/测量.csv'
  ])('does not resolve a non-sibling destination %s', (destination) =>
    expect(resolvePackageNoteLink(index, destination)).toBeUndefined()
  )

  it('uses an existing canonical filename and reserves occupied names for pending files', () => {
    const occupied = { ...file, originalName: 'Data.csv', name: 'DATA.csv' }
    const current = { ...index, files: [occupied] }
    const pending = {
      originalName: 'data.csv',
      pendingId: '59c304d4-ef49-443a-a687-647a07fb1401',
      categoryId: null,
      size: 3
    }
    const replacement = { ...pending, id: occupied.id }
    expect(packageAttachmentDraftNames(current, [replacement]).get(replacement)).toBe('DATA.csv')
    const name = packageAttachmentDraftNames(current, [pending]).get(pending)!
    expect(name).toBe('att_59c304d4-ef49-443a-a687-647a07fb1401-data.csv')
    expect(resolvePackageNoteLink(current, packageNoteFileDestination(name))).toBeUndefined()
  })

  it('retains the disambiguating prefix for a maximal extension', () => {
    const pending = {
      originalName: 'data.' + 'x'.repeat(250),
      pendingId: '59c304d4-ef49-443a-a687-647a07fb1401',
      categoryId: null,
      size: 3
    }
    const first = { ...file, name: pending.originalName }
    const current = { ...index, files: [first] }
    const firstCandidate = packageAttachmentDraftNames(current, [pending]).get(pending)!
    const second = { ...file, id: 'att_2', name: firstCandidate }
    const next = packageAttachmentDraftNames({ ...current, files: [first, second] }, [pending]).get(
      pending
    )!
    expect(next.startsWith('att_' + pending.pendingId + '-1-')).toBe(true)
    expect(Buffer.byteLength(next)).toBeLessThanOrEqual(255)
    expect(safePackageAttachmentName(next)).toBe(next)
  })

  it('keeps Unicode names, repairs unsafe names and preserves extensions inside the byte limit', () => {
    expect(safePackageAttachmentName('.测量?:.csv')).toBe('_测量__.csv')
    expect(safePackageAttachmentName('CON.csv. ')).toBe('_CON.csv')
    const long = safePackageAttachmentName('测'.repeat(255) + '.csv')
    expect(long.endsWith('.csv')).toBe(true)
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(255)
  })
  it('ignores future fields while rejecting duplicate names and dangling category references', () => {
    expect(packageAttachmentIndexSchema.parse({ ...index, future: true })).toEqual(index)
    for (const extra of [
      { name: '测量.CSV' },
      { name: 'ok', categoryId: 'cat_missing' },
      { name: 'ATTACHMENT.JSON' },
      { name: 'INTRODUCTION.MD' },
      { name: '../测量' }
    ]) {
      expect(
        packageAttachmentIndexSchema.safeParse({
          ...index,
          files: [file, { ...file, id: 'att_2', ...extra }]
        }).success
      ).toBe(false)
    }
    expect(PACKAGE_NOTE_FILENAME).toBe('introduction.md')
    expect(isPackageAttachmentName('introduction.md')).toBe(true)
    expect(isPackageAttachmentName('INTRODUCTION.MD')).toBe(false)
    expect(resolvePackageNoteLink(index, './introduction.md')).toBeUndefined()
  })
})

it('isolates introduction paths from business aliases and file/directory collisions', () => {
  const assets = (paths: string[], format = 'html'): boolean =>
    packageAttachmentDraftSchema.safeParse({
      baseRevision: 0,
      files: [],
      categories: [],
      introductionFormat: format,
      folderUploads: paths.map((path, i) => ({
        path,
        size: 5,
        pendingId: `a77906a0-9385-4e06-ae50-${i.toString(16).padStart(12, '0')}`
      }))
    }).success
  expect(assets(['icons/图标.svg', 'styles/a.css', 'data/values.json'])).toBe(true)
  expect(assets(['icons/a.png'], 'md')).toBe(true)
  expect(assets(['styles/a.css'], 'md')).toBe(false)
  for (const path of [
    'logo.png',
    '../file.jpg',
    'x/.env.txt',
    'x/../a.svg',
    'attachment/a.css',
    '.resources/a.png',
    'a/b.html',
    'x/%2f/x.png',
    'x/CON.js'
  ]) {
    expect(assets([path]), path).toBe(false)
  }
  expect(assets(['x/logo.png', 'X/LOGO.PNG'])).toBe(false)
  expect(assets(['x/a.png', 'x/a.png/icon.png'])).toBe(false)
  const paths = Array.from(
    { length: PACKAGE_MAX_ATTACHMENT_ENTRIES - 1 },
    (_, i) => `assets/${i}.png`
  )
  expect(assets(paths)).toBe(true)
  expect(assets([...paths, 'assets/extra.png'])).toBe(false)
  expect(
    assets([`assets/${Array.from({ length: 10 }, (_, i) => `level${i}`).join('/')}/font.woff2`])
  ).toBe(true)
})
