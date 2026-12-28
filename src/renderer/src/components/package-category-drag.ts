import {
  PACKAGE_ATTACHMENT_FOLDER_LEVELS,
  packageAttachmentCategoryPath,
  packageAttachmentKey,
  type PackageAttachmentCategory,
  type PackageAttachmentDraft
} from '../../../shared/package-attachment'

export type Placement = 'before' | 'after' | 'inside' | 'flatten'
export type CategoryPlan =
  | { error: 'cycle' | 'duplicate' | 'depth' | 'empty' | 'unchanged'; apply?: never }
  | { error?: never; parentId?: string; apply: () => PackageAttachmentDraft }

export interface CategoryDrag {
  source: PackageAttachmentCategory
  count: number
  plan: (targetId: string, placement: Placement) => CategoryPlan
}

// Take one snapshot at pickup. Hovering never edits the draft or enqueues a save.
export function categoryDrag(draft: PackageAttachmentDraft, id: string): CategoryDrag {
  const { categories, files } = draft
  const source = categories.find((c) => c.id === id)!
  const children = (parentId?: string): PackageAttachmentCategory[] =>
    categories.filter((c) => c.parentId === parentId)
  const subtree = new Set<string>()
  function collect(folder: string): number {
    subtree.add(folder)
    return 1 + Math.max(0, ...children(folder).map((child) => collect(child.id)))
  }
  const height = collect(id)
  const belongs = (file: PackageAttachmentDraft['files'][number]): boolean =>
    file.categoryId !== null && subtree.has(file.categoryId)
  const count = files.filter((f) => !f.deleted && belongs(f)).length

  function plan(targetId: string, placement: Placement): CategoryPlan {
    const target = categories.find((c) => c.id === targetId)!
    const parentId = placement === 'inside' || placement === 'flatten' ? targetId : target.parentId
    if (parentId && subtree.has(parentId)) return { error: 'cycle' }
    if (placement === 'flatten') {
      if (!count) return { error: 'empty' }
      return {
        parentId,
        apply: () => ({
          ...draft,
          categories: categories.filter((c) => !subtree.has(c.id)),
          files: files.map((f) => (belongs(f) ? { ...f, categoryId: targetId } : f))
        })
      }
    }
    if (
      packageAttachmentCategoryPath(categories, parentId).length + height >
      PACKAGE_ATTACHMENT_FOLDER_LEVELS
    )
      return { error: 'depth' }
    const siblings = children(parentId)
    if (
      siblings.some(
        (c) => c.id !== id && packageAttachmentKey(c.name) === packageAttachmentKey(source.name)
      )
    )
      return { error: 'duplicate' }
    const old = siblings.indexOf(source)
    const at =
      placement === 'inside'
        ? siblings.length
        : siblings.indexOf(target) + Number(placement === 'after')
    const index = old >= 0 && old < at ? at - 1 : at
    if (old === index) return { error: 'unchanged' }
    return {
      parentId,
      apply: () => {
        // The editor groups siblings by parentId. The reader consumes the same array in order.
        const ordered = siblings.filter((c) => c.id !== id)
        ordered.splice(index, 0, { ...source, parentId })
        const visit = (parent?: string): PackageAttachmentCategory[] =>
          (parent === parentId ? ordered : children(parent).filter((c) => c.id !== id)).flatMap(
            (c) => [c, ...visit(c.id)]
          )
        return { ...draft, categories: visit() }
      }
    }
  }
  return { source, count, plan }
}
