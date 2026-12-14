import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ErrorNotice } from '@/components/error-notice'
import type { NotebookRunRecord } from '../../../../shared/notebook'
import { useNotebookNetworkStatus } from '../settings/use-notebook-network-status'
import { GrantFolderAccessDialog } from './GrantFolderAccessDialog'
import { notebookFolderAccessPath } from './notebook-folder-access'

const FolderAccessAction = ({ path }: { path: string }): React.JSX.Element | null => {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [granted, setGranted] = useState(false)
  const status = useNotebookNetworkStatus()
  if (status.kind !== 'ready') return null
  return (
    <div className="mt-2" data-testid="notebook-folder-access-notice">
      <ErrorNotice
        inline
        tone={granted ? 'teal' : 'amber'}
        description={
          granted
            ? t('Folder access was updated. Run the command again when you are ready.')
            : t('File access failed. System permissions or Notebook protection may be responsible.')
        }
        primaryButton={
          granted
            ? undefined
            : {
                label: t('Grant folder access'),
                onClick: () => setOpen(true)
              }
        }
        content={<p className="break-all font-mono text-xs">{path}</p>}
      />
      <GrantFolderAccessDialog
        open={open}
        onOpenChange={setOpen}
        initialPath={path}
        onGranted={() => setGranted(true)}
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
  const path = notebookFolderAccessPath(run, window.api?.platform ?? '')
  if (!path || !window.api?.localFs) return null
  return <FolderAccessAction key={`${run.runId}:${path}`} path={path} />
}

function liveFolderCandidate(
  runsById: ReadonlyMap<string, NotebookRunRecord>,
  mountedAt: number,
  dismissed: ReadonlySet<string>
): { path: string; runId: string } | undefined {
  for (const run of runsById.values()) {
    if (
      run.source !== 'agent' ||
      (run.endedAt ?? run.startedAt) < mountedAt ||
      dismissed.has(run.runId) ||
      /FOLDER_ACCESS_(?:APPROVED|DENIED):/.test(run.text.stderr)
    )
      continue
    // A native Shell with a frozen context has already applied the host's prompt
    // policy. Only fall back when that host requested manual review.
    if (run.frozenShellContext && !run.text.stderr.includes('FOLDER_ACCESS_REVIEW_REQUIRED:'))
      continue
    const path = notebookFolderAccessPath(run, window.api?.platform ?? '')
    // Opening the picker probes its initial path. Leave network shares behind
    // the explicit inline action to avoid a connection triggered by tool output.
    if (path && window.api?.platform === 'win32' && /^[\\/]{2}/.test(path)) continue
    if (path) return { path, runId: run.runId }
  }
  return undefined
}

// Observe the live Session independently of tool row expansion. A broker decision is
// final for this run, even when its diagnostics remain visible in the transcript.
export const NotebookFolderAccessPrompt = ({
  runsById
}: {
  runsById: ReadonlyMap<string, NotebookRunRecord>
}): React.JSX.Element | null => {
  const [mountedAt] = useState(Date.now)
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set())
  const candidate = liveFolderCandidate(runsById, mountedAt, dismissed)
  const status = useNotebookNetworkStatus(Boolean(candidate && window.api?.localFs))
  if (!candidate || !window.api?.localFs || status.kind !== 'ready') return null
  return (
    <GrantFolderAccessDialog
      key={candidate.runId}
      open
      initialPath={candidate.path}
      onOpenChange={(open) => {
        if (!open) setDismissed((previous) => new Set([...previous, candidate.runId]))
      }}
    />
  )
}
