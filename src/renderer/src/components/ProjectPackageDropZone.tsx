import { useState, type ComponentPropsWithRef } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { Button } from './ui/button'
import { FileDropOverlay } from './FileDropOverlay'
import { sessionPackageImportAvailable } from '@/lib/session-package-capabilities'
import { importSessionPackage } from '@/lib/session-package-import'
import { useFileDropZone } from '@/hooks/useFileDropZone'

type Props = ComponentPropsWithRef<'section'> & {
  projectId?: string
  projectName?: string
  canImport: boolean
  canAttach?: boolean
  onFiles?: (files: File[]) => void
}

const isSciencePackage = (file: File): boolean => /\.science$/i.test(file.name)

// One surface-scoped owner routes native file drops and pastes before nested editors see them.
export const ProjectPackageDropZone = ({
  projectId,
  projectName,
  canImport,
  canAttach = false,
  onFiles,
  children,
  ...props
}: Props): React.JSX.Element => {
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
  const { isDragging, dropZoneProps } = useFileDropZone({
    // Even a disabled target consumes native drops to prevent browser navigation.
    enabled: true,
    onFiles: (files) => {
      if (importAvailable && files.some(isSciencePackage)) {
        routeSciencePackage(files, 'drop')
      } else if (canAttach && onFiles) {
        setNotice(undefined)
        onFiles(files)
      } else {
        setNotice(t('Files cannot be attached right now.'))
      }
    }
  })
  const isLocalFileDrag = (event: React.DragEvent<HTMLElement>): boolean =>
    event.currentTarget.contains(event.target as Node) &&
    Array.from(event.dataTransfer.types).includes('Files')
  // A pasted package reaches the composer before it reaches this owner, so claim it during capture.
  const handlePasteCapture = (event: React.ClipboardEvent<HTMLElement>): void => {
    if (!importAvailable || !event.currentTarget.contains(event.target as Node)) return
    const files = Array.from(event.clipboardData.files)
    if (!files.some(isSciencePackage)) return
    event.preventDefault()
    event.stopPropagation()
    routeSciencePackage(files, 'paste')
  }

  return (
    <section
      {...props}
      onPasteCapture={handlePasteCapture}
      onDragEnterCapture={(event) => {
        if (!isLocalFileDrag(event)) return
        dropZoneProps.onDragEnter(event)
      }}
      onDragOverCapture={(event) => {
        if (!isLocalFileDrag(event)) return
        dropZoneProps.onDragOver(event)
        if (!canAttach && !importEnabled) event.dataTransfer.dropEffect = 'none'
      }}
      onDragLeaveCapture={(event) => {
        if (isLocalFileDrag(event)) dropZoneProps.onDragLeave(event)
      }}
      onDropCapture={(event) => {
        if (!isLocalFileDrag(event)) return
        event.stopPropagation()
        // Inspect entries during drop, while native drag data is readable. A directory can
        // appear in files as a zero-byte File, so neither size nor filename identifies it.
        if (
          Array.from(event.dataTransfer.items ?? []).some(
            (item) => item.webkitGetAsEntry?.()?.isDirectory
          )
        ) {
          event.preventDefault()
          setNotice(
            t(
              'Folders cannot be attached. Select files inside the folder instead. No files were added.'
            )
          )
          return
        }
        dropZoneProps.onDrop(event)
      }}
    >
      {children}
      {isDragging && (canAttach || importEnabled) && (
        <FileDropOverlay
          label={
            canAttach
              ? importEnabled
                ? t('Drop files to attach or import a .science package')
                : t('Drop files to attach')
              : projectId
                ? t('Drop a .science file to import into “{{project}}”', { project: projectName })
                : t('Drop a .science file to import')
          }
          className="rounded-lg px-6 text-center"
        />
      )}
      {notice && (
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
      )}
    </section>
  )
}
