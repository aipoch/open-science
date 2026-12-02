import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createModelHandoff,
  deleteModelHandoff,
  loadModelHandoff,
  profileFingerprint,
  updateModelHandoff
} from './agent-model-handoff.mjs'

const profiles: string[] = []
afterEach(async () => {
  await Promise.all(
    profiles.splice(0).map((profile) => rm(profile, { recursive: true, force: true }))
  )
})

describe('model connection handoff records', () => {
  it('persists only profile-bound non-secret metadata and supports terminal states', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'osci-model-handoff-'))
    profiles.push(profile)
    const record = await createModelHandoff({
      profile,
      framework: 'open-science-agent',
      method: 'new_api_key',
      providerId: 'provider-1',
      model: 'model-1',
      apiKeyEnv: 'OPENAI_API_KEY',
      credentialRef: 'credential-1',
      now: 100
    })
    const recordPath = join(profile, '.open-science-agent', 'handoffs', `${record.handoffId}.json`)
    const raw = await readFile(recordPath, 'utf8')
    expect(raw).toContain(record.handoffId)
    expect(raw).toContain('OPENAI_API_KEY')
    expect(raw).toContain('credential-1')
    expect(raw).not.toContain('secret-value')
    expect(raw).not.toContain('oauth-token-value')
    expect(
      await loadModelHandoff({ profile, handoffId: record.handoffId, now: 101 })
    ).toMatchObject({
      status: 'requested',
      profileFingerprint: profileFingerprint(profile)
    })
    await expect(
      loadModelHandoff({ profile: `${profile}-other`, handoffId: record.handoffId })
    ).rejects.toMatchObject({ code: 'handoff_not_found' })

    const cancelled = await updateModelHandoff({
      profile,
      record,
      status: 'cancelled',
      now: 102
    })
    expect(cancelled.status).toBe('cancelled')
  })

  it('expires an open record when its deadline passes', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'osci-model-handoff-expiry-'))
    profiles.push(profile)
    const record = await createModelHandoff({
      profile,
      framework: 'open-science-agent',
      method: 'existing_or_manual_configuration',
      now: 100,
      ttlMs: 10
    })
    await expect(
      loadModelHandoff({ profile, handoffId: record.handoffId, now: 110 })
    ).resolves.toMatchObject({
      status: 'expired',
      updatedAt: 110
    })
  })

  it('rejects a copied record under a different Profile', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'osci-model-handoff-source-'))
    const other = await mkdtemp(join(tmpdir(), 'osci-model-handoff-target-'))
    profiles.push(profile, other)
    const record = await createModelHandoff({
      profile,
      framework: 'open-science-agent',
      method: 'existing_or_manual_configuration',
      now: 100
    })
    const sourcePath = join(profile, '.open-science-agent', 'handoffs', `${record.handoffId}.json`)
    const targetDirectory = join(other, '.open-science-agent', 'handoffs')
    await mkdir(targetDirectory, { recursive: true })
    await writeFile(join(targetDirectory, `${record.handoffId}.json`), await readFile(sourcePath))
    await expect(
      loadModelHandoff({ profile: other, handoffId: record.handoffId })
    ).rejects.toMatchObject({
      code: 'handoff_profile_mismatch'
    })
  })

  it('removes a record idempotently and rejects unknown persisted versions', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'osci-model-handoff-cleanup-'))
    profiles.push(profile)
    const record = await createModelHandoff({
      profile,
      framework: 'open-science-agent',
      method: 'existing_or_manual_configuration',
      now: 100
    })
    await deleteModelHandoff({ profile, handoffId: record.handoffId })
    await deleteModelHandoff({ profile, handoffId: record.handoffId })
    await expect(loadModelHandoff({ profile, handoffId: record.handoffId })).rejects.toMatchObject({
      code: 'handoff_not_found'
    })

    const incompatible = await createModelHandoff({
      profile,
      framework: 'open-science-agent',
      method: 'existing_or_manual_configuration',
      now: 100
    })
    const incompatiblePath = join(
      profile,
      '.open-science-agent',
      'handoffs',
      `${incompatible.handoffId}.json`
    )
    await writeFile(incompatiblePath, JSON.stringify({ ...incompatible, version: 2 }))
    await expect(
      loadModelHandoff({ profile, handoffId: incompatible.handoffId })
    ).rejects.toMatchObject({ code: 'handoff_failed' })
  })
})
