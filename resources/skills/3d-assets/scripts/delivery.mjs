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
      if (['src', 'href', 'poster', 'action', 'background'].includes(key)) checkURL(value)
      if (key === 'style') style(value)
    }
    if (tag === 'style') style(node.childNodes[0]?.value ?? '')
    if (active && (tag === 'canvas' || tag === 'svg')) surface = true
    const type = node.attrs?.find((attr) => attr.name === 'type')?.value
    if (
      active &&
      tag === 'script' &&
      (!type || ['module', 'text/javascript', 'application/javascript'].includes(type)) &&
      node.childNodes[0]?.value.trim()
    )
      script = true
    for (const child of node.childNodes ?? []) visit(child, active)
    // Check embedded resources without counting inert templates as the live scene.
    if (node.content) visit(node.content, false)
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
