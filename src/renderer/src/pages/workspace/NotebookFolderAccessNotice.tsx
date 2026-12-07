import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ErrorNotice } from '@/components/error-notice'
import { useGrantedFoldersStore } from '@/stores/granted-folders-store'
import { isLocalPathCoveredByRoot, type GrantedLocalRoot } from '../../../../shared/local-fs'
import type { NotebookRunRecord } from '../../../../shared/notebook'
import { useNotebookNetworkStatus } from '../settings/use-notebook-network-status'
import { GrantFolderAccessDialog } from './GrantFolderAccessDialog'
import { notebookFolderAccessPath } from './notebook-folder-access'

const coveringAccessRank = (
  targetPath: string,
  roots: readonly GrantedLocalRoot[],
  platform: string
): number => {
  let rank = 0
  for (const root of roots) {
    if (isLocalPathCoveredByRoot(targetPath, root.path, platform)) {
      rank = Math.max(rank, root.access === 'rw' ? 2 : 1)
    }
  }
  return rank
}

const FolderAccessAction = ({ path }: { path: string }): React.JSX.Element | null => {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [granted, setGranted] = useState(false)
  const status = useNotebookNetworkStatus()
  const roots = useGrantedFoldersStore((state) => state.roots)
  const loaded = useGrantedFoldersStore((state) => state.loaded)
  const refresh = useGrantedFoldersStore((state) => state.refresh)
  const platform = window.api?.platform ?? ''
  const [initialRank, setInitialRank] = useState<number | undefined>(() =>
    loaded
      ? coveringAccessRank(path, roots, platform)
      : !window.api?.localFs?.listGrantedRoots
        ? 0
        : undefined
  )

  useEffect(() => {
    if (initialRank !== undefined || !window.api?.localFs?.listGrantedRoots) return
    let active = true
    void refresh().then(
      (nextRoots) => {
        if (!active) return
        setInitialRank((current) =>
          current === undefined ? coveringAccessRank(path, nextRoots, platform) : current
        )
      },
      () => {
        if (!active) return
        setInitialRank((current) => (current === undefined ? 0 : current))
      }
    )
    return () => {
      active = false
    }
  }, [initialRank, path, platform, refresh])

  const currentRank = coveringAccessRank(path, roots, platform)
  const isGranted = granted || (initialRank !== undefined && currentRank > initialRank)

  if (status.kind !== 'ready') return null
  return (
    <div className="mt-2" data-testid="notebook-folder-access-notice">
      <ErrorNotice
        inline
        tone={isGranted ? 'teal' : 'amber'}
        description={
          isGranted
            ? t('Folder access was updated. Run the command again when you are ready.')
            : t('File access failed. System permissions or Notebook protection may be responsible.')
        }
        primaryButton={
          isGranted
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
