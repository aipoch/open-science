import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve as resolvePath, sep } from 'node:path'
import { expect, it } from 'vitest'
import { resolve } from './paths'

// Resource layers, lowest first. A module may import its own layer or any lower layer.
// Domain directories (caption, display, figure, table) share one layer and may import each other.
const layers: Array<{ name: string; dirs: string[] }> = [
  { name: 'shared', dirs: ['shared'] },
  { name: 'paint', dirs: ['paint'] },
  { name: 'domain', dirs: ['caption', 'display', 'figure', 'table'] },
  { name: 'runtime', dirs: ['runtime', '.'] }
]
const root = resolve('resources')
const toPosix = (path: string): string => path.split(sep).join('/')
const modules = (readdirSync(root, { recursive: true }) as string[])
  .map(toPosix)
  .filter((path) => path.endsWith('.mjs'))
const layerOf = (path: string): number => {
  const dir = path.includes('/') ? path.split('/')[0] : '.'
  const index = layers.findIndex((layer) => layer.dirs.includes(dir))
  if (index < 0) throw new Error(`${path} is outside every declared resource layer`)
  return index
}
const imports = (path: string): string[] =>
  [...readFileSync(join(root, path), 'utf8').matchAll(/(?:from|import\()\s*'(\.\.?\/[^']+)'/g)].map(
    (match) => toPosix(relative(root, resolvePath(dirname(join(root, path)), match[1])))
  )

it('places every resource module in a declared layer', () => {
  expect(modules.length).toBeGreaterThan(200)
  for (const path of modules) expect(() => layerOf(path), path).not.toThrow()
})

it('keeps resource imports pointing at the same or a lower layer', () => {
  const violations = modules.flatMap((path) =>
    imports(path)
      .filter((target) => !target.startsWith('..') && layerOf(target) > layerOf(path))
      .map((target) => `${path} -> ${target}`)
  )
  expect(violations).toEqual([])
})

it('keeps resources independent of package sources and tests', () => {
  const escapes = modules.flatMap((path) =>
    imports(path)
      .filter((target) => target.startsWith('..'))
      .map((target) => `${path} -> ${target}`)
  )
  expect(escapes).toEqual([])
})
