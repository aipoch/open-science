import { globSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ARTIFACT_INSTRUCTIONS_TAG,
  SPECIALIST_IDENTITY_TAG
} from '../../shared/agent-context/primary-system'
import { CONTEXT_SEGMENTS } from './registry'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const textModules = import.meta.glob<Record<string, unknown>>(
  '../../shared/agent-context/**/*.ts',
  {
    eager: true
  }
)
const protocolTags = new Set<unknown>([ARTIFACT_INSTRUCTIONS_TAG, SPECIALIST_IDENTITY_TAG])

describe('context registry', () => {
  it('uses unique, namespaced ids', () => {
    const ids = CONTEXT_SEGMENTS.map(({ id }) => id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/)
  })

  it('records the four axes and inclusion condition for every segment', () => {
    for (const segment of CONTEXT_SEGMENTS) {
      expect(
        ['instructions', 'messages', 'tools', 'tool-results', 'side-channel'],
        segment.id
      ).toContain(segment.slot)
      expect(['static', 'session', 'turn', 'event'], segment.id).toContain(segment.lifetime)
      expect(['harness', 'host-app', 'user', 'tool', 'environment', 'model'], segment.id).toContain(
        segment.source
      )
      expect(['pushed', 'on-demand'], segment.id).toContain(segment.mode)
      expect(segment.when.trim(), segment.id).not.toBe('')
    }
  })

  it('registrations refer to exactly one exported value or one repository file', () => {
    const exported = new Set(Object.values(textModules).flatMap((module) => Object.values(module)))
    for (const { id, content, location } of CONTEXT_SEGMENTS) {
      expect(Number(content !== undefined) + Number(location !== undefined), id).toBe(1)
      if (location !== undefined) {
        const path = resolve(root, location)
        expect(isAbsolute(location), id).toBe(false)
        expect(relative(root, path).split(sep)[0], id).not.toBe('..')
        expect(statSync(path, { throwIfNoEntry: false })?.isFile(), id).toBe(true)
      } else {
        expect(exported.has(content), id).toBe(true)
        expect(typeof content === 'function' || Boolean(content?.trim()), id).toBe(true)
      }
    }
  })

  it('registers every shared context export except protocol tag identifiers', () => {
    const registered = new Set<unknown>(CONTEXT_SEGMENTS.map(({ content }) => content))
    for (const [path, module] of Object.entries(textModules)) {
      for (const [name, value] of Object.entries(module)) {
        if (protocolTags.has(value)) continue
        expect(registered.has(value), `${path}: ${name}`).toBe(true)
      }
    }
  })

  it('keeps tagged model-facing text within the registered source files', () => {
    const allowedFiles = new Set(
      CONTEXT_SEGMENTS.flatMap(({ location }) =>
        location === undefined ? [] : [resolve(root, location)]
      )
    )
    const files = globSync(
      [
        'src/{main,shared,renderer}/**/*.{ts,tsx,js,mjs,cjs,md}',
        'packages/*/src/**/*.{ts,tsx,js,mjs,cjs,md}'
      ],
      {
        cwd: root,
        exclude: ['**/*.{test,spec}.*', '**/__tests__/**', '**/fixtures/**']
      }
    )
    const unregistered = files
      .map((file) => file.split(sep).join('/'))
      .filter(
        (file) =>
          !file.startsWith('src/main/agent-context/') &&
          !file.startsWith('src/shared/agent-context/') &&
          !allowedFiles.has(resolve(root, file)) &&
          /<\/?open_science_/.test(readFileSync(resolve(root, file), 'utf8'))
      )
    expect(unregistered.sort()).toEqual([])
  })
})
