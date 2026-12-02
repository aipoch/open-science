import { describe, expect, it } from 'vitest'
import { packageAttachmentIndexSchema, safePackageAttachmentName } from './package-attachment'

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
  schemaVersion: 1,
  projectId: 'p',
  sessionId: 's',
  revision: 1,
  categories: [],
  files: [file]
}

describe('portable package attachments', () => {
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
      { name: '../测量' }
    ]) {
      expect(
        packageAttachmentIndexSchema.safeParse({
          ...index,
          files: [file, { ...file, id: 'att_2', ...extra }]
        }).success
      ).toBe(false)
    }
  })
})
