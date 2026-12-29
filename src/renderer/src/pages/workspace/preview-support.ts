import type { PreviewFileFormat, PreviewFileItem } from '@/stores/preview-workbench-contract'
import { VIDEO_PREVIEW_MIME_BY_EXTENSION } from '../../../../shared/preview-resources'

const videoMimeTypes = new Set(VIDEO_PREVIEW_MIME_BY_EXTENSION.values())

// Restored Film tabs keep their player ID but not the duration from the original preview.
export const isLocalFilmPreview = (item: PreviewFileItem): boolean =>
  item.source === 'local' &&
  item.format === 'html' &&
  item.id.startsWith('research-video-') &&
  item.id.endsWith('-player')

// Single source of truth for which managed-file extensions the preview panel can render inline.
// Add an entry here and a matching file renderer to light up a new previewable format.
const PREVIEW_SUPPORTED_EXTENSIONS: Record<string, PreviewFileFormat> = {
  avif: 'image',
  gif: 'image',
  jpeg: 'image',
  jpg: 'image',
  png: 'image',
  svg: 'image',
  tif: 'tiff',
  tiff: 'tiff',
  webp: 'image',
  csv: 'csv',
  tsv: 'csv',
  fa: 'fasta',
  faa: 'fasta',
  fasta: 'fasta',
  ffn: 'fasta',
  fna: 'fasta',
  frn: 'fasta',
  htm: 'html',
  html: 'html',
  json: 'json',
  ipynb: 'json',
  markdown: 'markdown',
  md: 'markdown',
  pdb: 'pdb',
  mol: 'molecule',
  sdf: 'molecule',
  smi: 'molecule',
  smiles: 'molecule',
  rxn: 'molecule',
  pdf: 'pdf',
  docx: 'word',
  xls: 'spreadsheet',
  xlsx: 'spreadsheet',
  pptx: 'presentation',
  conf: 'text',
  config: 'text',
  ini: 'text',
  iqtree: 'text',
  log: 'text',
  nwk: 'text',
  state: 'text',
  toml: 'text',
  tree: 'text',
  treefile: 'text',
  txt: 'text',
  xml: 'text',
  yaml: 'text',
  yml: 'text'
}

export const PREVIEW_CODE_LANGUAGES: Record<string, string> = {
  bash: 'bash',
  bib: 'bibtex',
  bibtex: 'bibtex',
  css: 'css',
  js: 'javascript',
  jsx: 'jsx',
  py: 'python',
  r: 'r',
  sh: 'bash',
  tex: 'latex',
  ts: 'typescript',
  tsx: 'tsx'
}

type MoleculeFormat = 'smiles' | 'mol' | 'sdf' | 'rxn'

const MOLECULE_EXTENSIONS: Record<string, MoleculeFormat> = {
  smi: 'smiles',
  smiles: 'smiles',
  mol: 'mol',
  sdf: 'sdf',
  rxn: 'rxn'
}
const MOLECULE_MIME_TYPES: Record<string, MoleculeFormat> = {
  'chemical/x-daylight-smiles': 'smiles',
  'chemical/x-mdl-molfile': 'mol',
  'chemical/x-mdl-sdfile': 'sdf',
  'chemical/x-mdl-rxnfile': 'rxn'
}

// Explicit extensions win; extensionless/unknown names use the same MIME fallback as routing.
export const getMoleculeFormat = (extension: string, mimeType = ''): MoleculeFormat | undefined =>
  MOLECULE_EXTENSIONS[extension.toLowerCase()] ??
  MOLECULE_MIME_TYPES[mimeType.toLowerCase().split(';')[0].trim()]

// Keeps MIME fallback narrow so unknown binary formats still land in the unsupported state.
const getPreviewFormatForMimeType = (mimeType: string): PreviewFileFormat => {
  const normalizedMimeType = mimeType.toLowerCase().split(';')[0]?.trim() ?? ''

  if (normalizedMimeType === 'image/tiff' || normalizedMimeType === 'image/x-tiff') return 'tiff'
  if (normalizedMimeType.startsWith('image/')) return 'image'
  if (videoMimeTypes.has(normalizedMimeType)) return 'video'
  if (normalizedMimeType === 'application/json' || normalizedMimeType.endsWith('+json')) {
    return 'json'
  }
  if (normalizedMimeType === 'application/xml' || normalizedMimeType.endsWith('+xml')) return 'text'
  if (normalizedMimeType === 'text/html') return 'html'
  if (normalizedMimeType === 'text/csv' || normalizedMimeType === 'text/tab-separated-values') {
    return 'csv'
  }
  if (normalizedMimeType === 'text/markdown') return 'markdown'
  if (
    normalizedMimeType === 'chemical/x-pdb' ||
    normalizedMimeType === 'chemical/pdb' ||
    normalizedMimeType === 'application/x-pdb'
  ) {
    return 'pdb'
  }
  if (getMoleculeFormat('', normalizedMimeType)) return 'molecule'
  if (normalizedMimeType === 'application/pdf') return 'pdf'
  // Office MIME fallback covers extensionless uploads while preserving explicit format routing.
  if (
    normalizedMimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    return 'word'
  }
  if (
    normalizedMimeType === 'application/vnd.ms-excel' ||
    normalizedMimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ) {
    return 'spreadsheet'
  }
  if (
    normalizedMimeType ===
    'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  ) {
    return 'presentation'
  }
  if (normalizedMimeType.startsWith('text/')) return 'text'

  return 'unknown'
}

// Looks up the render format for one file, defaulting to the unsupported fallback state.
export const getPreviewFormat = (extension: string, mimeType?: string): PreviewFileFormat => {
  const normalizedExtension = extension.toLowerCase()
  if (Object.hasOwn(PREVIEW_SUPPORTED_EXTENSIONS, normalizedExtension))
    return PREVIEW_SUPPORTED_EXTENSIONS[normalizedExtension]
  if (VIDEO_PREVIEW_MIME_BY_EXTENSION.has(normalizedExtension)) return 'video'
  if (Object.hasOwn(PREVIEW_CODE_LANGUAGES, normalizedExtension)) return 'code'
  // Legacy Office formats must not enter OOXML renderers through misleading MIME metadata.
  if (normalizedExtension === 'doc' || normalizedExtension === 'ppt') return 'unknown'

  return getPreviewFormatForMimeType(mimeType ?? '')
}

// Extracts a lowercase extension from a filename, or an empty string when there isn't one.
export const getFileExtension = (name: string): string => {
  const extension = name.includes('.') ? name.split('.').pop() : ''

  return extension ? extension.toLowerCase() : ''
}

// Resolves preview capability from file metadata without considering where the file came from.
export const getPreviewFormatForFile = ({
  name,
  mimeType
}: {
  name: string
  mimeType?: string
}): PreviewFileFormat => getPreviewFormat(getFileExtension(name), mimeType)

export const hasPreviewRenderer = (file: { name: string; mimeType?: string }): boolean =>
  getPreviewFormatForFile(file) !== 'unknown'

// Selects the reader encoding used for lightweight thumbnails in file lists.
export const getPreviewThumbnailReadEncoding = (format: PreviewFileFormat): 'utf8' | undefined => {
  // Binary document formats use dedicated full-byte readers and must not use truncated thumbnails.
  if (
    format === 'markdown' ||
    format === 'code' ||
    format === 'text' ||
    format === 'json' ||
    format === 'csv' ||
    format === 'fasta' ||
    format === 'html' ||
    format === 'pdb' ||
    format === 'molecule'
  ) {
    return 'utf8'
  }

  return undefined
}

// Shared with artifact-preview.tsx thumbnails so both surfaces infer the same mime type from a name.
export const getImageMimeTypeForExtension = (extension: string): string => {
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg'
  if (extension === 'png') return 'image/png'
  if (extension === 'svg') return 'image/svg+xml'
  if (extension === 'webp') return 'image/webp'
  if (extension === 'gif') return 'image/gif'
  if (extension === 'avif') return 'image/avif'

  return ''
}
