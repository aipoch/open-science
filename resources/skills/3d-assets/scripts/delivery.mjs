/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync, existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

// Inspect declarative loads. Exercise dynamic requests in the sandboxed preview as well.
export function checkEntry(html, parse = createRequire(import.meta.url)('parse5').parse) {
  let surface = false
  let script = false
  function checkURL(url) {
    if (url.trim() && !/^(?:data:|#)/i.test(url.trim()))
      throw new Error('External resource in scene')
  }
  function style(text) {
    if (/@import\b/i.test(text)) throw new Error('Inline all styles')
    for (const match of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) checkURL(match[1])
  }
  function visit(node) {
    const tag = node.tagName
    const attrs = Object.fromEntries((node.attrs ?? []).map((a) => [a.name, a.value]))
    if (
      ['base', 'iframe', 'object', 'embed'].includes(tag) ||
      attrs.srcset ||
      attrs['http-equiv']?.toLowerCase() === 'refresh'
    )
      throw new Error('Unsupported embedded resource')
    for (const key of ['src', 'href', 'poster', 'action', 'background'])
      if (attrs[key]) checkURL(attrs[key])
    if (attrs.style) style(attrs.style)
    if (tag === 'style') style(node.childNodes[0]?.value ?? '')
    if (tag === 'canvas' || tag === 'svg') surface = true
    if (
      tag === 'script' &&
      (!attrs.type ||
        ['module', 'text/javascript', 'application/javascript'].includes(attrs.type)) &&
      node.childNodes[0]?.value.trim()
    )
      script = true
    for (const child of node.childNodes ?? []) visit(child)
  }
  visit(parse(html))
  if (!surface || !script) throw new Error('Expected an inline scene script and canvas or SVG')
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
