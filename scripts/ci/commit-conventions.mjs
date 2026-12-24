/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { readFileSync, realpathSync } from 'node:fs'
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

function realpathOrNull(target) {
  try {
    return realpathSync(target)
  } catch {
    return null
  }
}

// Node resolves symlinks when deriving import.meta.url but leaves process.argv[1] exactly as typed.
// A repository reached through a symlink (e.g. /tmp -> /private/tmp) therefore compared unequal,
// skipped the whole CLI body and let every commit message through. Compare real paths instead.
const moduleRealPath = realpathOrNull(fileURLToPath(import.meta.url))
const invokedRealPath = process.argv[1] ? realpathOrNull(resolve(process.argv[1])) : null
const isDirectExecution = moduleRealPath !== null && moduleRealPath === invokedRealPath

// A hook that cannot read its message file must fail loudly and legibly: a Node stack trace tells
// the committer nothing, so report one actionable line instead.
function readCommitMessageFile(messageFile) {
  try {
    return readFileSync(resolve(process.cwd(), messageFile), 'utf8')
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.error(
      `commit-conventions: cannot read commit message file "${messageFile}" (${reason}). ` +
        'The commit-msg hook passes the path to the message file as the first argument.'
    )
    process.exit(1)
  }
}

if (isDirectExecution) {
  const messageFile = process.argv[2]
  if (!messageFile) {
    console.error(
      'commit-conventions: missing commit message file. ' +
        'Usage: node scripts/ci/commit-conventions.mjs <commit-message-file>'
    )
    process.exit(1)
  }
  const message = readCommitMessageFile(messageFile)
  const subject = message.split(/\r?\n/, 1)[0]
  const violations = validateCommitSubject(subject, message)
  if (violations.length > 0) {
    for (const line of formatCommitSubjectViolations(violations)) console.error(line)
    process.exit(1)
  }
}
