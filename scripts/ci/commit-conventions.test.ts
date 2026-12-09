import { describe, expect, it } from 'vitest'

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
