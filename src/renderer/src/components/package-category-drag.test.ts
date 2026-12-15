import { expect, it } from 'vitest'
import {
  packageAttachmentDraftSchema,
  type PackageAttachmentDraft
} from '../../../shared/package-attachment'
import { categoryDrag } from './package-category-drag'

const draft: PackageAttachmentDraft = {
  baseRevision: 3,
  // A newly added child can precede its parent in storage.
  categories: [
    { id: 'cat_b', name: 'Raw', parentId: 'cat_a' },
    { id: 'cat_c', name: 'Run', parentId: 'cat_b' },
    { id: 'cat_a', name: 'Data' },
    { id: 'cat_d', name: 'Report' },
    { id: 'cat_e', name: 'DATA', parentId: 'cat_d' },
    { id: 'cat_f', name: 'Notes', parentId: 'cat_e' },
    { id: 'cat_g', name: 'Appendix' }
  ],
  files: ['cat_a', 'cat_b', 'cat_c', 'cat_d', null].map((categoryId, i) => ({
    categoryId,
    originalName: 'data.csv',
    size: i,
    id: 'att_' + i
  })),
  introductionFormat: 'md',
  introduction: '[data](data.csv)'
}

it('flattens every source level into an existing deep category without replacing any file', () => {
  const drag = categoryDrag(draft, 'cat_a')
  expect(drag.count).toBe(3)
  const next = drag.plan('cat_f', 'flatten').apply!()
  expect(next.categories.map((c) => c.name)).toEqual(['Report', 'DATA', 'Notes', 'Appendix'])
  expect(next.files.map((f) => f.categoryId)).toEqual(['cat_f', 'cat_f', 'cat_f', 'cat_d', null])
  expect(next.files.map((f) => f.id)).toEqual(draft.files.map((f) => f.id))
  expect(next.introductionFormat).toBe(draft.introductionFormat)
  expect(next.introduction).toBe(draft.introduction)
  expect(packageAttachmentDraftSchema.safeParse(next).success).toBe(true)
  expect(draft.files[0].categoryId).toBe('cat_a')
})

it('sorts entire branches in visible order and supports indenting and outdenting', () => {
  const sorted = categoryDrag(draft, 'cat_g').plan('cat_d', 'before').apply!()
  expect(sorted.categories.map((c) => c.id)).toEqual([
    'cat_a',
    'cat_b',
    'cat_c',
    'cat_g',
    'cat_d',
    'cat_e',
    'cat_f'
  ])
  const nested = categoryDrag(sorted, 'cat_a').plan('cat_g', 'inside').apply!()
  expect(nested.categories.slice(0, 4).map((c) => c.parentId)).toEqual([
    undefined,
    'cat_g',
    'cat_a',
    'cat_b'
  ])
  expect(nested.files).toBe(draft.files)
  const root = categoryDrag(nested, 'cat_a').plan('cat_d', 'after').apply!()
  expect(root.categories.slice(-3).map((c) => c.parentId)).toEqual([undefined, 'cat_a', 'cat_b'])
  expect(packageAttachmentDraftSchema.safeParse(root).success).toBe(true)
})

it('checks each zone separately, rejecting cycles, no-ops, collisions and excessive depth', () => {
  const drag = categoryDrag(draft, 'cat_a')
  expect(drag.plan('cat_a', 'flatten').error).toBe('cycle')
  expect(drag.plan('cat_c', 'before').error).toBe('cycle')
  expect(drag.plan('cat_b', 'inside').error).toBe('cycle')
  expect(drag.plan('cat_d', 'before').error).toBe('unchanged')
  expect(drag.plan('cat_d', 'inside').error).toBe('duplicate')
  expect(drag.plan('cat_d', 'flatten').apply).toBeDefined()
  expect(drag.plan('cat_e', 'inside').error).toBe('depth')
  expect(categoryDrag(draft, 'cat_g').plan('cat_a', 'flatten').error).toBe('empty')
})
