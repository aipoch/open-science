import { execFileSync, spawnSync } from 'node:child_process'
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
      const slots = typeof segment.slot === 'string' ? [segment.slot] : segment.slot
      expect(new Set(slots).size, segment.id).toBe(slots.length)
      expect(slots.length, segment.id).toBeGreaterThan(0)
      for (const slot of slots) {
        expect(
          ['instructions', 'messages', 'tools', 'tool-results', 'side-channel'],
          segment.id
        ).toContain(slot)
      }
      expect(['static', 'session', 'turn', 'event'], segment.id).toContain(segment.lifetime)
      expect(['harness', 'host-app', 'user', 'tool', 'environment', 'model'], segment.id).toContain(
        segment.source
      )
      expect(['pushed', 'on-demand'], segment.id).toContain(segment.mode)
      expect(segment.when.trim(), segment.id).not.toBe('')
    }
  })

  it('registers only content exported by the shared text modules', () => {
    const exported = new Set(Object.values(textModules).flatMap((module) => Object.values(module)))
    for (const segment of CONTEXT_SEGMENTS) {
      const { id, content } = segment
      expect(segment, id).not.toHaveProperty('location')
      expect(exported.has(content), id).toBe(true)
      expect(protocolTags.has(content), id).toBe(false)
      expect(typeof content === 'function' || Boolean(content?.trim()), id).toBe(true)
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

  it('keeps newly added tagged source text in the shared context directory', ({ skip }) => {
    const { BASE_SHA, HEAD_SHA, GITHUB_BASE_REF, GITHUB_EVENT_NAME } = process.env
    const baseRef = BASE_SHA || `origin/${GITHUB_BASE_REF || 'main'}`
    const options = { cwd: root, encoding: 'utf8' as const }
    const mergeBase = spawnSync('git', ['merge-base', baseRef, HEAD_SHA || 'HEAD'], options)
    if (mergeBase.status !== 0) {
      if (
        BASE_SHA ||
        HEAD_SHA ||
        GITHUB_BASE_REF ||
        GITHUB_EVENT_NAME === 'pull_request' ||
        GITHUB_EVENT_NAME === 'merge_group'
      ) {
        throw new Error(
          `Could not compare Agent Context against ${baseRef}: ${mergeBase.error ?? mergeBase.stderr.trim()}`
        )
      }
      return skip(`No Git merge base for ${baseRef}. Set BASE_SHA to run the tagged source check.`)
    }
    const patch = execFileSync(
      'git',
      [
        'diff',
        '--unified=0',
        '--find-renames',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        mergeBase.stdout.trim(),
        ...(HEAD_SHA ? [HEAD_SHA] : []),
        '--',
        'src/',
        ':(glob)packages/*/src/**',
        ':(exclude)src/shared/agent-context/',
        ':(glob,exclude)**/*.test.*',
        ':(glob,exclude)**/*.spec.*',
        ':(glob,exclude)**/__tests__/**',
        ':(glob,exclude)**/fixtures/**'
      ],
      { ...options, maxBuffer: 16 * 1024 * 1024 }
    )
    const violations = new Set<string>()
    let file = ''
    for (const line of patch.split('\n')) {
      if (line.startsWith('diff --git ')) file = ''
      else if (!file && line.startsWith('+++ ')) file = line.slice(4)
      else if (line.startsWith('+') && /<\/?open_science_/.test(line)) violations.add(file)
    }
    expect([...violations]).toEqual([])
  })
})
