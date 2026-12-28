import { useContext, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { useGrantedFoldersStore } from '@/stores/granted-folders-store'
import { effectiveLocalRoot, localDirectoryContains } from '../../../../shared/local-fs'
import { NotebookFolderContext } from './notebook-folder-context'
import type { NotebookRunRecord } from '../../../../shared/notebook'
import { useNotebookNetworkStatus } from '../settings/use-notebook-network-status'
import { GrantFolderAccessDialog, type FolderGrantResult } from './GrantFolderAccessDialog'
import { notebookFolderAccessPath } from './notebook-folder-access'

const FolderAccessAction = ({
  path,
  shell
}: {
  path: string
  shell: boolean
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<FolderGrantResult>()
  const roots = useGrantedFoldersStore((state) => state.roots)
  const status = useNotebookNetworkStatus()
  const access = useContext(NotebookFolderContext)
  if (status.kind !== 'ready') return null
  const platform = window.api.platform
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
        description={
          <>
            <div>{message}</div>
            <p className="break-all font-mono text-xs">{path}</p>
          </>
        }
        actions={{
          primary: writable
            ? undefined
            : {
                label: t('Grant folder access'),
                onClick: () => setOpen(true)
              }
        }}
      />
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
  const path = notebookFolderAccessPath(run, window.api?.platform ?? '')
  if (!path || !window.api?.localFs) return null
  return (
    <FolderAccessAction
      key={`${run.runId}:${path}`}
      path={path}
      shell={run.kernelKind === 'bash'}
    />
  )
}
