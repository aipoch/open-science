// Pure helpers for turning an uploaded/referenced file into ACP prompt content. Kept free of fs/runtime
// deps so the size/type decisions and the oversized-file notice text are unit-testable. The runtime
// (runtime.ts) reads bytes and assembles the actual ContentBlock(s) around these decisions.

// Text-like files at or under this size are embedded in full; anything larger is sent as a link plus a
// bounded preview so a single big data file can never overflow the provider request. Lowered from 1 MB:
// even a sub-1 MB wide table bloats the replayed history, and a large read is the real overflow source.
export const MAX_EMBEDDED_TEXT_UPLOAD_BYTES = 512 * 1024

// How much of an oversized text file to show as a preview. Enough for a header plus many sample rows so
// the agent can plan targeted reads, while staying negligible against the request-size limit.
export const ATTACHMENT_PREVIEW_BYTES = 16 * 1024

// Clearly-text file extensions, including the common bioinformatics text formats, so a file whose MIME
// type is missing or generic is still classified correctly (the renderer does not always send a MIME).
const TEXT_LIKE_EXTENSIONS = new Set([
  'txt',
  'text',
  'log',
  'md',
  'markdown',
  'rst',
  'csv',
  'tsv',
  'tab',
  'psv',
  'json',
  'jsonl',
  'ndjson',
  'geojson',
  'xml',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'tex',
  'bib',
  'fasta',
  'fa',
  'faa',
  'fna',
  'fastq',
  'fq',
  'vcf',
  'bed',
  'bedgraph',
  'gff',
  'gff3',
  'gtf',
  'sam',
  'wig',
  'nwk',
  'newick',
  'phy',
  'aln',
  'sto',
  'clustal',
  'pdb',
  'sdf',
  'mol',
  'mol2',
  'smi',
  'smiles',
  'gb',
  'gbk',
  'genbank',
  'embl',
  'maf'
])

// Column-oriented formats, so the reading hint can name rows/columns rather than generic ranges.
const TABULAR_EXTENSIONS = new Set(['csv', 'tsv', 'tab', 'psv'])

// Structured data formats that are best inspected with a dataframe/database tool. Text members of
// this set still take the bounded-preview path; binary members use an on-disk notice plus link.
const DATASET_EXTENSIONS = new Set([
  ...TABULAR_EXTENSIONS,
  'xls',
  'xlsx',
  'xlsb',
  'ods',
  'parquet',
  'arrow',
  'feather',
  'h5',
  'hdf',
  'hdf5',
  'nc',
  'netcdf',
  'sav',
  'dta',
  'sas7bdat'
])

const DATASET_MIME_TYPES = new Set([
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.apache.arrow.file',
  'application/vnd.apache.parquet'
])

// Lower-cased extension after the final dot, or '' when the name has none.
const fileExtension = (name: string): string => {
  const dot = name.lastIndexOf('.')

  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}

// Generic/opaque MIME values that carry no real format signal, so the extension is the better guide.
// (Browsers/OSes emit application/octet-stream for unrecognized types, including plain-text data files.)
const GENERIC_MIME_TYPES = new Set(['application/octet-stream', 'binary/octet-stream'])

// The lower-cased MIME essence (type/subtype) with any parameters and casing stripped, or undefined when
// none was given. A real MIME arrives as `Text/CSV` or `application/json; charset=utf-8`, so every
// comparison must run against this — not the raw string — or a valid text MIME reads as a concrete binary.
export const mimeEssence = (mimeType?: string): string | undefined => {
  const essence = mimeType?.split(';', 1)[0]?.trim().toLowerCase()

  return essence ? essence : undefined
}

// True when the MIME essence names a text-bearing format directly. Covers text/*, JSON/XML and their
// structured suffixes (RFC 6839 `+json`/`+xml`, e.g. application/geo+json, application/atom+xml), and the
// `chemical/*` family, which the scientific formats we handle (PDB, MDL/SDF, MOL, SMILES) are all text.
const isTextBearingMime = (essence: string): boolean =>
  essence.startsWith('text/') ||
  essence.startsWith('chemical/') ||
  essence.endsWith('+json') ||
  essence.endsWith('+xml') ||
  essence === 'application/json' ||
  essence === 'application/xml' ||
  essence === 'application/x-ndjson'

// True when the file can be read as UTF-8 text. A text-bearing MIME wins; an explicit *non-text*,
// non-generic MIME (e.g. application/gzip, image/png) loses outright so a gzipped `.fastq` is never
// treated as text. Only a missing or generic MIME defers to the known-text extension list.
export const isTextLikeAttachment = (name: string, mimeType?: string): boolean => {
  const essence = mimeEssence(mimeType)

  if (essence && isTextBearingMime(essence)) return true

  // A concrete non-text MIME is authoritative — do not second-guess it from the extension.
  if (essence && !GENERIC_MIME_TYPES.has(essence)) return false

  return TEXT_LIKE_EXTENSIONS.has(fileExtension(name))
}

// True when the file is column-oriented (drives the rows/columns wording in the oversized notice).
export const isTabularAttachment = (name: string, mimeType?: string): boolean => {
  const essence = mimeEssence(mimeType)

  if (essence === 'text/csv' || essence === 'text/tab-separated-values') return true

  return TABULAR_EXTENSIONS.has(fileExtension(name))
}

export const isDatasetAttachment = (name: string, mimeType?: string): boolean => {
  const essence = mimeEssence(mimeType)
  return (
    DATASET_EXTENSIONS.has(fileExtension(name)) ||
    (essence ? DATASET_MIME_TYPES.has(essence) : false)
  )
}

export { imageAttachmentMimeType } from '../../shared/uploads'

// Human-readable byte size for the notice (binary units, one decimal past KB).
export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`

  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0

  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }

  return `${value.toFixed(1)} ${units[unit]}`
}

// Builds the notice that accompanies an oversized file's local descriptor: it states why the file is
// not inlined, tells the agent to read only what it needs, and shows a bounded preview of the start.
export const buildOversizedAttachmentNotice = (input: {
  name: string
  size: number
  preview: string
  truncated: boolean
  tabular: boolean
}): string => {
  const { name, size, preview, truncated, tabular } = input
  const readHint = tabular
    ? 'the header row and only the specific rows or columns you need'
    : 'only the specific line ranges or sections you need'
  const trailer = truncated ? '\n\n… file continues beyond this preview.' : ''

  return [
    `[Attached file "${name}" (${formatBytes(size)}) is too large to include in full and is available on disk via the local file reference below.`,
    `Do not load the whole file — read ${readHint}. For analysis over the full file, compute in the notebook rather than reading it into the conversation.`,
    'Preview of the start of the file:',
    '',
    preview,
    trailer
  ].join('\n')
}

// Binary spreadsheets and scientific containers cannot provide a useful UTF-8 preview. Give the
// agent an explicit analysis contract alongside a local file reference instead of a provider file.
export const buildDatasetAttachmentNotice = (input: { name: string; size: number }): string =>
  [
    `[Attached dataset "${input.name}" (${formatBytes(input.size)}) is available on disk via the local file reference below.`,
    'Do not load the whole file into the conversation. Inspect its schema and a small sample first, then use the notebook or a streaming/query tool to compute over the full dataset.]'
  ].join('\n')

// Provider file inputs accept only a narrow media set, and ACP agents translate resource links
// differently. Keep every remaining binary format provider-neutral while still giving the agent a
// trusted local path it can inspect with an appropriate tool.
export const buildLocalFileAttachmentNotice = (input: { name: string; size: number }): string =>
  [
    `[Attached file "${input.name}" (${formatBytes(input.size)}) is available on disk via the local file reference below.`,
    'Use appropriate local tooling to inspect only the content needed for this task; do not send the binary file directly to the model.]'
  ].join('\n')

export const buildDeferredMediaNotice = (input: {
  name: string
  size: number
  kind: 'image' | 'PDF'
}): string =>
  `[Attached ${input.kind} "${input.name}" (${formatBytes(input.size)}) is too large for automatic in-memory processing and is available on disk via the linked resource below.]`

// One unreadable image must not fail the whole turn: the other attachments still reach the model,
// and the agent is told which file to report so the user can replace it.
export const buildUnreadableImageNotice = (input: { name: string; size: number }): string => {
  const reason =
    input.size === 0 ? 'it is empty' : 'the file is damaged or is not a supported image'
  return [
    `[Attached image "${input.name}" (${formatBytes(input.size)}) could not be read because ${reason}, so it was not included in this message. The other attachments were processed normally.`,
    `Tell the user that "${input.name}" could not be read and ask them to upload a valid copy.]`
  ].join('\n')
}

// A valid image can still exceed a safety limit. It is omitted like an unreadable image, but the
// Agent must not describe it as damaged and the attachment is not marked as unreadable.
export const buildOversizedImageNotice = (input: { name: string; size: number }): string =>
  [
    `[Attached image "${input.name}" (${formatBytes(input.size)}) exceeds the image size or pixel processing limits, so it was not included in this message. The other attachments were processed normally.`,
    `Tell the user that "${input.name}" is too large to process and ask them to resize it or upload a smaller copy.]`
  ].join('\n')
