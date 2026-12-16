import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  FolderOpen,
  LibraryBig,
  LoaderCircle,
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

/** Flatten the collection tree in parent-first order and retain indentation. */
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
  const visited = new Set<string>()
  const append = (parent: string | null, depth: number): void => {
    for (const collection of children.get(parent) ?? []) {
      if (visited.has(collection.id)) continue
      visited.add(collection.id)
      nodes.push({ collection, depth })
      append(collection.id, depth + 1)
    }
  }
  append(null, 0)
  // Include disconnected cycles without revisiting collections.
  for (const collection of collections) {
    if (visited.has(collection.id)) continue
    visited.add(collection.id)
    nodes.push({ collection, depth: 0 })
    append(collection.id, 1)
  }
  return nodes
}

/**
 * Show team collections, sync status and the create action in the sidebar.
 * The caller hides this section when signed out.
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
  const [createOpen, setCreateOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [dialogError, setDialogError] =
    useState<Parameters<typeof TeamCollectionDialog>[0]['error']>()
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

  const saveCollection = async (draft: TeamCollectionDraft): Promise<void> => {
    if (saving) return
    setSaving(true)
    setDialogError(undefined)
    const result = await controller.execute({ action: 'createCollection', ...draft })
    setSaving(false)
    if (!result.ok) {
      setDialogError(result.error)
      return
    }
    await controller.refreshSummary()
    setCreateOpen(false)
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
                setCreateOpen(true)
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
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {controller.summary?.active_item_count ?? 0}
            </span>
          </button>
        </LiteratureSidebarHint>
        {nodes.map(({ collection, depth }) => {
          const active = selected?.kind === 'collection' && selected.collectionId === collection.id
          return (
            <div key={collection.id} style={{ paddingInlineStart: depth * 14 }}>
              <LiteratureSidebarHint label={collection.name} collapsed={false}>
                <button
                  type="button"
                  className={cn(navButtonClassName, active && 'bg-bg-300 font-medium')}
                  aria-current={active ? 'page' : undefined}
                  aria-label={collection.name}
                  onClick={() => onSelect({ kind: 'collection', collectionId: collection.id })}
                >
                  <FolderOpen className="size-4" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-left">{collection.name}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {collection.active_item_count}
                  </span>
                </button>
              </LiteratureSidebarHint>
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
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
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
        open={createOpen}
        collections={controller.summary?.collections ?? []}
        saving={saving}
        error={dialogError}
        onClose={() => {
          if (!saving) setCreateOpen(false)
        }}
        onSubmit={saveCollection}
      />
    </div>
  )
}
