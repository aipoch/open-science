// "Grant folder access" dialog. Opened from the Files tab filter menu ("Add folder…"). The user
// browses any folder on any mounted drive via a breadcrumb + folder-only listing, picks an access
// level, and grants the current folder. The breadcrumb bar doubles as a path field (click its
// empty area to type a path), and its leading drive crumb opens a drive/volume switcher.
import { Alert } from '@/components/ui/alert'
import { ChevronDown, Folder, Home, Info, X } from 'lucide-react'
import { RadioGroup } from 'radix-ui'
import * as Dialog from '@/components/ui/dialog'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type {
  GrantedLocalRoot,
  GrantedLocalRootAccess,
  LocalDirEntry,
  LocalDrive
} from '../../../../shared/local-fs'
import {
  describeInvalidLocalPath,
  describeLocalListingError,
  isLocalPathRoot,
  localDriveRootFor,
  parentLocalPath,
  resolveLocalPath,
  sameLocalDirectory,
  validateLocalPath
} from '../../../../shared/local-fs'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import {
  dialogCancelButtonClassName,
  dialogCloseButtonClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import {
  FOLDER_ACCESS_CHANGED,
  FOLDER_ACCESS_UNKNOWN,
  useGrantedFoldersStore
} from '@/stores/granted-folders-store'

type ListingState =
  | { kind: 'loading' }
  | { kind: 'ok'; entries: LocalDirEntry[] }
  | { kind: 'error'; summary: string }

export type FolderGrantResult = { root: GrantedLocalRoot; action: 'added' | 'updated' | 'selected' }

export const FolderGrantFeedback = ({
  result
}: {
  result: FolderGrantResult
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const { root, action } = result
  const current = useGrantedFoldersStore((state) => state.roots.find((item) => item.id === root.id))
  if (action === 'selected' || current?.access !== root.access) return null
  const access = root.access === 'ro' ? t('Read-only') : t('Read & write')
  return (
    <span role="status" className="sr-only">
      {action === 'added'
        ? t('Granted access to {{name}} · {{access}}', { name: root.name, access })
        : t('Updated shared access to {{name}} · {{access}}', { name: root.name, access })}
    </span>
  )
}

// One custom-dot radio option for the access-level choice in the footer.
const AccessRadio = ({
  label,
  value,
  selected
}: {
  label: string
  value: GrantedLocalRootAccess
  selected: boolean
}): React.JSX.Element => (
  <RadioGroup.Item value={value} className="flex items-center gap-1.5 text-[13px] text-text-000">
    <span
      className={cn(
        'flex size-3.5 items-center justify-center rounded-full border-[1.5px]',
        selected ? 'border-primary' : 'border-text-300'
      )}
      aria-hidden="true"
    >
      {selected ? <span className="size-[7px] rounded-full bg-primary" /> : null}
    </span>
    {label}
  </RadioGroup.Item>
)

// The path input that replaces the breadcrumb while editing. Enter or blur submits, Escape
// cancels; either way the parent swaps the breadcrumb back in. Enter/Escape unmount the input, and
// unmounting never fires blur, so neither path can double-settle.
const PathEditInput = ({
  initialPath,
  onSubmit,
  onCancel
}: {
  initialPath: string
  onSubmit: (input: string) => void
  onCancel: () => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [value, setValue] = useState(initialPath)
  const inputRef = useRef<HTMLInputElement>(null)
  // Focus on mount with the caret at the end of the prefilled cwd — no select-all, so clicking
  // into the bar never destroys the path being edited. This must run once, not in an inline ref
  // callback: the callback's identity changes every render, so React re-invokes it after every
  // keystroke and would reset the caret while typing.
  useEffect(() => {
    const element = inputRef.current
    element?.focus()
    element?.setSelectionRange(element.value.length, element.value.length)
  }, [])
  return (
    <input
      ref={inputRef}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          onSubmit(value)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          onCancel()
        }
      }}
      onBlur={() => onSubmit(value)}
      spellCheck={false}
      aria-label={t('Folder path')}
      className="w-full rounded-md border border-border bg-bg-000 px-2 py-1 font-mono text-xs text-text-100 outline-none focus:text-text-000 focus:ring-2 focus:ring-ring/50"
    />
  )
}

// The highlighted chip for the current location: the tail crumb, or the drive label when cwd sits
// at a drive root (no segment crumbs). Clicking it opens the path editor, like the bar's empty space.
const CurrentCrumb = ({
  label,
  onEdit
}: {
  label: string
  onEdit: () => void
}): React.JSX.Element => (
  <button
    type="button"
    data-testid="grant-access-crumb-current"
    onClick={onEdit}
    className="rounded bg-bg-200 px-1 py-0.5 font-medium text-text-000"
  >
    {label}
  </button>
)

// Rendered only while open. Each open starts at home or the supplied failure path, with existing
// rights preserved (otherwise read-only) and no leftover grant error.
const GrantFolderAccessDialogContent = ({
  onOpenChange,
  onGranted,
  initialPath,
  onGrantingChange
}: {
  onOpenChange: (open: boolean) => void
  onGranted?: (result: FolderGrantResult) => void
  initialPath?: string
  onGrantingChange: (granting: boolean) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const roots = useGrantedFoldersStore((state) => state.roots)
  const refresh = useGrantedFoldersStore((state) => state.refresh)
  const grant = useGrantedFoldersStore((state) => state.grant)
  // Host platform drives path segmentation/joining ('win32' paths use '\' and drive roots).
  const platform = window.api?.platform ?? 'darwin'
  const [initializationError, setInitializationError] = useState<string>()
  const [initializeNonce, setInitializeNonce] = useState(0)
  const [home, setHome] = useState<string | undefined>(undefined)
  const [drives, setDrives] = useState<LocalDrive[]>([])
  const [cwd, setCwd] = useState('')
  // True while the breadcrumb bar is swapped for the path input.
  const [editingPath, setEditingPath] = useState(false)
  // Latest completed listing, keyed by the path it belongs to; anything else renders as loading.
  const [result, setResult] = useState<
    | { kind: 'ok'; path: string; entries: LocalDirEntry[] }
    | { kind: 'error'; path: string; summary: string; missing?: boolean }
    | null
  >(null)
  // Bumped to force a re-list of the unchanged cwd (a no-op path submit clearing an error).
  const [relistNonce, setRelistNonce] = useState(0)
  // True while the drive dropdown is open — and until the next pointerdown after it closes: the
  // menu's dismissal is dispatched before the dialog layer evaluates the same deferred outside
  // click, so plain open state would already read false when the guard below runs. The menu is
  // modal, so that click only dismisses the menu; the guard absorbs it for the dialog. The next
  // pointerdown anywhere belongs to a new interaction and re-arms normal dialog dismissal.
  const driveMenuOpenRef = useRef(false)
  const disarmDriveMenu = useCallback((): void => {
    driveMenuOpenRef.current = false
  }, [])
  useEffect(
    () => () => document.removeEventListener('pointerdown', disarmDriveMenu, { capture: true }),
    [disarmDriveMenu]
  )
  const handleDriveMenuOpenChange = (open: boolean): void => {
    if (open) {
      // Cancel a pending disarm first: an Escape/select close leaves the one-shot listener
      // unconsumed, and reopening must not let the next pointerdown flip the ref back to false
      // while the menu is open. Reopening can even skip pointerdown entirely (keyboard), so
      // the listener itself must be withdrawn, not just the state reset.
      document.removeEventListener('pointerdown', disarmDriveMenu, { capture: true })
      driveMenuOpenRef.current = true
    } else {
      document.addEventListener('pointerdown', disarmDriveMenu, { capture: true, once: true })
    }
  }
  const [selection, setSelection] = useState<{
    access: GrantedLocalRootAccess
    expected: GrantedLocalRoot | null
  }>()
  const existing = roots.find((root) => sameLocalDirectory(root.path, cwd, platform))
  const access = selection?.access ?? existing?.access ?? 'ro'
  const [grantError, setGrantError] = useState<string | null>(null)
  const [isGranting, setIsGranting] = useState(false)
  const [createDirectoryConfirmOpen, setCreateDirectoryConfirmOpen] = useState(false)
  const grantingRef = useRef(false)
  const grantAttemptRef = useRef(0)
  useEffect(
    () => () => {
      grantAttemptRef.current += 1
      grantingRef.current = false
      onGrantingChange(false)
    },
    [onGrantingChange]
  )

  useEffect(() => {
    if (!window.api?.localFs) return
    let cancelled = false
    void window.api.localFs
      .listDrives()
      .then((items) => {
        if (!cancelled) setDrives(items)
      })
      .catch(() => undefined)
    void (async () => {
      const [fetchedRoots] = await Promise.all([window.api.localFs.getRoots(), refresh()])
      if (cancelled) return
      let initialDirectory = fetchedRoots.home
      if (initialPath && validateLocalPath(initialPath, platform) === undefined) {
        initialDirectory = initialPath
        try {
          initialDirectory = (await window.api.localFs.listDir(initialPath)).resolvedPath
        } catch (error) {
          // Only a confirmed file chooses its immediate parent. Missing/unreadable paths stay
          // visible as errors; never climb to a broader ancestor or guess from an extension.
          const parent = parentLocalPath(initialPath, platform)
          if (
            /\bENOTDIR\b/.test((error as Error).message ?? '') &&
            !isLocalPathRoot(parent, platform) &&
            !sameLocalDirectory(parent, fetchedRoots.home, platform)
          )
            initialDirectory = parent
        }
      }
      if (cancelled) return
      setHome(fetchedRoots.home)
      setCwd(initialDirectory)
    })().catch((error: Error) => {
      if (!cancelled) setInitializationError(error.message)
    })
    return () => {
      cancelled = true
    }
  }, [refresh, initializeNonce, initialPath, platform])

  // List the current folder's subfolders. Browsing is not scope-confined ("Home start, full-disk
  // navigable"): any location the breadcrumb or path field points at gets listed.
  useEffect(() => {
    if (!home || !cwd || !window.api?.localFs) return
    let cancelled = false
    window.api.localFs
      .listDir(cwd)
      .then((listing) => {
        if (cancelled) return
        setResult({
          kind: 'ok',
          path: listing.resolvedPath,
          entries: listing.entries.filter((entry) => entry.isDirectory)
        })
        // Snap the breadcrumb to the canonical path main resolved (symlinks, '..').
        if (!sameLocalDirectory(listing.resolvedPath, cwd, platform)) setCwd(listing.resolvedPath)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setResult({
          kind: 'error',
          path: cwd,
          summary: describeLocalListingError((error as Error).message ?? '', cwd).summary,
          missing: /\bENOENT\b/.test((error as Error).message ?? '')
        })
      })
    return () => {
      cancelled = true
    }
  }, [home, cwd, platform, relistNonce])

  const listing: ListingState =
    result && sameLocalDirectory(result.path, cwd, platform)
      ? result.kind === 'ok'
        ? { kind: 'ok', entries: result.entries }
        : { kind: 'error', summary: result.summary }
      : { kind: 'loading' }

  const navigateTo = (path: string): void => {
    setGrantError(null)
    setSelection(undefined)
    setCwd(path)
  }

  // Path-field submit (Enter/blur). Relative input resolves against cwd; invalid input surfaces
  // the same quiet inline error LocalFileBrowser shows for a bad address, and a well-formed path
  // that doesn't exist surfaces through the ordinary listDir error path.
  const handlePathSubmit = (input: string): void => {
    setEditingPath(false)
    const resolved = resolveLocalPath(cwd, input.trim(), platform)
    const invalid = validateLocalPath(resolved, platform)
    if (invalid) {
      setResult({
        kind: 'error',
        path: cwd,
        summary: describeInvalidLocalPath(invalid, platform)
      })
      return
    }
    if (sameLocalDirectory(resolved, cwd, platform)) {
      // A no-op submit while an error is showing re-lists cwd so the stale error clears.
      if (result?.kind === 'error') {
        setResult(null)
        setRelistNonce((nonce) => nonce + 1)
      }
      return
    }
    navigateTo(resolved)
  }

  const isHome = home !== undefined && sameLocalDirectory(cwd, home, platform)

  const canCreateDirectory = Boolean(
    result?.kind === 'error' &&
    result.missing &&
    sameLocalDirectory(result.path, cwd, platform) &&
    access === 'rw' &&
    !isHome &&
    !isLocalPathRoot(cwd, platform)
  )

  const submitLabel = (): string => {
    if (isGranting) return existing ? t('Updating…') : t('Granting…')
    if (canCreateDirectory) return t('Create and grant folder')
    if (existing?.access === access) return t('Use this folder')
    if (existing) return access === 'ro' ? t('Change to read-only') : t('Change to read & write')
    return access === 'ro' ? t('Grant read-only access') : t('Grant read & write access')
  }

  const handleGrant = async (confirmedCreate = false): Promise<void> => {
    const isReload = grantError === FOLDER_ACCESS_UNKNOWN
    if (
      grantingRef.current ||
      isHome ||
      !result ||
      (!isReload && listing.kind !== 'ok' && (!canCreateDirectory || !confirmedCreate))
    )
      return
    const expected = selection ? selection.expected : (existing ?? null)
    grantingRef.current = true
    const attempt = ++grantAttemptRef.current
    setGrantError(null)
    setIsGranting(true)
    onGrantingChange(true)
    try {
      if (grantError === FOLDER_ACCESS_UNKNOWN) {
        await refresh().catch(() => {
          throw new Error(FOLDER_ACCESS_UNKNOWN)
        })
        setGrantError(null)
        setSelection(undefined)
        return
      }
      const reuse = !canCreateDirectory && expected?.access === access
      const nextRoots = reuse
        ? await refresh()
        : await grant(result.path, access, expected, canCreateDirectory)
      if (attempt !== grantAttemptRef.current) return
      const granted = nextRoots.find((root) => sameLocalDirectory(root.path, result.path, platform))
      if (reuse && expected && (granted?.id !== expected.id || granted.access !== access))
        throw new Error(FOLDER_ACCESS_CHANGED)
      onOpenChange(false)
      if (granted)
        onGranted?.({ root: granted, action: reuse ? 'selected' : existing ? 'updated' : 'added' })
    } catch (error) {
      if (attempt !== grantAttemptRef.current) return
      const message = error instanceof Error ? error.message : String(error ?? '')
      if (message === FOLDER_ACCESS_CHANGED) setSelection(undefined)
      setGrantError(message)
      if (canCreateDirectory && message !== FOLDER_ACCESS_UNKNOWN) {
        setRelistNonce((nonce) => nonce + 1)
      }
    } finally {
      if (attempt === grantAttemptRef.current) {
        setCreateDirectoryConfirmOpen(false)
        grantingRef.current = false
        setIsGranting(false)
        onGrantingChange(false)
      }
    }
  }

  // Absolute-path breadcrumb: the Home shortcut leads the bar, then the drive crumb (opening the
  // drive/volume dropdown) as the first path crumb, then every segment of cwd as a clickable
  // crumb. Segmentation is platform-aware. The root itself is not a segment crumb — the drive
  // dropdown trigger represents it. The drive root is the longest listDrives() entry containing
  // cwd, so Linux mount points under /media, /run/media and /mnt highlight their own entry
  // instead of /.
  const driveRoot = cwd === '' ? undefined : localDriveRootFor(cwd, drives, platform)
  const currentDrive = drives.find(
    (drive) => driveRoot !== undefined && sameLocalDirectory(drive.path, driveRoot, platform)
  )
  const isCurrentDrive = (drive: LocalDrive): boolean =>
    currentDrive !== undefined && sameLocalDirectory(drive.path, currentDrive.path, platform)
  // Drives the user could switch to; the dropdown shows a placeholder when there are none.
  const otherDrives = drives.filter((drive) => !isCurrentDrive(drive))
  const crumbs: { label: string; path: string }[] = []
  if (cwd !== '' && driveRoot !== undefined) {
    let cursor = cwd
    for (;;) {
      // Stop at the drive root: the drive dropdown trigger already represents it.
      if (isLocalPathRoot(cursor, platform) || sameLocalDirectory(cursor, driveRoot, platform))
        break
      crumbs.push({ label: cursor.split(/[\\/]/).pop() ?? cursor, path: cursor })
      cursor = parentLocalPath(cursor, platform)
    }
    crumbs.reverse()
  }

  return (
    <>
      <Dialog.Overlay className={cn(dialogOverlayClassName, 'z-[60]')} />
      <Dialog.Content
        data-testid="grant-folder-access-dialog"
        onClickCapture={(event) => {
          if (!isGranting) return
          event.preventDefault()
          event.stopPropagation()
        }}
        onKeyDownCapture={(event) => {
          if (!isGranting) return
          event.preventDefault()
          event.stopPropagation()
        }}
        onEscapeKeyDown={(event) => {
          if (isGranting) event.preventDefault()
        }}
        onInteractOutside={(event) => {
          if (isGranting) {
            event.preventDefault()
            return
          }
          // The drive dropdown portals its content to <body>, outside this dialog's DOM: while
          // it is open, an outside click (a menu item, or the overlay the click falls through to
          // while the modal menu disables pointer events elsewhere) reaches this layer as an
          // outside interaction and would dismiss the dialog together with the menu. Absorb it;
          // once the menu is gone the next outside click dismisses the dialog normally.
          const target = event.detail.originalEvent.target
          if (
            driveMenuOpenRef.current ||
            (target instanceof Element && target.closest('[data-slot="dropdown-menu-content"]'))
          )
            event.preventDefault()
        }}
        className={dialogPanelClassName(
          'z-[60] flex w-[560px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden p-0'
        )}
      >
        <div className={dialogHeaderClassName}>
          <Dialog.Title className={dialogTitleClassName}>{t('Grant folder access')}</Dialog.Title>
          <Dialog.Close asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('Close')}
              data-testid="grant-access-close"
              className={dialogCloseButtonClassName}
              disabled={isGranting}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </Dialog.Close>
        </div>
        <Dialog.Description className="sr-only">
          {t('Browse to a folder and grant the app read-only or read & write access to it.')}
        </Dialog.Description>

        {/* Breadcrumb bar. Clicking the bar's own empty space (not a crumb) swaps it for the
            path input; submit/cancel brings this rendering back unchanged. */}
        {editingPath ? (
          <div className="border-b border-border-200 px-5 py-2">
            <PathEditInput
              initialPath={cwd}
              onSubmit={handlePathSubmit}
              onCancel={() => setEditingPath(false)}
            />
          </div>
        ) : (
          <div
            data-testid="grant-access-path-bar"
            onClick={(event) => {
              // target === currentTarget means the click landed on the bar itself (padding or
              // empty flex space), not on a crumb, separator, or the home shortcut.
              if (event.target === event.currentTarget && cwd !== '') setEditingPath(true)
            }}
            className="flex flex-wrap items-center gap-0.5 border-b border-border-200 px-5 py-2.5 text-[13px] text-text-100"
          >
            <button
              type="button"
              aria-label={t('Go to home folder')}
              data-testid="grant-access-crumb-home"
              onClick={() => home && navigateTo(home)}
              className="flex items-center rounded p-1 hover:bg-bg-200 hover:text-text-000"
            >
              <Home className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
            </button>
            {/* Vertical divider between the Home shortcut and the path crumbs (same hairline
                style as the settings toolbar divider). */}
            {driveRoot !== undefined ? (
              <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-border" />
            ) : null}
            {driveRoot !== undefined ? (
              <DropdownMenu onOpenChange={handleDriveMenuOpenChange}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('Choose a drive or volume')}
                    data-testid="grant-access-drive-root"
                    className="flex items-center gap-0.5 rounded px-1 py-0.5 font-medium text-text-000 hover:bg-bg-200"
                  >
                    {currentDrive?.label ?? driveRoot}
                    <ChevronDown
                      className="size-3 text-text-300"
                      strokeWidth={1.8}
                      aria-hidden="true"
                    />
                  </button>
                </DropdownMenuTrigger>
                {/* z-[70]: the dialog overlay/panel sit at z-[60], and this content portals to
                    body — at the shared component's default z-50 it opens *behind* the dialog. */}
                <DropdownMenuContent align="start" className="z-[70] w-[280px] max-w-[70vw]">
                  {otherDrives.length === 0 ? (
                    // Nothing to switch to (no drives enumerated, or already on the only one).
                    <DropdownMenuItem
                      disabled
                      data-testid="grant-access-no-drives"
                      className="text-xs"
                    >
                      {t('No other drives')}
                    </DropdownMenuItem>
                  ) : (
                    drives.map((drive) => {
                      const isCurrent = isCurrentDrive(drive)
                      return (
                        <DropdownMenuItem
                          key={drive.path}
                          data-testid={`grant-access-drive-${drive.path}`}
                          aria-current={isCurrent ? 'true' : undefined}
                          className={cn('items-start gap-2 text-xs', isCurrent && 'bg-muted')}
                          onSelect={() => navigateTo(drive.path)}
                        >
                          <span className="flex min-w-0 flex-1 flex-col">
                            {/* Full volume name + full path, no truncation: the name is the
                                identifier ("Macintosh HD"), the path disambiguates mounts. */}
                            <span className="break-words">{drive.label}</span>
                            <span
                              title={drive.path}
                              className="break-all font-mono text-[10px] leading-tight text-muted-foreground"
                            >
                              {drive.path}
                            </span>
                          </span>
                        </DropdownMenuItem>
                      )
                    })
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            <span className="text-text-300" aria-hidden="true">
              ›
            </span>
            {cwd && crumbs.length === 0 ? (
              // At a drive root there are no segment crumbs; the current-location chip stands in
              // for the tail crumb.
              <CurrentCrumb
                label={currentDrive?.label ?? driveRoot ?? ''}
                onEdit={() => setEditingPath(true)}
              />
            ) : null}
            {crumbs.map((crumb, index) => {
              const isCurrent = index === crumbs.length - 1
              return (
                <span key={crumb.path} className="flex items-center gap-0.5">
                  {index > 0 ? (
                    <span className="text-text-300" aria-hidden="true">
                      ›
                    </span>
                  ) : null}
                  {isCurrent ? (
                    <CurrentCrumb label={crumb.label} onEdit={() => setEditingPath(true)} />
                  ) : (
                    <button
                      type="button"
                      data-testid={`grant-access-crumb-${crumb.label}`}
                      onClick={() => navigateTo(crumb.path)}
                      className="rounded px-1 py-0.5 hover:bg-bg-200 hover:text-text-000"
                    >
                      {crumb.label}
                    </button>
                  )}
                </span>
              )
            })}
          </div>
        )}

        {/* Subfolder listing */}
        <div className="flex h-[320px] min-h-0 flex-col overflow-y-auto px-5 pb-3 pt-2">
          {initializationError ? (
            <Alert
              level="warning"
              description={initializationError}
              actions={{
                primary: {
                  label: t('Retry'),
                  onClick: () => {
                    setInitializationError(undefined)
                    setInitializeNonce((n) => n + 1)
                  }
                }
              }}
            />
          ) : listing.kind === 'loading' ? (
            <div className="flex flex-1 items-center justify-center text-[13px] text-text-300">
              {t('Loading…')}
            </div>
          ) : listing.kind === 'error' ? (
            <div className="flex flex-1 items-center justify-center px-6 text-center text-[13px] text-text-300">
              {t(listing.summary)}
            </div>
          ) : listing.entries.length === 0 ? (
            <div className="flex flex-1 items-center justify-center text-[13px] text-text-300">
              {t('No subfolders.')}
            </div>
          ) : (
            <ul data-testid="grant-access-folder-list">
              {listing.entries.map((entry) => (
                <li key={entry.name}>
                  <button
                    type="button"
                    data-testid={`grant-access-folder-${entry.name}`}
                    onClick={() => navigateTo(resolveLocalPath(cwd, entry.name, platform))}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-text-000 hover:bg-bg-200"
                  >
                    <Folder
                      className="size-4 shrink-0 text-text-100"
                      strokeWidth={1.8}
                      aria-hidden="true"
                    />
                    <span className="truncate">{entry.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Footer: full-width alert strips (hint/error variants) sit inside the action bar,
            above the row of radios + buttons. */}
        <div
          data-testid="grant-access-footer"
          className={cn(dialogFooterClassName, 'flex-col items-stretch gap-2.5')}
        >
          <div className="space-y-1 text-xs leading-relaxed text-text-100">
            {result?.kind === 'error' &&
            result.missing &&
            sameLocalDirectory(result.path, cwd, platform) &&
            access === 'ro' ? (
              <p className="text-muted-foreground">
                {t('Select Read & write to allow changes or create a missing folder.')}
              </p>
            ) : null}
            <p>
              {initialPath
                ? t(
                    'This folder permission applies across Sessions until you revoke it in Files. Commands will not run automatically.'
                  )
                : t(
                    'All Sessions share this permission. Running Notebook processes may need a restart to use it.'
                  )}
              {access === 'rw' ? ` ${t('Allows creating, editing, and deleting files.')}` : null}
            </p>
          </div>
          {isHome ? (
            <div className="flex items-start gap-2 rounded-lg bg-bg-200 px-3 py-2 text-xs leading-[18px] text-text-100">
              <Info className="mt-px size-3.5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
              <span>{t("Your home folder itself can't be granted — pick a subfolder.")}</span>
            </div>
          ) : null}
          {/* This notice has no responsive actions; inline-size containment inflates the flex footer. */}
          {grantError !== null ? (
            <Alert
              level="warning"
              variant="inline"
              data-testid="grant-access-error"
              role="alert"
              className="max-h-[min(180px,30svh)] overflow-y-auto [container-type:normal]"
              title={
                grantError === FOLDER_ACCESS_CHANGED
                  ? t('Folder permissions changed. Review the current settings.')
                  : grantError === FOLDER_ACCESS_UNKNOWN
                    ? t('Could not confirm the latest folder permissions.')
                    : t('Folder access could not be updated.')
              }
              diagnostics={{
                mode: 'disclosure',
                label: t('Technical details'),
                text:
                  grantError === FOLDER_ACCESS_CHANGED || grantError === FOLDER_ACCESS_UNKNOWN
                    ? undefined
                    : grantError || undefined
              }}
            />
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2.5">
            <RadioGroup.Root
              aria-label={t('Access level')}
              value={access}
              disabled={isGranting || grantError === FOLDER_ACCESS_UNKNOWN}
              onValueChange={(value) => {
                setGrantError(null)
                setSelection({
                  access: value as GrantedLocalRootAccess,
                  expected: existing ?? null
                })
              }}
              orientation="horizontal"
              className="flex items-center gap-2.5"
            >
              <AccessRadio label={t('Read-only')} value="ro" selected={access === 'ro'} />
              <AccessRadio label={t('Read & write')} value="rw" selected={access === 'rw'} />
            </RadioGroup.Root>
            <span className="flex-1" />
            <Button
              type="button"
              variant="ghost"
              className={dialogCancelButtonClassName}
              data-testid="grant-access-cancel"
              disabled={isGranting}
              onClick={() => onOpenChange(false)}
            >
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              data-testid="grant-access-grant"
              disabled={
                isHome ||
                isGranting ||
                (grantError !== FOLDER_ACCESS_UNKNOWN &&
                  listing.kind !== 'ok' &&
                  !canCreateDirectory)
              }
              onClick={() => {
                if (canCreateDirectory && grantError !== FOLDER_ACCESS_UNKNOWN) {
                  setCreateDirectoryConfirmOpen(true)
                  return
                }
                void handleGrant()
              }}
              className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:bg-primary disabled:text-primary-foreground disabled:opacity-40"
            >
              {grantError === FOLDER_ACCESS_UNKNOWN ? t('Reload') : submitLabel()}
            </Button>
          </div>
        </div>
      </Dialog.Content>
      <ConfirmActionDialog
        open={canCreateDirectory && createDirectoryConfirmOpen}
        title={t('Grant folder access')}
        description={t(
          'Create this folder and grant read/write access? The folder and its files remain on this computer after access is revoked.'
        )}
        cancelLabel={t('Cancel')}
        confirmLabel={t('Create and grant folder')}
        loadingLabel={t('Working…')}
        loading={isGranting}
        testId="grant-folder-access-confirmation"
        onCancel={() => setCreateDirectoryConfirmOpen(false)}
        onConfirm={() => void handleGrant(true)}
      >
        <p className="mt-3 select-text break-all rounded-md bg-muted/60 px-2.5 py-1.5 font-mono text-xs text-foreground">
          {cwd}
        </p>
      </ConfirmActionDialog>
    </>
  )
}

export const GrantFolderAccessDialog = ({
  open,
  onOpenChange,
  onGranted,
  initialPath
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onGranted?: (result: FolderGrantResult) => void
  // Untrusted failure path: directory validation happens only after this dialog is opened.
  initialPath?: string
}): React.JSX.Element => {
  const grantingRef = useRef(false)
  const handleGrantingChange = useCallback((granting: boolean): void => {
    grantingRef.current = granting
  }, [])

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && grantingRef.current) return
        onOpenChange(nextOpen)
      }}
    >
      <Dialog.Portal>
        {open ? (
          <GrantFolderAccessDialogContent
            onOpenChange={onOpenChange}
            onGranted={onGranted}
            initialPath={initialPath}
            onGrantingChange={handleGrantingChange}
          />
        ) : null}
      </Dialog.Portal>
    </Dialog.Root>
  )
}
