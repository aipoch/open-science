#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Point core.hooksPath at the checked-in .githooks directory.
 *
 * Kept as an explicit `npm run hooks:install` step: hook installation mutates
 * local git config, so it stays a deliberate action rather than a lifecycle script.
 */
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const hooksDirName = '.githooks'
const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** @param {string} message @returns {void} */
function fail(message) {
  console.error(`install-git-hooks: ${message}`)
  process.exit(1)
}

/** @param {string} root @returns {boolean} */
function hasGitEntry(root) {
  try {
    // A worktree keeps a `.git` file instead of a directory; either form counts.
    statSync(join(root, '.git'))
    return true
  } catch {
    return false
  }
}

/** @param {string} root @param {string[]} args @returns {string} */
function readGitConfig(root, args) {
  try {
    return execFileSync('git', ['config', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    return ''
  }
}

/** @returns {string} */
function resolveRepoRoot() {
  if (hasGitEntry(scriptRoot)) return scriptRoot
  const toplevel = readGitConfig(scriptRoot, ['rev-parse', '--show-toplevel'])
  return toplevel && hasGitEntry(toplevel) ? toplevel : ''
}

const repoRoot = resolveRepoRoot()
if (!repoRoot) {
  fail(
    `no git repository found for ${scriptRoot}. ` +
      'Run this from a development checkout; a packaged install ships no hooks to install.'
  )
}

const hooksDir = join(repoRoot, hooksDirName)
const existingHooksPath = readGitConfig(repoRoot, ['--local', '--get', 'core.hooksPath'])

if (existingHooksPath && existingHooksPath !== hooksDirName) {
  console.warn(
    `install-git-hooks: warning: core.hooksPath is currently "${existingHooksPath}"; ` +
      `this script overrides it with "${hooksDirName}".`
  )
}

execFileSync('git', ['config', '--local', 'core.hooksPath', hooksDirName], {
  cwd: repoRoot,
  stdio: 'inherit'
})

// A hooksPath pointing at a missing or non-executable hook silently disables the guard,
// so verify what we just installed instead of trusting the config write.
let hookNames
try {
  hookNames = readdirSync(hooksDir).filter((name) => !name.startsWith('.'))
} catch {
  fail(`core.hooksPath is now "${hooksDirName}" but ${hooksDir} does not exist.`)
}

if (hookNames.length === 0) {
  fail(`core.hooksPath is now "${hooksDirName}" but ${hooksDir} contains no hooks.`)
}

const notExecutable = hookNames.filter((name) => {
  try {
    return (statSync(join(hooksDir, name)).mode & 0o111) === 0
  } catch {
    return true
  }
})

if (notExecutable.length > 0) {
  const prefix = hooksDir.endsWith('/') ? hooksDir : `${hooksDir}/`
  fail(
    `these hooks are not executable: ${notExecutable.join(', ')} - ` +
      `run: chmod +x ${notExecutable.map((name) => prefix + name).join(' ')}`
  )
}

console.log(`Installed git hooks from ${hooksDir}`)
for (const name of hookNames) {
  console.log(`  - ${name}`)
}
console.log(`core.hooksPath = ${hooksDirName} (local to ${repoRoot})`)
