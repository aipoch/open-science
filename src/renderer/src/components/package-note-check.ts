import {
  parsePackageNoteDestination,
  type PackageNotePage
} from '../../../shared/package-attachment'
import type { Reference } from './package-note-references'

export type NoteLocation = Pick<
  Reference,
  'from' | 'to' | 'line' | 'column' | 'image' | 'autolink'
> & { useLine?: number }
export type NoteFile = { detail: string; image: boolean }
export type NoteIssue = {
  path: string
  reason: 'absolute' | 'invalid' | 'missing' | 'case' | 'unsupported'
  locations: NoteLocation[]
}

export function matchReferences(refs: Reference[], files: readonly NoteFile[]): NoteIssue[] {
  const available = new Map(files.map(({ detail, image }) => [detail.normalize('NFC'), image]))
  const lower = new Set([...available.keys()].map((name) => name.toLowerCase()))
  const issues = new Map<string, NoteIssue>()
  const destinations = new Map<string, ReturnType<typeof parsePackageNoteDestination>>()
  function destination(path: string): ReturnType<typeof parsePackageNoteDestination> {
    if (!destinations.has(path)) destinations.set(path, parsePackageNoteDestination(path))
    return destinations.get(path)
  }
  for (const ref of refs) {
    // The HTML preview drops srcset when substituting a package image.
    if (ref.fallbackFor && destination(ref.fallbackFor)) continue
    const { path } = ref
    const target = destination(path)
    const name = target && 'name' in target ? target.name : undefined
    const reason = /^(?:file:|[a-z]:[\\/]|[\\/]|~[\\/])/i.test(path)
      ? 'absolute'
      : !name
        ? 'invalid'
        : !available.has(name)
          ? lower.has(name.toLowerCase())
            ? 'case'
            : 'missing'
          : ref.unsupported || (ref.image && !available.get(name))
            ? 'unsupported'
            : undefined
    if (!reason) continue
    const key = reason + ':' + (name ?? path)
    const issue: NoteIssue = issues.get(key) ?? { path, reason, locations: [] }
    const { from, to, line, column, image, autolink } = ref
    const location = { from, to, line, column, image, autolink }
    if (ref.useLines) {
      for (const useLine of ref.useLines) issue.locations.push({ ...location, useLine })
    } else issue.locations.push(location)
    issues.set(key, issue)
  }
  for (const { locations } of issues.values())
    locations.sort((a, b) => (a.useLine ?? a.line) - (b.useLine ?? b.line) || a.from - b.from)
  return [...issues.values()]
}

type NotePageRange = { page: PackageNotePage; from: number; to: number; line: number }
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
    const start = { page: original, from, line }
    chunks.push(text)
    from += text.length
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) line++
    return { ...start, to: from }
  })
  return { pages, text: chunks.join('') }
}

type Jump = { range: { from: number; to: number } } & (
  | { page?: undefined; split?: undefined }
  | { page: PackageNotePage; positions: number[]; split: boolean }
)
export function pageDiagnostics(
  issues: NoteIssue[],
  pages: NotePageRange[],
  offset: number
): {
  firstLine?: number
  warnings: NoteLocation[]
  locate: (location: NoteLocation) => Jump | undefined
} {
  const current = pages.find((p) => p.page.offset === offset)
  const warnings = new Map<number, NoteLocation>()
  for (const { locations } of issues) {
    for (const loc of locations) {
      if (pages.length && (!current || loc.from < current.from || loc.to > current.to)) continue
      const start = current?.from ?? 0
      // Several uses can point at the same definition. An image also works as a download.
      if (!warnings.has(loc.from) || loc.image)
        warnings.set(loc.from, { ...loc, from: loc.from - start, to: loc.to - start })
    }
  }
  function locate({ from, to }: NoteLocation): Jump | undefined {
    if (!pages.length) return { range: { from, to } }
    const index = pages.findIndex((p) => from >= p.from && from < p.to)
    if (index < 0) return
    const target = pages[index]
    const split = to > target.to
    return {
      range: { from: from - target.from, to: (split ? from : to) - target.from },
      page: target.page,
      positions: pages.slice(0, index + 1).map((p) => p.page.offset),
      split
    }
  }
  return { firstLine: current?.line, warnings: [...warnings.values()], locate }
}
