import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  readComputePasswordHandoffStatus,
  writeComputePasswordHandoffStatus
} from './compute-password-handoff'

describe('Compute Host password handoff', () => {
  it('persists only the secret-free handoff status', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'open-science-handoff-'))
    try {
      const handoffId = '11111111-1111-4111-8111-111111111111'
      const status = await writeComputePasswordHandoffStatus(profile, {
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
})
