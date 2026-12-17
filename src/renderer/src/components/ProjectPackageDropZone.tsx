import type { ComponentPropsWithRef } from 'react'
import { useTranslation } from 'react-i18next'
import { FileDropOverlay } from './FileDropOverlay'
import { isExternalFileDrag, isSciencePackage, usePackageIntake } from './use-package-intake'
import { useFileDropZone } from '@/hooks/useFileDropZone'

type Props = ComponentPropsWithRef<'section'> & {
  projectId?: string
  projectName?: string
  canImport: boolean
  canAttach?: boolean
  onFiles?: (files: File[]) => void
}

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
  const {
    importAvailable,
    importEnabled,
    routeSciencePackage,
    rejectFolders,
    feedback,
    setNotice
  } = usePackageIntake(projectId, canImport)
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
    isExternalFileDrag(event.dataTransfer) &&
    !(
      event.target instanceof Element &&
      event.target.closest(
        '[data-file-drop-owner], [role="dialog"], [role="alertdialog"], [role="menu"], [inert]'
      )
    ) &&
    // The workspace owns hover feedback and package drops across both panes. Keep this
    // surface's ordinary attachment intake and paste capture local to its composer.
    (!event.currentTarget.closest('[data-workspace-drop]') ||
      (event.type === 'drop' &&
        (!importAvailable || !Array.from(event.dataTransfer.files).some(isSciencePackage))))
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
      data-attachment-drop={canAttach}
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
        if (rejectFolders(event.dataTransfer)) {
          event.preventDefault()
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
      {feedback}
    </section>
  )
}
