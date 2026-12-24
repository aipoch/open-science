import { useContext, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { useGrantedFoldersStore } from '@/stores/granted-folders-store'
import { isRemoteWebSurface } from '../../lib/session-package-capabilities'
import {
  effectiveLocalRoot,
  localDirectoryContains,
  sameLocalDirectory
} from '../../../../shared/local-fs'
import { NotebookFolderContext } from './notebook-folder-context'
import type { NotebookRunRecord } from '../../../../shared/notebook'
import { GrantFolderAccessDialog, type FolderGrantResult } from './GrantFolderAccessDialog'
import { notebookFolderAccessDirectoryPath } from './notebook-folder-access'

const folderAccessMarkers = (run: NotebookRunRecord): string =>
  [
    run.text.stderr,
    run.text.stdout,
    run.text.traceback,
    ...run.outputs.flatMap((output) =>
      output.type === 'stream'
        ? [output.text]
        : output.type === 'error'
          ? [output.message ?? '', output.traceback ?? '']
          : []
    )
  ].join('\n')

const FolderAccessAction = ({
  path,
  shell
}: {
  path: string
  shell: boolean
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<FolderGrantResult>()
  const roots = useGrantedFoldersStore((state) => state.roots)
  const access = useContext(NotebookFolderContext)
  const platform = window.api?.platform ?? ''
  const current = roots.find((item) => item.id === result?.root.id)
  const granted =
    current &&
    current.access === result?.root.access &&
    localDirectoryContains(current.path, path, platform)
  const writable = granted && effectiveLocalRoot(path, roots, platform)?.access === 'rw'
  const alreadyWritable = writable && result.action === 'selected'
  const updated = granted && result.action !== 'selected'
  const actual = access?.restricted
    ? effectiveLocalRoot(path, access.roots, platform)?.access
    : undefined
  let message = t(
    'File access failed. System permissions or Notebook protection may be responsible.'
  )
  if (granted && !writable) {
    message = t('Shared access to this folder is read-only. To write files, choose Read & write.')
  } else if (alreadyWritable) {
    message = t(
      'This folder already allows reading and writing. Check the Notebook environment, system permissions and file path.'
    )
  } else if (updated) {
    if (shell || (actual === 'rw' && writable))
      message = t('Folder access was updated. Run the command again when you are ready.')
    else if (actual === 'ro' && writable)
      message = t(
        'Shared access now allows reading and writing. This Notebook still has read-only access. Use a new Session or restart this Notebook after computation finishes.'
      )
    else if (writable && result.action === 'updated') {
      message = t(
        'Shared access now allows reading and writing. This Notebook may still have read-only access. Use a new Session or restart this Notebook after computation finishes.'
      )
    } else {
      message = t(
        'Running Notebook processes may still use previous permissions. A new Session uses the latest permissions.'
      )
    }
  }
  return (
    <div className="mt-2" data-testid="notebook-folder-access-notice">
      <Alert
        variant="inline"
        level={updated && writable ? 'success' : 'warning'}
        description={message}
        actions={
          writable
            ? undefined
            : {
                primary: {
                  label: t('Grant folder access'),
                  onClick: () => setOpen(true)
                }
              }
        }
      >
        <p className="select-text break-all font-mono text-xs">{path}</p>
      </Alert>
      <GrantFolderAccessDialog
        open={open}
        onOpenChange={setOpen}
        initialPath={path}
        onGranted={setResult}
      />
    </div>
  )
}

// Only live local owners opt in. Replay and imported records retain display-only defaults.
export const NotebookFolderAccessNotice = ({
  run
}: {
  run: NotebookRunRecord
}): React.JSX.Element | null => {
  if (typeof window === 'undefined' || isRemoteWebSurface() || !window.api?.localFs) return null
  if (/FOLDER_ACCESS_(?:APPROVED|DENIED|REVIEW_REQUIRED):/.test(folderAccessMarkers(run))) {
    return null
  }
  const path = notebookFolderAccessDirectoryPath(run, window.api.platform ?? '')
  if (!path) return null
  return (
    <FolderAccessAction
      key={`${run.runId}:${path}`}
      path={path}
      shell={run.kernelKind === 'bash'}
    />
  )
}

const isEligibleLiveRun = (
  run: NotebookRunRecord,
  mountedAt: number,
  dismissed: ReadonlySet<string>
): boolean => {
  if (
    run.source !== 'agent' ||
    (run.endedAt ?? run.startedAt) < mountedAt ||
    dismissed.has(run.runId) ||
    /FOLDER_ACCESS_(?:APPROVED|DENIED):/.test(folderAccessMarkers(run))
  ) {
    return false
  }
  // A native Shell with a frozen context has already applied the host's prompt
  // policy. Only fall back when that host requested manual review.
  if (run.frozenShellContext && !run.text.stderr.includes('FOLDER_ACCESS_REVIEW_REQUIRED:')) {
    return false
  }
  return true
}

function liveFolderCandidate(
  runsById: ReadonlyMap<string, NotebookRunRecord>,
  mountedAt: number,
  dismissed: ReadonlySet<string>
): { path: string; runId: string } | undefined {
  const platform = window.api?.platform ?? ''
  let latest: { path: string; runId: string; timestamp: number } | undefined
  for (const run of runsById.values()) {
    if (!isEligibleLiveRun(run, mountedAt, dismissed)) continue
    const path = notebookFolderAccessDirectoryPath(run, platform)
    // Opening the picker probes its initial path. Leave network shares behind
    // the explicit inline action to avoid a connection triggered by tool output.
    if (!path || (platform === 'win32' && /^[\\/]{2}/.test(path))) continue
    const timestamp = run.endedAt ?? run.startedAt
    if (!latest || timestamp >= latest.timestamp) {
      latest = { path, runId: run.runId, timestamp }
    }
  }
  return latest ? { path: latest.path, runId: latest.runId } : undefined
}

// Observe the live Session independently of tool row expansion. A broker decision is
// final for this run, even when its diagnostics remain visible in the transcript.
export const NotebookFolderAccessPrompt = ({
  runsById,
  isPresentationActive = true
}: {
  runsById: ReadonlyMap<string, NotebookRunRecord>
  isPresentationActive?: boolean
}): React.JSX.Element | null => {
  const [mountedAt] = useState(Date.now)
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set())
  const [locked, setLocked] = useState<{ path: string; runId: string } | null>(null)
  const localAvailable =
    typeof window !== 'undefined' && !isRemoteWebSurface() && Boolean(window.api?.localFs)
  const lockedRun = locked ? runsById.get(locked.runId) : undefined
  const currentLockedPath =
    lockedRun && typeof window !== 'undefined'
      ? notebookFolderAccessDirectoryPath(lockedRun, window.api?.platform ?? '')
      : undefined
  const validLocked =
    locked &&
    lockedRun &&
    isEligibleLiveRun(lockedRun, mountedAt, dismissed) &&
    currentLockedPath === locked.path
      ? locked
      : null
  const candidate = localAvailable ? liveFolderCandidate(runsById, mountedAt, dismissed) : undefined
  const active = validLocked ?? (isPresentationActive ? candidate : undefined)

  if (locked !== validLocked) {
    setLocked(validLocked)
  } else if (!validLocked && isPresentationActive && candidate) {
    setLocked(candidate)
  }

  if (!localAvailable || !active) return null
  return (
    <GrantFolderAccessDialog
      key={active.runId}
      open={isPresentationActive}
      initialPath={active.path}
      onGranted={() => {
        const platform = window.api?.platform ?? ''
        const matchingRunIds = [active.runId]
        for (const run of runsById.values()) {
          if (!isEligibleLiveRun(run, mountedAt, dismissed)) continue
          const runPath = notebookFolderAccessDirectoryPath(run, platform)
          if (runPath && sameLocalDirectory(runPath, active.path, platform)) {
            matchingRunIds.push(run.runId)
          }
        }
        setDismissed((previous) => new Set([...previous, ...matchingRunIds]))
        setLocked(null)
      }}
      onOpenChange={(open) => {
        if (!open) {
          setDismissed((previous) => new Set([...previous, active.runId]))
          setLocked(null)
        }
      }}
    />
  )
}
