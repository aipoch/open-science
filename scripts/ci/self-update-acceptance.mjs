/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const signingEnvironment = 'macos-self-update-acceptance'
export const repository = 'aipoch/open-science'
export const bundleIdentifier = 'com.aipoch.open-science'
export const teamIdentifier = '87G9WFU9H3'
export const sourceVersion = '1.3.99'
export const targetVersion = '1.4.1'
export const feedOrigin = 'http://127.0.0.1:49187'
export const releaseOrigin = 'https://statics.aipoch.com/open-science/app/stable'
const targetHashes = {
  arm64: 'e0fa66462606d0d3ef3341aefdadd7452e2882fed49feb6638076fd58240aa45',
  x64: 'ca1407c82fa7933d390ad89c00be015210313cf658f7422f652fc39ee1b4f724'
}
const runners = { arm64: 'macos-26', x64: 'macos-26-intel' }
const paths = ['zip', 'prepared_delta']
const scenarios = [
  { id: 'external_readonly_mapping', triggers: ['manual', 'quit'], expected: 'installed' },
  { id: 'occupancy_scan_unknown', triggers: ['manual'], expected: 'installed' },
  { id: 'invalid_candidate', triggers: ['manual'], expected: 'candidate_rejected' },
  { id: 'concurrent_install', triggers: ['manual'], expected: 'installed' }
]
const implemented = new Set(['zip-invalid_candidate-manual'])
const shaPattern = /^[0-9a-f]{40}$/
const hashPattern = /^[0-9a-f]{64}$/

const inventory = paths.flatMap((path) =>
  scenarios.flatMap(({ id, triggers, expected }) =>
    triggers.flatMap((trigger) =>
      Object.entries(runners).map(([arch, runner]) => {
        const scenario = `${path}-${id}-${trigger}`
        return {
          key: `${scenario}-${arch}`,
          id,
          platform: 'macos',
          path,
          trigger,
          expected,
          arch,
          runner,
          implemented: implemented.has(scenario)
        }
      })
    )
  )
)

export function selectAcceptance(suite, architecture) {
  if (architecture !== 'all' && !Object.hasOwn(runners, architecture))
    throw new Error('Unknown acceptance architecture')
  const rows = inventory.filter(
    (row) =>
      (suite === 'pr' || row.id === suite) && (architecture === 'all' || row.arch === architecture)
  )
  if (!rows.length) throw new Error('Unknown acceptance suite')
  return {
    suite,
    architecture,
    mode: suite === 'pr' && architecture === 'all' ? 'pr' : 'diagnostic',
    rows
  }
}

export function targetArchive(arch) {
  if (!Object.hasOwn(targetHashes, arch)) throw new Error('Unknown target architecture')
  const name = `aipoch-open-science-${targetVersion}-mac-${arch}.zip`
  return {
    name,
    version: targetVersion,
    sha256: targetHashes[arch],
    url: `https://github.com/${repository}/releases/download/v${targetVersion}/${name}`
  }
}

export function requireProtectedEnvironment(environment) {
  const hasReviewers = environment.protection_rules?.some(
    (rule) =>
      rule.type === 'required_reviewers' &&
      rule.prevent_self_review === true &&
      rule.reviewers?.length
  )
  if (environment.name !== signingEnvironment || !hasReviewers)
    throw new Error('The acceptance signing environment must require independent approval')
}

export function reviewedPull(pulls, { sha, branch }) {
  if (!shaPattern.test(sha) || !branch || branch === 'main')
    throw new Error('Select the branch of an open same-repository PR')
  const matches = pulls.filter(
    (pr) =>
      pr.state === 'open' &&
      !pr.draft &&
      pr.base.repo?.full_name === repository &&
      pr.base.ref === 'main' &&
      pr.head.repo?.full_name === repository &&
      pr.head.ref === branch &&
      pr.head.sha === sha
  )
  if (matches.length !== 1) throw new Error('Expected one same-repository PR at the dispatched SHA')
  return matches[0]
}

export function requireHeadApproval(pull, decision, reviews) {
  const latest = new Map()
  for (const review of reviews) {
    if (review.user?.login && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state))
      latest.set(review.user.login, review)
  }
  if (
    decision !== 'APPROVED' ||
    ![...latest.values()].some(
      (review) =>
        review.state === 'APPROVED' &&
        review.commit_id === pull.head.sha &&
        review.user.login !== pull.user.login &&
        ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(review.author_association)
    )
  )
    throw new Error('The current PR SHA needs an independent repository review and GitHub approval')
}

function command(program, args) {
  return execFileSync(program, args, { encoding: 'utf8' }).trim()
}

function api(args) {
  return JSON.parse(command('gh', ['api', ...args]))
}

function authorizeHead() {
  const {
    GITHUB_REPOSITORY,
    GITHUB_REF_TYPE,
    GITHUB_REF_NAME: branch,
    GITHUB_SHA: sha
  } = process.env
  if (GITHUB_REPOSITORY !== repository || GITHUB_REF_TYPE !== 'branch')
    throw new Error('Acceptance signing is restricted to same-repository branch dispatches')
  requireProtectedEnvironment(api([`repos/${repository}/environments/${signingEnvironment}`]))
  const pull = reviewedPull(
    api([
      '-X',
      'GET',
      `repos/${repository}/pulls`,
      '-f',
      `head=${repository.split('/')[0]}:${branch}`,
      '-f',
      'base=main',
      '-f',
      'state=open'
    ]),
    { sha, branch }
  )
  if (!Number.isSafeInteger(pull.number) || pull.number <= 0) throw new Error('Invalid PR number')
  const { reviewDecision } = JSON.parse(
    command('gh', [
      'pr',
      'view',
      '--repo',
      repository,
      String(pull.number),
      '--json',
      'reviewDecision'
    ])
  )
  const reviews = api([
    '--paginate',
    '--slurp',
    `repos/${repository}/pulls/${pull.number}/reviews`
  ]).flat()
  requireHeadApproval(pull, reviewDecision, reviews)
  return pull.number
}

function plan() {
  const selection = selectAcceptance(process.env.SUITE, process.env.ARCHITECTURE)
  const rows = selection.rows.filter(({ implemented }) => implemented)
  if (!rows.length) throw new Error('No acceptance cases implemented for this selection')
  const pr = authorizeHead()
  const sha = process.env.GITHUB_SHA
  const matrix = { include: rows }
  appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\nmatrix=${JSON.stringify(matrix)}\n`)
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `PR #${pr} at \`${sha}\`\n\n${rows.length} of ${selection.rows.length} selected rows implemented.\n`
  )
}

function prepareSource(sha, output) {
  if (
    !shaPattern.test(sha) ||
    sha !== process.env.GITHUB_SHA ||
    sha !== command('git', ['rev-parse', 'HEAD'])
  )
    throw new Error('Acceptance build checkout differs from the reviewed SHA')
  const versionBefore = JSON.parse(readFileSync('package.json', 'utf8')).version
  const builderPath = 'electron-builder.yml'
  const builder = readFileSync(builderPath, 'utf8')
  const line = `  url: ${releaseOrigin}`
  if (builder.split('\n').filter((value) => value === line).length !== 1)
    throw new Error('Expected exactly one packaged release feed configuration')
  command('npm', [
    'version',
    '--no-git-tag-version',
    '--ignore-scripts',
    '--allow-same-version',
    sourceVersion
  ])
  writeFileSync(builderPath, builder.replace(`${line}\n`, `  url: ${feedOrigin}\n`))
  mkdirSync(output, { recursive: true })
  writeFileSync(
    join(output, 'source.json'),
    JSON.stringify(
      { sha, versionBefore, version: sourceVersion, feedBefore: releaseOrigin, feed: feedOrigin },
      null,
      2
    ) + '\n'
  )
  writeFileSync(
    join(output, 'source.patch'),
    command('git', ['diff', '--', 'package.json', 'package-lock.json', builderPath]) + '\n'
  )
}

function signedIdentity(identity, { version, arch, sha256 }) {
  return (
    identity?.version === version &&
    identity.arch === arch &&
    identity.bundleId === bundleIdentifier &&
    identity.teamId === teamIdentifier &&
    typeof identity.developerId === 'string' &&
    identity.developerId.startsWith('Developer ID Application: ') &&
    identity.developerId.endsWith(`(${teamIdentifier})`) &&
    /^\d+(?:\.\d+){0,3}$/.test(identity.build) &&
    identity.notarized === true &&
    shaPattern.test(identity.cdHash) &&
    (sha256 ? identity.sha256 === sha256 : hashPattern.test(identity.sha256))
  )
}

export function acceptanceErrors(selection, reports, run) {
  const { rows } = selection
  const issues = []
  for (const report of reports) {
    if (!rows.some((row) => row.key === report?.key))
      issues.push(`unexpected report: ${report?.key}`)
  }
  for (const row of rows) {
    const matches = reports.filter((report) => report?.key === row.key)
    if (!row.implemented && selection.suite !== 'pr') continue
    if (!row.implemented || matches.length !== 1) {
      issues.push(
        `${row.key}: ${!row.implemented ? 'not implemented' : 'missing or duplicated report'}`
      )
      continue
    }
    const report = matches[0]
    const target = targetArchive(row.arch)
    const version = row.expected === 'installed' ? targetVersion : sourceVersion
    const acceptedHash =
      row.expected === 'installed' ? report.target?.cdHash : report.source?.cdHash
    if (
      !Object.entries(run).every(([key, value]) => report[key] === value) ||
      report.scenario !== row.id ||
      report.platform !== row.platform ||
      report.arch !== row.arch ||
      report.path !== row.path ||
      report.trigger !== row.trigger ||
      report.result !== row.expected ||
      report.fallback !== false ||
      !signedIdentity(report.source, { version: sourceVersion, arch: row.arch }) ||
      !signedIdentity(report.target, { ...target, arch: row.arch }) ||
      typeof report.installation !== 'string' ||
      !report.installation.startsWith('/') ||
      report.final?.installation !== report.installation ||
      report.final.version !== version ||
      report.final.cdHash !== acceptedHash ||
      report.final.signatureVerified !== true ||
      report.final.backendReady !== true ||
      report.final.workspaceReady !== true ||
      (row.path === 'zip' &&
        row.id === 'invalid_candidate' &&
        (report.observedPath !== 'zip_download' ||
          report.failurePhase !== 'zip_checksum' ||
          report.status?.state !== 'error' ||
          report.status.current !== sourceVersion ||
          report.status.latest !== targetVersion ||
          !/^sha512 checksum mismatch\b/.test(report.status.error ?? '') ||
          !Array.isArray(report.feedRequests) ||
          !report.feedRequests.some(
            ({ path, status }) => path === '/' + target.name && status === 200
          ))) ||
      (row.expected === 'installed' &&
        report.observedPath !== (row.path === 'zip' ? 'shipit' : 'prepared_delta'))
    )
      issues.push(`${row.key}: report does not prove ${row.expected}`)
  }
  return issues
}

function summarize(directory, testResult) {
  const selection = selectAcceptance(process.env.SUITE, process.env.ARCHITECTURE)
  const reports = readdirSync(directory, { recursive: true })
    .filter((name) => /^[^/]+\/result\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')))
  const run = {
    sha: process.env.GITHUB_SHA,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT
  }
  const issues = acceptanceErrors(selection, reports, run)
  if (testResult !== 'success') issues.push(`Acceptance jobs: ${testResult}`)
  let pullRequest
  try {
    pullRequest = authorizeHead()
  } catch (error) {
    issues.push(error.message)
  }
  const heading = `## Self-update acceptance (${selection.mode})\n\n`
  const link = `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${run.runId}/attempts/${run.runAttempt}`
  const summary =
    heading +
    `SHA: \`${run.sha}\` · [Actions run](${link})\n\n` +
    (issues.length
      ? issues.map((issue) => `- ${issue}\n`).join('')
      : 'All selected acceptance rows passed.\n') +
    (selection.mode === 'diagnostic'
      ? '\nDiagnostic results do not certify the full PR suite.\n'
      : '')
  const pending = selection.rows.filter(({ implemented }) => !implemented).map(({ key }) => key)
  const pendingSummary =
    pending.length && selection.suite !== 'pr'
      ? '\nSelected rows awaiting implementation:\n' + pending.map((row) => `- ${row}\n`).join('')
      : ''
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + pendingSummary)
  writeFileSync(
    join(directory, 'summary.json'),
    JSON.stringify({ ...run, link, pullRequest, selection, reports, issues }, null, 2) + '\n'
  )
  if (issues.length) throw new Error(issues.join('\n'))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [action, ...args] = process.argv.slice(2)
  if (action === 'plan') plan()
  else if (action === 'prepare-source') prepareSource(...args)
  else if (action === 'summarize') summarize(...args)
  else throw new Error('Unknown acceptance command')
}
