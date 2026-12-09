/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const allowedTypes = [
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
]

export const subjectPattern = new RegExp(
  `^(${allowedTypes.join('|')})\\([a-z][A-Za-z0-9-]*\\)!?: [a-z][^\\r\\n]*$`
)

const breakingChangeFooterPattern = /^BREAKING CHANGE:\s+\S.*$/m

export function validateCommitSubject(subject, fullMessage = '') {
  const violations = []
  if (!subjectPattern.test(subject)) {
    violations.push({ kind: 'commit', subject })
  }
  if (/\)!:/.test(subject) && !breakingChangeFooterPattern.test(fullMessage)) {
    violations.push({ kind: 'breaking-change-footer', subject })
  }
  return violations
}

export function formatCommitSubjectViolations(violations) {
  return violations.map(({ kind, subject }) => {
    if (kind === 'breaking-change-footer') {
      return `Breaking change subject "${subject}" requires a "BREAKING CHANGE:" footer.`
    }
    return (
      `Invalid commit subject: "${subject}".\n` +
      `Expected <type>(<scope>): <description>, for example "feat(projects): add sidebar filter".\n` +
      `Allowed types: ${allowedTypes.join(', ')}.`
    )
  })
}

const isDirectExecution =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectExecution) {
  const messageFile = process.argv[2]
  if (!messageFile) {
    console.error('usage: node scripts/ci/commit-conventions.mjs <commit-message-file>')
    process.exit(1)
  }
  const message = readFileSync(resolve(process.cwd(), messageFile), 'utf8')
  const subject = message.split(/\r?\n/, 1)[0]
  const violations = validateCommitSubject(subject, message)
  if (violations.length > 0) {
    for (const line of formatCommitSubjectViolations(violations)) console.error(line)
    process.exit(1)
  }
}
