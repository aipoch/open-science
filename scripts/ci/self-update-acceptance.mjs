/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync
} from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deltaArtifact, verifyDeltaEvidence } from './self-update-delta-receipt.mjs'

export const signingEnvironment = 'macos-self-update-acceptance'
export const repository = 'aipoch/open-science'
export const bundleIdentifier = 'com.aipoch.open-science'
export const teamIdentifier = '87G9WFU9H3'
export const feedOrigin = 'http://127.0.0.1:49187'
export const releaseOrigin = 'https://statics.aipoch.com/open-science/app/stable'
export const acceptanceManifest = `${feedOrigin}/version.json`
const releaseManifest = `${releaseOrigin}/version.json`
const runners = { arm64: 'macos-26', x64: 'macos-26-intel' }
const paths = ['zip', 'prepared_delta']
const scenarios = [
  { id: 'external_readonly_mapping', triggers: ['manual', 'quit'], expected: 'installed' },
  { id: 'occupancy_scan_unknown', triggers: ['manual'], expected: 'installed' },
  { id: 'invalid_candidate', triggers: ['manual'], expected: 'candidate_rejected' },
  { id: 'concurrent_install', triggers: ['manual'], expected: 'installed' }
]
const implemented = new Set([
  'zip-external_readonly_mapping-manual',
  'zip-external_readonly_mapping-quit',
  'zip-occupancy_scan_unknown-manual',
  'zip-invalid_candidate-manual',
  'zip-concurrent_install-manual',
  'prepared_delta-external_readonly_mapping-manual',
  'prepared_delta-external_readonly_mapping-quit',
  'prepared_delta-occupancy_scan_unknown-manual',
  'prepared_delta-invalid_candidate-manual',
  'prepared_delta-concurrent_install-manual'
])
const shaPattern = /^[0-9a-f]{40}$/
const hashPattern = /^[0-9a-f]{64}$/
const stableVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const numberPattern = /^[1-9]\d*$/
const fnv1a64Pattern = /^[0-9a-f]{16}$/
const sha512Pattern = /^[A-Za-z0-9+/]{86}==$/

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

function readStableVersion(env, name) {
  const version = env[name]
  if (typeof version !== 'string' || !stableVersionPattern.test(version))
    throw new Error(`${name} must be a canonical stable version (MAJOR.MINOR.PATCH)`)
  const parts = version.split('.').map(Number)
  // npm version and the updater's SemVer parser require safe integer components.
  if (!parts.every(Number.isSafeInteger))
    throw new Error(`${name} version components must be safe integers`)
  return { version, parts }
}

function readTargetHash(env, name) {
  const hash = env[name]
  if (typeof hash !== 'string' || !hashPattern.test(hash))
    throw new Error(`${name} must be a 64-character lowercase hexadecimal SHA-256 digest`)
  return hash
}

export function readAcceptanceConfig(env = process.env) {
  const source = readStableVersion(env, 'SELF_UPDATE_SOURCE_VERSION')
  const target = readStableVersion(env, 'SELF_UPDATE_TARGET_VERSION')
  const difference = target.parts.findIndex((part, index) => part !== source.parts[index])
  if (difference < 0 || target.parts[difference] < source.parts[difference])
    throw new Error('SELF_UPDATE_TARGET_VERSION must be higher than SELF_UPDATE_SOURCE_VERSION')
  return {
    sourceVersion: source.version,
    targetVersion: target.version,
    targetHashes: {
      arm64: readTargetHash(env, 'SELF_UPDATE_TARGET_SHA256_ARM64'),
      x64: readTargetHash(env, 'SELF_UPDATE_TARGET_SHA256_X64')
    }
  }
}

export function targetArchive(arch, { targetVersion, targetHashes }) {
  if (!Object.hasOwn(targetHashes, arch)) throw new Error('Unknown target architecture')
  const name = `aipoch-open-science-${targetVersion}-mac-${arch}.zip`
  return {
    arch,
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
    throw new Error('Select the upstream branch for an open PR under review')
  const matches = pulls.filter(
    (pr) =>
      pr.state === 'open' &&
      pr.draft === false &&
      pr.base.repo?.full_name === repository &&
      pr.base.ref === 'main' &&
      pr.head.sha === sha &&
      (pr.head.repo?.full_name === repository
        ? pr.head.ref === branch
        : pr.head.repo?.fork === true)
  )
  if (matches.length !== 1) throw new Error('Expected one upstream PR at the dispatched SHA')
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

function replaceExactLine(text, before, after) {
  const lines = text.split('\n')
  if (lines.filter((line) => line === before).length !== 1)
    throw new Error(`Expected one packaged acceptance configuration line: ${before}`)
  return lines.map((line) => (line === before ? after : line)).join('\n')
}

function authorizeHead() {
  const {
    GITHUB_EVENT_NAME,
    GITHUB_REPOSITORY,
    GITHUB_REF_TYPE,
    GITHUB_REF_NAME: branch,
    GITHUB_SHA: sha
  } = process.env
  if (
    GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
    GITHUB_REPOSITORY !== repository ||
    GITHUB_REF_TYPE !== 'branch' ||
    !shaPattern.test(sha ?? '')
  )
    throw new Error('Acceptance signing requires a manual dispatch from an upstream branch')
  requireProtectedEnvironment(api([`repos/${repository}/environments/${signingEnvironment}`]))
  const pull = reviewedPull(
    api(['--paginate', '--slurp', `repos/${repository}/commits/${sha}/pulls`]).flat(),
    { sha, branch }
  )
  if (!Number.isSafeInteger(pull.number) || pull.number <= 0) throw new Error('Invalid PR number')
  const { headRefOid, reviewDecision } = JSON.parse(
    command('gh', [
      'pr',
      'view',
      '--repo',
      repository,
      String(pull.number),
      '--json',
      'headRefOid,reviewDecision'
    ])
  )
  if (headRefOid !== sha) throw new Error('The PR head changed after dispatch')
  const reviews = api([
    '--paginate',
    '--slurp',
    `repos/${repository}/pulls/${pull.number}/reviews`
  ]).flat()
  requireHeadApproval(pull, reviewDecision, reviews)
  return pull.number
}

function plan() {
  const { sourceVersion, targetVersion } = readAcceptanceConfig()
  const selection = selectAcceptance(process.env.SUITE, process.env.ARCHITECTURE)
  const rows = selection.rows.filter(({ implemented }) => implemented)
  if (!rows.length) throw new Error('No acceptance cases implemented for this selection')
  const pr = authorizeHead()
  const sha = process.env.GITHUB_SHA
  const matrix = { include: rows }
  appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\nmatrix=${JSON.stringify(matrix)}\n`)
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `PR #${pr} at \`${sha}\`\n\n` +
      `Upgrade from \`${sourceVersion}\` to \`${targetVersion}\`.\n\n` +
      `${rows.length} of ${selection.rows.length} selected rows implemented.\n`
  )
}

function prepareSource(sha, output) {
  const { version: sourceVersion } = readStableVersion(process.env, 'SELF_UPDATE_SOURCE_VERSION')
  if (
    !shaPattern.test(sha) ||
    sha !== process.env.GITHUB_SHA ||
    sha !== command('git', ['rev-parse', 'HEAD'])
  )
    throw new Error('Acceptance build checkout differs from the reviewed SHA')
  const versionBefore = JSON.parse(readFileSync('package.json', 'utf8')).version
  const builderPath = 'electron-builder.yml'
  const configPath = 'src/shared/app-config.ts'
  const builder = replaceExactLine(
    readFileSync(builderPath, 'utf8'),
    `  url: ${releaseOrigin}`,
    `  url: ${feedOrigin}`
  )
  const config = replaceExactLine(
    readFileSync(configPath, 'utf8'),
    '    manifestUrl: `${CDN_BASE_URL}/app/stable/version.json`,',
    `    manifestUrl: '${acceptanceManifest}',`
  )
  command('npm', [
    'version',
    '--no-git-tag-version',
    '--ignore-scripts',
    '--allow-same-version',
    sourceVersion
  ])
  writeFileSync(builderPath, builder)
  writeFileSync(configPath, config)
  mkdirSync(output, { recursive: true })
  writeFileSync(
    join(output, 'source.json'),
    JSON.stringify(
      {
        sha,
        versionBefore,
        version: sourceVersion,
        feedBefore: releaseOrigin,
        feed: feedOrigin,
        manifestBefore: releaseManifest,
        manifest: acceptanceManifest
      },
      null,
      2
    ) + '\n'
  )
  writeFileSync(
    join(output, 'source.patch'),
    command('git', ['diff', '--', 'package.json', 'package-lock.json', builderPath, configPath]) +
      '\n'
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
    typeof identity.build === 'string' &&
    /^\d+(?:\.\d+){0,3}$/.test(identity.build) &&
    identity.notarized === true &&
    shaPattern.test(identity.cdHash) &&
    (sha256 ? identity.sha256 === sha256 : hashPattern.test(identity.sha256))
  )
}

function validFeedRequests(requests) {
  return (
    Array.isArray(requests) &&
    requests.every(
      (request) =>
        typeof request?.path === 'string' &&
        request.path.startsWith('/') &&
        Number.isInteger(request.status) &&
        request.status >= 100 &&
        request.status < 600
    )
  )
}

function verifiesBundleChange(report, row, target, sourceVersion) {
  const { installation, source, final, bundleSnapshot } = report
  const updated = row.expected === 'installed'
  return (
    signedIdentity(source, { version: sourceVersion, arch: row.arch }) &&
    signedIdentity(report.target, target) &&
    source.cdHash !== report.target.cdHash &&
    source.sha256 !== report.target.sha256 &&
    Number.isSafeInteger(report.target.size) &&
    report.target.size > 0 &&
    sha512Pattern.test(report.target.sha512) &&
    typeof installation === 'string' &&
    posix.isAbsolute(installation) &&
    posix.normalize(installation) === installation &&
    installation.endsWith('.app') &&
    typeof source.executable === 'string' &&
    posix.dirname(source.executable) === posix.join(installation, 'Contents/MacOS') &&
    final?.installation === installation &&
    final.resources === posix.join(installation, 'Contents/Resources') &&
    final.executable === source.executable &&
    final.version === (updated ? target.version : sourceVersion) &&
    final.cdHash === (updated ? report.target.cdHash : source.cdHash) &&
    final.signatureVerified === true &&
    final.backendReady === true &&
    final.workspaceReady === true &&
    hashPattern.test(bundleSnapshot?.before) &&
    hashPattern.test(bundleSnapshot.target) &&
    bundleSnapshot.before !== bundleSnapshot.target &&
    bundleSnapshot.after === (updated ? bundleSnapshot.target : bundleSnapshot.before)
  )
}

function verifiesMapping(mapping, installation) {
  const { resource, before, after, lsof } = mapping ?? {}
  return (
    resource === posix.join(installation, 'Contents/Resources/Assets.car') &&
    Number.isSafeInteger(before?.pid) &&
    before.pid > 0 &&
    Number.isSafeInteger(before.size) &&
    before.size > 0 &&
    fnv1a64Pattern.test(before.fnv1a64) &&
    after?.pid === before.pid &&
    after.size === before.size &&
    after.fnv1a64 === before.fnv1a64 &&
    typeof lsof === 'string' &&
    lsof
      .split(/(?=^p\d+$)/m)
      .some(
        (process) =>
          process.startsWith(`p${before.pid}\n`) && process.includes(`\nftxt\nn${resource}\n`)
      )
  )
}

function verifiesScenario(report, row) {
  if (row.id === 'external_readonly_mapping')
    return verifiesMapping(report.mapping, report.installation)
  if (row.id === 'occupancy_scan_unknown')
    return (
      report.occupancyScan?.detail === 'occupancy-unknown' &&
      typeof report.occupancyScan.reason === 'string' &&
      report.occupancyScan.reason.includes('/usr/sbin/lsof') &&
      report.occupancyScan.executable === '/usr/sbin/lsof' &&
      Number.isSafeInteger(report.occupancyScan.parentPid) &&
      report.occupancyScan.parentPid > 0 &&
      Number.isSafeInteger(report.occupancyScan.scannerPid) &&
      report.occupancyScan.scannerPid > 0 &&
      report.occupancyScan.parentPid !== report.occupancyScan.scannerPid
    )
  if (row.id === 'concurrent_install')
    return (
      Number.isSafeInteger(report.concurrent?.contenderPid) &&
      report.concurrent.contenderPid > 0 &&
      report.concurrent.blockedReason === 'installation-busy' &&
      report.concurrent.blockedMessage === 'Installation coordination is busy.' &&
      report.concurrent.overlappingCalls === 2 &&
      report.concurrent.acceptedHandoffs === 1
    )
  return true
}

function verifiesZIP(report, row, target) {
  const downloaded = report.feedRequests.some(
    ({ path, status, bytes }) =>
      path === '/' + target.name && status === 200 && bytes === report.target.size
  )
  if (!downloaded) return false
  if (row.expected === 'candidate_rejected') {
    const wrongDigest = Buffer.from(report.target.sha512, 'base64')
    wrongDigest[0] ^= 1
    return (
      report.observedPath === 'zip_download' &&
      report.observedTrigger === 'download_rejected' &&
      report.failurePhase === 'zip_checksum' &&
      report.status.state === 'error' &&
      report.status.error ===
        `sha512 checksum mismatch, expected ${wrongDigest.toString('base64')}, got ${report.target.sha512}` &&
      report.installer === null
    )
  }
  return (
    report.observedPath === 'shipit' &&
    verifiesInstaller(report, 'zip') &&
    report.status.artifactSha512 === report.target.sha512 &&
    report.shipIt?.started === 1 &&
    report.shipIt.completed === 1 &&
    Number.isSafeInteger(report.shipIt.pid) &&
    report.shipIt.pid > 0 &&
    report.shipIt.log === 'shipit-stderr.log'
  )
}

function verifiesInstaller(report, format) {
  const { localPath } = report.status
  return (
    report.installer?.platform === 'darwin' &&
    report.installer.format === format &&
    typeof localPath === 'string' &&
    posix.isAbsolute(localPath) &&
    posix.normalize(localPath) === localPath &&
    localPath !== report.installation &&
    posix.extname(localPath) === '.' + format &&
    report.installer.fileName === posix.basename(localPath)
  )
}

function verifiesDelta(report, row, run, target, sourceVersion) {
  try {
    verifyDeltaEvidence(report.delta, {
      arch: row.arch,
      run,
      source: report.source,
      target: report.target
    })
  } catch {
    return false
  }
  const { path: patchPath, zipPath } = deltaArtifact(row.arch, sourceVersion, target.version)
  const zipPaths = ['/' + target.name, zipPath]
  const patch = report.feedRequests.findIndex(
    ({ path, status, bytes }) => path === patchPath && status === 200 && bytes === report.delta.size
  )
  if (
    !verifiesInstaller(report, 'app') ||
    report.prepared?.path !== report.status.localPath ||
    report.prepared.cdHash !== report.target.cdHash ||
    report.status.artifactSha512 !== report.delta.zipSha512 ||
    report.delta.zipSha512 !== report.target.sha512 ||
    report.delta.zipSize !== report.target.size ||
    patch === -1 ||
    report.feedRequests.some(
      ({ path, status }) => zipPaths.includes(path) && status >= 200 && status < 300
    )
  )
    return false
  if (row.expected === 'candidate_rejected')
    return (
      report.observedPath === 'prepared_delta' &&
      report.failurePhase === 'prepared_signature' &&
      report.prepared.invalidated === true &&
      report.prepared.exchanged !== true &&
      report.installFailure?.state === 'error' &&
      report.installFailure.current === sourceVersion &&
      report.installFailure.latest === target.version &&
      typeof report.installFailure.error === 'string' &&
      /\b503\b/.test(report.installFailure.error) &&
      report.fallbackAttempted === true &&
      report.feedRequests
        .slice(patch + 1)
        .some(({ path, status, bytes }) => zipPaths.includes(path) && status === 503 && bytes === 0)
    )
  const { sourceInode, candidateInode, installedInode, supersededInode } = report.prepared
  return (
    report.observedPath === 'prepared_delta' &&
    report.prepared.exchanged === true &&
    report.prepared.invalidated !== true &&
    typeof sourceInode === 'string' &&
    numberPattern.test(sourceInode) &&
    typeof candidateInode === 'string' &&
    numberPattern.test(candidateInode) &&
    sourceInode !== candidateInode &&
    installedInode === candidateInode &&
    supersededInode === sourceInode &&
    !report.feedRequests.some(({ path }) => zipPaths.includes(path))
  )
}

export function acceptanceErrors(selection, reports, run, config) {
  const { rows } = selection
  const { sourceVersion, targetVersion } = config
  const issues = []
  if (
    typeof run.sha !== 'string' ||
    !shaPattern.test(run.sha) ||
    typeof run.runId !== 'string' ||
    !numberPattern.test(run.runId) ||
    typeof run.runAttempt !== 'string' ||
    !numberPattern.test(run.runAttempt)
  )
    issues.push('Missing exact checkout or workflow attempt identity')
  for (const report of reports) {
    if (!rows.some((row) => row.key === report?.key))
      issues.push(`unexpected report: ${report?.key}`)
  }
  const builds = new Map()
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
    const target = targetArchive(row.arch, config)
    if (
      !Object.entries(run).every(([key, value]) => report[key] === value) ||
      report.scenario !== row.id ||
      report.platform !== row.platform ||
      report.arch !== row.arch ||
      report.path !== row.path ||
      report.trigger !== row.trigger ||
      report.result !== row.expected ||
      report.fallback !== false ||
      !verifiesBundleChange(report, row, target, sourceVersion) ||
      !validFeedRequests(report.feedRequests) ||
      !report.feedRequests.some(
        ({ path, status }) => path === '/latest-mac.yml' && status === 200
      ) ||
      report.status?.current !== sourceVersion ||
      report.status.latest !== targetVersion ||
      (!(row.path === 'zip' && row.expected === 'candidate_rejected') &&
        report.status.state !== 'ready') ||
      (row.trigger === 'quit' &&
        (report.observedTrigger !== 'ordinary_quit' ||
          report.status.automaticDownloads !== true)) ||
      (row.trigger === 'manual' &&
        !(row.path === 'zip' && row.expected === 'candidate_rejected') &&
        report.observedTrigger !== 'manual_apply') ||
      !verifiesScenario(report, row) ||
      !(row.path === 'zip'
        ? verifiesZIP(report, row, target)
        : verifiesDelta(report, row, run, target, sourceVersion))
    ) {
      issues.push(`${row.key}: report does not prove ${row.expected}`)
      continue
    }
    const identity = [
      report.source.sha256,
      report.source.cdHash,
      report.target.cdHash,
      report.target.sha512,
      report.target.size,
      report.source.build,
      report.target.build,
      report.bundleSnapshot.before,
      report.bundleSnapshot.target
    ].join(':')
    if (builds.has(row.arch) && builds.get(row.arch) !== identity)
      issues.push(`${row.key}: signed build differs across the architecture's results`)
    else builds.set(row.arch, identity)
  }
  return issues
}

export function readAcceptanceReports(directory, runAttempt) {
  const reports = []
  const issues = []
  const prefix = `self-update-case-${runAttempt}-`
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'summary.json') continue
    try {
      if (!entry.name.startsWith(prefix) || !entry.isDirectory())
        throw new Error('unexpected artifact name')
      const file = join(directory, entry.name, 'result.json')
      if (!lstatSync(file).isFile()) throw new Error('result.json is not a regular file')
      const report = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof report?.key !== 'string' || entry.name !== prefix + report.key)
        throw new Error('artifact name differs from reported row')
      reports.push(report)
    } catch (error) {
      issues.push(`${entry.name}: invalid acceptance artifact (${error.message})`)
    }
  }
  return { reports, issues }
}

function summarize(directory, testResult) {
  const config = readAcceptanceConfig()
  const selection = selectAcceptance(process.env.SUITE, process.env.ARCHITECTURE)
  const run = {
    sha: process.env.GITHUB_SHA,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT
  }
  const { reports, issues } = readAcceptanceReports(directory, run.runAttempt)
  issues.push(...acceptanceErrors(selection, reports, run, config))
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
