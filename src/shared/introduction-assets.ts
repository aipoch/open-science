// Portable contract shared by the editor, archive validator and case reader.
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
      !/[<>:"\\|?*\p{Cc}]|%(?:2f|5c|2e|00)/iu.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) &&
      utf8.encode(part).length <= 255
  )
}

export function validIntroductionAssets(
  files: readonly { path: string; size: number }[],
  format: 'md' | 'html'
): boolean {
  const names = new Set<string>()
  const directories = new Map<string, string>()
  for (const { path, size } of files) {
    const mime = introductionAssetMime(path)
    if (
      !mime ||
      (format === 'md' && !mime.startsWith('image/')) ||
      !path.includes('/') ||
      !validIntroductionPath(path) ||
      !Number.isSafeInteger(size) ||
      size < 1
    )
      return false
    const key = path.toLowerCase()
    if (names.has(key) || directories.has(key)) return false
    names.add(key)
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      const dir = path.slice(0, i)
      const lower = dir.toLowerCase()
      if (names.has(lower) || (directories.get(lower) ?? dir) !== dir) return false
      directories.set(lower, dir)
    }
  }
  return true
}
