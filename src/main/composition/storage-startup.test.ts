import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { reclaimAbandonedScratch } from './storage-startup'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

it('reclaims crash scratch in the OS temporary, data and config roots at startup', async () => {
  const base = await mkdtemp(join(tmpdir(), 'startup-scratch-'))
  roots.push(base)
  const dead = spawnSync(process.execPath, ['-e', '']).pid!
  const temporary = join(base, 'tmp')
  const data = join(base, 'data')
  const config = join(base, 'config')
  const fixtures = {
    [temporary]: [
      `open-science-project-export-${dead}-abc123`,
      `research-video-${dead}-abc123`,
      `research-video-export-${process.pid}-abc123`,
      'unrelated'
    ],
    [data]: [`.codex-install-${dead}-abc123`, 'codex-managed'],
    [config]: [`.claude-acp-install-${process.pid}-abc123`, 'claude-agent-acp']
  }
  for (const [root, names] of Object.entries(fixtures))
    for (const name of names) await mkdir(join(root, name), { recursive: true })
  const log = { info: vi.fn(), warn: vi.fn() }

  await reclaimAbandonedScratch(log, { temporary, data, config })

  expect((await readdir(temporary)).sort()).toEqual(
    [`research-video-export-${process.pid}-abc123`, 'unrelated'].sort()
  )
  expect(await readdir(data)).toEqual(['codex-managed'])
  expect((await readdir(config)).sort()).toEqual(
    [`.claude-acp-install-${process.pid}-abc123`, 'claude-agent-acp'].sort()
  )
  expect(log.info).toHaveBeenCalledWith('abandoned scratch reclaimed', { count: 3 })
  expect(log.warn).not.toHaveBeenCalled()
})
