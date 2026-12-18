import { createContext, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { Button } from './ui/button'
import { sessionPackageImportAvailable } from '@/lib/session-package-capabilities'
import { importSessionPackage } from '@/lib/session-package-import'

export const isSciencePackage = (file: File): boolean => /\.science$/i.test(file.name)

export const isExternalFileDrag = (transfer: Pick<DataTransfer, 'types'>): boolean => {
  const types = Array.from(transfer.types)
  return (
    types.includes('Files') &&
    !types.some(
      (type) =>
        type.startsWith('application/x-open-science-') ||
        type === 'application/x-science-package-attachment' ||
        type === 'application/x-package-attachment'
    )
  )
}

export function ownsFileTarget(root: HTMLElement, target: EventTarget | null): target is Element {
  return (
    target instanceof Element &&
    root.contains(target) &&
    !target.closest(
      '[hidden], [inert], [role="dialog"], [role="alertdialog"], [role="menu"], [data-file-drop-owner]'
    )
  )
}

export const WorkspaceIntake = createContext<ReturnType<typeof usePackageIntake> | null>(null)

export function usePackageIntake(
  projectId: string | undefined,
  canImport: boolean
): {
  importAvailable: boolean
  importEnabled: boolean
  routeSciencePackage: (files: File[], action: 'drop' | 'paste') => void
  rejectFolders: (transfer: DataTransfer | boolean) => boolean
  onPasteCapture: React.ClipboardEventHandler<HTMLElement>
  feedback: React.ReactNode
  setNotice: (notice: string | undefined) => void
} {
  const { t } = useTranslation()
  const [notice, setNotice] = useState<string>()
  const importAvailable = sessionPackageImportAvailable()
  const importEnabled = importAvailable && canImport && projectId !== ''
  const routeSciencePackage = (files: File[], action: 'drop' | 'paste'): void => {
    if (files.length !== 1) {
      setNotice(
        action === 'paste'
          ? t('Paste one .science file at a time. No files were added.')
          : t('Drop one .science file at a time. No files were added.')
      )
      return
    }
    if (!importEnabled) {
      setNotice(t('This Project is unavailable for import.'))
      return
    }
    setNotice(undefined)
    void importSessionPackage(projectId, files[0], { stageFile: action === 'paste' })
  }
  const onPasteCapture: React.ClipboardEventHandler<HTMLElement> = (event) => {
    if (!importAvailable || !ownsFileTarget(event.currentTarget, event.target)) return
    const files = Array.from(event.clipboardData.files)
    if (!files.some(isSciencePackage)) return
    event.preventDefault()
    event.stopPropagation()
    routeSciencePackage(files, 'paste')
  }
  const rejectFolders = (transfer: DataTransfer | boolean): boolean => {
    // Even a directory named *.science may look like a zero-byte File.
    const folder =
      typeof transfer === 'boolean'
        ? transfer
        : Array.from(transfer.items ?? []).some((item) => item.webkitGetAsEntry?.()?.isDirectory)
    if (!folder) return false
    setNotice(
      t('Folders cannot be attached. Select files inside the folder instead. No files were added.')
    )
    return true
  }
  const feedback = notice && (
    <div className="pointer-events-none absolute inset-x-4 top-4 z-30 flex justify-center">
      <div
        role="status"
        className="flex max-w-xl items-center gap-3 rounded-xl border border-border bg-background px-4 py-3 text-sm text-foreground shadow-lg"
      >
        <span className="min-w-0 break-words">{notice}</span>
        <Button
          variant="ghost"
          size="icon-sm"
          className="pointer-events-auto shrink-0"
          aria-label={t('Dismiss')}
          onClick={() => setNotice(undefined)}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
  return {
    importAvailable,
    importEnabled,
    routeSciencePackage,
    rejectFolders,
    onPasteCapture,
    feedback,
    setNotice
  }
}
