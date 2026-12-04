/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { artifactHash } from '../release-artifact-validation.mjs'
import {
  bundleIdentifier,
  feedOrigin,
  releaseOrigin,
  selectAcceptance,
  sourceVersion,
  targetArchive,
  teamIdentifier
} from './self-update-acceptance.mjs'

const run = (binary, args) =>
  execFileSync(binary, args, { encoding: 'utf8', timeout: 120_000 }).trim()
const machineArch = (arch) => (arch === 'x64' ? 'x86_64' : arch)
const plist = (bundle, key) =>
  run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', join(bundle, 'Contents/Info.plist')])

function requireNative(arch) {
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

async function extractArchive(archive, directory) {
  await mkdir(directory)
  run('/usr/bin/ditto', ['-x', '-k', archive, directory])
  const entries = (await readdir(directory, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && entry.name.endsWith('.app')
  )
  if (entries.length !== 1) throw new Error(`Expected one app in ${archive}`)
  return realpath(join(directory, entries[0].name))
}

async function downloadTarget(arch, directory) {
  const target = targetArchive(arch)
  const archive = join(directory, target.name)
  run('/usr/bin/curl', [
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
  ])
  return { ...target, archive }
}

async function verifyTarget(arch, archive, directory) {
  const target = targetArchive(arch)
  const sha256 = artifactHash(archive, 'sha256')
  if (sha256 !== target.sha256)
    throw new Error('Official target ZIP does not match the pinned digest')
  const bundle = await extractArchive(archive, directory)
  return { ...inspectMacBundle(bundle, target.version, arch), sha256 }
}

export async function serveInvalidCandidate(
  archive,
  target,
  requests,
  port = Number(new URL(feedOrigin).port)
) {
  const path = '/' + target.name
  const size = (await stat(archive)).size
  const realDigest = Buffer.from(artifactHash(archive, 'sha512', 'base64'), 'base64')
  realDigest[0] ^= 1
  const wrongDigest = realDigest.toString('base64')
  // JSON is a valid YAML document. The single altered bit leaves the signed ZIP itself untouched.
  const feed = JSON.stringify({
    version: target.version,
    files: [{ url: target.name, sha512: wrongDigest, size }],
    path: target.name,
    sha512: wrongDigest
  })
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, feedOrigin).pathname
    const status =
      request.method === 'GET' && [path, '/latest-mac.yml'].includes(pathname) ? 200 : 404
    requests.push({ path: pathname, status })
    response.statusCode = status
    if (status === 404) response.end()
    else if (pathname === '/latest-mac.yml') response.end(feed)
    else {
      response.setHeader('content-length', size)
      const stream = createReadStream(archive)
      stream.on('error', () => response.destroy())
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

async function runCase(rowKey, artifactDir, provenanceDir, installRoot, evidenceDir) {
  const row = selectAcceptance('pr', 'all').rows.find(({ key }) => key === rowKey)
  if (!row?.implemented || row.id !== 'invalid_candidate' || row.path !== 'zip')
    throw new Error('No matching macOS acceptance implementation')
  const { arch } = row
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
    const feed = await readFile(join(installation, 'Contents/Resources/app-update.yml'), 'utf8')
    if (
      !feed.split(/\r?\n/).some((line) => line === `url: ${feedOrigin}`) ||
      feed.includes(releaseOrigin)
    )
      throw new Error('Signed source package does not use the isolated update feed')

    const target = await downloadTarget(arch, installRoot)
    result.target = await verifyTarget(arch, target.archive, join(installRoot, 'target'))
    server = await serveInvalidCandidate(target.archive, target, result.feedRequests)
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
          OPEN_SCIENCE_E2E_EXECUTABLE: result.source.executable,
          OPEN_SCIENCE_SELF_UPDATE_ACCEPTANCE: observationPath,
          OPEN_SCIENCE_SELF_UPDATE_SOURCE_VERSION: sourceVersion,
          OPEN_SCIENCE_SELF_UPDATE_TARGET_VERSION: target.version,
          PLAYWRIGHT_JSON_OUTPUT_NAME: join(evidenceDir, 'playwright.json')
        }
      }
    )
    const [exitCode, signal] = await once(test, 'exit')
    // Keep intermediate observations even when a test fails.
    const observation = JSON.parse(await readFile(observationPath, 'utf8').catch(() => '{}'))
    result.status = observation.status
    if (exitCode !== 0) throw new Error(`Packaged acceptance failed (${signal ?? exitCode})`)
    if (observation.completed !== true) throw new Error('Missing completed launch observations')
    const final = inspectMacBundle(installation, sourceVersion, arch)
    if (
      final.cdHash !== result.source.cdHash ||
      observation.resources !== join(installation, 'Contents/Resources')
    )
      throw new Error('Relaunched app differs from signed A at the original path')
    result.final = {
      installation,
      version: final.version,
      cdHash: final.cdHash,
      signatureVerified: true,
      backendReady: observation.backendReady,
      workspaceReady: observation.workspaceReady
    }
    result.observedPath = 'zip_download'
    result.failurePhase = 'zip_checksum'
    result.fallback = false
    result.result = 'candidate_rejected'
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
    requireNative(arch)
    console.log(JSON.stringify(await verifyTarget(arch, archive, directory), null, 2))
  } else throw new Error('Unknown macOS acceptance command')
}
