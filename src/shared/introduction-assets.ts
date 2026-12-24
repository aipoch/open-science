// Portable contract shared by the editor, archive validator and case reader.
export const INTRODUCTION_ASSET_READ_CONCURRENCY = 8
// One budget per preview, shared by initial dependencies and later script requests.
// Streaming readers reserve chunks before buffering. Already materialized blobs pay on return.
export const INTRODUCTION_PREVIEW_ACTIVE_BYTES = 128 * 1024 ** 2

export type IntroductionPreviewReader = {
  (path: string, signal: AbortSignal): Promise<Blob>
  prepare<T>(path: string, signal: AbortSignal, convert: (blob: Blob) => T | Promise<T>): Promise<T>
}

export function introductionPreviewReader(
  read: (path: string, signal: AbortSignal, reserve: (bytes: number) => void) => Promise<Blob>
): IntroductionPreviewReader {
  let remaining = INTRODUCTION_PREVIEW_ACTIVE_BYTES
  const prepare = async <T>(
    path: string,
    signal: AbortSignal,
    convert: (blob: Blob) => T | Promise<T>
  ): Promise<T> => {
    signal.throwIfAborted()
    if (!remaining) throw new Error('Introduction preview budget exceeded.')
    let reserved = 0
    const reserve = (bytes: number): void => {
      if (bytes > remaining) throw new Error('Introduction preview budget exceeded.')
      remaining -= bytes
      reserved += bytes
    }
    try {
      const blob = await read(path, signal, reserve)
      signal.throwIfAborted()
      if (blob.size > reserved) reserve(blob.size - reserved)
      const result = await convert(blob)
      signal.throwIfAborted()
      return result
    } catch (error) {
      remaining += reserved
      throw error
    }
  }
  const load = (path: string, signal: AbortSignal): Promise<Blob> =>
    prepare(path, signal, (blob) => blob)
  return Object.assign(load, { prepare })
}

export function unsupportedIntroductionScript(type: string | undefined): boolean {
  return /^(module|importmap|speculationrules)$/i.test(type?.trim() ?? '')
}

const types = new Map(
  Object.entries({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    avif: 'image/avif',
    svg: 'image/svg+xml',
    css: 'text/css',
    js: 'text/javascript',
    json: 'application/json',
    txt: 'text/plain',
    woff2: 'font/woff2'
  })
)
const utf8 = new TextEncoder()
export function introductionAssetMime(path: string): string | undefined {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]
  return extension ? types.get(extension.toLowerCase()) : undefined
}

export function validIntroductionPath(path: string): boolean {
  if (
    path.length > 512 ||
    path !== path.normalize('NFC') ||
    !path.isWellFormed() ||
    utf8.encode(path).length > 512
  )
    return false
  const segments = path.split('/')
  if (/^(?:attachment|introduction\.(?:html|md))$/i.test(segments[0])) return false
  return segments.every(
    (part) =>
      !!part &&
      !part.startsWith('.') &&
      !/[. ]$/.test(part) &&
      !/[<>:"\\|?*\p{Cc}]|%[a-f0-9]{2}/iu.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) &&
      utf8.encode(part).length <= 255
  )
}

export function validIntroductionAsset(path: string, format: 'md' | 'html' = 'html'): boolean {
  const mime = introductionAssetMime(path)
  return (
    !!mime &&
    (format === 'html' || mime.startsWith('image/')) &&
    path.includes('/') &&
    validIntroductionPath(path)
  )
}

export function validIntroductionAssets(
  files: readonly { path: string; size: number }[],
  format: 'md' | 'html'
): boolean {
  return invalidIntroductionAssetIndex(files, format) === -1
}

export function invalidIntroductionAssetIndex(
  files: readonly { path: string; size: number }[],
  format: 'md' | 'html'
): number {
  const names = new Set<string>()
  const directories = new Map<string, string>()
  for (const [index, { path, size }] of files.entries()) {
    if (!validIntroductionAsset(path, format) || !Number.isSafeInteger(size) || size < 1)
      return index
    const key = path.toLowerCase()
    if (names.has(key) || directories.has(key)) return index
    names.add(key)
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      const dir = path.slice(0, i)
      const lower = dir.toLowerCase()
      if (names.has(lower) || (directories.get(lower) ?? dir) !== dir) return index
      directories.set(lower, dir)
    }
  }
  return -1
}

// One queue per preview. Queued work checks its own lifetime before opening a resource.
export function introductionQueue() {
  let active = 0
  const waiting: Array<() => void> = []
  return async <T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted()
    if (active < INTRODUCTION_ASSET_READ_CONCURRENCY) active++
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      signal.throwIfAborted()
      const result = await read()
      signal.throwIfAborted()
      return result
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}
