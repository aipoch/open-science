import {
  Check,
  ChevronRight,
  ChevronUp,
  CircleHelp,
  Ellipsis,
  Folder,
  Trash2,
  TriangleAlert
} from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert } from '@/components/ui/alert'
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useSessionStore } from '@/stores/session-store'
import type { GrantedLocalRoot } from '../../../../shared/local-fs'
import {
  useRemainingAccess,
  type useFolderAccessActions,
  type Action
} from './use-folder-access-actions'
import { grantedRootAccessBadgeClassName } from './granted-root-access-badge'

function useRetainedWriteNotice(root: GrantedLocalRoot): string | undefined {
  const { t } = useTranslation()
  const platform = window.api?.platform
  if (
    root.notebookAccess === 'startup' ||
    (!root.notebookAccess && (platform === 'darwin' || platform === 'linux'))
  ) {
    return t(
      'This grant gives new Notebooks read-only access. Existing Notebooks may still create, modify or delete files. Restart each affected Notebook when idle to apply the change.'
    )
  }
  return undefined
}

function FolderWriteRestriction({ root }: { root: GrantedLocalRoot }): React.JSX.Element | null {
  const { t } = useTranslation()
  const ids = root.writeRestriction?.unverifiedSessionIds
  const guest = root.notebookAccess === 'wsl'
  const retained = useRetainedWriteNotice(root)
  const hasRestriction = ids && (ids.length > 0 || (!guest && !retained))
  const remaining = useRemainingAccess(root, hasRestriction ? 'all' : 'writable-grants')
  if (root.access === 'rw' ? !root.writeRestriction?.pending : !hasRestriction && !remaining)
    return null

  const description =
    root.access === 'rw' ? (
      guest ? (
        t('Running WSL2 commands may retain their previous access until they exit.')
      ) : (
        t(
          'Running Notebook processes may still use previous permissions. A new Session uses the latest permissions.'
        )
      )
    ) : ids?.length ? (
      <>
        {!guest &&
          (!remaining && retained
            ? t('Existing Notebooks may still write files. Restart them when idle.')
            : t(
                'Shared access is read-only. Existing Notebooks may still create or modify files.'
              ))}
        {(guest || root.wslAccess === 'startup') && (
          <div>
            {t('Running WSL2 commands may still create, modify or delete files until they exit.')}
          </div>
        )}
        {remaining && <div>{remaining}</div>}
      </>
    ) : (
      (remaining ??
      t(
        'New Notebooks can only read. Files already open for writing may still be written until closed.'
      ))
    )
  return (
    <FolderAccessDetails
      root={root}
      level={root.access === 'ro' && ids?.length ? 'warning' : 'info'}
      description={description}
    />
  )
}

function AffectedSessionTitle({ id }: { id: string }): React.JSX.Element {
  const { t } = useTranslation()
  const title = useSessionStore((state) =>
    state.sessions.find((session) => session.id === id)?.title.trim()
  )
  const label = title && title !== id ? title : t('Untitled conversation')
  return (
    <li className="truncate" title={label}>
      {label}
    </li>
  )
}

function AffectedSessions({ ids }: { ids: string[] }): React.JSX.Element {
  const { t } = useTranslation()
  const listId = useId()
  const [expanded, setExpanded] = useState(false)
  return (
    <>
      <DropdownMenuItem
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        className="-mx-1 min-h-7 gap-1 px-1 py-1 text-[13px] text-primary [@media(pointer:coarse)]:min-h-11"
        onSelect={(event) => {
          event.preventDefault()
          setExpanded((open) => !open)
        }}
      >
        <ChevronRight
          className={expanded ? 'size-4 shrink-0 rotate-90' : 'size-4 shrink-0'}
          aria-hidden="true"
        />
        {t('View affected sessions ({{total}})', { total: ids.length })}
      </DropdownMenuItem>
      {expanded && (
        <ul id={listId} className="ml-2 space-y-1 border-l pl-3 text-[13px] leading-5">
          {ids.map((id) => (
            <AffectedSessionTitle key={id} id={id} />
          ))}
        </ul>
      )}
    </>
  )
}

function FolderAccessDetails({
  root,
  level,
  description
}: {
  root: GrantedLocalRoot
  level: 'warning' | 'info'
  description: ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const ids = root.writeRestriction?.unverifiedSessionIds
  const detailsId = useId()
  const [expanded, setExpanded] = useState(false)
  const Icon = expanded ? ChevronUp : TriangleAlert
  return (
    <>
      <DropdownMenuItem
        data-testid={`folder-access-details-${root.id}`}
        aria-label={t('View details for {{name}}', { name: root.name })}
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        className="size-7 min-h-0 justify-center p-0 text-status-warning-foreground aria-expanded:bg-status-warning-surface dark:text-status-warning-dark-foreground dark:aria-expanded:bg-status-warning-dark-surface [@media(pointer:coarse)]:size-11"
        onSelect={(event) => {
          event.preventDefault()
          setExpanded((open) => !open)
        }}
      >
        <Icon className="size-4" aria-hidden="true" />
      </DropdownMenuItem>
      {expanded && (
        <Alert
          id={detailsId}
          variant="inline"
          role="status"
          level={level}
          className="col-span-full row-start-2 w-full gap-1 p-2 leading-5.5"
          description={description}
        >
          {ids?.length ? <AffectedSessions ids={ids} /> : null}
        </Alert>
      )}
    </>
  )
}

type MenuProps = {
  root: GrantedLocalRoot
  actions: ReturnType<typeof useFolderAccessActions>
}

function FolderAccessMenu({ root, actions }: MenuProps): React.JSX.Element {
  const { t } = useTranslation()
  const [help, setHelp] = useState<Action>()
  const guest = root.notebookAccess === 'wsl'
  const remaining = useRemainingAccess(root)
  const retained = useRetainedWriteNotice(root)
  const readOnlyHelp =
    remaining || root.writeRestriction?.unverifiedSessionIds.length
      ? t('Running Notebook processes may still be able to create or edit files.')
      : t(
          'New Notebooks can only read. Files already open for writing may still be written until closed.'
        )
  const pending = actions.pending[root.id]
  const item = (
    action: Action,
    label: string,
    description: string,
    testId: string
  ): React.JSX.Element => (
    <div className="flex items-center gap-1">
      <DropdownMenuItem
        role={action === 'remove' ? 'menuitem' : 'menuitemradio'}
        aria-checked={action === 'remove' ? undefined : action === root.access}
        className="min-w-0 flex-1 gap-2"
        disabled={Boolean(pending)}
        data-testid={`${testId}-${root.id}`}
        onSelect={(event) => {
          event.preventDefault()
          setHelp(undefined)
          void actions.submit({ root, action })
        }}
      >
        {action === 'remove' ? (
          <Trash2 className="size-4 shrink-0" aria-hidden="true" />
        ) : (
          <Check
            className={`size-4 shrink-0 ${action === root.access ? 'text-primary' : 'invisible'}`}
            aria-hidden="true"
          />
        )}
        {pending === action ? (action === 'remove' ? t('Revoking…') : t('Updating…')) : label}
      </DropdownMenuItem>
      <Tooltip
        open={help === action}
        onOpenChange={(open) =>
          setHelp((current) => (open ? action : current === action ? undefined : current))
        }
      >
        <TooltipTrigger asChild>
          <DropdownMenuItem
            aria-label={t('Help for {{field}}', { field: label })}
            className="size-8 shrink-0 justify-center [@media(pointer:coarse)]:size-11"
            onSelect={(event) => {
              event.preventDefault()
              setHelp(action)
            }}
          >
            <CircleHelp className="size-4 text-muted-foreground" aria-hidden="true" />
          </DropdownMenuItem>
        </TooltipTrigger>
        <TooltipContent side="right" className="z-[70]">
          {description}
        </TooltipContent>
      </Tooltip>
    </div>
  )
  return (
    <DropdownMenuSubContent
      className="z-[70] w-[250px]"
      onEscapeKeyDown={(event) => {
        if (help) {
          event.preventDefault()
          setHelp(undefined)
        }
      }}
    >
      <TooltipProvider>
        <DropdownMenuLabel
          title={root.path}
          className="truncate font-mono text-[11px] text-muted-foreground"
        >
          {root.path}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {item(
          'ro',
          t('Read-only'),
          [
            guest
              ? t('New WSL2 commands receive read-only access through this grant.')
              : (!remaining && retained) || readOnlyHelp,
            (guest || root.wslAccess === 'startup') &&
              t('Running WSL2 commands may still create, modify or delete files until they exit.'),
            remaining
          ]
            .filter(Boolean)
            .join(' '),
          'granted-root-make-read-only'
        )}
        {item(
          'rw',
          t('Read & write'),
          guest
            ? t('Allows creating, editing, and deleting files.') +
                ' ' +
                t('Running WSL2 commands may retain their previous access until they exit.')
            : t(
                'Allows reading, creating, editing and deleting files. Running Notebooks may need a restart to gain access.'
              ),
          'granted-root-allow-writes'
        )}
        <DropdownMenuSeparator />
        {item(
          'remove',
          t('Revoke access'),
          (guest
            ? t('Removes this grant from all sessions. Files stay on disk.') +
              ' ' +
              t('Running WSL2 commands may retain their previous access until they exit.')
            : t(
                'Removes this grant from all sessions. New Notebooks will not receive it. Files stay on disk.'
              ) +
              ' ' +
              t('Running Notebooks may retain their previous access until they exit.')) +
            (remaining ? ` ${remaining}` : ''),
          'granted-root-remove'
        )}
      </TooltipProvider>
    </DropdownMenuSubContent>
  )
}

export function FolderAccessRow({
  root,
  actions,
  children,
  manageTestId
}: MenuProps & { children: ReactNode; manageTestId: string }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-0.5">
      {children}
      <FolderWriteRestriction key={root.access} root={root} />
      {/* Reveal the updated badge and warning once the access change is confirmed. */}
      <DropdownMenuSub key={`manage-${root.access}`}>
        <DropdownMenuSubTrigger
          onPointerLeave={(event) => {
            const menuId = event.currentTarget.getAttribute('aria-controls')
            if (
              menuId &&
              event.relatedTarget instanceof Node &&
              document.getElementById(menuId)?.contains(event.relatedTarget)
            ) {
              event.preventDefault()
            }
          }}
          data-testid={manageTestId}
          aria-label={t('Manage access for {{name}}', { name: root.name })}
          className="size-7 min-h-0 justify-center p-0 [@media(pointer:coarse)]:size-11"
        >
          <Ellipsis className="size-4" aria-hidden="true" />
        </DropdownMenuSubTrigger>
        <FolderAccessMenu root={root} actions={actions} />
      </DropdownMenuSub>
    </div>
  )
}

export function GrantedRootMenuRow({
  root,
  isSelected,
  onSelect,
  actions
}: MenuProps & {
  isSelected: boolean
  onSelect: (root: GrantedLocalRoot) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div data-testid={`granted-root-${root.id}`}>
      <FolderAccessRow
        root={root}
        actions={actions}
        manageTestId={`granted-root-manage-${root.id}`}
      >
        <DropdownMenuItem
          role="menuitemradio"
          aria-checked={isSelected}
          className="min-w-0 gap-2 [@media(pointer:coarse)]:min-h-11"
          onSelect={() => onSelect(root)}
        >
          <Folder className="size-4 shrink-0 text-text-300" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate" title={root.path}>
            {root.name}
          </span>
          <span className={grantedRootAccessBadgeClassName(root.access)}>
            {root.access === 'ro' ? t('Read-only') : t('Read & write')}
          </span>
          {isSelected && (
            <Check
              className="size-4 shrink-0 text-primary"
              aria-hidden="true"
              data-testid={`granted-root-check-${root.id}`}
            />
          )}
        </DropdownMenuItem>
      </FolderAccessRow>
    </div>
  )
}
