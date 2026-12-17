import { useContext, type ComponentPropsWithRef } from 'react'
import { useTranslation } from 'react-i18next'
import { FileDropOverlay } from './FileDropOverlay'
import {
  isExternalFileDrag,
  isSciencePackage,
  ownsFileTarget,
  usePackageIntake,
  WorkspaceIntake
} from './use-package-intake'
import { useFileDropZone } from '@/hooks/useFileDropZone'

const isLocalFileDrag = (event: React.DragEvent<HTMLElement>): boolean =>
  ownsFileTarget(event.currentTarget, event.target) && isExternalFileDrag(event.dataTransfer)

// The workspace has already claimed package drops during document capture.
export function ConversationFileDropZone({
  canAttach,
  onFiles,
  ...props
}: ComponentPropsWithRef<'section'> & {
  canAttach: boolean
  onFiles: (files: File[]) => void
}): React.JSX.Element {
  const intake = useContext(WorkspaceIntake)
  const { t } = useTranslation()
  return (
    <section
      {...props}
      data-attachment-drop={canAttach}
      onPasteCapture={intake?.onPasteCapture}
      onDropCapture={(event) => {
        if (!intake || !isLocalFileDrag(event)) return
        event.preventDefault()
        event.stopPropagation()
        if (intake.rejectFolders(event.dataTransfer)) return
        if (!canAttach) {
          intake.setNotice(t('Files cannot be attached right now.'))
          return
        }
        const files = Array.from(event.dataTransfer.files)
        if (files.length) onFiles(files)
      }}
    />
  )
}

// Home has no destination project until the user selects one.
export function ProjectPackageDropZone({
  canImport,
  children,
  ...props
}: ComponentPropsWithRef<'section'> & { canImport: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const {
    importAvailable,
    importEnabled,
    routeSciencePackage,
    rejectFolders,
    onPasteCapture,
    feedback,
    setNotice
  } = usePackageIntake(undefined, canImport)
  const { isDragging, dropZoneProps } = useFileDropZone({
    enabled: true,
    onFiles: (files) => {
      if (importAvailable && files.some(isSciencePackage)) routeSciencePackage(files, 'drop')
      else setNotice(t('Files cannot be attached right now.'))
    }
  })
  return (
    <section
      {...props}
      onPasteCapture={onPasteCapture}
      onDragEnterCapture={(event) => {
        if (isLocalFileDrag(event)) dropZoneProps.onDragEnter(event)
      }}
      onDragOverCapture={(event) => {
        if (!isLocalFileDrag(event)) return
        dropZoneProps.onDragOver(event)
        if (!importEnabled) event.dataTransfer.dropEffect = 'none'
      }}
      onDragLeaveCapture={(event) => {
        if (isLocalFileDrag(event)) dropZoneProps.onDragLeave(event)
      }}
      onDropCapture={(event) => {
        if (!isLocalFileDrag(event)) return
        event.stopPropagation()
        if (rejectFolders(event.dataTransfer)) event.preventDefault()
        else dropZoneProps.onDrop(event)
      }}
    >
      {children}
      {isDragging && importEnabled && (
        <FileDropOverlay
          label={t('Drop a .science file to import')}
          className="rounded-lg px-6 text-center"
        />
      )}
      {feedback}
    </section>
  )
}
