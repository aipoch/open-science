import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  createReproductionAttemptMarker,
  LEGACY_REPRODUCTION_ATTEMPT_MAX_AGE_MS,
  REPRODUCTION_ATTEMPT_MARKER,
  REPRODUCTION_ATTEMPT_PREFIX,
  reproductionAttemptPrefix,
  sweepAbandonedReproductionAttempts
} from './attempt-ownership'

const parents: string[] = []

afterEach(async () => {
  for (const parent of parents.splice(0)) await rm(parent, { recursive: true, force: true })
})

const createParent = async (): Promise<string> => {
  const parent = await mkdtemp(join(tmpdir(), 'reproduction-attempt-sweep-'))
  parents.push(parent)
  return parent
}

const createAttempt = async (
  parent: string,
  name: string,
  marker: string | undefined
): Promise<string> => {
  const root = join(parent, `${REPRODUCTION_ATTEMPT_PREFIX}${name}`)
  await mkdir(join(root, 'environments', 'env', 'lib'), { recursive: true })
  await writeFile(join(root, 'environments', 'env', 'lib', 'payload.bin'), 'restored package')
  if (marker !== undefined) await writeFile(join(root, REPRODUCTION_ATTEMPT_MARKER), marker)
  return root
}

const ownerMarker = (pid: number, instanceId: string): string =>
  JSON.stringify({ version: 1, token: 'token', pid, instanceId, createdAt: 1 })

describe('reproduction attempt ownership', () => {
  it('records the owner pid and instance in the marker and the attempt name', () => {
    const marker = JSON.parse(createReproductionAttemptMarker())
    expect(marker).toMatchObject({ version: 1, pid: process.pid })
    expect(marker.instanceId).toEqual(expect.any(String))
    expect(marker.token).not.toBe(JSON.parse(createReproductionAttemptMarker()).token)
    expect(reproductionAttemptPrefix()).toBe(`${REPRODUCTION_ATTEMPT_PREFIX}${process.pid}-`)
  })

  it('removes attempts whose owner process is gone and keeps live owners', async () => {
    const parent = await createParent()
    const dead = await createAttempt(parent, '41-dead', ownerMarker(41, 'old'))
    const live = await createAttempt(parent, '42-live', ownerMarker(42, 'other'))

    const removed = await sweepAbandonedReproductionAttempts(parent, {
      pid: 7,
      instanceId: 'current',
      isProcessAlive: (pid) => pid === 42
    })

    expect(removed).toBe(1)
    expect(existsSync(dead)).toBe(false)
    expect(existsSync(join(live, 'environments', 'env', 'lib', 'payload.bin'))).toBe(true)
  })

  it('treats an earlier instance with this process pid as abandoned but keeps this instance', async () => {
    const parent = await createParent()
    const previous = await createAttempt(parent, '7-previous', ownerMarker(7, 'previous'))
    const current = await createAttempt(parent, '7-current', ownerMarker(7, 'current'))

    await sweepAbandonedReproductionAttempts(parent, {
      pid: 7,
      instanceId: 'current',
      isProcessAlive: () => true
    })

    expect(existsSync(previous)).toBe(false)
    expect(existsSync(current)).toBe(true)
  })

  it('never removes directories without proof of ownership', async () => {
    const parent = await createParent()
    const markerless = await createAttempt(parent, 'markerless', undefined)
    const unknown = await createAttempt(parent, 'unknown', '{"pid":41}')
    const directoryMarker = await createAttempt(parent, 'directory-marker', undefined)
    await mkdir(join(directoryMarker, REPRODUCTION_ATTEMPT_MARKER))
    const unrelated = join(parent, 'unrelated-41')
    await mkdir(unrelated)
    await writeFile(join(unrelated, REPRODUCTION_ATTEMPT_MARKER), ownerMarker(41, 'old'))

    const removed = await sweepAbandonedReproductionAttempts(parent, {
      pid: 7,
      instanceId: 'current',
      isProcessAlive: () => false
    })

    expect(removed).toBe(0)
    for (const root of [markerless, unknown, directoryMarker, unrelated]) {
      expect(existsSync(root)).toBe(true)
    }
  })

  it.skipIf(process.platform === 'win32')(
    'does not follow a linked attempt name outside the parent',
    async () => {
      const parent = await createParent()
      const outside = await createParent()
      await writeFile(join(outside, REPRODUCTION_ATTEMPT_MARKER), ownerMarker(41, 'old'))
      await writeFile(join(outside, 'keep.txt'), 'outside')
      await symlink(outside, join(parent, `${REPRODUCTION_ATTEMPT_PREFIX}41-link`))

      await sweepAbandonedReproductionAttempts(parent, { isProcessAlive: () => false })

      expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('outside')
    }
  )

  it('removes legacy uuid-marked attempts only after the conservative age', async () => {
    const parent = await createParent()
    const legacyMarker = '0123abcd-0123-4abc-8def-0123456789ab'
    const recent = await createAttempt(parent, 'recent', legacyMarker)
    const old = await createAttempt(parent, 'old', legacyMarker)
    const oldTime = new Date(Date.now() - LEGACY_REPRODUCTION_ATTEMPT_MAX_AGE_MS - 60_000)
    await utimes(join(old, REPRODUCTION_ATTEMPT_MARKER), oldTime, oldTime)

    await sweepAbandonedReproductionAttempts(parent, { isProcessAlive: () => false })

    expect(existsSync(recent)).toBe(true)
    expect(existsSync(old)).toBe(false)
  })

  it('tolerates a missing parent directory', async () => {
    await expect(
      sweepAbandonedReproductionAttempts(join(await createParent(), 'missing'))
    ).resolves.toBe(0)
  })
})
