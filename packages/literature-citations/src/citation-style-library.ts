import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CitationStyleError } from './errors.js'

import { SaxesParser } from 'saxes'
import { createEngine } from 'citeme-engine-wasm'

import {
  LITERATURE_CITATION_STYLES,
  LITERATURE_CSL_MAX_BYTES,
  type LiteratureCitationStyleView
} from './contracts.js'

const CSL_NAMESPACE = 'http://purl.org/net/xbiblio/csl'
const CUSTOM_STYLE_ID = /^custom:([a-f0-9]{64})$/u
const require = createRequire(import.meta.url)

type CitationStyleSource = LiteratureCitationStyleView &
  Readonly<{ content: string; canonicalId: string }>

const citationResourceDirectory = (): string =>
  fileURLToPath(new URL('../resources/', import.meta.url))

const normalizeXmlText = (value: string): string => value.replace(/\s+/gu, ' ').trim()

const parseCitationStyle = (
  content: string,
  id: string,
  source: LiteratureCitationStyleView['source']
): CitationStyleSource => {
  if (Buffer.byteLength(content, 'utf8') > LITERATURE_CSL_MAX_BYTES) {
    throw new CitationStyleError('csl-file-too-large', 'The CSL file must be 1 MB or smaller.')
  }

  let depth = 0
  let infoDepth = -1
  let rootSeen = false
  let dependent = false
  let citation = false
  let bibliography = false
  const macros = new Set<string>()
  const macroReferences = new Set<string>()
  let capture: 'id' | 'rights' | 'summary' | 'title' | undefined
  const captured = { id: '', rights: '', summary: '', title: '' }
  const parser = new SaxesParser({ xmlns: true })

  parser.on('error', () => {
    throw new CitationStyleError('csl-invalid-xml', 'The selected file is not valid CSL XML.')
  })
  parser.on('doctype', () => {
    throw new CitationStyleError(
      'csl-unsupported-doctype',
      'CSL files with a document type declaration are not supported.'
    )
  })
  parser.on('opentag', (tag) => {
    depth += 1
    if (depth === 1) {
      const version = Object.values(tag.attributes).find(
        (attribute) => attribute.local === 'version' && attribute.prefix === ''
      )?.value
      if (
        tag.local !== 'style' ||
        tag.uri !== CSL_NAMESPACE ||
        !/^1\.0(?:\.\d+)?$/u.test(version ?? '')
      ) {
        throw new CitationStyleError(
          'csl-unsupported-style',
          'The selected file must be an independent CSL 1.0 style.'
        )
      }
      rootSeen = true
      return
    }
    if (tag.uri !== CSL_NAMESPACE) return
    const attributes = Object.values(tag.attributes).filter((attribute) => attribute.prefix === '')
    const macroReference = attributes.find((attribute) => attribute.local === 'macro')?.value
    if (macroReference !== undefined) macroReferences.add(macroReference)
    if (depth === 2) {
      if (tag.local === 'citation') citation = true
      if (tag.local === 'bibliography') bibliography = true
      if (tag.local === 'macro') {
        const name = attributes.find((attribute) => attribute.local === 'name')?.value
        if (name !== undefined) macros.add(name)
      }
    }
    if (tag.local === 'info' && depth === 2) {
      infoDepth = depth
      return
    }
    if (infoDepth < 0 || depth !== infoDepth + 1) return
    if (tag.local === 'link') {
      const relation = Object.values(tag.attributes).find(
        (attribute) => attribute.local === 'rel' && attribute.prefix === ''
      )?.value
      if (relation === 'independent-parent') dependent = true
      return
    }
    if (
      tag.local === 'title' ||
      tag.local === 'id' ||
      tag.local === 'summary' ||
      tag.local === 'rights'
    ) {
      capture = tag.local
    }
  })
  const captureText = (text: string): void => {
    if (capture) captured[capture] += text
  }
  parser.on('text', captureText)
  parser.on('cdata', captureText)
  parser.on('closetag', () => {
    if (capture && depth === infoDepth + 1) capture = undefined
    if (depth === infoDepth) infoDepth = -1
    depth -= 1
  })

  try {
    parser.write(content).close()
  } catch (error) {
    if (error instanceof CitationStyleError) throw error
    throw new CitationStyleError('csl-invalid-xml', 'The selected file is not valid CSL XML.')
  }

  const title = normalizeXmlText(captured.title)
  const canonicalId = normalizeXmlText(captured.id)
  if (!rootSeen || !title || !canonicalId) {
    throw new CitationStyleError(
      'csl-missing-metadata',
      'The CSL style must include a title and an id.'
    )
  }
  if (dependent) {
    throw new CitationStyleError(
      'csl-dependent-style',
      'Dependent CSL styles are not supported yet. Import an independent style.'
    )
  }

  for (const name of macroReferences) {
    if (!macros.has(name))
      throw new CitationStyleError(
        'csl-undefined-macro',
        `The CSL style references an undefined macro: ${name}`,
        { macro: name }
      )
  }
  if (!citation || !bibliography) {
    throw new CitationStyleError(
      'csl-missing-sections',
      'Open-Science requires CSL styles with both citation and bibliography sections.'
    )
  }

  return {
    id,
    title,
    source,
    canonicalId,
    ...(normalizeXmlText(captured.summary) ? { summary: normalizeXmlText(captured.summary) } : {}),
    ...(normalizeXmlText(captured.rights) ? { rights: normalizeXmlText(captured.rights) } : {}),
    content
  }
}

class LiteratureCitationStyleLibrary {
  private builtInSourcesPromise: Promise<CitationStyleSource[]> | undefined

  private currentRevision = 0
  private teamDirectory: string | null = null

  get revision(): number {
    const directory = this.getTeamStylesDir()
    if (directory !== this.teamDirectory) {
      this.teamDirectory = directory
      this.invalidateTeamStyles()
    }
    return this.currentRevision
  }

  constructor(
    private readonly customDirectory: string,
    { getTeamStylesDir = () => null }: { getTeamStylesDir?: () => string | null } = {}
  ) {
    this.getTeamStylesDir = getTeamStylesDir
  }

  private readonly getTeamStylesDir: () => string | null

  invalidateTeamStyles(): void {
    this.currentRevision += 1
  }

  private customPath(styleId: string): string {
    const digest = CUSTOM_STYLE_ID.exec(styleId)?.[1]
    if (!digest) throw new Error('Only imported CSL styles can be deleted.')
    return join(this.customDirectory, `${digest}.csl`)
  }

  private async builtInSources(): Promise<CitationStyleSource[]> {
    const directory = citationResourceDirectory()
    this.builtInSourcesPromise ??= Promise.all(
      LITERATURE_CITATION_STYLES.map(async (styleId) =>
        parseCitationStyle(
          await readFile(join(directory, `${styleId}.csl`), 'utf8'),
          styleId,
          'built-in'
        )
      )
    ).catch((error) => {
      this.builtInSourcesPromise = undefined
      throw error
    })
    return this.builtInSourcesPromise
  }

  private async directorySources(
    directory: string,
    source: 'custom' | 'team'
  ): Promise<CitationStyleSource[]> {
    const entries = await readdir(directory, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || source === 'team') return []
        throw error
      }
    )
    const styles = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.csl'))
        .map(async (entry) => {
          const namedDigest = /^[a-f0-9]{64}(?=\.csl$)/u.exec(entry.name)?.[0]
          if (source === 'custom' && !namedDigest) return undefined
          try {
            const path = join(directory, entry.name)
            if ((await stat(path)).size > LITERATURE_CSL_MAX_BYTES) return undefined
            const content = await readFile(path)
            const digest = createHash('sha256').update(content).digest('hex')
            if (namedDigest && namedDigest !== digest) return undefined
            return parseCitationStyle(
              new TextDecoder('utf-8', { fatal: true }).decode(content),
              `${source}:${digest}`,
              source
            )
          } catch {
            return undefined
          }
        })
    )
    const unique = new Map(styles.flatMap((style) => (style ? [[style.id, style]] : [])))
    return [...unique.values()].sort(
      (a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id)
    )
  }

  async sources(): Promise<CitationStyleSource[]> {
    const directory = this.getTeamStylesDir()
    const [builtIn, team, custom] = await Promise.all([
      this.builtInSources(),
      directory ? this.directorySources(directory, 'team') : [],
      this.directorySources(this.customDirectory, 'custom')
    ])
    return [...builtIn, ...(directory === this.getTeamStylesDir() ? team : []), ...custom]
  }

  async list(): Promise<LiteratureCitationStyleView[]> {
    return (await this.sources()).map(({ id, rights, source, summary, title }) => ({
      id,
      rights,
      source,
      summary,
      title
    }))
  }

  async import(content: string): Promise<string> {
    return this.save(content)
  }

  async importTeamCopy(content: string, signal: AbortSignal): Promise<string> {
    return this.save(content, signal)
  }

  private async save(content: string, teamCopySignal?: AbortSignal): Promise<string> {
    teamCopySignal?.throwIfAborted()
    const digest = createHash('sha256').update(content).digest('hex')
    const styleId = `custom:${digest}`
    const { canonicalId } = parseCitationStyle(content, styleId, 'custom')
    const directory = this.getTeamStylesDir()
    if (directory && !teamCopySignal) {
      const teamStyles = await this.directorySources(directory, 'team')
      if (
        directory === this.getTeamStylesDir() &&
        teamStyles.some((style) => style.canonicalId === canonicalId)
      )
        throw new Error('This CSL style is managed by the team.')
    }
    const engine = await createEngine(
      await readFile(require.resolve('citeme-engine-wasm/pkg/citeme_engine_wasm_bg.wasm'))
    )
    try {
      engine.loadStyle(styleId, content)
    } catch {
      throw new CitationStyleError('csl-invalid-xml', 'The selected file is not valid CSL XML.')
    } finally {
      engine.free()
    }
    await mkdir(this.customDirectory, { recursive: true })
    const path = this.customPath(styleId)
    const existing = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    teamCopySignal?.throwIfAborted()
    if (existing?.equals(Buffer.from(content, 'utf8'))) {
      this.currentRevision += 1
      return styleId
    }
    // Publish complete bytes, including when reimport repairs a damaged content-addressed file.
    const temporaryPath = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporaryPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      teamCopySignal?.throwIfAborted()
      await rename(temporaryPath, path)
    } finally {
      await rm(temporaryPath, { force: true })
    }
    this.currentRevision += 1
    return styleId
  }

  async delete(styleId: string): Promise<void> {
    await unlink(this.customPath(styleId)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    this.currentRevision += 1
  }
}

export { LiteratureCitationStyleLibrary, citationResourceDirectory, parseCitationStyle }
export type { CitationStyleSource }
