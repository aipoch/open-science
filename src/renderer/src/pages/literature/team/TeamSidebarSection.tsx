import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  FolderOpen,
  LibraryBig,
  LoaderCircle,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Trash2
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TeamLiteratureCollection } from '../../../../../shared/team-literature'
import { LiteratureSidebarHint } from '../list/LiteratureSidebarGroups'
import { TeamCollectionDialog, type TeamCollectionDraft } from './TeamCollectionDialog'
import type { TeamLiteratureController } from './useTeamLiterature'

export type TeamLiteratureTarget =
  | Readonly<{ kind: 'all' }>
  | Readonly<{ kind: 'trash' }>
  | Readonly<{ kind: 'collection'; collectionId: string }>

type CollectionNode = Readonly<{ collection: TeamLiteratureCollection; depth: number }>

/** 团队集合按父子关系展开为可缩进的扁平列表，父级始终排在子级之前。 */
function flattenCollections(collections: readonly TeamLiteratureCollection[]): CollectionNode[] {
  const byId = new Map(collections.map((collection) => [collection.id, collection]))
  const children = new Map<string | null, TeamLiteratureCollection[]>()
  for (const collection of collections) {
    const parent =
      collection.parent_id && byId.has(collection.parent_id) ? collection.parent_id : null
    const siblings = children.get(parent) ?? []
    siblings.push(collection)
    children.set(parent, siblings)
  }
  const nodes: CollectionNode[] = []
  const append = (parent: string | null, depth: number): void => {
    for (const collection of children.get(parent) ?? []) {
      nodes.push({ collection, depth })
      append(collection.id, depth + 1)
    }
  }
  append(null, 0)
  return nodes
}

/**
 * Sidebar 团队入口：集合树、状态指示与管理员集合操作。
 * 未登录团队时调用方不渲染该组件，个人库保持原样。
 */
export function TeamSidebarSection({
  controller,
  selected,
  collapsed,
  navButtonClassName,
  onSelect
}: Readonly<{
  controller: TeamLiteratureController
  selected: TeamLiteratureTarget | undefined
  collapsed: boolean
  navButtonClassName: string
  onSelect: (target: TeamLiteratureTarget) => void
}>): React.JSX.Element | null {
  const { t } = useTranslation()
  const [open, setOpen] = useState(true)
  const [editing, setEditing] = useState<TeamLiteratureCollection | 'new'>()
  const [saving, setSaving] = useState(false)
  const [dialogError, setDialogError] =
    useState<Parameters<typeof TeamCollectionDialog>[0]['error']>()
  const [pendingDelete, setPendingDelete] = useState<TeamLiteratureCollection>()
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string>()
  const nodes = useMemo(
    () => flattenCollections(controller.summary?.collections ?? []),
    [controller.summary?.collections]
  )

  if (!controller.isAuthenticated) return null

  const label = t('Team · {{name}}', {
    name: controller.orgName || t('Team')
  })
  const statusText =
    controller.status === 'syncing'
      ? t('Syncing team resources…')
      : controller.status === 'unconfigured'
        ? t('Team storage not configured')
        : controller.status === 'offline'
          ? t('Team library offline')
          : t('Synced')

  const saveCollection = async (draft: TeamCollectionDraft): Promise<boolean> => {
    if (saving) return false
    setSaving(true)
    setDialogError(undefined)
    const result =
      editing === 'new' || editing === undefined
        ? await controller.execute({
            action: 'createCollection',
            name: draft.name,
            description: draft.description,
            parentId: draft.parentId
          })
        : await controller.execute({
            action: 'patchCollection',
            collectionId: editing.id,
            name: draft.name,
            description: draft.description,
            parentId: draft.parentId,
            expectedRevision: editing.revision
          })
    setSaving(false)
    if (!result.ok) {
      setDialogError(result.error)
      return false
    }
    await controller.refreshSummary()
    setEditing(undefined)
    return true
  }

  const deleteCollection = async (): Promise<void> => {
    if (!pendingDelete || deleting) return
    setDeleting(true)
    setDeleteError(undefined)
    const result = await controller.execute({
      action: 'deleteCollection',
      collectionId: pendingDelete.id
    })
    setDeleting(false)
    if (!result.ok) {
      setDeleteError(t('The team collection could not be deleted. Try again.'))
      return
    }
    if (selected?.kind === 'collection' && selected.collectionId === pendingDelete.id)
      onSelect({ kind: 'all' })
    setPendingDelete(undefined)
    await controller.refreshSummary()
  }

  if (collapsed) {
    return (
      <LiteratureSidebarHint label={label} collapsed>
        <button
          type="button"
          className={navButtonClassName}
          aria-label={label}
          aria-current={selected ? 'page' : undefined}
          onClick={() => onSelect({ kind: 'all' })}
        >
          <LibraryBig className="size-4" aria-hidden="true" />
        </button>
      </LiteratureSidebarHint>
    )
  }

  return (
    <div className="mt-2 border-t border-border-300/80 pt-2">
      <div className="flex items-center gap-1">
        <button
          type="button"
          className={cn(
            navButtonClassName,
            'min-w-0 flex-1 text-xs font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground'
          )}
          aria-expanded={open}
          aria-controls="literature-sidebar-team"
          aria-label={label}
          onClick={() => setOpen((current) => !current)}
        >
          {open ? (
            <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
          )}
          <Cloud className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate">{label}</span>
        </button>
        {controller.isTeamAdmin ? (
          <LiteratureSidebarHint label={t('New team collection')} collapsed={false}>
            <Button
              type="button"
              variant="ghost"
              size="icon-lg"
              className="text-muted-foreground hover:bg-bg-300 hover:text-foreground active:bg-bg-300 transition-none"
              aria-label={t('New team collection')}
              onClick={() => {
                setDialogError(undefined)
                setEditing('new')
              }}
            >
              <Plus className="size-4" aria-hidden="true" />
            </Button>
          </LiteratureSidebarHint>
        ) : null}
      </div>
      <div id="literature-sidebar-team" className="mt-2 space-y-1" hidden={!open}>
        <LiteratureSidebarHint label={t('All team literature')} collapsed={false}>
          <button
            type="button"
            className={cn(navButtonClassName, selected?.kind === 'all' && 'bg-bg-300 font-medium')}
            aria-current={selected?.kind === 'all' ? 'page' : undefined}
            aria-label={t('All team literature')}
            onClick={() => onSelect({ kind: 'all' })}
          >
            <LibraryBig className="size-4" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-left">{t('All team literature')}</span>
            <span className="text-xs tabular-nums text-muted-foreground">
              {controller.summary?.active_item_count ?? 0}
            </span>
          </button>
        </LiteratureSidebarHint>
        {nodes.map(({ collection, depth }) => {
          const active = selected?.kind === 'collection' && selected.collectionId === collection.id
          return (
            <div
              key={collection.id}
              className="group/team-collection relative flex items-center"
              style={{ paddingLeft: `${depth * 14}px` }}
            >
              <LiteratureSidebarHint label={collection.name} collapsed={false}>
                <button
                  type="button"
                  className={cn(
                    navButtonClassName,
                    'min-w-0 flex-1 pr-1',
                    active && 'bg-bg-300 font-medium'
                  )}
                  aria-current={active ? 'page' : undefined}
                  aria-label={collection.name}
                  onClick={() => onSelect({ kind: 'collection', collectionId: collection.id })}
                >
                  <FolderOpen className="size-4" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-left">{collection.name}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {collection.active_item_count}
                  </span>
                </button>
              </LiteratureSidebarHint>
              {controller.isTeamAdmin ? (
                <DropdownMenu modal={false}>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="ml-0.5 opacity-0 transition-opacity duration-150 group-hover/team-collection:opacity-100 group-focus-within/team-collection:opacity-100 focus-visible:opacity-100 motion-reduce:transition-none"
                      aria-label={t('Collection actions for {{name}}', { name: collection.name })}
                    >
                      <MoreHorizontal className="size-4" aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      onSelect={() => {
                        setDialogError(undefined)
                        setEditing(collection)
                      }}
                    >
                      {t('Rename')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="text-danger-000"
                      onSelect={() => {
                        setDeleteError(undefined)
                        setPendingDelete(collection)
                      }}
                    >
                      {t('Delete')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          )
        })}
        <LiteratureSidebarHint label={t('Team trash')} collapsed={false}>
          <button
            type="button"
            className={cn(
              navButtonClassName,
              selected?.kind === 'trash' && 'bg-bg-300 font-medium'
            )}
            aria-current={selected?.kind === 'trash' ? 'page' : undefined}
            aria-label={t('Team trash')}
            onClick={() => onSelect({ kind: 'trash' })}
          >
            <Trash2 className="size-4" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-left">{t('Team trash')}</span>
            <span className="text-xs tabular-nums text-muted-foreground">
              {controller.summary?.trash_item_count ?? 0}
            </span>
          </button>
        </LiteratureSidebarHint>
        <div className="flex min-h-7 items-center gap-1.5 px-2 text-xs text-muted-foreground">
          <span
            className={cn(
              'size-1.5 shrink-0 rounded-full',
              controller.status === 'synced'
                ? 'bg-primary'
                : controller.status === 'syncing'
                  ? 'bg-muted-foreground'
                  : 'bg-muted-foreground'
            )}
            aria-hidden="true"
          />
          <span className="min-w-0 flex-1 truncate">{statusText}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('Refresh team library')}
            title={t('Refresh team library')}
            disabled={controller.status === 'syncing'}
            onClick={() => void controller.refreshSummary()}
          >
            {controller.status === 'syncing' ? (
              <LoaderCircle
                className="size-3.5 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <RefreshCw className="size-3.5" aria-hidden="true" />
            )}
          </Button>
        </div>
      </div>
      <TeamCollectionDialog
        open={editing !== undefined}
        collection={editing === 'new' ? undefined : editing}
        collections={controller.summary?.collections ?? []}
        saving={saving}
        error={dialogError}
        onClose={() => {
          if (!saving) setEditing(undefined)
        }}
        onSubmit={saveCollection}
      />
      <ConfirmActionDialog
        open={pendingDelete !== undefined}
        title={t('Delete team collection?')}
        description={t(
          'Items in this collection return to All team literature. This cannot be undone.'
        )}
        cancelLabel={t('Cancel')}
        confirmLabel={t('Delete collection')}
        loadingLabel={t('Deleting…')}
        destructive
        loading={deleting}
        onCancel={() => {
          if (!deleting) setPendingDelete(undefined)
        }}
        onConfirm={() => void deleteCollection()}
      >
        {deleteError ? (
          <p role="alert" className="text-sm text-danger-000">
            {deleteError}
          </p>
        ) : null}
      </ConfirmActionDialog>
    </div>
  )
}
