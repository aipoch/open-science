/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { checkEntry, sha256 } from './delivery.mjs'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const assets = fileURLToPath(new URL('../assets/', import.meta.url))
const groups = ['floor', 'walnut', 'meadow']

export function materials(selected, target) {
  const files = {}
  const credits = []
  const missing = []
  for (const group of new Set(selected)) {
    if (!groups.includes(group)) throw new Error('Unknown material: ' + group)
    const root = join(assets, group)
    for (const name of readdirSync(root).sort()) {
      const data = readFileSync(join(root, name))
      if (name === 'SOURCES.txt') credits.push(data.toString())
      else files[group + '/' + name] = 'data:image/webp;base64,' + data.toString('base64')
      if (!target) continue
      const dir = resolve(target, group)
      const path = join(dir, name)
      for (const parent of [target, dir]) {
        if (existsSync(parent) && !lstatSync(parent).isDirectory())
          throw new Error('Expected an ordinary directory: ' + parent)
      }
      if (!existsSync(path)) missing.push({ dir, path, data })
      else if (!lstatSync(path).isFile() || !readFileSync(path).equals(data))
        throw new Error('Preserve local edits: ' + path)
    }
  }
  for (const { dir, path, data } of missing) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, data, { flag: 'wx' })
  }
  return { files, credits }
}

function index(items, label) {
  const rows = new Map()
  for (const item of items) {
    if (!item.id?.trim() || item.id.trim() !== item.id || rows.has(item.id))
      throw new Error('Invalid or duplicate ' + label + ' ID')
    rows.set(item.id, item)
  }
  return rows
}

const words = (value) => typeof value === 'string' && value.trim()
function displayPage({ title, text, code, media, table, cues }) {
  if (
    !words(title) ||
    !(words(text) || words(code) || media || table?.length) ||
    (text != null && !words(text)) ||
    (code != null && !words(code))
  )
    throw new Error('Incomplete evidence page')
  if (
    table &&
    (!Array.isArray(table) ||
      !table[0]?.length ||
      table.some(
        (cells) =>
          !Array.isArray(cells) ||
          cells.length !== table[0].length ||
          cells.some((cell) => cell !== null && typeof cell !== 'string' && !Number.isFinite(cell))
      ))
  )
    throw new Error('Expected rectangular display rows')
  if (
    media != null &&
    (!words(media) ||
      media.slice(media.indexOf(',') + 1).length % 4 !== 0 ||
      !/^data:(?:image\/(?:png|jpeg|webp)|video\/(?:mp4|webm));base64,[A-Za-z0-9+/]+={0,2}$/.test(
        media
      ))
  )
    throw new Error('Expected an embedded image or video')
  if (
    cues &&
    (!media?.startsWith('data:video/') ||
      cues.some((c) => !words(c.title) || !Number.isFinite(c.seconds) || c.seconds < 0))
  )
    throw new Error('Invalid video cue')
  return {
    title,
    text,
    code,
    table,
    media,
    cues: cues?.map((c) => ({ title: c.title, seconds: c.seconds }))
  }
}

function displayRecord(row) {
  const { id, title, section, source, links } = row
  if (row.pages) {
    if (!Array.isArray(row.pages) || !row.pages.length) throw new Error('Missing pages')
    return { id, title, section, source, links, pages: row.pages.map(displayPage) }
  }
  return { id, section, source, links, ...displayPage(row) }
}

function binding(plan, row) {
  const source = plan.sources?.find((item) => item.id === row.sourceId)
  return [row.source, row.sourceId, source?.versionId, source?.locator, row.section]
}

export function checkScene(plan, previous) {
  const objects = index(plan.objects, 'object')
  const views = index(plan.views, 'view')
  const evidence = index(plan.evidence, 'evidence')
  const stations = index(plan.stations, 'station')
  const visible = new Set()
  for (const view of views.values()) {
    if (!Array.isArray(view.targets) || !view.targets.length)
      throw new Error('Empty view: ' + view.id)
    for (const target of view.targets) {
      if (!objects.has(target)) throw new Error('Unknown object: ' + target)
      visible.add(target)
    }
  }
  if (!views.get(plan.entrance)?.targets.includes(plan.subject) || visible.size !== objects.size)
    throw new Error('Frame the subject at entry and cover every object')
  if (previous && previous.labId !== plan.labId) throw new Error('Different lab identity')
  const sources = index(plan.sources ?? [], 'source')
  if (plan.sources && !words(plan.labId)) throw new Error('Missing lab identity')
  for (const record of sources.values()) {
    if (!words(record.versionId) || !words(record.locator))
      throw new Error('Missing source Version or locator')
  }
  for (const row of evidence.values()) {
    if (
      !['paper', 'courses', 'figure', 'reference', 'notebook'].includes(row.section) ||
      !words(row.title) ||
      !words(row.source)
    )
      throw new Error('Incomplete evidence: ' + row.id)
    if ((plan.labId || plan.sources || row.sourceId) && !sources.has(row.sourceId))
      throw new Error('Unknown source: ' + row.id)
    if (row.links && (!Array.isArray(row.links) || row.links.some((id) => !evidence.has(id))))
      throw new Error('Unknown evidence link: ' + row.id)
    displayRecord(row)
  }
  for (const station of stations.values()) {
    if (
      !views.get(station.view)?.targets.includes(station.object) ||
      !evidence.has(station.evidence)
    )
      throw new Error('Unresolved station: ' + station.id)
  }
  if (previous) {
    for (const row of previous.evidence) {
      const next = evidence.get(row.id)
      if (
        next &&
        JSON.stringify(binding(previous, row)) !== JSON.stringify(binding(plan, next)) &&
        !words(plan.corrections?.evidence?.[row.id])
      )
        throw new Error('Unexplained evidence change: ' + row.id)
    }
    for (const old of previous.stations) {
      const next = stations.get(old.id)
      if (
        next &&
        ['object', 'view', 'evidence'].some((key) => next[key] !== old[key]) &&
        !words(plan.corrections?.stations?.[old.id])
      )
        throw new Error('Unexplained station change: ' + old.id)
    }
    for (const [key, rows] of Object.entries({ objects, views, stations, evidence })) {
      for (const { id } of previous[key]) {
        if (!rows.has(id) && !plan.retired?.[key]?.[id]?.trim())
          throw new Error('Unexplained removal: ' + key + '/' + id)
      }
    }
  }
}

// Only the explicitly selected evidence goes into the public HTML. Never serialize the
// full authoring plan, archive, source paths or previous revision into the output.
export function assemble({ html, plan, previous, labels, credits = [], parse }) {
  checkScene(plan, previous)
  const slot = '<!-- science:reader -->'
  const end = '<!-- /science:reader -->'
  const [before, after, ...extra] = html.split(slot)
  if (after === undefined || extra.length || before.includes(end) || after.split(end).length > 2)
    throw new Error('Expected one reader slot')
  let tail = after
  if (after.includes(end)) {
    const [block, rest] = after.split(end)
    const checksum = block.slice(0, 73)
    if (checksum !== '<!-- ' + sha256(block.slice(73)) + ' -->')
      throw new Error('Preserve local reader edits')
    tail = rest
  }
  if (
    !/^\s*<\/body\s*>/i.test(tail) ||
    /\bid\s*=\s*["']science-(evidence|reader-style)["']/i.test(before)
  )
    throw new Error('Place one reader slot at the end of the body')
  checkEntry(before + tail, parse)
  if (Object.values(labels ?? {}).some((x) => !words(x)) || !credits.every(words))
    throw new Error('Use display strings')
  const data = JSON.stringify({
    labels,
    credits,
    evidence: plan.evidence.map(displayRecord)
  }).replaceAll('<', '\\u003c')
  const code = readFileSync(join(assets, 'reader.js'), 'utf8')
  const css = readFileSync(join(assets, 'reader.css'), 'utf8')
  const tags =
    '<script id="science-evidence" type="application/json">' +
    data +
    '</script>' +
    (plan.evidence.length
      ? '<template id="science-reader-style"><style>' +
        css +
        '</style></template><script>' +
        code +
        '</script>'
      : '')
  const entry = before + slot + '<!-- ' + sha256(tags) + ' -->' + tags + end + tail
  return {
    entry,
    planSha256: sha256(JSON.stringify(plan)),
    bytes: Buffer.byteLength(entry),
    sha256: sha256(entry)
  }
}

// Bundle an authored browser entry with explicitly selected embedded resources.
export async function bundleScene(esbuild, entry, resources = {}) {
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    supported: { 'inline-script': true },
    write: false,
    minify: true,
    legalComments: 'inline'
  })
  if (result.outputFiles.length !== 1)
    throw new Error('Inline styles and external assets before delivery')
  // A caller-supplied bundler must preserve the HTML script boundary.
  const code = result.outputFiles[0].text
  if (/<\/script(?=[\t\n\f\r />])/i.test(code))
    throw new Error('Unsafe closing script tag in scene bundle')
  const data = JSON.stringify(resources).replaceAll('<', '\\u003c')
  return (
    '<script id="scene-resources" type="application/json">' +
    data +
    '</script><script>' +
    code +
    '</script>'
  )
}

export function previewFrame(entry) {
  const policy =
    "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; worker-src blob:; base-uri 'none'; form-action 'none'"
  // Surface runtime failures to the preview host without relaxing the iframe sandbox.
  const diagnostics = `<script>(()=>{
    const report = () => parent.postMessage('science-preview-failed','*')
    for (const type of ['error','unhandledrejection','securitypolicyviolation']) addEventListener(type, report, true)})()
  </script>`
  const source = entry
    .replace(/^(?:\s*<!doctype[^>]*>)?/i, (tag) => tag + diagnostics)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
  return (
    '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    policy +
    '"><script>addEventListener("message", e=>{if(e.source===frames[0]&&e.data==="science-preview-failed") document.documentElement.dataset.preview="failed"})</script><style>body{margin:0}iframe{width:100vw;height:100dvh;border:0;display:block}</style><iframe title="Scene" sandbox="allow-scripts" srcdoc="' +
    source +
    '"></iframe>'
  )
}

// Embed only the requested species and its notices.
export function vegetation(species) {
  if (!['ash', 'monstera', 'strelitzia'].includes(species)) throw new Error('Unknown species')
  const tree = species === 'ash'
  const dir = join(assets, tree ? 'trees' : 'plants')
  const credits = ['SOURCES.txt', tree ? 'LICENSE.txt' : 'ProcThreeTree-LICENSE.txt'].map((file) =>
    readFileSync(join(dir, file), 'utf8')
  )
  const packed = JSON.parse(readFileSync(join(dir, species + '.json'), 'utf8'))
  const leaf = tree
    ? undefined
    : 'data:image/webp;base64,' + readFileSync(join(dir, 'leaf.webp')).toString('base64')
  return { packed, leaf, credits }
}
