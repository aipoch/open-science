// @vitest-environment jsdom
import { act, cloneElement, isValidElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { PropsWithChildren, ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GrantedLocalRoot, LocalDirEntry, LocalDirListing } from '../../../../shared/local-fs'
import {
  createInitialGrantedFoldersState,
  useGrantedFoldersStore
} from '@/stores/granted-folders-store'

import { ComposerYourFilesMenu } from './ComposerYourFilesMenu'
import { NotebookSessionRootContext } from './notebook-folder-context'

// React's act() refuses to run unless the environment opts in to act-aware scheduling.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Captured so tests can fire the submenu's open/close transitions (the flat mock never calls it).
const subState = vi.hoisted(() => ({
  onOpenChange: undefined as ((open: boolean) => void) | undefined
}))

// Radix DropdownMenu calls pointer-capture APIs that jsdom does not implement.
// Replace with a flat render so the submenu content is always visible in the DOM.
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenuLabel: ({ children }: PropsWithChildren): React.JSX.Element => (
    <span>{children}</span>
  ),
  DropdownMenuSeparator: (): React.JSX.Element => <hr />,
  DropdownMenu: ({ children }: PropsWithChildren): React.JSX.Element => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: PropsWithChildren): React.JSX.Element => <>{children}</>,
  DropdownMenuContent: ({ children }: PropsWithChildren): React.JSX.Element => (
    <div>{children}</div>
  ),
  DropdownMenuSub: ({
    children,
    onOpenChange
  }: PropsWithChildren<{ onOpenChange?: (open: boolean) => void }>): React.JSX.Element => {
    if (onOpenChange) subState.onOpenChange = onOpenChange
    return <div>{children}</div>
  },
  DropdownMenuSubTrigger: ({
    children,
    ...rest
  }: PropsWithChildren<{ 'data-testid'?: string }>): React.JSX.Element => (
    <div {...rest}>{children}</div>
  ),
  DropdownMenuSubContent: ({ children }: PropsWithChildren): React.JSX.Element => (
    <div>{children}</div>
  ),
  DropdownMenuItem: ({
    asChild,
    children,
    disabled,
    onSelect,
    ...rest
  }: PropsWithChildren<{
    asChild?: boolean
    disabled?: boolean
    onSelect?: () => void
    'data-testid'?: string
  }>): React.JSX.Element =>
    // asChild items keep their real child element; wire the select handler onto its click.
    asChild && isValidElement(children) ? (
      cloneElement(children as ReactElement<{ onClick?: () => void }>, {
        ...rest,
        onClick: onSelect
      })
    ) : (
      <button type="button" disabled={disabled} onClick={onSelect} {...rest}>
        {children}
      </button>
    )
}))

const ROOT: GrantedLocalRoot = {
  id: 'root-1',
  path: '/Users/roxi/data',
  name: 'data',
  access: 'ro'
}

const entry = (name: string, isDirectory: boolean): LocalDirEntry => ({
  name,
  isDirectory,
  size: 0,
  mtimeMs: 0
})

// Absolute directory path → entries served by the mocked listDir.
const LISTINGS: Record<string, LocalDirEntry[]> = {
  [ROOT.path]: [entry('raw', true), entry('study.csv', false)],
  [`${ROOT.path}/raw`]: [entry('notes.md', false)]
}

let container: HTMLDivElement
let root: Root
let listDir: ReturnType<typeof vi.fn>
let removeGrantedRoot: ReturnType<typeof vi.fn>

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

const click = async (element: Element | null | undefined): Promise<void> => {
  await act(async () => {
    ;(element as HTMLElement | null)?.click()
    await Promise.resolve()
  })
}

beforeEach(() => {
  useGrantedFoldersStore.setState({
    ...createInitialGrantedFoldersState(),
    roots: [ROOT],
    loaded: true
  })
  listDir = vi.fn(async (path: string): Promise<LocalDirListing> => ({
    entries: LISTINGS[path] ?? [],
    truncated: false,
    resolvedPath: path
  }))
  removeGrantedRoot = vi.fn().mockResolvedValue([])
  ;(window as unknown as { api: unknown }).api = {
    localFs: {
      listDir,
      getRoots: vi.fn().mockResolvedValue({ home: '/Users/roxi', machineName: 'Test Mac' }),
      listDrives: vi.fn(async () => []),
      listGrantedRoots: vi.fn().mockResolvedValue([ROOT]),
      grantRoot: vi.fn().mockResolvedValue([ROOT]),
      setGrantedRootAccess: vi.fn().mockResolvedValue([ROOT]),
      removeGrantedRoot
    }
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  useGrantedFoldersStore.setState(createInitialGrantedFoldersState())
  container.remove()
  delete (window as unknown as { api?: unknown }).api
  vi.restoreAllMocks()
})

const renderMenu = (onInsertFileReference = vi.fn()): ReturnType<typeof vi.fn> => {
  act(() => {
    root.render(<ComposerYourFilesMenu onInsertFileReference={onInsertFileReference} />)
  })
  return onInsertFileReference
}

const toggleAccessDetails = (): void => {
  const trigger = container.querySelector<HTMLElement>(
    '[data-testid="folder-access-details-root-1"]'
  )!
  act(() => trigger.click())
}

describe('ComposerYourFilesMenu', () => {
  it.each([
    ['win32', 'standard'],
    ['darwin', 'system'],
    ['linux', 'system'],
    ['win32', 'unknown']
  ] as const)(
    'shows system access on %s in %s mode even without an old writer',
    (platform, notebookAccess) => {
      Object.assign(window.api, { platform })
      useGrantedFoldersStore.setState({ roots: [{ ...ROOT, notebookAccess }] })
      renderMenu()
      toggleAccessDetails()
      expect(container.textContent).toContain('system account may still allow reading and writing.')
    }
  )

  it('distinguishes unrestricted WSL2 and running WSL2 commands from protected Windows writes', () => {
    Object.assign(window.api, { platform: 'win32' })
    const native = { ...ROOT, notebookAccess: 'protected' as const }
    useGrantedFoldersStore.setState({ roots: [{ ...native, wslAccess: 'system' }] })
    renderMenu()
    toggleAccessDetails()
    expect(container.textContent).toContain('WSL2 commands may still read and write files')
    act(() =>
      useGrantedFoldersStore.setState({
        roots: [
          { ...native, wslAccess: 'startup', writeRestriction: { unverifiedSessionIds: ['B'] } }
        ]
      })
    )
    expect(container.textContent).toContain(
      'Running WSL2 commands may still create, modify or delete files'
    )
    expect(container.textContent).not.toContain('Files already open for writing')
    act(() =>
      useGrantedFoldersStore.setState({
        roots: [{ ...native, writeRestriction: { unverifiedSessionIds: [] } }]
      })
    )
    expect(container.textContent).toContain('Files already open for writing')
  })

  it('keeps pending older instances visible after restoring shared write access', () => {
    const writable = { ...ROOT, access: 'rw' as const }
    useGrantedFoldersStore.setState({
      roots: [
        { ...writable, writeRestriction: { unverifiedSessionIds: ['old-session'], pending: true } }
      ]
    })
    renderMenu()
    toggleAccessDetails()
    expect(container.textContent).toContain(
      'Running Notebook processes may still use previous permissions.'
    )
    expect(container.textContent).toContain('View affected sessions (1)')
    const sessions = container.querySelector('[data-alert-level] button[aria-expanded]')!
    expect(sessions.getAttribute('aria-expanded')).toBe('false')
    act(() => (sessions as HTMLElement).click())
    expect(container.textContent).toContain('Untitled conversation')
    expect(listDir).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('old-session')
    act(() => useGrantedFoldersStore.setState({ roots: [writable] }))
    expect(container.querySelector('[data-testid="folder-access-details-root-1"]')).toBeNull()
  })

  it('clears a success message permanently when another window changes access', async () => {
    const writable = { ...ROOT, access: 'rw' as const }
    vi.mocked(window.api.localFs.setGrantedRootAccess).mockResolvedValue([writable])
    renderMenu()
    await click(container.querySelector('[data-testid="granted-root-allow-writes-root-1"]'))
    const message = 'Shared access to data is now Read & write.'
    expect(container.textContent).toContain(message)
    act(() => useGrantedFoldersStore.setState({ roots: [ROOT] }))
    expect(container.textContent).not.toContain(message)
    act(() => useGrantedFoldersStore.setState({ roots: [writable] }))
    expect(container.textContent).not.toContain(message)
  })

  it('only reports workspace writes inside the active Windows Notebook root', () => {
    Object.assign(window.api, { platform: 'win32' })
    useGrantedFoldersStore.setState({ roots: [{ ...ROOT, path: 'D:\\Lab\\Notebook\\data' }] })
    const renderWithRoot = (path: string): void => {
      act(() => {
        root.render(
          <NotebookSessionRootContext.Provider value={path}>
            <ComposerYourFilesMenu onInsertFileReference={vi.fn()} />
          </NotebookSessionRootContext.Provider>
        )
      })
    }
    const notice = 'The current workspace still allows reading and writing.'
    renderWithRoot('d:\\lab\\notebook')
    toggleAccessDetails()
    expect(container.textContent).toContain(notice)
    renderWithRoot('D:\\Lab\\Notebook-B')
    expect(container.textContent).not.toContain(notice)
  })

  it('keeps writable parent access visible after the last writer exits', () => {
    Object.assign(window.api, { platform: 'win32' })
    const parent: GrantedLocalRoot = { id: 'parent', name: 'Lab', path: 'D:\\Lab', access: 'rw' }
    const child = { ...ROOT, path: 'D:\\Lab\\data' }
    useGrantedFoldersStore.setState({
      roots: [parent, { ...child, writeRestriction: { unverifiedSessionIds: ['session-b'] } }]
    })
    renderMenu()
    const row = container.querySelector('[data-testid="your-files-root-root-1"]')!
    toggleAccessDetails()
    expect(row.textContent).toContain('Existing Notebooks may still create or modify files.')
    expect(row.textContent).toContain('Access through Lab: Read & write.')
    act(() => useGrantedFoldersStore.setState({ roots: [parent, child] }))
    expect(row.textContent).not.toContain('Existing Notebooks may still create or modify files.')
    expect(row.textContent).toContain('Access through Lab: Read & write.')
    act(() => useGrantedFoldersStore.setState({ roots: [child] }))
    expect(row.textContent).not.toContain('Access through Lab')
  })

  it.each(['darwin', 'linux'])(
    'explains retained write access on %s until the last writer exits',
    (platform) => {
      Object.assign(window.api, { platform })
      useGrantedFoldersStore.setState({
        roots: [{ ...ROOT, writeRestriction: { unverifiedSessionIds: ['session-b'] } }]
      })
      renderMenu()
      const row = container.querySelector('[data-testid="your-files-root-root-1"]')!
      const notice = 'Existing Notebooks may still write files. Restart them when idle.'
      expect(row.textContent).not.toContain(notice)
      toggleAccessDetails()
      expect(row.textContent).toContain(notice)
      expect(
        row.querySelector('[aria-expanded="true"]')?.getAttribute('aria-controls')
      ).toBeTruthy()
      expect(
        row
          .querySelector('[data-testid="your-files-root-toggle-root-1"]')
          ?.getAttribute('aria-expanded')
      ).toBe('false')
      expect(listDir).not.toHaveBeenCalled()
      expect(window.api.localFs.setGrantedRootAccess).not.toHaveBeenCalled()
      expect(row.textContent).not.toContain('This grant gives new Notebooks')
      expect(row.textContent).not.toContain('session-b')
      expect(row.textContent).toContain('View affected sessions (1)')
      expect(row.textContent).not.toContain('Files already open for writing')
      toggleAccessDetails()
      expect(row.textContent).not.toContain(notice)
      toggleAccessDetails()
      act(() => useGrantedFoldersStore.setState({ roots: [ROOT] }))
      expect(row.textContent).not.toContain('Existing Notebooks')
      expect(row.textContent).toContain('Read-only')
    }
  )

  it.each([
    ['win32', 'In standard mode, your system account'],
    [undefined, 'Files already open for writing']
  ])('keeps the warning until all old writers are restricted on %s', (platform, explanation) => {
    Object.assign(window.api, { platform })
    useGrantedFoldersStore.setState({
      roots: [{ ...ROOT, writeRestriction: { unverifiedSessionIds: ['session-b'] } }]
    })
    renderMenu()
    const row = container.querySelector('[data-testid="your-files-root-root-1"]')!
    toggleAccessDetails()
    expect(row.textContent).toContain('Existing Notebooks may still create or modify files.')
    expect(row.textContent).toContain('View affected sessions (1)')
    act(() =>
      useGrantedFoldersStore.setState({
        roots: [{ ...ROOT, writeRestriction: { unverifiedSessionIds: [] } }]
      })
    )
    expect(row.textContent).not.toContain('Existing Notebooks may still create or modify files.')
    expect(row.textContent).not.toContain('View affected sessions')
    expect(row.textContent).toContain(explanation)
  })

  it('renders the trigger and granted roots with their access badges', () => {
    renderMenu()

    expect(container.querySelector('[data-testid="composer-your-files-trigger"]')).not.toBeNull()
    const rootRow = container.querySelector('[data-testid="your-files-root-root-1"]')
    expect(rootRow?.textContent).toContain('data')
    expect(rootRow?.textContent).toContain('Read-only')
  })

  it('keeps hidden row actions visible to keyboard and no-hover users', async () => {
    renderMenu()

    const manage = container.querySelector('[data-testid="your-files-manage-root-1"]')
    expect(manage?.classList).toContain('[@media(pointer:coarse)]:size-11')

    await click(container.querySelector('[data-testid="your-files-root-toggle-root-1"]'))
    await flush()

    const sendButton = container.querySelector('[data-testid="your-files-send-root-1-study.csv"]')
    expect(sendButton?.classList).not.toContain('opacity-0')
    expect(sendButton?.classList).toContain('[@media(hover:hover)]:opacity-0')
    expect(sendButton?.classList).toContain('[@media(hover:hover)]:focus-visible:opacity-100')
    expect(sendButton?.classList).toContain('focus-visible:ring-[3px]')
    expect(sendButton?.classList).toContain('[@media(pointer:coarse)]:size-11')
    expect(sendButton?.parentElement?.classList).toContain('[@media(pointer:coarse)]:min-h-11')
  })
  it('gives root and nested directory toggles coarse-pointer hit targets', async () => {
    renderMenu()

    const rootToggle = container.querySelector('[data-testid="your-files-root-toggle-root-1"]')
    expect(rootToggle?.classList).toContain('[@media(pointer:coarse)]:min-h-11')

    await click(rootToggle)
    await flush()

    const nestedToggle = container.querySelector('[data-testid="your-files-dir-root-1-raw"]')
    expect(nestedToggle?.classList).toContain('[@media(pointer:coarse)]:min-h-11')
    expect(nestedToggle?.parentElement?.classList).toContain('[@media(pointer:coarse)]:py-0')
  })

  it('shows a quiet hint when no folders are granted', () => {
    useGrantedFoldersStore.setState({ roots: [], loaded: true })
    renderMenu()

    expect(container.textContent).toContain('No folders granted yet.')
  })

  it('lazily lists a root on expand and drills into subdirectories', async () => {
    renderMenu()

    expect(listDir).not.toHaveBeenCalled()

    await click(container.querySelector('[data-testid="your-files-root-toggle-root-1"]'))
    await flush()

    expect(listDir).toHaveBeenCalledWith(ROOT.path)
    expect(container.querySelector('[data-testid="your-files-dir-root-1-raw"]')).not.toBeNull()
    expect(
      container.querySelector('[data-testid="your-files-file-root-1-study.csv"]')
    ).not.toBeNull()

    await click(container.querySelector('[data-testid="your-files-dir-root-1-raw"]'))
    await flush()

    expect(listDir).toHaveBeenCalledWith(`${ROOT.path}/raw`)
    expect(
      container.querySelector('[data-testid="your-files-file-root-1-raw/notes.md"]')
    ).not.toBeNull()
  })

  it('does not insert when the file row body (not the send button) is clicked', async () => {
    const onInsertFileReference = renderMenu()

    await click(container.querySelector('[data-testid="your-files-root-toggle-root-1"]'))
    await flush()
    await click(container.querySelector('[data-testid="your-files-file-root-1-study.csv"]'))

    expect(onInsertFileReference).not.toHaveBeenCalled()
  })

  it('inserts a linked-folder reference with the root id and posix relative path on send', async () => {
    const onInsertFileReference = renderMenu()

    await click(container.querySelector('[data-testid="your-files-root-toggle-root-1"]'))
    await flush()
    await click(container.querySelector('[data-testid="your-files-send-root-1-study.csv"]'))

    expect(onInsertFileReference).toHaveBeenCalledTimes(1)
    expect(onInsertFileReference).toHaveBeenCalledWith({
      id: expect.any(String),
      name: 'study.csv',
      source: 'linked-folder',
      rootId: 'root-1',
      relativePath: 'study.csv',
      mimeType: undefined
    })
  })

  it('inserts the nested relative path for a file inside a subdirectory', async () => {
    const onInsertFileReference = renderMenu()

    await click(container.querySelector('[data-testid="your-files-root-toggle-root-1"]'))
    await flush()
    await click(container.querySelector('[data-testid="your-files-dir-root-1-raw"]'))
    await flush()
    await click(container.querySelector('[data-testid="your-files-send-root-1-raw/notes.md"]'))

    expect(onInsertFileReference).toHaveBeenCalledWith(
      expect.objectContaining({
        rootId: 'root-1',
        relativePath: 'raw/notes.md',
        source: 'linked-folder'
      })
    )
  })

  it('revokes from the shared permissions menu without expanding the folder', async () => {
    renderMenu()

    const removeButton = container.querySelector('[data-testid="granted-root-remove-root-1"]')
    expect(removeButton?.textContent).toContain('Revoke access')
    await click(removeButton)
    await flush()

    expect(removeGrantedRoot).toHaveBeenCalledWith({
      id: 'root-1',
      expected: { id: ROOT.id, path: ROOT.path, access: ROOT.access }
    })
    expect(listDir).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Removed shared access to data.')
    expect(container.querySelector('[data-testid="your-files-root-root-1"]')).toBeNull()
    act(() => useGrantedFoldersStore.setState({ roots: [{ ...ROOT, id: 'replacement' }] }))
    expect(container.textContent).not.toContain('Removed shared access to data.')
  })

  it('keeps another folder’s failure and collapsed details when a later removal succeeds', async () => {
    const other = { ...ROOT, id: 'other', name: 'other', path: '/Users/roxi/other' }
    const both = [ROOT, other]
    useGrantedFoldersStore.setState({ roots: both })
    vi.mocked(window.api.localFs.listGrantedRoots).mockResolvedValue(both)
    removeGrantedRoot
      .mockRejectedValueOnce(new Error('storage failure'))
      .mockResolvedValueOnce([ROOT])
    renderMenu()
    await click(container.querySelector('[data-testid="granted-root-remove-root-1"]'))
    await click(container.querySelector('[data-testid="granted-root-remove-other"]'))
    expect(container.textContent).toContain('Removed shared access to other.')
    const alert = container.querySelector('[data-testid="granted-root-error-toast"]')
    expect(alert?.textContent).toContain(ROOT.name)
    expect(alert?.querySelector('details')?.open).toBe(false)
    expect(alert?.querySelector('details')?.textContent).toContain('storage failure')
    await click(
      [...container.querySelectorAll('button')].find((button) => button.textContent === 'Retry')
    )
    expect(removeGrantedRoot).toHaveBeenLastCalledWith(expect.objectContaining({ id: ROOT.id }))
  })

  it('keeps failed access removal visible and retryable', async () => {
    removeGrantedRoot
      .mockRejectedValueOnce(new Error('permission store unavailable'))
      .mockResolvedValueOnce([])
    renderMenu()

    await click(container.querySelector('[data-testid="granted-root-remove-root-1"]'))
    await flush()

    const alert = container.querySelector<HTMLElement>('[role="alert"]')
    const retry = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Retry'
    )
    expect(container.querySelector('[data-testid="your-files-root-root-1"]')).not.toBeNull()
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain('Could not remove folder access.')
    expect(retry).not.toBeUndefined()

    await click(retry)
    await flush()

    expect(container.querySelector('[data-testid="your-files-root-root-1"]')).toBeNull()
  })

  it('retries a disconnected listing when the user expands the folder again', async () => {
    listDir.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'local-fs:list-dir': DesktopRuntimeWriteNotSubmittedError: Desktop runtime is disconnected."
      )
    )
    renderMenu()
    const toggle = container.querySelector('[data-testid="your-files-root-toggle-root-1"]')
    await click(toggle)
    await flush()
    expect(container.textContent).toContain('Local service connection lost')
    expect(container.textContent).not.toContain('DesktopRuntimeWriteNotSubmittedError')
    await click(toggle)
    await click(toggle)
    await flush()
    expect(container.textContent).toContain('study.csv')
    expect(container.textContent).not.toContain('Local service connection lost')
    expect(window.api.localFs.grantRoot).not.toHaveBeenCalled()
  })

  it('shows a quiet inline note when listing a directory fails', async () => {
    listDir.mockRejectedValueOnce(new Error('EACCES: permission denied'))
    renderMenu()

    await click(container.querySelector('[data-testid="your-files-root-toggle-root-1"]'))
    await flush()

    expect(container.textContent).toContain("You don't have access to:")
  })

  it('opens the grant dialog from the Grant folder… action', async () => {
    renderMenu()

    await click(container.querySelector('[data-testid="your-files-grant-folder"]'))
    await flush()

    expect(document.body.querySelector('[data-testid="grant-folder-access-dialog"]')).not.toBeNull()
  })

  it('locates the selected folder without granting the same permission again', async () => {
    listDir.mockResolvedValueOnce({
      resolvedPath: '/Users/roxi',
      entries: [entry('data', true)],
      truncated: false
    })
    renderMenu()
    await click(container.querySelector('[data-testid="your-files-grant-folder"]'))
    await click(document.body.querySelector('[data-testid="grant-access-folder-data"]'))
    await click(document.body.querySelector('[data-testid="grant-access-grant"]'))
    expect(container.textContent).toContain('study.csv')
    expect(container.textContent).not.toContain('Granted access')
    expect(window.api.localFs.grantRoot).not.toHaveBeenCalled()
  })

  it('marks a sent file with a green check and ignores repeat clicks', async () => {
    const onInsertFileReference = renderMenu()

    await click(container.querySelector('[data-testid="your-files-root-toggle-root-1"]'))
    await flush()
    await click(container.querySelector('[data-testid="your-files-send-root-1-study.csv"]'))
    await flush()

    const sendButton = container.querySelector('[data-testid="your-files-send-root-1-study.csv"]')
    expect(sendButton?.getAttribute('aria-label')).toBe('study.csv added to conversation')

    await click(sendButton)

    expect(onInsertFileReference).toHaveBeenCalledTimes(1)
  })

  it('clears the added check marks when the submenu closes', async () => {
    renderMenu()

    await click(container.querySelector('[data-testid="your-files-root-toggle-root-1"]'))
    await flush()
    await click(container.querySelector('[data-testid="your-files-send-root-1-study.csv"]'))
    await flush()

    expect(
      container
        .querySelector('[data-testid="your-files-send-root-1-study.csv"]')
        ?.getAttribute('aria-label')
    ).toContain('added to conversation')

    act(() => subState.onOpenChange?.(false))

    expect(
      container
        .querySelector('[data-testid="your-files-send-root-1-study.csv"]')
        ?.getAttribute('aria-label')
    ).toBe('Add study.csv to conversation as attachment')
  })
})
