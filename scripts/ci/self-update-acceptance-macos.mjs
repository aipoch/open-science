/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  stat,
  writeFile
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { artifactHash } from '../release-artifact-validation.mjs'
import { deltaArtifact } from './self-update-delta-receipt.mjs'
import {
  bundleIdentifier,
  feedOrigin,
  readAcceptanceConfig,
  releaseOrigin,
  selectAcceptance,
  targetArchive,
  teamIdentifier
} from './self-update-acceptance.mjs'

const run = (binary, args, timeout = 120_000) =>
  execFileSync(binary, args, { encoding: 'utf8', timeout }).trim()
const machineArch = (arch) => (arch === 'x64' ? 'x86_64' : arch)
const plist = (bundle, key) =>
  run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', join(bundle, 'Contents/Info.plist')])

export function requireNative(arch) {
  if (
    process.platform !== 'darwin' ||
    process.arch !== arch ||
    run('/usr/bin/uname', ['-m']) !== machineArch(arch)
  )
    throw new Error(`Acceptance requires a native macOS ${arch} runner`)
}

export function inspectMacBundle(bundle, version, arch) {
  const bundleId = plist(bundle, 'CFBundleIdentifier')
  const bundleVersion = plist(bundle, 'CFBundleShortVersionString')
  const build = plist(bundle, 'CFBundleVersion')
  const executableName = plist(bundle, 'CFBundleExecutable')
  if (
    bundleId !== bundleIdentifier ||
    bundleVersion !== version ||
    !/^\d+(?:\.\d+){0,3}$/.test(build) ||
    !executableName ||
    executableName !== basename(executableName)
  )
    throw new Error(`Unexpected bundle identity in ${bundle}`)
  const executable = join(bundle, 'Contents/MacOS', executableName)
  if (run('/usr/bin/lipo', ['-archs', executable]) !== machineArch(arch))
    throw new Error(`Unexpected executable architecture in ${bundle}`)
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle])
  const details = spawnSync('/usr/bin/codesign', ['-d', '--verbose=4', bundle], {
    encoding: 'utf8'
  })
  const teamId = /^TeamIdentifier=(.+)$/m.exec(details.stderr)?.[1]
  const cdHash = /^CDHash=([a-f0-9]{40})$/m.exec(details.stderr)?.[1]
  const developerId = /^Authority=(Developer ID Application: .+)$/m.exec(details.stderr)?.[1]
  if (
    details.status !== 0 ||
    teamId !== teamIdentifier ||
    !cdHash ||
    !developerId?.endsWith(`(${teamId})`)
  )
    throw new Error(`Invalid Developer ID signature in ${bundle}: ${details.stderr}`)
  run('/usr/bin/sandbox-exec', [
    '-p',
    '(version 1)(allow default)(deny network-outbound (remote udp "*:443"))',
    '/usr/bin/xcrun',
    'stapler',
    'validate',
    bundle
  ])
  return {
    bundleId,
    version,
    build,
    arch,
    executable,
    teamId,
    cdHash,
    developerId,
    notarized: true
  }
}

export async function extractArchive(archive, directory) {
  await mkdir(directory)
  run('/usr/bin/ditto', ['-x', '-k', archive, directory])
  const entries = (await readdir(directory, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && entry.name.endsWith('.app')
  )
  if (entries.length !== 1) throw new Error(`Expected one app in ${archive}`)
  return realpath(join(directory, entries[0].name))
}

export async function downloadTarget(target, directory) {
  const archive = join(directory, target.name)
  run(
    '/usr/bin/curl',
    [
      '--fail',
      '--location',
      '--retry',
      '2',
      '--connect-timeout',
      '15',
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '--silent',
      '--show-error',
      '--output',
      archive,
      target.url
    ],
    300_000
  )
  return { ...target, archive, size: (await stat(archive)).size }
}

export async function verifyTarget(target, archive, directory) {
  const sha256 = artifactHash(archive, 'sha256')
  if (sha256 !== target.sha256)
    throw new Error('Official target ZIP does not match the pinned digest')
  const bundle = await extractArchive(archive, directory)
  return {
    ...inspectMacBundle(bundle, target.version, target.arch),
    bundle,
    sha256,
    sha512: artifactHash(archive, 'sha512', 'base64'),
    size: (await stat(archive)).size
  }
}

export async function snapshotBundle(bundle) {
  const tree = createHash('sha256')
  async function visit(relativePath) {
    const path = join(bundle, relativePath)
    const entry = await lstat(path)
    let payload
    if (entry.isFile()) payload = artifactHash(path, 'sha256')
    else if (entry.isSymbolicLink()) payload = await readlink(path)
    else if (entry.isDirectory()) payload = null
    else throw new Error(`Unexpected bundle file type: ${relativePath}`)
    tree.update(JSON.stringify([relativePath, entry.mode, payload]) + '\n')
    if (entry.isDirectory()) {
      for (const child of (await readdir(path)).sort()) await visit(join(relativePath, child))
    }
  }
  await visit('')
  return tree.digest('hex')
}

export async function serveZipCandidate(
  archive,
  target,
  requests,
  { corruptChecksum = false, port = Number(new URL(feedOrigin).port) } = {}
) {
  const path = '/' + target.name
  const size = (await stat(archive)).size
  const digest = Buffer.from(artifactHash(archive, 'sha512', 'base64'), 'base64')
  if (corruptChecksum) digest[0] ^= 1
  const sha512 = digest.toString('base64')
  // JSON is a valid YAML document. The single altered bit leaves the signed ZIP itself untouched.
  const feed = JSON.stringify({
    version: target.version,
    files: [{ url: target.name, sha512, size }],
    path: target.name,
    sha512
  })
  const manifest = JSON.stringify({ version: target.version, downloads: {} })
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, feedOrigin).pathname
    const status =
      request.method === 'GET' && [path, '/latest-mac.yml', '/version.json'].includes(pathname)
        ? 200
        : 404
    const observed = { path: pathname, status }
    requests.push(observed)
    response.statusCode = status
    if (status === 404) response.end()
    else if (pathname === '/latest-mac.yml') response.end(feed)
    else if (pathname === '/version.json') response.end(manifest)
    else {
      response.setHeader('content-length', size)
      const stream = createReadStream(archive)
      stream.on('error', () => response.destroy())
      response.on('finish', () => {
        observed.bytes = stream.bytesRead
      })
      response.on('close', () => stream.destroy())
      stream.pipe(response)
    }
  })
  await new Promise((listening, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', listening)
  })
  return server
}

export function serveInvalidCandidate(archive, target, requests, port) {
  return serveZipCandidate(archive, target, requests, { corruptChecksum: true, port })
}

async function runCase(rowKey, artifactDir, provenanceDir, installRoot, evidenceDir, deltaDir) {
  const row = selectAcceptance('pr', 'all').rows.find(({ key }) => key === rowKey)
  if (!row?.implemented) throw new Error('No matching macOS acceptance implementation')
  const { arch } = row
  const config = readAcceptanceConfig()
  const { sourceVersion } = config
  const targetSpec = targetArchive(arch, config)
  requireNative(arch)
  await mkdir(evidenceDir, { recursive: true })
  const resultPath = join(evidenceDir, 'result.json')
  const observationPath = join(evidenceDir, 'observation.json')
  const result = {
    key: row.key,
    scenario: row.id,
    platform: row.platform,
    arch,
    path: row.path,
    trigger: row.trigger,
    result: 'failed',
    sha: process.env.GITHUB_SHA,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    feedRequests: []
  }
  let server

  try {
    await mkdir(installRoot)
    const source = JSON.parse(await readFile(join(provenanceDir, 'source.json'), 'utf8'))
    if (source.sha !== result.sha || source.version !== sourceVersion || source.feed !== feedOrigin)
      throw new Error('Wrong source-build provenance')
    const archive = join(artifactDir, `aipoch-open-science-${sourceVersion}-mac-${arch}.zip`)
    const installation = await extractArchive(archive, join(installRoot, 'installation'))
    result.source = {
      ...inspectMacBundle(installation, sourceVersion, arch),
      sha256: artifactHash(archive, 'sha256')
    }
    result.installation = installation
    result.bundleSnapshot = { before: await snapshotBundle(installation) }
    const feed = await readFile(join(installation, 'Contents/Resources/app-update.yml'), 'utf8')
    if (
      !feed.split(/\r?\n/).some((line) => line === `url: ${feedOrigin}`) ||
      feed.includes(releaseOrigin)
    )
      throw new Error('Signed source package does not use the isolated update feed')

    const target = await downloadTarget(targetSpec, installRoot)
    result.target = await verifyTarget(targetSpec, target.archive, join(installRoot, 'target'))
    result.bundleSnapshot.target = await snapshotBundle(result.target.bundle)

    let scenarioEnvironment = {}
    if (row.path === 'prepared_delta') {
      const { prepareDeltaAcceptance } = await import('./self-update-acceptance-delta.mjs')
      const prepared = await prepareDeltaAcceptance({
        row,
        deltaDir,
        target,
        targetIdentity: result.target,
        sourceIdentity: result.source,
        installation,
        requests: result.feedRequests
      })
      server = prepared.server
      scenarioEnvironment = prepared.environment
      result.delta = prepared.evidence
    } else {
      server = await serveZipCandidate(target.archive, target, result.feedRequests, {
        corruptChecksum: row.expected === 'candidate_rejected'
      })
    }
    const fixtures = {
      external_readonly_mapping: ['readonly-mapping', 'MAPPING'],
      occupancy_scan_unknown: ['interrupt-scanner', 'SCANNER']
    }
    if (fixtures[row.id]) {
      const [name, variable] = fixtures[row.id]
      const fixture = join(installRoot, name)
      run('/usr/bin/clang', [
        '-Wall',
        '-Wextra',
        '-Werror',
        `scripts/fixtures/macos-update-${name}.c`,
        '-o',
        fixture
      ])
      scenarioEnvironment[`OPEN_SCIENCE_SELF_UPDATE_${variable}_FIXTURE`] = fixture
    }
    const test = spawn(
      'bash',
      [
        'scripts/ci/run-macos-packaged-e2e.sh',
        'npx',
        'playwright',
        'test',
        'e2e/certification/self-update-acceptance.spec.ts',
        '--retries=0',
        '--output',
        join(evidenceDir, 'playwright')
      ],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          ...scenarioEnvironment,
          OPEN_SCIENCE_E2E_EXECUTABLE: result.source.executable,
          OPEN_SCIENCE_SELF_UPDATE_ACCEPTANCE: observationPath,
          OPEN_SCIENCE_SELF_UPDATE_SCENARIO: row.id,
          OPEN_SCIENCE_SELF_UPDATE_TRIGGER: row.trigger,
          OPEN_SCIENCE_SELF_UPDATE_PATH: row.path,
          OPEN_SCIENCE_SELF_UPDATE_INSTALLATION: installation,
          OPEN_SCIENCE_SELF_UPDATE_TARGET_CDHASH: result.target.cdHash,
          OPEN_SCIENCE_SELF_UPDATE_SOURCE_VERSION: sourceVersion,
          OPEN_SCIENCE_SELF_UPDATE_TARGET_VERSION: target.version,
          PLAYWRIGHT_JSON_OUTPUT_NAME: join(evidenceDir, 'playwright.json')
        }
      }
    )
    const [exitCode, signal] = await once(test, 'exit')
    // Keep intermediate observations even when a test fails.
    const observation = JSON.parse(await readFile(observationPath, 'utf8').catch(() => '{}'))
    const {
      status,
      installer,
      mapping,
      occupancyScan,
      concurrent,
      shipIt,
      prepared,
      installFailure,
      observedTrigger
    } = observation
    Object.assign(result, {
      status,
      installer,
      mapping,
      occupancyScan,
      concurrent,
      shipIt,
      prepared,
      installFailure,
      observedTrigger
    })
    if (exitCode !== 0) throw new Error(`Packaged acceptance failed (${signal ?? exitCode})`)
    if (observation.completed !== true) throw new Error('Missing completed launch observations')
    const accepted = row.expected === 'installed' ? result.target : result.source
    const final = inspectMacBundle(installation, accepted.version, arch)
    result.bundleSnapshot.after = await snapshotBundle(installation)
    const expectedSnapshot =
      row.expected === 'installed' ? result.bundleSnapshot.target : result.bundleSnapshot.before
    if (
      final.cdHash !== accepted.cdHash ||
      result.bundleSnapshot.after !== expectedSnapshot ||
      observation.resources !== join(installation, 'Contents/Resources') ||
      observation.executable !== final.executable
    )
      throw new Error('Relaunched app differs from the expected signed app at the original path')
    result.final = {
      installation,
      resources: observation.resources,
      executable: observation.executable,
      version: final.version,
      cdHash: final.cdHash,
      signatureVerified: true,
      backendReady: observation.backendReady,
      workspaceReady: observation.workspaceReady
    }
    const zipPaths = [
      '/' + target.name,
      deltaArtifact(row.arch, sourceVersion, target.version).zipPath
    ]
    const zipRequests = result.feedRequests.filter(({ path }) => zipPaths.includes(path))
    result.fallbackAttempted = row.path === 'prepared_delta' && zipRequests.length > 0
    result.fallback =
      row.path === 'prepared_delta' &&
      zipRequests.some(({ status }) => status >= 200 && status < 300)
    if (
      result.fallback ||
      (row.path === 'prepared_delta' &&
        (row.expected === 'installed'
          ? result.fallbackAttempted
          : !zipRequests.some(({ status }) => status === 503)))
    )
      throw new Error('Prepared delta unexpectedly fell back to ZIP')
    if (row.path === 'zip' && !zipRequests.some(({ bytes }) => bytes === target.size))
      throw new Error('The update did not consume the full pinned ZIP')
    result.observedPath = observation.observedPath
    result.failurePhase = observation.failurePhase
    result.result = row.expected
  } catch (error) {
    result.error = String(error)
    throw error
  } finally {
    await writeFile(resultPath, JSON.stringify(result, null, 2) + '\n')
    if (server) server.close()
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [action, ...args] = process.argv.slice(2)
  if (action === 'run') await runCase(...args)
  else if (action === 'verify-target') {
    const [arch, archive, directory] = args
    const target = targetArchive(arch, readAcceptanceConfig())
    requireNative(arch)
    console.log(JSON.stringify(await verifyTarget(target, archive, directory), null, 2))
  } else throw new Error('Unknown macOS acceptance command')
}
