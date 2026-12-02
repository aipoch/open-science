import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  claimComputePasswordHandoff,
  createComputePasswordHandoff,
  finishComputePasswordHandoff,
  readComputePasswordHandoffStatus
} from './compute-password-handoff'

describe('Compute Host password handoff', () => {
  it('persists only the secret-free handoff status', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'open-science-handoff-'))
    try {
      const handoffId = '11111111-1111-4111-8111-111111111111'
      const status = await createComputePasswordHandoff(profile, {
        version: 1,
        handoffId,
        action: 'reset',
        status: 'pending',
        operationId: 'reset-1',
        providerId: 'ssh:cluster',
        expectedRevision: 2,
        createdAt: Date.now(),
        updatedAt: Date.now()
      })
      await expect(readComputePasswordHandoffStatus(profile, handoffId)).resolves.toEqual(status)
      const persisted = await readFile(
        join(profile, '.open-science-agent/compute-password-handoffs', `${handoffId}.status.json`),
        'utf8'
      )
      expect(persisted).not.toContain('password')
      expect(persisted).not.toContain('secret')
    } finally {
      await rm(profile, { recursive: true, force: true })
    }
  })

  it.each(['failed', 'completed'] as const)(
    'replays a %s handoff without acquiring a second claim',
    async (terminal) => {
      const profile = await mkdtemp(join(tmpdir(), 'open-science-handoff-'))
      try {
        const handoffId = '22222222-2222-4222-8222-222222222222'
        const input = {
          version: 1,
          handoffId,
          action: 'create',
          status: 'pending',
          operationId: 'create-1',
          sshAlias: 'test.local',
          username: 'user',
          port: 22,
          createdAt: Date.now(),
          updatedAt: Date.now()
        } as const
        await createComputePasswordHandoff(profile, input)
        const claims = await Promise.all([
          claimComputePasswordHandoff(profile, handoffId),
          claimComputePasswordHandoff(profile, handoffId)
        ])
        expect(claims.map(({ claimed }) => claimed)).toEqual([true, false])
        await expect(createComputePasswordHandoff(profile, input)).resolves.toMatchObject({
          status: 'processing'
        })
        const receipt = await finishComputePasswordHandoff(profile, handoffId, {
          status: terminal,
          ...(terminal === 'completed'
            ? { providerId: 'ssh:test.local', resultRevision: 1 }
            : { errorCode: 'authentication_failed' })
        })
        await expect(createComputePasswordHandoff(profile, input)).resolves.toEqual(receipt)
        await expect(claimComputePasswordHandoff(profile, handoffId)).resolves.toEqual({
          status: receipt,
          claimed: false
        })
        await expect(
          createComputePasswordHandoff(profile, { ...input, port: 2222 })
        ).rejects.toMatchObject({ code: 'request_id_conflict' })
      } finally {
        await rm(profile, { recursive: true, force: true })
      }
    }
  )
})
