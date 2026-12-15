import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { TurnResourceSnapshotStore } from './turn-resource-snapshot-store'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const source = (text: string): { copyTo: (destinationPath: string) => Promise<void> } => ({
  copyTo: (destinationPath: string) => writeFile(destinationPath, text, { flag: 'wx' })
})

it('reaps turn scratch of exited hosts in the Session input root and keeps live scratch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'turn-snapshot-store-'))
  roots.push(root)
  const dead = spawnSync(process.execPath, ['-e', '']).pid!
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
  const names = {
    dead: `open-science-acp-turn-${dead}-abc123`,
    live: `open-science-acp-turn-${process.ppid}-abc123`,
    legacyOld: 'open-science-acp-turn-Old001',
    legacyFresh: 'open-science-acp-turn-New001',
    stagedInput: 'upload-version'
  }
  for (const name of Object.values(names)) {
    await mkdir(join(root, name))
    await utimes(join(root, name), old, old)
  }
  await utimes(join(root, names.legacyFresh), new Date(), new Date())

  const store = new TurnResourceSnapshotStore({ temporaryRoot: root })
  const snapshot = await store.create('figure.png', source('png'))
  const own = basename(dirname(snapshot.absolutePath))
  expect(own).toMatch(new RegExp(`^open-science-acp-turn-${process.pid}-[A-Za-z0-9]{6}$`))
  expect((await readdir(root)).sort()).toEqual(
    [own, names.live, names.legacyFresh, names.stagedInput].sort()
  )

  store.close()
  expect(await readdir(root)).not.toContain(own)
})
