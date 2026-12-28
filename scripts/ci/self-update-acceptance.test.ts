import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DigestTransform } from 'builder-util-runtime'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'
import {
  acceptanceErrors,
  readAcceptanceReports,
  readAcceptanceConfig,
  reviewedPull,
  requireHeadApproval,
  requireProtectedEnvironment,
  selectAcceptance,
  signingEnvironment,
  targetArchive,
  bundleIdentifier,
  teamIdentifier
} from './self-update-acceptance.mjs'
import { serveInvalidCandidate } from './self-update-acceptance-macos.mjs'
import { createDeltaReceipt, deltaArtifact } from './self-update-delta-receipt.mjs'

const run = { sha: 'a'.repeat(40), runId: '123', runAttempt: '2' }
const trustedPull = {
  number: 42,
  state: 'open',
  draft: false,
  head: { ref: 'fix/update', sha: run.sha, repo: { full_name: 'aipoch/open-science' } },
  base: { ref: 'main', repo: { full_name: 'aipoch/open-science' } },
  user: { login: 'author' }
}
const forkPull = {
  ...trustedPull,
  head: {
    ref: 'dev',
    sha: run.sha,
    repo: { full_name: 'wen2zhou/open-science', fork: true }
  }
}
const approval = {
  state: 'APPROVED',
  commit_id: run.sha,
  user: { login: 'reviewer' },
  author_association: 'MEMBER'
}

const installation = '/runner/installation/Open-Science.app'
const receiptKey = generateKeyPairSync('ed25519').privateKey
const signedEnv = {
  SELF_UPDATE_SOURCE_VERSION: '7.9.9',
  SELF_UPDATE_TARGET_VERSION: '7.10.0',
  SELF_UPDATE_TARGET_SHA256_ARM64: '1'.repeat(64),
  SELF_UPDATE_TARGET_SHA256_X64: '2'.repeat(64)
}
const config = readAcceptanceConfig(signedEnv)
const { sourceVersion, targetVersion } = config

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function validReport(row: ReturnType<typeof selectAcceptance>['rows'][number]) {
  const { arch, expected, id, key, path, platform, trigger } = row
  const archive = targetArchive(arch, config)
  const delta = path === 'prepared_delta'
  const installed = expected === 'installed'
  const badZIP = !installed && !delta
  const format = delta ? 'app' : 'zip'
  const fileName = delta ? 'Open-Science.app' : archive.name
  const identity = {
    bundleId: bundleIdentifier,
    teamId: teamIdentifier,
    developerId: `Developer ID Application: Acceptance fixture (${teamIdentifier})`,
    arch,
    notarized: true
  }
  const source = {
    ...identity,
    cdHash: 'b'.repeat(40),
    version: sourceVersion,
    build: sourceVersion,
    sha256: 'c'.repeat(64),
    executable: installation + '/Contents/MacOS/Open-Science'
  }
  const zip = Buffer.from('target archive')
  const target = {
    ...identity,
    ...archive,
    build: archive.version,
    cdHash: 'd'.repeat(40),
    sha512: createHash('sha512').update(zip).digest('base64'),
    size: zip.length
  }
  const checksum = Buffer.from(target.sha512, 'base64')
  checksum[0] ^= 1
  const before = 'a'.repeat(64)
  const after = 'b'.repeat(64)
  const deltaFile = deltaArtifact(arch, sourceVersion, targetVersion)
  const receipt = createDeltaReceipt(
    {
      arch,
      run,
      source,
      target,
      rebuiltCDHash: target.cdHash,
      patch: Buffer.from('delta'),
      zip
    },
    receiptKey
  )
  const resource = installation + '/Contents/Resources/Assets.car'
  const mapped = { pid: 81, size: 23, fnv1a64: 'c'.repeat(16) }
  return {
    ...run,
    key,
    scenario: id,
    path,
    platform,
    arch,
    trigger,
    result: expected,
    fallback: false,
    observedPath: delta ? 'prepared_delta' : installed ? 'shipit' : 'zip_download',
    observedTrigger: badZIP
      ? 'download_rejected'
      : trigger === 'quit'
        ? 'ordinary_quit'
        : 'manual_apply',
    failurePhase: installed ? undefined : delta ? 'prepared_signature' : 'zip_checksum',
    feedRequests: [
      { path: '/latest-mac.yml', status: 200 },
      delta
        ? { path: deltaFile.path, status: 200, bytes: receipt.size }
        : { path: '/' + archive.name, status: 200, bytes: target.size },
      ...(delta && !installed ? [{ path: deltaFile.zipPath, status: 503, bytes: 0 }] : [])
    ],
    status: badZIP
      ? {
          state: 'error',
          current: sourceVersion,
          latest: targetVersion,
          error: `sha512 checksum mismatch, expected ${checksum.toString('base64')}, got ${target.sha512}`
        }
      : {
          state: 'ready',
          current: sourceVersion,
          latest: targetVersion,
          automaticDownloads: trigger === 'quit',
          artifactSha512: receipt.zipSha512,
          localPath: '/runner/cache/' + fileName
        },
    installer: badZIP ? null : { fileName, format, platform: 'darwin' },
    installation,
    bundleSnapshot: { before, target: after, after: installed ? after : before },
    source,
    target,
    final: {
      installation,
      resources: installation + '/Contents/Resources',
      executable: source.executable,
      version: installed ? targetVersion : sourceVersion,
      cdHash: installed ? target.cdHash : source.cdHash,
      signatureVerified: true,
      backendReady: true,
      workspaceReady: true
    },
    ...(delta
      ? {
          delta: receipt,
          fallbackAttempted: !installed,
          prepared: {
            path: '/runner/cache/' + fileName,
            cdHash: target.cdHash,
            exchanged: installed,
            invalidated: !installed,
            sourceInode: '37',
            candidateInode: '80',
            installedInode: installed ? '80' : undefined,
            supersededInode: installed ? '37' : undefined
          },
          ...(installed
            ? {}
            : {
                installFailure: {
                  state: 'error',
                  current: sourceVersion,
                  latest: targetVersion,
                  error: 'HTTP 503'
                }
              })
        }
      : installed
        ? { shipIt: { started: 1, completed: 1, pid: 80, log: 'shipit-stderr.log' } }
        : {}),
    ...(id === 'external_readonly_mapping'
      ? {
          mapping: {
            resource,
            before: mapped,
            after: { ...mapped },
            lsof: `p81\nftxt\nn${resource}\n`
          }
        }
      : {}),
    ...(id === 'occupancy_scan_unknown'
      ? {
          occupancyScan: {
            detail: 'occupancy-unknown',
            reason: '/usr/sbin/lsof was terminated',
            executable: '/usr/sbin/lsof',
            parentPid: 51,
            scannerPid: 61
          }
        }
      : {}),
    ...(id === 'concurrent_install'
      ? {
          concurrent: {
            contenderPid: 82,
            blockedReason: 'installation-busy',
            blockedMessage: 'Installation coordination is busy.',
            overlappingCalls: 2,
            acceptedHandoffs: 1
          }
        }
      : {})
  }
}

const signedSuite = selectAcceptance('pr', 'all')
const passingReport = validReport(
  signedSuite.rows.find(({ key }) => key === 'zip-invalid_candidate-manual-arm64')!
)

describe('Self-update acceptance configuration', () => {
  it('pins archive names, version, official URLs and architecture digests to the supplied values', () => {
    expect(config.sourceVersion).toBe('7.9.9')
    for (const [arch, digest] of [
      ['arm64', signedEnv.SELF_UPDATE_TARGET_SHA256_ARM64],
      ['x64', signedEnv.SELF_UPDATE_TARGET_SHA256_X64]
    ]) {
      const name = `aipoch-open-science-7.10.0-mac-${arch}.zip`
      expect(targetArchive(arch, config)).toEqual({
        arch,
        name,
        version: '7.10.0',
        sha256: digest,
        url: `https://github.com/aipoch/open-science/releases/download/v7.10.0/${name}`
      })
    }
  })

  it('requires canonical stable versions and a strictly newer target', () => {
    for (const name of ['SELF_UPDATE_SOURCE_VERSION', 'SELF_UPDATE_TARGET_VERSION']) {
      for (const version of [
        undefined,
        '',
        'v7.9.9',
        '07.9.9',
        '7.09.9',
        '7.9.09',
        '7.9',
        '7.9.9.0',
        '7.9.9-alpha.0',
        '7.9.9+build',
        ' 7.9.9',
        '7.9.9\n',
        '9007199254740992.0.0'
      ])
        expect(() => readAcceptanceConfig({ ...signedEnv, [name]: version })).toThrow(name)
    }
    for (const version of ['7.9.9', '7.9.8', '6.99.99'])
      expect(() =>
        readAcceptanceConfig({ ...signedEnv, SELF_UPDATE_TARGET_VERSION: version })
      ).toThrow('SELF_UPDATE_TARGET_VERSION must be higher than SELF_UPDATE_SOURCE_VERSION')
  })

  it('requires both digests before planning even when the selection uses one architecture', () => {
    for (const name of ['SELF_UPDATE_TARGET_SHA256_ARM64', 'SELF_UPDATE_TARGET_SHA256_X64']) {
      for (const digest of [undefined, '', '0'.repeat(63), 'g'.repeat(64), 'A'.repeat(64)])
        expect(() => readAcceptanceConfig({ ...signedEnv, [name]: digest })).toThrow(name)
    }
    const result = spawnSync(process.execPath, ['scripts/ci/self-update-acceptance.mjs', 'plan'], {
      encoding: 'utf8',
      env: { ...signedEnv, SUITE: 'pr', ARCHITECTURE: 'arm64', SELF_UPDATE_TARGET_SHA256_X64: '' }
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('SELF_UPDATE_TARGET_SHA256_X64 must be')
  })
})

describe('Self-update acceptance review and signing boundary', () => {
  it('requires an exact same-repository head and an independent active approval', () => {
    const dispatch = { sha: run.sha, branch: 'fix/update' }
    expect(reviewedPull([trustedPull], dispatch)).toBe(trustedPull)
    expect(() => reviewedPull([trustedPull], { ...dispatch, sha: 'b'.repeat(40) })).toThrow()
    expect(() => reviewedPull([trustedPull, trustedPull], dispatch)).toThrow()
    expect(() =>
      reviewedPull(
        [
          {
            ...trustedPull,
            head: { ...trustedPull.head, repo: { full_name: 'fork/open-science' } }
          }
        ],
        dispatch
      )
    ).toThrow()
    expect(() => requireHeadApproval(trustedPull, 'APPROVED', [approval])).not.toThrow()
    expect(() => requireHeadApproval(trustedPull, 'REVIEW_REQUIRED', [approval])).toThrow()
    expect(() =>
      requireHeadApproval(trustedPull, 'APPROVED', [{ ...approval, commit_id: 'b'.repeat(40) }])
    ).toThrow()
    expect(() =>
      requireHeadApproval(trustedPull, 'APPROVED', [{ ...approval, user: trustedPull.user }])
    ).toThrow()
    expect(() =>
      requireHeadApproval(trustedPull, 'APPROVED', [approval, { ...approval, state: 'DISMISSED' }])
    ).toThrow()
  })

  it('associates an upstream dispatch with exactly one reviewed fork PR at its current head', () => {
    const dispatch = { sha: run.sha, branch: 'codex/self-update-acceptance/pr-42' }
    expect(reviewedPull([forkPull], dispatch)).toBe(forkPull)
    expect(() => requireHeadApproval(forkPull, 'APPROVED', [approval])).not.toThrow()
    expect(() => reviewedPull([forkPull], { ...dispatch, branch: 'main' })).toThrow()
    expect(() => reviewedPull([forkPull], { ...dispatch, sha: 'b'.repeat(40) })).toThrow()
    expect(() => reviewedPull([forkPull, { ...forkPull, number: 73 }], dispatch)).toThrow()
    expect(() => reviewedPull([{ ...forkPull, draft: true }], dispatch)).toThrow()
    expect(() =>
      reviewedPull([{ ...forkPull, base: { ...forkPull.base, ref: 'dev' } }], dispatch)
    ).toThrow()
  })

  it('requires the signing environment to prevent self-approval', () => {
    const protection = {
      type: 'required_reviewers',
      prevent_self_review: true,
      reviewers: [{ type: 'Team' }]
    }
    expect(() =>
      requireProtectedEnvironment({ name: signingEnvironment, protection_rules: [protection] })
    ).not.toThrow()
    expect(() =>
      requireProtectedEnvironment({
        name: signingEnvironment,
        protection_rules: [{ ...protection, prevent_self_review: false }]
      })
    ).toThrow()
    expect(() => requireProtectedEnvironment({ name: signingEnvironment })).toThrow()
  })

  it.skipIf(process.platform === 'win32')(
    'guards the exact SHA in both reusable shell jobs',
    () => {
      const cases = [
        {
          file: 'build.yml',
          job: 'setup',
          step: 'Validate acceptance build inputs',
          invalid: [{ ACCEPTANCE_SHA: 'b'.repeat(40) }, { ACCEPTANCE_MODE: 'false' }]
        },
        {
          file: 'notarize-mac.yml',
          job: 'notarize',
          step: 'Require unpublished build artifacts',
          invalid: [
            { GITHUB_SHA: 'b'.repeat(40) },
            { SOURCE_RUN: '123' },
            { CERTIFIED_BUILD: 'true' }
          ]
        }
      ]
      for (const { file, job, step, invalid } of cases) {
        const workflow = load(readFileSync('.github/workflows/' + file, 'utf8')) as {
          jobs: Record<string, { steps: { name?: string; run?: string }[] }>
        }
        const script = workflow.jobs[job].steps.find(({ name }) => name === step)?.run
        if (!script) throw new Error(`Missing guard in ${file}`)
        const env = {
          GITHUB_SHA: run.sha,
          ACCEPTANCE_SHA: run.sha,
          ACCEPTANCE_MODE: 'true',
          FROM_RUN: 'true',
          SOURCE_RUN: '',
          CERTIFIED_BUILD: 'false',
          OPERATION: 'notarize',
          ARCHITECTURE: 'all'
        }
        expect(spawnSync('bash', ['-euo', 'pipefail', '-c', script], { env }).status).toBe(0)
        for (const invalidInput of invalid) {
          expect(
            spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
              env: { ...env, ...invalidInput }
            }).status
          ).toBe(1)
        }
      }
    }
  )

  it('pins reusable calls and keeps signing credentials away from the test matrix', () => {
    const yaml = readFileSync('.github/workflows/self-update-acceptance.yml', 'utf8')
    const workflow = load(yaml) as {
      permissions: Record<string, string>
      jobs: Record<
        string,
        { needs?: string[] | string; uses?: string; with?: Record<string, string> }
      >
    }
    const { build, notarize, acceptance, report } = workflow.jobs
    expect(JSON.stringify(workflow.jobs.quick)).not.toMatch(
      /secrets\.|environment|notarize|SELF_UPDATE_(?:SOURCE|TARGET)/
    )
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(build.uses).toBe('./.github/workflows/build.yml')
    expect(notarize.uses).toBe('./.github/workflows/notarize-mac.yml')
    expect(build.with?.acceptance_sha).toBe('${{ needs.plan.outputs.sha }}')
    expect(notarize.with?.acceptance_sha).toBe('${{ needs.plan.outputs.sha }}')
    expect(acceptance.needs).toEqual(['plan', 'notarize', 'prepared-delta'])
    expect(acceptance).not.toHaveProperty('environment')
    expect(JSON.stringify(acceptance)).not.toContain('secrets.')
    expect(report.needs).toContain('acceptance')
    expect(yaml).not.toContain('secrets: inherit')
    expect(yaml).not.toContain('contents: write')
  })
})

describe('Self-update acceptance results', () => {
  it('tracks both native architectures, both install paths and ordinary-quit rows', () => {
    const selection = selectAcceptance('pr', 'all')
    expect(selection.mode).toBe('pr')
    expect(selection.rows).toHaveLength(20)
    expect(selection.rows.map(({ key }) => key)).toEqual([
      ...new Set(selection.rows.map(({ key }) => key))
    ])
    expect(selection.rows.filter(({ trigger }) => trigger === 'quit')).toHaveLength(4)
    expect(selectAcceptance('pr', 'arm64').mode).toBe('diagnostic')
    expect(() => selectAcceptance('pr', 'toString')).toThrow()
    expect(() => selectAcceptance('unknown', 'all')).toThrow()
  })

  it('certifies the full matrix only when every signed scenario produced evidence', () => {
    const reports = signedSuite.rows.map(validReport)
    expect(acceptanceErrors(signedSuite, reports, run, config)).toEqual([])
    expect(acceptanceErrors(signedSuite, [passingReport], run, config)).toHaveLength(19)
    const selection = selectAcceptance('invalid_candidate', 'arm64')
    expect(acceptanceErrors(selection, [passingReport], run, config)).toHaveLength(1)
    expect(
      acceptanceErrors(
        selection,
        reports.filter(({ key }) => selection.rows.some((row) => row.key === key)),
        run,
        config
      )
    ).toEqual([])
  })

  it('associates result files with the artifact name and exact workflow attempt', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'self-update-reports-'))
    try {
      const correct = join(directory, `self-update-case-${run.runAttempt}-${passingReport.key}`)
      const wrongRow = join(directory, `self-update-case-${run.runAttempt}-wrong-row`)
      const wrongAttempt = join(directory, `self-update-case-1-${passingReport.key}`)
      const malformed = join(directory, `self-update-case-${run.runAttempt}-malformed`)
      await Promise.all([correct, wrongRow, wrongAttempt, malformed].map((path) => mkdir(path)))
      await Promise.all(
        [correct, wrongRow, wrongAttempt, malformed].map((path) =>
          writeFile(
            join(path, 'result.json'),
            path === malformed ? '{' : JSON.stringify(passingReport)
          )
        )
      )
      const { reports, issues } = readAcceptanceReports(directory, run.runAttempt)
      expect(reports).toEqual([JSON.parse(JSON.stringify(passingReport))])
      expect(issues).toHaveLength(3)
      expect(issues).toEqual(
        expect.arrayContaining([
          expect.stringContaining('wrong-row'),
          expect.stringContaining('self-update-case-1-'),
          expect.stringContaining('malformed')
        ])
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('serves the real fixture bytes and causes a checksum failure in the updater digest transform', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'self-update-feed-'))
    const target = targetArchive('arm64', config)
    const bytes = Buffer.from('archive fixture bytes')
    const archive = join(directory, target.name)
    const requests: { path: string; status: number }[] = []
    await writeFile(archive, bytes)
    const server = await serveInvalidCandidate(archive, target, requests, 0)
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing test feed address')
      const origin = `http://127.0.0.1:${address.port}`
      const feed = await (await fetch(origin + '/latest-mac.yml')).json()
      expect(feed).toMatchObject({
        version: target.version,
        files: [{ url: target.name, size: bytes.length }]
      })
      const response = await fetch(origin + '/' + feed.files[0].url)
      const offered = Buffer.from(await response.arrayBuffer())
      expect(offered).toEqual(bytes)
      expect(feed.files[0].sha512).not.toBe(createHash('sha512').update(bytes).digest('base64'))
      const checksum = new DigestTransform(feed.files[0].sha512)
      const rejection = new Promise((resolve) => checksum.once('error', resolve))
      checksum.end(offered)
      await expect(rejection).resolves.toMatchObject({
        code: 'ERR_CHECKSUM_MISMATCH',
        message: expect.stringMatching(/^sha512 checksum mismatch/)
      })
      await expect
        .poll(() => requests)
        .toEqual([
          { path: '/latest-mac.yml', status: 200 },
          { path: '/' + target.name, status: 200, bytes: bytes.length }
        ])
    } finally {
      server.closeAllConnections()
      await new Promise<void>((closed) => server.close(() => closed()))
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('rejects missing, duplicate, skipped, fallback and handoff-only results', () => {
    const selection = {
      ...signedSuite,
      rows: signedSuite.rows.filter(({ key }) => key === passingReport.key)
    }
    expect(acceptanceErrors(selection, [], run, config)).toHaveLength(1)
    expect(acceptanceErrors(selection, [passingReport, passingReport], run, config)).toHaveLength(1)
    for (const changes of [
      { result: 'skipped' },
      { result: 'handoff-requested' },
      { fallback: true },
      { runAttempt: '1' },
      { sha: 'f'.repeat(40) },
      { observedPath: 'manual_installer' },
      { observedTrigger: 'manual_apply' },
      { installer: { fileName: 'unexpected.zip', format: 'zip', platform: 'darwin' } },
      { feedRequests: [null] },
      { feedRequests: [{ path: '/unrelated.zip', status: 200 }] },
      { target: { ...passingReport.target, developerId: 'Apple Development' } },
      { final: { ...passingReport.final, backendReady: false } },
      { final: { ...passingReport.final, installation: '/other/Open-Science.app' } },
      {
        final: { ...passingReport.final, resources: '/other/Open-Science.app/Contents/Resources' }
      },
      {
        bundleSnapshot: {
          ...passingReport.bundleSnapshot,
          after: passingReport.bundleSnapshot.target
        }
      },
      { target: { ...passingReport.target, sha256: 'e'.repeat(64) } }
    ]) {
      expect(
        acceptanceErrors(selection, [{ ...passingReport, ...changes }], run, config),
        JSON.stringify(changes)
      ).toHaveLength(1)
    }
  })

  it('rejects substitute path, scan, mapping, and concurrent install evidence', () => {
    const reports = signedSuite.rows.map(validReport)
    type Report = (typeof reports)[number]
    const mutatedReports = (key: string, changes: Partial<Report>): typeof reports =>
      reports.map((report) => (report.key === key ? { ...report, ...changes } : report))
    const checker = (key: string, changes: Parameters<typeof mutatedReports>[1]): void => {
      expect(acceptanceErrors(signedSuite, mutatedReports(key, changes), run, config)).toEqual([
        expect.stringContaining(key)
      ])
    }
    const quit = reports.find(({ key }) => key === 'zip-external_readonly_mapping-quit-arm64')!
    checker(quit.key, { observedTrigger: 'manual_apply' })
    checker(quit.key, { shipIt: { ...quit.shipIt!, completed: 0 } })
    checker(quit.key, {
      mapping: { ...quit.mapping!, lsof: quit.mapping!.lsof.replace('ftxt', 'f19') }
    })
    checker(quit.key, { mapping: { ...quit.mapping!, after: { ...quit.mapping!.after, pid: 82 } } })
    const scan = reports.find(
      ({ key }) => key === 'prepared_delta-occupancy_scan_unknown-manual-x64'
    )!
    checker(scan.key, { occupancyScan: { ...scan.occupancyScan!, reason: '' } })
    checker(scan.key, { delta: { ...scan.delta!, sourceBuild: sourceVersion + '.1' } })
    checker(scan.key, { prepared: { ...scan.prepared!, installedInode: '37' } })
    const concurrent = reports.find(({ key }) => key === 'zip-concurrent_install-manual-arm64')!
    checker(concurrent.key, { concurrent: { ...concurrent.concurrent!, acceptedHandoffs: 2 } })
    const delta = reports.find(({ key }) => key === 'prepared_delta-invalid_candidate-manual-x64')!
    checker(delta.key, { fallbackAttempted: false })
    checker(delta.key, { prepared: { ...delta.prepared!, invalidated: false } })
    checker(delta.key, { installFailure: { ...delta.installFailure!, error: 'checksum mismatch' } })
    checker(delta.key, {
      feedRequests: delta.feedRequests.map((request) =>
        request.status === 503 ? { ...request, status: 200 } : request
      )
    })
  })
})
