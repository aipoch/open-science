import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

import { inspectCodexAutoFallbackRollouts } from './codex-auto-fallback-migration'

it.each(['rollout-fixture.jsonl.lock', 'rollout-fixture.jsonl.zst'])(
  'keeps the legacy transport when metadata cannot be verified (%s)',
  async (entry) => {
    const home = await mkdtemp(join(tmpdir(), 'codex-transport-'))
    onTestFinished(() => rm(home, { recursive: true, force: true }))
    const sessions = join(home, 'sessions')
    await mkdir(sessions)
    await writeFile(
      join(sessions, 'rollout-default.jsonl'),
      JSON.stringify({
        type: 'session_meta',
        payload: { model_provider: 'openai' }
      }) + '\n'
    )
    await writeFile(join(sessions, entry), '')
    await expect(inspectCodexAutoFallbackRollouts(home)).resolves.toBe('incomplete')
  }
)
