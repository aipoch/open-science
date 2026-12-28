import {
  Atom,
  BookOpen,
  Dna,
  File,
  FileArchive,
  FileCode2,
  FileCog,
  FileImage,
  FileJson,
  FilePenLine,
  FileSpreadsheet,
  FileText,
  FileTerminal,
  FileType2,
  Presentation,
  Sigma,
  VectorSquare,
  type LucideIcon,
  type LucideProps
} from 'lucide-react'

import { SciencePackageIcon } from '@/components/app-icons/custom-glyphs'
import { cn } from '@/lib/utils'

import { getFileIconKind, type FileIconKind } from './file-type-icon-kind'

const FILE_ICON_PRESENTATION: Record<FileIconKind, { Icon: LucideIcon; color: string }> = {
  archive: { Icon: FileArchive, color: 'text-text-300' },
  code: { Icon: FileCode2, color: 'text-text-300' },
  config: { Icon: FileCog, color: 'text-text-300' },
  data: { Icon: FileJson, color: 'text-text-300' },
  document: { Icon: FilePenLine, color: 'text-text-300' },
  image: { Icon: FileImage, color: 'text-text-300' },
  molecule: { Icon: Atom, color: 'text-text-300' },
  notebook: { Icon: BookOpen, color: 'text-text-300' },
  pdf: { Icon: FileType2, color: 'text-text-300' },
  presentation: { Icon: Presentation, color: 'text-text-300' },
  python: { Icon: FileTerminal, color: 'text-text-300' },
  r: { Icon: Sigma, color: 'text-text-300' },
  science: { Icon: SciencePackageIcon, color: 'text-primary' },
  sequence: { Icon: Dna, color: 'text-text-300' },
  spreadsheet: { Icon: FileSpreadsheet, color: 'text-text-300' },
  text: { Icon: FileText, color: 'text-text-300' },
  unknown: { Icon: File, color: 'text-text-300' },
  vector: { Icon: VectorSquare, color: 'text-text-300' }
}

type FileTypeIconProps = {
  name: string
  mimeType?: string
  className?: string
}

const FILE_ICON_BASE_CLASS_NAME =
  'inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-border-200/60 bg-bg-200 p-0.5'

export const FileTypeIcon = ({
  name,
  mimeType,
  className
}: FileTypeIconProps): React.JSX.Element => {
  const kind = getFileIconKind(name, mimeType)
  const { Icon, color } = FILE_ICON_PRESENTATION[kind]

  // Use the entire slot for the package artwork, including in compact message chips.
  if (kind === 'science') {
    return <Icon className={cn('size-5 shrink-0', color, className)} aria-hidden="true" />
  }

  return (
    <span className={cn(FILE_ICON_BASE_CLASS_NAME, color, className)} aria-hidden="true">
      <Icon className="size-full" strokeWidth={2.4} />
    </span>
  )
}

// Local directory listings and their overflow menus use a plain file glyph for other formats.
export const LocalFileIcon = ({
  name,
  ...props
}: LucideProps & { name: string }): React.JSX.Element => {
  if (getFileIconKind(name) === 'science') {
    return <SciencePackageIcon {...props} strokeWidth={2} aria-hidden="true" />
  }
  return <File {...props} aria-hidden="true" />
}
