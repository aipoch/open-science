/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { execFileSync } from 'node:child_process'
import { createPrivateKey } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { artifactHash } from '../release-artifact-validation.mjs'
import {
  acceptanceManifest,
  feedOrigin,
  readAcceptanceConfig,
  targetArchive
} from './self-update-acceptance.mjs'
import {
  createDeltaReceipt,
  deltaArtifact,
  maxDeltaSize,
  verifyDeltaBytes,
  verifyDeltaEvidence
} from './self-update-delta-receipt.mjs'

const receiptName = 'delta.json'
const acceptanceRun = () => ({
  sha: process.env.GITHUB_SHA,
  runId: process.env.GITHUB_RUN_ID,
  runAttempt: process.env.GITHUB_RUN_ATTEMPT
})

async function readBundleKey(bundle) {
  const key = (await readFile(join(bundle, 'Contents/Resources/mac-sparkle.pub'), 'utf8')).trim()
  const plistKey = execFileSync(
    '/usr/bin/plutil',
    ['-extract', 'SUPublicEDKey', 'raw', '-o', '-', join(bundle, 'Contents/Info.plist')],
    { encoding: 'utf8' }
  ).trim()
  if (key !== plistKey) throw new Error('Acceptance source Sparkle keys differ')
  return key
}

export async function serveDelta(
  receipt,
  bytes,
  requests,
  port = Number(new URL(feedOrigin).port)
) {
  const { zipPath } = deltaArtifact(receipt.arch, receipt.from, receipt.version)
  const feed = JSON.stringify({
    version: receipt.version,
    files: [
      {
        url: zipPath.slice(1),
        size: receipt.zipSize,
        sha512: receipt.zipSha512,
        sparklePublicKey: receipt.key,
        sparkleDelta: {
          from: receipt.from,
          sourceBuild: receipt.sourceBuild,
          targetBuild: receipt.targetBuild,
          size: receipt.size,
          sha512: receipt.sha512,
          signature: receipt.signature,
          zipSignature: receipt.zipSignature,
          pairSignature: receipt.pairSignature
        }
      }
    ]
  })
  const manifest = JSON.stringify({ version: receipt.version, downloads: {} })
  const bodies = new Map([
    ['/latest-mac.yml', feed],
    ['/version.json', manifest],
    [receipt.path, bytes]
  ])
  const server = createServer((request, response) => {
    const path = new URL(request.url, feedOrigin).pathname
    const body = request.method === 'GET' ? bodies.get(path) : undefined
    // The negative handoff case can observe the updater's fallback request without serving a ZIP.
    const status = body !== undefined ? 200 : path === zipPath ? 503 : 404
    const observed = { path, status, bytes: 0 }
    const length = body === undefined ? 0 : Buffer.byteLength(body)
    requests.push(observed)
    response.statusCode = status
    response.setHeader('content-length', length)
    response.once('finish', () => {
      observed.bytes = length
    })
    response.end(body)
  })
  await new Promise((listening, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', listening)
  })
  return server
}

export async function prepareDeltaAcceptance({
  row,
  deltaDir,
  target,
  targetIdentity,
  sourceIdentity,
  installation,
  requests
}) {
  const evidence = JSON.parse(await readFile(join(deltaDir, receiptName), 'utf8'))
  const key = await readBundleKey(installation)
  const { arch } = row
  verifyDeltaEvidence(
    evidence,
    { arch, run: acceptanceRun(), source: sourceIdentity, target: targetIdentity },
    key
  )
  const { name } = deltaArtifact(arch, sourceIdentity.version, target.version)
  const patch = await readFile(join(deltaDir, name))
  verifyDeltaBytes(evidence, patch, await readFile(target.archive))
  const server = await serveDelta(evidence, patch, requests)
  return {
    server,
    evidence,
    environment: { OPEN_SCIENCE_SELF_UPDATE_DELTA_SIZE: String(evidence.size) }
  }
}

async function generate(arch, sourceDir, provenanceDir, output) {
  const config = readAcceptanceConfig()
  const { sourceVersion } = config
  const targetSpec = targetArchive(arch, config)
  const run = acceptanceRun()
  const privateKey = process.env.ACCEPTANCE_MAC_SPARKLE_PRIVATE_KEY
  delete process.env.ACCEPTANCE_MAC_SPARKLE_PRIVATE_KEY
  if (
    !/^[0-9a-f]{40}$/.test(run.sha ?? '') ||
    run.sha !== process.env.ACCEPTANCE_SHA ||
    run.sha !== execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() ||
    !/^\d+$/.test(run.runId ?? '') ||
    !/^\d+$/.test(run.runAttempt ?? '')
  )
    throw new Error('Prepared delta generation requires the exact reviewed workflow checkout')
  const expectedKey = process.env.ACCEPTANCE_MAC_SPARKLE_PUBLIC_KEY
  if (!privateKey || !expectedKey || expectedKey === process.env.RELEASE_SPARKLE_PUBLIC_KEY)
    throw new Error('Prepared delta generation requires a dedicated acceptance Sparkle key')
  const secret = createPrivateKey({
    key: Buffer.from(privateKey, 'base64'),
    type: 'pkcs8',
    format: 'der'
  })

  const {
    requireNative,
    inspectMacBundle,
    extractArchive,
    downloadTarget,
    verifyTarget,
    snapshotBundle
  } = await import('./self-update-acceptance-macos.mjs')
  requireNative(arch)
  const provenance = JSON.parse(await readFile(join(provenanceDir, 'source.json'), 'utf8'))
  if (
    provenance.sha !== run.sha ||
    provenance.version !== sourceVersion ||
    provenance.feed !== feedOrigin ||
    provenance.manifest !== acceptanceManifest
  )
    throw new Error('Wrong source-build provenance for prepared delta')
  const temp = await mkdtemp(join(tmpdir(), 'self-update-prepared-delta-'))
  try {
    const sourceZip = join(sourceDir, `aipoch-open-science-${sourceVersion}-mac-${arch}.zip`)
    const sourceApp = await extractArchive(sourceZip, join(temp, 'source'))
    const source = {
      ...inspectMacBundle(sourceApp, sourceVersion, arch),
      sha256: artifactHash(sourceZip, 'sha256')
    }
    const sourceFeed = await readFile(join(sourceApp, 'Contents/Resources/app-update.yml'), 'utf8')
    if (
      !sourceFeed.split(/\r?\n/).includes(`url: ${feedOrigin}`) ||
      (await readBundleKey(sourceApp)) !== expectedKey
    )
      throw new Error('Signed source package lacks the isolated feed or acceptance Sparkle key')
    const targetZip = await downloadTarget(targetSpec, temp)
    const targetDir = join(temp, 'target')
    const target = await verifyTarget(targetSpec, targetZip.archive, targetDir)
    const targetApp = join(targetDir, 'Open-Science.app')
    if ((await readBundleKey(targetApp)) === expectedKey)
      throw new Error('Acceptance Sparkle key is present in the official target')
    const { name } = deltaArtifact(arch, source.version, target.version)
    const patchPath = join(temp, name)
    const binaryDelta = join(sourceApp, 'Contents/MacOS/BinaryDelta')
    execFileSync(
      binaryDelta,
      ['create', '--version=4', '--compression=lzma', sourceApp, targetApp, patchPath],
      { timeout: 420_000 }
    )
    const size = (await stat(patchPath)).size
    if (size <= 0 || size > maxDeltaSize || size >= (await stat(targetZip.archive)).size)
      throw new Error(`Prepared delta size is ineligible for the updater: ${size}`)
    const rebuiltApp = join(temp, 'rebuilt.app')
    execFileSync(binaryDelta, ['apply', sourceApp, rebuiltApp, patchPath], { timeout: 120_000 })
    const rebuilt = inspectMacBundle(rebuiltApp, target.version, arch)
    if (
      rebuilt.build !== target.build ||
      rebuilt.developerId !== target.developerId ||
      (await snapshotBundle(rebuiltApp)) !== (await snapshotBundle(targetApp))
    )
      throw new Error('Rebuilt application differs from the official target identity')
    const patch = await readFile(patchPath)
    const zip = await readFile(targetZip.archive)
    const receipt = createDeltaReceipt(
      { arch, run, source, target, rebuiltCDHash: rebuilt.cdHash, patch, zip },
      secret
    )
    verifyDeltaEvidence(receipt, { arch, run, source, target }, expectedKey)
    verifyDeltaBytes(receipt, patch, zip)
    await mkdir(output)
    await writeFile(join(output, name), patch, { flag: 'wx' })
    await writeFile(join(output, receiptName), JSON.stringify(receipt, null, 2) + '\n', {
      flag: 'wx'
    })
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  await generate(...process.argv.slice(2))
