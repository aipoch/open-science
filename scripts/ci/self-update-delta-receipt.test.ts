import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { MacSparkleUpdate } from '../../src/main/update/mac-sparkle'
import { serveDelta } from './self-update-acceptance-delta.mjs'
import {
  createDeltaReceipt,
  deltaArtifact,
  verifyDeltaBytes,
  verifyDeltaEvidence
} from './self-update-delta-receipt.mjs'

const source = {
  version: '1.3.99',
  build: '1.3.99',
  sha256: 'a'.repeat(64),
  cdHash: 'b'.repeat(40)
}
const target = {
  version: '1.4.1',
  build: '1.4.1',
  sha256: 'c'.repeat(64),
  cdHash: 'd'.repeat(40)
}
const run = { sha: 'e'.repeat(40), runId: '123', runAttempt: '2' }
const basis = { arch: 'arm64', run, source, target }
const patch = Buffer.from('native differential update fixture')
const zip = Buffer.from('the complete ZIP fixture with the target files')

function fixture(rebuiltCDHash = target.cdHash): ReturnType<typeof createDeltaReceipt> {
  const { privateKey } = generateKeyPairSync('ed25519')
  return createDeltaReceipt({ ...basis, rebuiltCDHash, patch, zip }, privateKey)
}

it('binds the signed patch to exact source, ZIP, rebuilt identity, and workflow attempt', () => {
  const receipt = fixture()
  expect(() => verifyDeltaEvidence(receipt, basis, receipt.key)).not.toThrow()
  expect(() => verifyDeltaBytes(receipt, patch, zip)).not.toThrow()
  expect(() => verifyDeltaEvidence(receipt, basis, fixture().key)).toThrow()
  expect(() => verifyDeltaEvidence(receipt, { ...basis, arch: 'x64' })).toThrow()
  expect(() =>
    verifyDeltaEvidence(receipt, { ...basis, run: { ...run, runAttempt: '3' } })
  ).toThrow()
  expect(() =>
    verifyDeltaEvidence(receipt, { ...basis, source: { ...source, sha256: 'f'.repeat(64) } })
  ).toThrow()
  expect(() => verifyDeltaEvidence(fixture('f'.repeat(40)), basis)).toThrow()
  expect(() =>
    verifyDeltaEvidence({ ...receipt, pairSignature: Buffer.alloc(64).toString('base64') }, basis)
  ).toThrow()
  expect(() => verifyDeltaBytes(receipt, Buffer.alloc(patch.length), zip)).toThrow()
  expect(() => verifyDeltaBytes(receipt, patch, Buffer.alloc(zip.length))).toThrow()
})

it('serves a native updater-compatible authenticated offer without serving ZIP bytes', async () => {
  const receipt = fixture()
  const requests: { path: string; status: number; bytes: number }[] = []
  const installation = await mkdtemp(join(tmpdir(), 'self-update-delta-fixture-'))
  const server = await serveDelta(receipt, patch, requests, 0)
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const feed = await fetch(origin + '/latest-mac.yml').then((response) => response.json())
    const updater = new MacSparkleUpdate(receipt.key, installation, basis.arch, installation, {
      allowedProcessIds: () => [],
      exchange: () => {}
    })
    updater.select(source.version, feed.version, feed.files)
    expect(updater.artifact).toEqual({
      patchSize: patch.length,
      zipSize: zip.length,
      zipSha512: receipt.zipSha512
    })
    const { path, zipPath } = deltaArtifact(basis.arch, source.version, target.version)
    const downloaded = await fetch(origin + path)
    expect(downloaded.status).toBe(200)
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(patch)
    const fallback = await fetch(origin + zipPath)
    expect(fallback.status).toBe(503)
    expect((await fallback.arrayBuffer()).byteLength).toBe(0)
    expect(requests).toEqual([
      { path: '/latest-mac.yml', status: 200, bytes: expect.any(Number) },
      { path, status: 200, bytes: patch.length },
      { path: zipPath, status: 503, bytes: 0 }
    ])
  } finally {
    await new Promise<void>((closed, rejected) =>
      server.close((error?: Error) => (error ? rejected(error) : closed()))
    )
    await rm(installation, { recursive: true, force: true })
  }
})
