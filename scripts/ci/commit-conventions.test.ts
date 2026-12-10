import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  allowedTypes,
  formatCommitSubjectViolations,
  subjectPattern,
  validateCommitSubject
} from './commit-conventions.mjs'

describe('commit subject conventions', () => {
  it('accepts valid conventional commit subjects', () => {
    const valid = [
      'feat(projects): add sidebar filter',
      'fix(notebook): prevent kernel startup timeout',
      'ci(review): unify automated AI reviews',
      'feat(api)!: remove legacy session endpoint',
      'fix(macOS): detect user-installed CRAN R on Windows',
      'chore(release): bump version'
    ]
    for (const subject of valid) expect(subjectPattern.test(subject), subject).toBe(true)
  })

  it('rejects subjects that do not follow the convention', () => {
    const invalid = [
      'feat: add sidebar filter',
      'feat(projects) add sidebar filter',
      'feat(projects): Add sidebar filter',
      'Feature(projects): add sidebar filter',
      'feat(Projects): add sidebar filter',
      'feat(): add sidebar filter',
      'feat(projects):add sidebar filter',
      'feat(projects): ',
      'feat(projects): add sidebar filter\nextra line'
    ]
    for (const subject of invalid) expect(subjectPattern.test(subject), subject).toBe(false)
  })

  it('exposes the same type prefixes documented for branches and commits', () => {
    expect(allowedTypes).toEqual([
      'feat',
      'fix',
      'docs',
      'style',
      'refactor',
      'perf',
      'test',
      'build',
      'ci',
      'chore',
      'revert'
    ])
  })
})

describe('validateCommitSubject', () => {
  it('returns no violations for a valid subject', () => {
    expect(validateCommitSubject('feat(projects): add sidebar filter')).toEqual([])
  })

  it('flags a subject that does not match the convention', () => {
    expect(validateCommitSubject('feat: add sidebar filter')).toEqual([
      { kind: 'commit', subject: 'feat: add sidebar filter' }
    ])
  })

  it('flags a breaking change subject without a BREAKING CHANGE footer', () => {
    const subject = 'feat(api)!: remove legacy session endpoint'
    expect(validateCommitSubject(subject, `${subject}\n\nplain body`)).toEqual([
      { kind: 'breaking-change-footer', subject }
    ])
  })

  it('accepts a breaking change subject with a BREAKING CHANGE footer', () => {
    const subject = 'feat(api)!: remove legacy session endpoint'
    expect(
      validateCommitSubject(subject, `${subject}\n\nBREAKING CHANGE: remove the endpoint`)
    ).toEqual([])
  })
})

describe('formatCommitSubjectViolations', () => {
  it('describes the allowed types in the subject error', () => {
    const lines = formatCommitSubjectViolations([
      { kind: 'commit', subject: 'feat: add sidebar filter' }
    ])
    expect(lines.join('\n')).toContain(
      'feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert'
    )
  })

  it('describes the required footer for a breaking change', () => {
    const lines = formatCommitSubjectViolations([
      { kind: 'breaking-change-footer', subject: 'feat(api)!: x' }
    ])
    expect(lines.join('\n')).toContain('BREAKING CHANGE:')
  })
})

const commitConventionsScript = resolve('scripts/ci/commit-conventions.mjs')

// Windows without developer mode refuses directory symlinks, so the symlinked-invocation regression
// test cannot build its fixture there. Probe once instead of failing the suite.
const supportsDirectorySymlinks = (() => {
  const probeRoot = mkdtempSync(join(tmpdir(), 'commit-conventions-symlink-probe-'))
  try {
    symlinkSync(resolve('scripts'), join(probeRoot, 'scripts'), 'dir')
    return true
  } catch {
    return false
  } finally {
    rmSync(probeRoot, { force: true, recursive: true })
  }
})()

interface CliResult {
  status: number | null
  stdout: string
  stderr: string
}

function runCli(args: readonly string[] = []): CliResult {
  const result = spawnSync(process.execPath, [commitConventionsScript, ...args], {
    encoding: 'utf8'
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

// A hook crash is only useful if the message is readable, so these assertions also pin the absence
// of Node stack frames.
function expectSingleActionableLine(stderr: string): string {
  const lines = stderr.trimEnd().split('\n')
  expect(lines).toHaveLength(1)
  expect(stderr).not.toContain('at ModuleJob')
  expect(stderr).not.toContain('node:fs')
  return lines[0]
}

describe('commit-conventions CLI', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'commit-conventions-'))
  })

  afterEach(() => {
    rmSync(root, { force: true, recursive: true })
  })

  function writeMessageFile(message: string): string {
    const file = join(root, 'COMMIT_EDITMSG')
    writeFileSync(file, message)
    return file
  }

  it('accepts a valid commit message file', () => {
    const result = runCli([writeMessageFile('feat(projects): add sidebar filter\n\nBody text.\n')])

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
  })

  it('rejects a subject that does not follow the convention', () => {
    const result = runCli([writeMessageFile('Improve CI\n')])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid commit subject')
    expect(result.stderr).toContain('Allowed types: feat, fix, docs, style, refactor')
    expect(result.stderr).toContain('chore, revert.')
  })

  it('rejects a breaking change subject without the footer', () => {
    const result = runCli([
      writeMessageFile('feat(api)!: remove legacy session endpoint\n\nNo footer here.\n')
    ])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('BREAKING CHANGE:')
  })

  it('accepts a breaking change subject with the footer', () => {
    const result = runCli([
      writeMessageFile(
        'feat(api)!: remove legacy session endpoint\n\nBREAKING CHANGE: remove the endpoint.\n'
      )
    ])

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
  })

  it('fails readably when the commit message file argument is missing', () => {
    const result = runCli()

    expect(result.status).toBe(1)
    expect(expectSingleActionableLine(result.stderr)).toContain('<commit-message-file>')
  })

  it('fails readably when the commit message file does not exist', () => {
    const missing = join(root, 'missing-COMMIT_EDITMSG')
    const result = runCli([missing])

    expect(result.status).toBe(1)
    expect(expectSingleActionableLine(result.stderr)).toContain(missing)
  })

  // Regression: Node resolves symlinks for import.meta.url but leaves argv[1] as typed. Comparing
  // the two raw paths silently skipped the CLI body, so every commit message was accepted whenever
  // the repository (or a /tmp fixture) sat behind a symlink.
  it.skipIf(!supportsDirectorySymlinks)(
    'validates commits when the script is invoked through a symlinked path',
    () => {
      const linkedScripts = join(root, 'linked-scripts')
      symlinkSync(resolve('scripts'), linkedScripts, 'dir')
      const messageFile = writeMessageFile('Improve CI\n')

      const result = spawnSync(
        process.execPath,
        [join(linkedScripts, 'ci/commit-conventions.mjs'), messageFile],
        { encoding: 'utf8' }
      )

      expect(result.stderr).toContain('Invalid commit subject')
      expect(result.status).toBe(1)
    }
  )
})
