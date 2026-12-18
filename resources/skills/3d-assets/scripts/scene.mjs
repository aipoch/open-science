/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const assets = fileURLToPath(new URL('../assets/', import.meta.url))
const groups = ['floor', 'walnut', 'meadow']
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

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
  for (const row of evidence.values()) {
    if (
      !['paper', 'courses', 'figure', 'reference', 'notebook'].includes(row.section) ||
      !row.title?.trim() ||
      !row.source?.trim() ||
      !(row.text?.trim() || row.media || row.table?.length)
    )
      throw new Error('Incomplete evidence: ' + row.id)
    if (
      row.table &&
      (!Array.isArray(row.table) ||
        !row.table[0]?.length ||
        row.table.some(
          (cells) =>
            !Array.isArray(cells) ||
            cells.length !== row.table[0].length ||
            cells.some(
              (cell) => cell !== null && typeof cell !== 'string' && !Number.isFinite(cell)
            )
        ))
    )
      throw new Error('Expected rectangular display rows: ' + row.id)
    if (
      row.media &&
      !/^data:(?:image\/(?:png|jpeg|webp)|video\/(?:mp4|webm));base64,/.test(row.media)
    )
      throw new Error('Expected an embedded image or video: ' + row.id)
  }
  for (const station of stations.values()) {
    if (
      !views.get(station.view)?.targets.includes(station.object) ||
      !evidence.has(station.evidence)
    )
      throw new Error('Unresolved station: ' + station.id)
  }
  if (previous) {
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
export function assemble({ html, plan, previous, labels, credits = [] }) {
  checkScene(plan, previous)
  const slot = '<!-- science:reader -->'
  if (
    html.split(slot).length !== 2 ||
    /\bid\s*=\s*["']science-(evidence|reader-style)["']/i.test(html) ||
    !/<\/body\s*>/i.test(html.split(slot)[1])
  )
    throw new Error('Expected one empty reader slot')
  const data = JSON.stringify({
    labels,
    credits,
    evidence: plan.evidence.map(({ id, section, title, source, text, media, table }) => ({
      id,
      section,
      title,
      source,
      text,
      media,
      table
    }))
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
  const entry = html.replace(slot, () => tags)
  return { entry, bytes: Buffer.byteLength(entry), sha256: sha256(entry) }
}

// Bundle an authored browser entry with explicitly selected embedded resources.
export async function bundleScene(esbuild, entry, resources = {}) {
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    write: false,
    minify: true,
    legalComments: 'inline'
  })
  if (result.outputFiles.length !== 1)
    throw new Error('Inline styles and external assets before delivery')
  const data = JSON.stringify(resources).replaceAll('<', '\\u003c')
  return (
    '<script id="scene-resources" type="application/json">' +
    data +
    '</script><script>' +
    result.outputFiles[0].text +
    '</script>'
  )
}

export function previewFrame(entry) {
  const policy =
    "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; worker-src blob:; base-uri 'none'; form-action 'none'"
  const source = entry.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  return (
    '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    policy +
    '"><style>body{margin:0}iframe{width:100vw;height:100dvh;border:0;display:block}</style><iframe title="Scene" sandbox="allow-scripts" srcdoc="' +
    source +
    '"></iframe>'
  )
}
