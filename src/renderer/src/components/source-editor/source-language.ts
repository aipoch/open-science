// File routing and write permissions belong to the host. Unknown formats are plain text.
const aliases = {
  md: 'markdown',
  markdown: 'markdown',
  html: 'html',
  htm: 'html',
  js: 'javascript',
  javascript: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  typescript: 'typescript',
  tsx: 'tsx',
  py: 'python',
  python: 'python',
  json: 'json',
  css: 'css',
  yml: 'yaml',
  yaml: 'yaml',
  xml: 'xml',
  sql: 'sql',
  r: 'r',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  shell: 'shell',
  powershell: 'powershell',
  ps1: 'powershell',
  toml: 'toml',
  ini: 'properties',
  properties: 'properties',
  tex: 'tex',
  latex: 'tex'
} as const
export type SourceLanguage = (typeof aliases)[keyof typeof aliases] | 'text' | 'skill'
export function sourceLanguage(name: string): SourceLanguage {
  const extension = name.split('.').pop()!.toLowerCase()
  return Object.hasOwn(aliases, extension) ? aliases[extension as keyof typeof aliases] : 'text'
}
export function supportsDiagnostics(language: SourceLanguage): boolean {
  return ['javascript', 'typescript', 'jsx', 'tsx', 'python', 'json'].includes(language)
}

export function readerLanguage(name: string, value: string): SourceLanguage {
  const language = sourceLanguage(name)
  if (language === 'text') return language
  const limit = 256 * 1024
  if (
    value.length > limit ||
    (value.length > limit / 3 && new TextEncoder().encode(value).byteLength > limit)
  )
    return 'text'
  return language
}
