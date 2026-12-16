import {
  parsePackageNoteDestination,
  type PackageNotePage
} from '../../../shared/package-attachment'
import type { Reference } from './package-note-references'

export type NoteIssue = {
  path: string
  reason: 'absolute' | 'invalid' | 'missing' | 'case' | 'unsupported'
  locations: Reference[]
}

export function matchReferences(refs: Reference[], names: string[]): NoteIssue[] {
  const available = new Set(names.map((name) => name.normalize('NFC')))
  const lower = new Set([...available].map((name) => name.toLowerCase()))
  const issues = new Map<string, NoteIssue>()
  for (const ref of refs) {
    // The HTML preview drops srcset when substituting a package image.
    if (ref.fallbackFor && parsePackageNoteDestination(ref.fallbackFor)) continue
    const { path } = ref
    const target = parsePackageNoteDestination(path)
    const name = target && 'name' in target ? target.name : undefined
    const reason = /^(?:file:|[a-z]:[\\/]|[\\/]|~[\\/])/i.test(path)
      ? 'absolute'
      : !name
        ? 'invalid'
        : !available.has(name)
          ? lower.has(name.toLowerCase())
            ? 'case'
            : 'missing'
          : ref.unsupported
            ? 'unsupported'
            : undefined
    if (!reason) continue
    const key = reason + ':' + (name ?? path)
    const issue: NoteIssue = issues.get(key) ?? { path, reason, locations: [] }
    issue.locations.push(ref)
    issues.set(key, issue)
  }
  return [...issues.values()]
}

export type NotePageRange = { offset: number; from: number; to: number; line: number }
export function pageDocument(
  source: PackageNotePage[],
  edits: PackageNotePage[] = []
): { pages: NotePageRange[]; text: string } {
  const edited = new Map(edits.map((page) => [page.offset, page]))
  let from = 0,
    line = 1
  const chunks: string[] = []
  const current = source.map((page) => edited.get(page.offset) ?? page)
  const pages = source.map((original, index) => {
    const page = current[index]
    if (page.end !== original.end) throw new Error('Introduction page changed')
    // A page may end between CR and LF. Keep the LF on the next page so
    // CodeMirror offsets on that page still include its leading line break.
    const chunk =
      page.text.endsWith('\r') && current[index + 1]?.text.startsWith('\n')
        ? page.text.slice(0, -1)
        : page.text
    const text = chunk.replace(/\r\n?/g, '\n')
    const start = { offset: original.offset, from, line }
    chunks.push(text)
    from += text.length
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) line++
    return { ...start, to: from }
  })
  return { pages, text: chunks.join('') }
}
