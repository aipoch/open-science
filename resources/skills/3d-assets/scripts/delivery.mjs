/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync, existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Script } from 'node:vm'

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

export const offlinePolicy =
  "default-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; worker-src blob:"

// Validate the source the HTML parser actually exposes. Never run authored code here.
function checkScript(source, type) {
  try {
    if (type === 'module') {
      const { transformSync } = createRequire(import.meta.url)('esbuild')
      transformSync(source, { loader: 'js', format: 'esm', logLevel: 'silent' })
    } else {
      new Script(source)
    }
  } catch (cause) {
    if (cause.code === 'MODULE_NOT_FOUND') throw cause
    throw new Error('Invalid inline scene script. Check for an unescaped closing script tag.', {
      cause
    })
  }
}

// Inspect declarative loads and put the runtime policy before any authored scripts.
export function checkEntry(html, parse = createRequire(import.meta.url)('parse5').parse) {
  let surface = false
  let script = false
  function checkURL(url, allowFragment) {
    const value = url.trim()
    if (/^data:/i.test(value) || (allowFragment && value.startsWith('#'))) return
    throw new Error('External resource in scene')
  }
  function style(text) {
    if (/@import\b/i.test(text)) throw new Error('Inline all styles')
    for (const match of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi))
      checkURL(match[1], true)
  }
  function visit(node, active = true) {
    const tag = node.tagName
    if (['base', 'iframe', 'object', 'embed'].includes(tag))
      throw new Error('Unsupported embedded resource')
    // parse5 can expose both href and xlink:href with the same local name.
    for (const { name, value } of node.attrs ?? []) {
      const key = name.slice(name.lastIndexOf(':') + 1).toLowerCase()
      if (
        (key === 'srcset' && value) ||
        (key === 'http-equiv' && value.toLowerCase() === 'refresh')
      )
        throw new Error('Unsupported embedded resource')
      // A serialized blob URL cannot be reused in a fresh document.
      if (tag === 'script' && (key === 'src' || key === 'href'))
        throw new Error('Inline scene scripts before delivery')
      if (
        tag === 'link' &&
        key === 'href' &&
        node.attrs.some(
          (attr) => attr.name === 'rel' && /\b(?:stylesheet|modulepreload)\b/i.test(attr.value)
        )
      )
        throw new Error('Inline linked scripts and styles before delivery')
      if (['src', 'href', 'poster', 'action', 'background'].includes(key)) {
        const local =
          key === 'href' &&
          (node.namespaceURI === 'http://www.w3.org/2000/svg' || tag === 'a' || tag === 'area')
        checkURL(value, local)
      }
      if (key === 'style') style(value)
    }
    if (tag === 'style') style(node.childNodes[0]?.value ?? '')
    if (active && (tag === 'canvas' || tag === 'svg')) surface = true
    if (tag === 'script') {
      const type = node.attrs
        .find((attr) => attr.name === 'type')
        ?.value.trim()
        .toLowerCase()
      const source = node.childNodes[0]?.value
      if (
        (!type || ['module', 'text/javascript', 'application/javascript'].includes(type)) &&
        source?.trim()
      ) {
        if (!node.sourceCodeLocation?.endTag) throw new Error('Missing closing script tag')
        checkScript(source, type)
        if (active) script = true
      }
    }
    for (const child of node.childNodes ?? []) visit(child, active)
    // Check embedded resources without counting inert templates as the live scene.
    if (node.content) visit(node.content, false)
  }
  const document = parse(html, { sourceCodeLocationInfo: true })
  visit(document)
  if (!surface || !script) throw new Error('Expected an inline scene script and canvas or SVG')

  // parse5 synthesizes omitted html/head elements. Preserve the original markup and doctype.
  const root = document.childNodes.find((node) => node.tagName === 'html')
  const head = root.childNodes.find((node) => node.tagName === 'head')
  const doctype = document.childNodes.find((node) => node.nodeName === '#documentType')
  const offset =
    head.sourceCodeLocation?.startTag.endOffset ??
    root.sourceCodeLocation?.startTag.endOffset ??
    doctype?.sourceCodeLocation?.endOffset ??
    0
  const meta = '<meta http-equiv="Content-Security-Policy" content="' + offlinePolicy + '">'
  return html.startsWith(meta, offset) ? html : html.slice(0, offset) + meta + html.slice(offset)
}

// Keep the receipt with the editable source. Never overwrite a divergent build.
export function stageDelivery(directory, output, plan) {
  const receipt = {
    labId: plan.labId,
    entry: 'scene.html',
    bytes: output.bytes,
    sha256: output.sha256,
    planSha256: sha256(JSON.stringify(plan))
  }
  if (
    output.planSha256 !== receipt.planSha256 ||
    Buffer.byteLength(output.entry) !== receipt.bytes ||
    sha256(output.entry) !== receipt.sha256
  )
    throw new Error('Entry changed after assembly')
  const files = [
    [receipt.entry, output.entry],
    ['delivery.json', JSON.stringify(receipt, null, 2) + '\n']
  ]
  mkdirSync(directory, { recursive: true })
  if (!lstatSync(directory).isDirectory()) throw new Error('Use an ordinary output directory')
  for (const [name, body] of files) {
    const path = join(directory, name)
    if (existsSync(path) && (!lstatSync(path).isFile() || readFileSync(path, 'utf8') !== body))
      throw new Error('Keep existing edits and build in a fresh directory: ' + name)
  }
  for (const [name, body] of files) {
    const path = join(directory, name)
    if (!existsSync(path)) writeFileSync(path, body, { flag: 'wx' })
    if (readFileSync(path, 'utf8') !== body) throw new Error('Delivery mismatch: ' + name)
  }
  return receipt
}
