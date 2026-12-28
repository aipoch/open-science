import { useEffect, useRef, type ReactNode, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import {
  BookOpenText,
  CheckCheck,
  Circle,
  CircleCheck,
  Contrast,
  Copy,
  Download,
  FileText,
  Folder,
  FolderPlus,
  Link,
  Merge,
  Paperclip,
  Pencil,
  RotateCcw,
  Search,
  Trash2
} from 'lucide-react'
import {
  ActionMenuProvider,
  ActionMenuTarget,
  useActionMenu,
  type ActionMenuBinding,
  type ActionMenuDefinition,
  type ActionMenuRecipeEntry
} from '@/components/action-menu'
import type { ReferenceExportRequest } from '@aipoch/literature-library/client'
import type {
  LiteratureAttachmentView,
  LiteratureItemView,
  LiteratureReadingStatus
} from '@aipoch/literature-library/contracts'
import { useLiteratureCopy, type LiteratureCopyOptions } from '../workflows/useLiteratureExport'
import type { BatchLookupMode } from '../workflows/LiteratureBatchLookupDialog'
import type { LiteratureRowActions } from './LiteratureItemRow'
import {
  isLiteratureItemSelected,
  onlyMergedItemsSelected,
  type LiteratureSelectionStore
} from './literature-selection'

type Destination = { id: string; name: string }
type ExportFormat = ReferenceExportRequest['format']
export type LiteratureMenuActions = LiteratureCopyOptions & {
  total: number
  moveBetweenCollections: boolean
  collections: Destination[]
  projects: Destination[]
  moveSelectedItems: (id: string, singleId?: string) => Promise<void>
  addSelectedItemsToProject: (id: string, singleId?: string) => Promise<void>
  requestReadSelection: (singleId?: string) => Promise<void>
  readingPending: boolean
  requestBatchLookup: (mode: BatchLookupMode, singleId?: string) => Promise<void>
  exportSelectedItems: (format: ExportFormat, singleId?: string) => Promise<boolean>
  openMerge: () => void
  previewRestoreSelection: () => Promise<void>
  runLifecycleAction: (state: 'active' | 'deleted') => Promise<void>
}

type MenuProps = {
  menu: LiteratureMenuActions
  items: LiteratureItemView[]
  store: LiteratureSelectionStore
  actions: RefObject<LiteratureRowActions>
  trash: boolean
  blocked: boolean
  pendingAttachments: readonly { itemId: string; pending: boolean }[]
  children: ReactNode
}

type Target = {
  entry: LiteratureItemView
  singleId?: string
  count: number
  allMatching: boolean
}

function firstAttachment(entry: LiteratureItemView): LiteratureAttachmentView | undefined {
  return entry.attachments.find((attachment) => attachment.versions[0])
}

function SelectionKeys({
  store,
  blocked,
  table
}: Pick<MenuProps, 'store' | 'blocked'> & {
  table: RefObject<HTMLTableSectionElement | null>
}): null {
  const { closeMenu } = useActionMenu()
  useEffect(() => store.subscribe(closeMenu), [store, closeMenu])
  useEffect(() => {
    if (blocked) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat)
        return
      const { allMatchingSelected, selectedIds } = store.getSnapshot()
      if (!allMatchingSelected && !selectedIds.size) return
      const region = table.current?.closest('[data-slot="literature-import-drop-zone"]')
      if (!region || region.closest('.hidden,[hidden],[inert],[aria-hidden=true]')) return
      const target = event.target
      if (
        target instanceof Element &&
        target !== document.body &&
        (!region.contains(target) ||
          target.closest(
            'textarea,input:not([type=checkbox]),[contenteditable=true],[role=combobox]'
          ))
      )
        return
      if (
        document.querySelector(
          '[role=menu],[role=dialog],[role=alertdialog],[role=listbox],[data-slot=popover-content]'
        )
      )
        return
      event.preventDefault()
      store.clear()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [store, blocked, table])
  return null
}

export function LiteratureRowMenu({
  menu,
  items,
  store,
  actions,
  trash,
  blocked,
  pendingAttachments,
  children
}: MenuProps): React.JSX.Element {
  const { t } = useTranslation()
  const { copy, copying } = useLiteratureCopy(menu, items)
  const table = useRef<HTMLTableSectionElement>(null)
  const body = (
    <tbody ref={table} className="divide-y divide-border-300/70">
      {children}
    </tbody>
  )
  if (!items.length) return body

  const targetFor = (entry: LiteratureItemView): Target => {
    const selection = store.getSnapshot()
    const selected = isLiteratureItemSelected(selection, entry.id)
    const allMatching = selected && selection.allMatchingSelected
    const count = !selected
      ? 1
      : allMatching
        ? menu.total - selection.excludedMatchingIds.size
        : selection.selectedIds.size
    return { entry, singleId: selected ? undefined : entry.id, count, allMatching }
  }

  const catalog: Record<string, ActionMenuDefinition> = {}
  const bindings: Record<string, ActionMenuBinding<Target>> = {}
  const recipe: ActionMenuRecipeEntry<string>[] = []
  const action = (
    id: string,
    definition: ActionMenuDefinition,
    binding: ActionMenuBinding<Target>
  ): void => {
    catalog[id] = definition
    bindings[id] = binding
    recipe.push({ kind: 'action', action: id })
  }
  const submenu = (
    labelKey: string,
    icon: ActionMenuDefinition['icon'],
    entries: [string, ActionMenuDefinition, ActionMenuBinding<Target>][]
  ): void => {
    for (const [id, definition, binding] of entries) {
      catalog[id] = definition
      bindings[id] = binding
    }
    if (entries.length)
      recipe.push({ kind: 'submenu', labelKey, icon, actions: entries.map(([id]) => id) })
  }
  const multiple = (target: Target): boolean => target.count > 1
  action(
    'single',
    { labelKey: 'Reference', icon: FileText },
    {
      disabled: true,
      hidden: multiple,
      labelKey: ({ entry }) => entry.item.title,
      execute: () => {}
    }
  )
  action(
    'count',
    { labelKey: 'References', icon: CheckCheck },
    {
      disabled: true,
      hidden: (target) => !multiple(target),
      labelKey: (target) => t('{{count}} selected', { count: target.count }),
      execute: () => {}
    }
  )
  if (trash) {
    action(
      'restore',
      { labelKey: 'Restore', icon: RotateCcw },
      {
        disabled: ({ entry, count }) =>
          count === 1
            ? Boolean(entry.mergedIntoItemId)
            : onlyMergedItemsSelected(store.getSnapshot(), items),
        execute: ({ singleId }) =>
          singleId
            ? actions.current.setItemsLifecycle([singleId], 'active')
            : menu.previewRestoreSelection()
      }
    )
    action(
      'delete',
      { labelKey: 'Delete permanently', icon: Trash2, danger: true },
      {
        hidden: (target) => target.allMatching || target.count > 200,
        execute: ({ singleId }) =>
          actions.current.requestPermanentDeletion(
            singleId ? [singleId] : [...store.getSnapshot().selectedIds]
          )
      }
    )
  } else {
    action(
      'edit',
      { labelKey: 'Edit', icon: Pencil },
      {
        hidden: multiple,
        execute: ({ entry }) => actions.current.openSelectedItemDetail(entry)
      }
    )
    action(
      'preview',
      { labelKey: 'Preview', icon: Paperclip },
      {
        hidden: multiple,
        disabled: ({ entry }) => {
          const version = firstAttachment(entry)?.versions[0]
          return (
            !version ||
            version.availability === 'unavailable' ||
            pendingAttachments.some(
              (operation) => operation.pending && operation.itemId === entry.id
            )
          )
        },
        execute: ({ entry }) => {
          const attachment = firstAttachment(entry)
          if (attachment) actions.current.previewAttachment(entry, attachment)
        }
      }
    )
    const clipboardDisabled = copying || !navigator.clipboard?.writeText
    submenu('Copy', Copy, [
      [
        'title',
        { labelKey: 'Copy title', icon: Copy },
        { disabled: clipboardDisabled, execute: (target) => copy(target, 'title') }
      ],
      [
        'doi',
        { labelKey: t('Copy DOI'), icon: Link },
        { disabled: clipboardDisabled, execute: (target) => copy(target, 'doi') }
      ],
      [
        'citation',
        { labelKey: 'Copy reference', icon: BookOpenText },
        { disabled: clipboardDisabled, execute: (target) => copy(target, 'reference') }
      ]
    ])
    recipe.push({ kind: 'separator' })
    const status = (value: LiteratureReadingStatus): ActionMenuBinding<Target> => ({
      execute: ({ singleId }) =>
        actions.current.setReadingStatus(value, singleId ? [singleId] : undefined)
    })
    submenu('Set reading status', CircleCheck, [
      ['unread', { labelKey: 'Unread', icon: Circle }, status('unread')],
      [
        'reading',
        { labelKey: t('Reading', { context: 'readingStatus' }), icon: Contrast },
        status('reading')
      ],
      [
        'read',
        { labelKey: t('Read', { context: 'readingStatus' }), icon: CircleCheck },
        status('read')
      ]
    ])
    submenu(
      menu.moveBetweenCollections ? 'Move to collection' : 'Add to collection',
      Folder,
      menu.collections.map(({ id, name }) => [
        `collection:${id}`,
        { labelKey: name, icon: Folder },
        { execute: ({ singleId }) => menu.moveSelectedItems(id, singleId) }
      ])
    )
    submenu(
      'Add to project',
      FolderPlus,
      menu.projects.map(({ id, name }) => [
        `project:${id}`,
        { labelKey: name, icon: FolderPlus },
        { execute: ({ singleId }) => menu.addSelectedItemsToProject(id, singleId) }
      ])
    )
    recipe.push({ kind: 'separator' })
    action(
      'agent',
      { labelKey: 'Read with agent', icon: BookOpenText },
      {
        disabled: menu.readingPending,
        execute: ({ singleId }) => menu.requestReadSelection(singleId)
      }
    )
    action(
      'metadata',
      { labelKey: 'Complete metadata', icon: Search },
      { execute: ({ singleId }) => menu.requestBatchLookup('metadata', singleId) }
    )
    action(
      'full-text',
      { labelKey: 'Find full-text PDF', icon: FileText },
      { execute: ({ singleId }) => menu.requestBatchLookup('full-text', singleId) }
    )
    action(
      'merge',
      { labelKey: 'Merge', icon: Merge },
      {
        hidden: (target) => !multiple(target) || target.allMatching || target.count > 20,
        execute: menu.openMerge
      }
    )
    const exportAction = (format: ExportFormat): ActionMenuBinding<Target> => ({
      execute: async ({ singleId }) => {
        await menu.exportSelectedItems(format, singleId)
      }
    })
    submenu('Export', Download, [
      ['bibtex', { labelKey: 'BibTeX', icon: FileText }, exportAction('bibtex')],
      ['ris', { labelKey: 'RIS', icon: FileText }, exportAction('ris')],
      ['csv', { labelKey: 'CSV', icon: FileText }, exportAction('csv')]
    ])
    recipe.push({ kind: 'separator' })
    action(
      'trash',
      { labelKey: 'Move to Trash', icon: Trash2, danger: true },
      {
        execute: ({ singleId }) =>
          singleId
            ? actions.current.setItemsLifecycle([singleId], 'deleted')
            : menu.runLifecycleAction('deleted')
      }
    )
  }
  return (
    <ActionMenuProvider
      onActionError={(_, { actionId }) =>
        menu.setError(
          ['bibtex', 'ris', 'csv'].includes(actionId)
            ? t('References could not be exported.')
            : t('Literature could not be updated.')
        )
      }
    >
      <SelectionKeys store={store} blocked={blocked} table={table} />
      <ActionMenuTarget
        asChild
        targetId="literature-rows"
        identityKey={JSON.stringify([menu.scope, blocked, items.map((entry) => entry.id)])}
        catalog={catalog}
        bindings={bindings}
        recipe={recipe}
        renderLabel={(entry, label) =>
          entry.action === 'single' ||
          entry.action.startsWith('project:') ||
          entry.action.startsWith('collection:') ? (
            <span className="max-w-64 truncate" title={entry.labelKey}>
              {entry.labelKey}
            </span>
          ) : (
            label
          )
        }
        invocation={targetFor(items[0]!)}
        resolveInvocation={(event) => {
          if (
            blocked ||
            !(event.target instanceof Element) ||
            event.target.closest('textarea,input:not([type=checkbox]),[contenteditable=true],a')
          )
            return null
          const row = event.target.closest('tr')
          if (!row || row.parentElement !== event.currentTarget) return null
          const entry = items[row.sectionRowIndex]
          return entry ? targetFor(entry) : null
        }}
      >
        {body}
      </ActionMenuTarget>
    </ActionMenuProvider>
  )
}
