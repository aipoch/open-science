import { Check, CircleHelp, Ellipsis, Folder, Trash2 } from 'lucide-react'
import { useState } from 'react'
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

export function FolderWriteRestriction({
  root
}: {
  root: GrantedLocalRoot
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const ids = root.writeRestriction?.unverifiedSessionIds
  const guest = root.notebookAccess === 'wsl'
  const retained = useRetainedWriteNotice(root)
  const hasRestriction = ids && (ids.length > 0 || (!guest && !retained))
  const remaining = useRemainingAccess(root, hasRestriction ? 'all' : 'writable-grants')
  const titles = useSessionStore((state) =>
    ids?.map((id) => state.sessions.find((session) => session.id === id)?.title || id).join(', ')
  )
  if (root.access === 'rw') {
    if (!root.writeRestriction?.pending) return null
    return (
      <Alert
        variant="inline"
        role="status"
        level="info"
        className="px-2 py-1 break-words"
        description={
          guest
            ? t('Running WSL2 commands may retain their previous access until they exit.')
            : t(
                'Running Notebook processes may still use previous permissions. A new Session uses the latest permissions.'
              )
        }
      >
        <details>
          <summary className="cursor-pointer">{t('Affected conversations')}</summary>
          {titles}
        </details>
      </Alert>
    )
  }
  if (!hasRestriction && !remaining) return null
  return (
    <Alert
      variant="inline"
      role="status"
      level={ids?.length ? 'warning' : 'info'}
      className="px-2 py-1 break-words"
      description={
        ids?.length ? (
          <>
            {!guest &&
              ((!remaining && retained) ||
                t(
                  'Shared access is read-only. Existing Notebooks may still create or modify files.'
                ))}
            {(guest || root.wslAccess === 'startup') && (
              <div>
                {t(
                  'Running WSL2 commands may still create, modify or delete files until they exit.'
                )}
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
      }
    >
      {ids?.length ? (
        <details>
          <summary className="cursor-pointer">{t('Affected conversations')}</summary>
          {titles}
        </details>
      ) : null}
    </Alert>
  )
}

type MenuProps = {
  root: GrantedLocalRoot
  actions: ReturnType<typeof useFolderAccessActions>
}

export function FolderAccessMenu({ root, actions }: MenuProps): React.JSX.Element {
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

export function GrantedRootMenuRow({
  root,
  isSelected,
  onSelect,
  onCloseMenu,
  actions
}: MenuProps & {
  isSelected: boolean
  onSelect: (root: GrantedLocalRoot) => void
  onCloseMenu: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger asChild>
        <div
          role="menuitemradio"
          aria-checked={isSelected}
          className="gap-2"
          data-testid={`granted-root-${root.id}`}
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
          onClick={(event) => {
            if ((event.target as Element).closest('[data-manage-access]')) return
            event.preventDefault()
            onSelect(root)
            onCloseMenu()
          }}
        >
          <Folder className="size-4 shrink-0 text-text-300" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span className="block truncate">{root.name}</span>
            <span title={root.path} className="block truncate font-mono text-[11px] text-text-300">
              {root.path}
            </span>
          </span>
          <span className={grantedRootAccessBadgeClassName(root.access)}>
            {root.access === 'ro' ? t('Read-only') : t('Read & write')}
          </span>
          {isSelected ? (
            <Check
              className="size-4 shrink-0 text-primary"
              aria-hidden="true"
              data-testid={`granted-root-check-${root.id}`}
            />
          ) : null}
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                data-manage-access=""
                className="flex size-7 shrink-0 items-center justify-center [@media(pointer:coarse)]:size-11"
                aria-label={t('Manage access for {{name}}', { name: root.name })}
              >
                <Ellipsis className="size-4" aria-hidden="true" />
              </span>
            </TooltipTrigger>
            <TooltipContent>{t('Manage access')}</TooltipContent>
          </Tooltip>
        </div>
      </DropdownMenuSubTrigger>
      <FolderWriteRestriction root={root} />
      <FolderAccessMenu root={root} actions={actions} />
    </DropdownMenuSub>
  )
}
