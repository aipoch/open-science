import { useContext, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { errorDetail } from '@/lib/error-detail'
import {
  FOLDER_ACCESS_CHANGED,
  FOLDER_ACCESS_UNKNOWN,
  useGrantedFoldersStore
} from '@/stores/granted-folders-store'
import { NotebookSessionRootContext } from './notebook-folder-context'
import { useSettingsStore } from '@/stores/settings-store'
import { effectiveLocalRoot, sameLocalDirectory } from '../../../../shared/local-fs'
import type { GrantedLocalRoot, GrantedLocalRootAccess } from '../../../../shared/local-fs'

export type Action = GrantedLocalRootAccess | 'remove'
type Change = { root: GrantedLocalRoot; action: Action }

export function useRemainingAccess(
  root?: GrantedLocalRoot,
  scope: 'all' | 'writable-grants' = 'all'
): string | undefined {
  const { t } = useTranslation()
  const roots = useGrantedFoldersStore((state) => state.roots)
  // The interpreter can write to the Notebook session root independently of shared grants.
  const workspace = useContext(NotebookSessionRootContext)
  const restricted = useSettingsStore((state) => state.notebookFolderRestrictionEnabled)
  if (!root) return undefined
  const platform = window.api?.platform ?? ''
  const parent = effectiveLocalRoot(
    root.path,
    roots.filter((entry) => entry.id !== root.id),
    platform
  )
  if (workspace && effectiveLocalRoot(root.path, [{ ...root, path: workspace }], platform))
    return t('The current workspace still allows reading and writing.')
  const mode = root.notebookAccess
  const system = mode === 'system' || mode === 'unknown' || (!mode && restricted === false)
  const standard = mode === 'standard' || (!mode && platform === 'win32')
  const wslSystem = root.wslAccess === 'system' || root.wslAccess === 'unknown'
  if (parent && (parent.access === 'rw' || (scope === 'all' && !system && !standard && !wslSystem)))
    return t('Access through {{name}}: {{mode}}.', {
      name: parent.name,
      mode: parent.access === 'rw' ? t('Read & write') : t('Read-only')
    })
  if (standard)
    return t('In standard mode, your system account may still allow reading and writing.')
  if (system) return t('Your system account may still allow reading and writing.')
  if (wslSystem) return t('WSL2 commands may still read and write files using your system account.')
  return undefined
}

export function useFolderAccessActions(): {
  pending: Record<string, Action>
  submit: (change: Change) => Promise<void>
  feedback: React.JSX.Element | undefined
  clear: () => void
} {
  const { t } = useTranslation()
  const [pending, setPending] = useState<Record<string, Action>>({})
  const [result, setResult] = useState<Change>()
  const [failures, setFailures] = useState<Record<string, Change & { error: string }>>({})
  const dismiss = (id: string): void => {
    setFailures((current) => {
      const next = { ...current }
      delete next[id]
      return next
    })
  }
  const current = useGrantedFoldersStore(
    (state) =>
      result &&
      state.roots.find(
        (root) =>
          root.id === result.root.id ||
          sameLocalDirectory(root.path, result.root.path, window.api?.platform ?? '')
      )
  )
  // Discard the receipt permanently on mismatch, including a same-path replacement.
  if (
    result &&
    (result.action === 'remove'
      ? current
      : current?.id !== result.root.id || current.access !== result.action)
  )
    setResult(undefined)
  const remaining = useRemainingAccess(current ?? result?.root)
  const submit = async ({ root, action }: Change): Promise<void> => {
    if (pending[root.id] || action === root.access) return
    setResult(undefined)
    dismiss(root.id)
    setPending((current) => ({ ...current, [root.id]: action }))
    try {
      const store = useGrantedFoldersStore.getState()
      if (action === 'remove') await store.remove(root.id, root)
      else await store.setAccess(root.id, action, root)
      setResult({ root, action })
    } catch (error) {
      setFailures((current) => ({
        ...current,
        [root.id]: { root, action, error: errorDetail(error) ?? '' }
      }))
    } finally {
      setPending((current) => {
        const next = { ...current }
        delete next[root.id]
        return next
      })
    }
  }
  const alerts = Object.values(failures).map((failure) => {
    const changed = failure.error === FOLDER_ACCESS_CHANGED
    const unknown = failure.error === FOLDER_ACCESS_UNKNOWN
    return (
      <div key={failure.root.id} data-testid="granted-root-error-toast">
        <Alert
          level="warning"
          role="alert"
          title={
            changed
              ? t('Folder permissions changed. Review the current settings.')
              : unknown
                ? t('Could not confirm the latest folder permissions.')
                : failure.action === 'remove'
                  ? t('Could not remove folder access.')
                  : t('Could not change folder access.')
          }
          description={failure.root.path}
          diagnostics={{
            mode: 'disclosure',
            label: t('Technical details'),
            text: changed || unknown ? undefined : failure.error || undefined
          }}
          actions={{
            primary: changed
              ? undefined
              : unknown
                ? {
                    label: t('Reload'),
                    onClick: () =>
                      void useGrantedFoldersStore
                        .getState()
                        .refresh()
                        .then(() => dismiss(failure.root.id))
                        .catch(() => undefined)
                  }
                : { label: t('Retry'), onClick: () => void submit(failure) }
          }}
          onDismiss={() => dismiss(failure.root.id)}
        />
      </div>
    )
  })
  const success = result && (
    <div
      role="status"
      className={
        result.action === 'remove'
          ? 'break-words px-2 py-1.5 text-xs text-muted-foreground'
          : 'sr-only'
      }
    >
      {result.action === 'remove' ? (
        <>
          <div>{t('Removed shared access to {{name}}.', { name: result.root.name })}</div>
          {result.root.notebookAccess === 'wsl'
            ? t('Running WSL2 commands may retain their previous access until they exit.')
            : t('Running Notebooks may retain their previous access until they exit.')}
        </>
      ) : (
        t('Shared access to {{name}} is now {{mode}}.', {
          name: result.root.name,
          mode: result.action === 'ro' ? t('Read-only') : t('Read & write')
        })
      )}
      {result.action === 'remove' && remaining && <div>{remaining}</div>}
    </div>
  )
  const feedback =
    alerts.length || success ? (
      <>
        {alerts}
        {success}
      </>
    ) : undefined
  return { pending, submit, feedback, clear: () => setResult(undefined) }
}
