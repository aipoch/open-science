import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DigestTransform } from 'builder-util-runtime'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'
import {
  acceptanceErrors,
  reviewedPull,
  requireHeadApproval,
  requireProtectedEnvironment,
  selectAcceptance,
  signingEnvironment,
  sourceVersion,
  targetArchive,
  bundleIdentifier,
  teamIdentifier
} from './self-update-acceptance.mjs'
import { serveInvalidCandidate } from './self-update-acceptance-macos.mjs'

const run = { sha: 'a'.repeat(40), runId: '123', runAttempt: '2' }
const trustedPull = {
  state: 'open',
  draft: false,
  head: { ref: 'fix/update', sha: run.sha, repo: { full_name: 'aipoch/open-science' } },
  base: { ref: 'main', repo: { full_name: 'aipoch/open-science' } },
  user: { login: 'author' }
}
const approval = {
  state: 'APPROVED',
  commit_id: run.sha,
  user: { login: 'reviewer' },
  author_association: 'MEMBER'
}

const passingReport = (() => {
  const identity = {
    bundleId: bundleIdentifier,
    teamId: teamIdentifier,
    developerId: `Developer ID Application: Acceptance fixture (${teamIdentifier})`,
    arch: 'arm64',
    notarized: true,
    cdHash: 'b'.repeat(40)
  }
  return {
    ...run,
    key: 'zip-invalid_candidate-manual-arm64',
    scenario: 'invalid_candidate',
    path: 'zip',
    platform: 'macos',
    arch: 'arm64',
    trigger: 'manual',
    result: 'candidate_rejected',
    fallback: false,
    observedPath: 'zip_download',
    failurePhase: 'zip_checksum',
    feedRequests: [{ path: '/' + targetArchive('arm64').name, status: 200 }],
    status: {
      state: 'error',
      current: sourceVersion,
      latest: targetArchive('arm64').version,
      error: 'sha512 checksum mismatch, expected foo, got bar'
    },
    installation: '/runner/installation/Open-Science.app',
    source: { ...identity, version: sourceVersion, build: sourceVersion, sha256: 'c'.repeat(64) },
    target: {
      ...identity,
      ...targetArchive('arm64'),
      build: targetArchive('arm64').version,
      cdHash: 'd'.repeat(40)
    },
    final: {
      installation: '/runner/installation/Open-Science.app',
      version: sourceVersion,
      cdHash: identity.cdHash,
      signatureVerified: true,
      backendReady: true,
      workspaceReady: true
    }
  }
})()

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
      on: { workflow_dispatch: { inputs: Record<string, { default: string }> } }
      permissions: Record<string, string>
      jobs: Record<string, { needs?: string[]; uses?: string; with?: Record<string, string> }>
    }
    const { build, notarize, acceptance, report } = workflow.jobs
    expect(workflow.on.workflow_dispatch.inputs.suite.default).toBe('pr')
    expect(workflow.on.workflow_dispatch.inputs.architecture.default).toBe('all')
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(build.uses).toBe('./.github/workflows/build.yml')
    expect(notarize.uses).toBe('./.github/workflows/notarize-mac.yml')
    expect(build.with?.acceptance_sha).toBe('${{ needs.plan.outputs.sha }}')
    expect(notarize.with?.acceptance_sha).toBe('${{ needs.plan.outputs.sha }}')
    expect(acceptance.needs).toEqual(['plan', 'notarize'])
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

  it('accepts a complete focused checksum rejection but fails the incomplete PR suite', () => {
    expect(
      acceptanceErrors(selectAcceptance('invalid_candidate', 'arm64'), [passingReport], run)
    ).toEqual([])
    expect(acceptanceErrors(selectAcceptance('pr', 'all'), [passingReport], run)).toHaveLength(19)
  })

  it('serves the real fixture bytes and causes a checksum failure in the updater digest transform', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'self-update-feed-'))
    const target = targetArchive('arm64')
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
      expect(requests).toEqual([
        { path: '/latest-mac.yml', status: 200 },
        { path: '/' + target.name, status: 200 }
      ])
    } finally {
      server.closeAllConnections()
      await new Promise<void>((closed) => server.close(() => closed()))
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('rejects missing, duplicate, skipped, fallback and handoff-only results', () => {
    const selection = selectAcceptance('invalid_candidate', 'arm64')
    expect(acceptanceErrors(selection, [], run)).toHaveLength(1)
    expect(acceptanceErrors(selection, [passingReport, passingReport], run)).toHaveLength(1)
    for (const changes of [
      { result: 'skipped' },
      { result: 'handoff-requested' },
      { fallback: true },
      { runAttempt: '1' },
      { sha: 'f'.repeat(40) },
      { observedPath: 'manual_installer' },
      { feedRequests: [{ path: '/unrelated.zip', status: 200 }] },
      { target: { ...passingReport.target, developerId: 'Apple Development' } },
      { final: { ...passingReport.final, backendReady: false } },
      { final: { ...passingReport.final, installation: '/other/Open-Science.app' } },
      { target: { ...passingReport.target, sha256: 'e'.repeat(64) } }
    ]) {
      expect(
        acceptanceErrors(selection, [{ ...passingReport, ...changes }], run),
        JSON.stringify(changes)
      ).toHaveLength(1)
    }
  })
})
