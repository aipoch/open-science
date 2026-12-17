import { FolderLock } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { Popover, PopoverClose, PopoverPanel, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useGrantedFoldersStore } from '@/stores/granted-folders-store'
import {
  effectiveLocalRoot,
  sameLocalDirectory,
  type GrantedLocalRoot
} from '../../../../shared/local-fs'
import type { NotebookEnvironmentStatus } from '../../../../shared/notebook'
import { environmentLabel } from './notebook-cell-utils'

export function NotebookFolderDifferences({
  environment,
  workspace,
  restarting,
  onRestart
}: {
  environment: NotebookEnvironmentStatus
  workspace: string
  restarting: boolean
  onRestart: (target: NotebookEnvironmentStatus) => void
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const [confirm, setConfirm] = useState(false)
  const roots = useGrantedFoldersStore((state) => state.roots)
  const loaded = useGrantedFoldersStore((state) => state.loaded)
  const access = environment.folderAccess
  useEffect(() => {
    if (!loaded && window.api?.localFs)
      void useGrantedFoldersStore
        .getState()
        .refresh()
        .catch(() => undefined)
  }, [loaded])
  if (!loaded || !access) return null
  const platform = window.api.platform
  const differences: { root: GrantedLocalRoot; message: string }[] = []
  const paths: GrantedLocalRoot[] = []
  for (const root of [...roots, ...access.roots]) {
    if (paths.some((entry) => sameLocalDirectory(root.path, entry.path, platform))) continue
    paths.push(root)
    if (workspace && effectiveLocalRoot(root.path, [{ ...root, path: workspace }], platform))
      continue
    const previous = effectiveLocalRoot(root.path, access.roots, platform)?.access
    const latest = effectiveLocalRoot(root.path, roots, platform)?.access
    if (previous === latest) continue
    const mode = (value: 'ro' | 'rw' | undefined): string =>
      value === 'rw' ? t('Read & write') : value === 'ro' ? t('Read-only') : t('No access')
    differences.push({
      root,
      message: t('This Notebook may have {{before}}. Shared access is now {{after}}.', {
        before: mode(previous),
        after: mode(latest)
      })
    })
  }
  if (!differences.length) return null
  const idle =
    environment.status === 'idle' &&
    access.kernelEpochId &&
    (environment.kind === 'repl' || environment.environment)
  const title = t('This Notebook uses previous folder permissions.')
  return (
    <>
      <Popover>
        <Tooltip>
          <TooltipTrigger
            asChild
            onFocus={(event) => {
              if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
            }}
          >
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="ml-1 text-status-warning-foreground dark:text-status-warning-dark-foreground"
                aria-label={title + ' ' + t('View differences')}
                data-testid="notebook-folder-differences"
              >
                <FolderLock aria-hidden="true" />
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">{title}</TooltipContent>
        </Tooltip>
        <PopoverPanel
          aria-label={title}
          align="center"
          data-preview-escape-boundary
          bodyClassName="space-y-2.5 leading-relaxed"
          footer={
            idle && (
              <PopoverClose asChild>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={restarting}
                  onClick={() => setConfirm(true)}
                >
                  {t('Restart this Notebook…')}
                </Button>
              </PopoverClose>
            )
          }
        >
          <p className="font-medium">{title}</p>
          <ul className="space-y-2">
            {differences.map(({ root, message }) => (
              <li key={root.path} className="break-words">
                <span className="block font-medium" title={root.path}>
                  {root.name}
                </span>
                <span className="text-muted-foreground">{message}</span>
              </li>
            ))}
          </ul>
          {!access.restricted && (
            <p>{t('Your system account may still allow reading and writing.')}</p>
          )}
          {idle ? (
            <p className="text-muted-foreground">
              {t(
                'Keep using this Notebook to preserve variables. A new Session uses the latest permissions.'
              )}
            </p>
          ) : environment.status === 'running' ? (
            <p>{t('You can restart after the calculation finishes.')}</p>
          ) : (
            <p>{t('Running Notebooks may retain their previous access until they exit.')}</p>
          )}
        </PopoverPanel>
      </Popover>
      <ConfirmActionDialog
        open={confirm}
        title={t('Restart this Notebook?')}
        description={
          environment.kind === 'r'
            ? t(
                'Restarting {{environment}} clears its live variables and loaded packages after current execution finishes. Saved files and Notebook history are kept.',
                { environment: environmentLabel(environment.environment ?? 'default-r') }
              )
            : t(
                'Restarting clears the variables in this Notebook. Saved files and results are kept.'
              )
        }
        cancelLabel={t('Cancel')}
        confirmLabel={t('Restart this Notebook')}
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false)
          onRestart(environment)
        }}
      />
    </>
  )
}
