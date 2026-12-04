import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const cases = {
  external_readonly_mapping: [
    'exchanges a bundle while external processes keep an ordinary descriptor and a read-only mapping'
  ],
  occupancy_scan_unknown: [
    'admits preparation, recheck, and handoff with ps failure and records the evidence',
    'admits preparation, recheck, and handoff with lsof timeout and records the evidence',
    'admits a macOS replacement when the helper ownership scan fails',
    'uses the macOS occupancy policy for manual ZIP preparation, recheck, and stopped handoff'
  ],
  user_cancelled: ['lets cancellation win over a failing scanner and a late verification'],
  invalid_candidate: [
    'uses an admitted signed macOS patch and preserves ZIP fallback (invalid-signature)'
  ],
  concurrent_install: [
    'keeps a transaction that starts during verification exclusive even when occupancy is unknown',
    'rejects replacement when another process reserves an update during verification'
  ]
}

if (process.platform !== 'darwin') throw new Error('The quick check requires native macOS')
const dir = 'test-results/self-update-quick'
mkdirSync(dir, { recursive: true })
const json = join(dir, 'vitest.json')
const start = Date.now()
const names = Object.values(cases).flat()
const pattern = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
execFileSync(
  'npm',
  [
    'test',
    '--',
    'src/main/desktop-update-integration.test.ts',
    'src/main/update/installation-file-occupancy.integration.test.ts',
    'src/main/update/installation-protection.test.ts',
    'src/main/update/electron-updater-strategy.test.ts',
    '-t',
    pattern,
    '--reporter=default',
    '--reporter=json',
    '--outputFile=' + json
  ],
  { stdio: 'inherit' }
)
const report = JSON.parse(readFileSync(json, 'utf8'))
const tests = report.testResults.flatMap((suite) => suite.assertionResults)
for (const name of names) {
  const matches = tests.filter((test) => test.title === name)
  if (matches.length !== 1 || matches[0].status !== 'passed')
    throw new Error('Missing executed macOS case: ' + name)
}
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
if (process.env.GITHUB_SHA && process.env.GITHUB_SHA !== sha)
  throw new Error('Checkout SHA changed')
const durationMs = Date.now() - start
writeFileSync(
  join(dir, 'summary.json'),
  JSON.stringify({ sha, arch: process.arch, durationMs, cases }, null, 2) + '\n'
)
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `Native macOS ${process.arch} at \`${sha}\` in ${durationMs} ms\n\n` +
      Object.keys(cases)
        .map((id) => '- Passed: ' + id)
        .join('\n') +
      '\n'
  )
