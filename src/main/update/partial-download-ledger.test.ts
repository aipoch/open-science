import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  createFilePartialDownloadLedger,
  forgetPartialDownload,
  reclaimPartialDownloads,
  recordPartialDownload,
  type PartialDownloadLedger,
  type PartialDownloadRecord
} from './partial-download-ledger'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const memoryLedger = (
  records: PartialDownloadRecord[] = []
): PartialDownloadLedger & {
  records: PartialDownloadRecord[]
} => {
  const ledger = {
    records,
    read: async () => [...ledger.records],
    write: async (next: PartialDownloadRecord[]) => {
      ledger.records = [...next]
    }
  }
  return ledger
}

async function downloads(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'partial-downloads-'))
  roots.push(root)
  return root
}

it('persists records atomically and disables itself without a resolvable path', async () => {
  const root = await downloads()
  const file = join(root, 'state', 'ledger.json')
  const ledger = createFilePartialDownloadLedger(() => file)
  await recordPartialDownload(ledger, { targetPath: join(root, 'a.dmg'), version: '1.2.0' })
  await recordPartialDownload(ledger, { targetPath: join(root, 'a.dmg'), version: '1.3.0' })
  await recordPartialDownload(ledger, { targetPath: 'relative.dmg', version: '1.3.0' })
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
    schema: 1,
    records: [{ targetPath: join(root, 'a.dmg'), version: '1.3.0' }]
  })
  await forgetPartialDownload(ledger, join(root, 'a.dmg'))
  await expect(readdir(join(root, 'state'))).resolves.toEqual([])

  const disabled = createFilePartialDownloadLedger(() => {
    throw new Error('app is not ready')
  })
  await recordPartialDownload(disabled, { targetPath: join(root, 'b.dmg'), version: '1.0.0' })
  await expect(disabled.read()).resolves.toEqual([])
})

it('removes recorded partials of installed or superseded versions only', async () => {
  const root = await downloads()
  const installed = join(root, 'Open-Science-1.2.0.dmg')
  const superseded = join(root, 'Open-Science-1.3.0.dmg')
  const pending = join(root, 'Open-Science-1.4.0.dmg')
  const active = join(root, 'Open-Science-1.0.0.dmg')
  for (const target of [installed, superseded, pending, active]) {
    await writeFile(`${target}.part`, 'partial')
    await writeFile(`${target}.part.meta`, '{}')
  }
  // Unrecorded files in the same directory, including a completed installer, are never touched.
  await writeFile(installed, 'completed installer')
  await writeFile(join(root, 'unrelated.part'), 'user file')
  const ledger = memoryLedger([
    { targetPath: installed, version: '1.2.0' },
    { targetPath: superseded, version: '1.3.0' },
    { targetPath: pending, version: '1.4.0' },
    { targetPath: active, version: '1.0.0' }
  ])
  const removeFile = vi.fn((path: string) => rm(path))
  const removed = await reclaimPartialDownloads(ledger, {
    currentVersion: '1.2.0',
    latestVersion: '1.4.0',
    activeTargets: new Set([active]),
    removeFile
  })
  expect(removed.sort()).toEqual(
    [
      `${installed}.part`,
      `${installed}.part.meta`,
      `${superseded}.part`,
      `${superseded}.part.meta`
    ].sort()
  )
  expect((await readdir(root)).sort()).toEqual(
    [
      'Open-Science-1.0.0.dmg.part',
      'Open-Science-1.0.0.dmg.part.meta',
      'Open-Science-1.2.0.dmg',
      'Open-Science-1.4.0.dmg.part',
      'Open-Science-1.4.0.dmg.part.meta',
      'unrelated.part'
    ].sort()
  )
  expect(ledger.records).toEqual([
    { targetPath: pending, version: '1.4.0' },
    { targetPath: active, version: '1.0.0' }
  ])
})

it('never removes a directory at a recorded name and keeps the record after a failure', async () => {
  const root = await downloads()
  const target = join(root, 'installer.dmg')
  await mkdir(`${target}.part`)
  await writeFile(`${target}.part.meta`, '{}')
  const ledger = memoryLedger([{ targetPath: target, version: '1.0.0' }])
  const failing = vi.fn(async () => {
    throw Object.assign(new Error('busy'), { code: 'EBUSY' })
  })
  await reclaimPartialDownloads(ledger, { currentVersion: '1.0.0', removeFile: failing })
  expect(failing).toHaveBeenCalledTimes(1)
  expect(failing).toHaveBeenCalledWith(`${target}.part.meta`)
  expect(ledger.records).toHaveLength(1)
  await reclaimPartialDownloads(ledger, { currentVersion: '1.0.0' })
  expect(await readdir(root)).toEqual(['installer.dmg.part'])
  expect(ledger.records).toEqual([])
})
