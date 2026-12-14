import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { unzipSync } from 'fflate'
import { initI18n } from '@/i18n'
import { importAttachedSkills } from './import-attached-skills'
import { importPackageAttachment } from './import-package-attachment'

vi.mock('./import-attached-skills', () => ({ importAttachedSkills: vi.fn() }))
const attachment = {
  projectId: 'project',
  sessionId: 'fork',
  path: 'att_skill:' + 'a'.repeat(64),
  fileName: 'SKILL.md',
  kind: 'skill'
} as const
const signal = new AbortController().signal
const status = vi.fn()
const bytes = new TextEncoder().encode('---\nname: methods\n---\n')
const acquire = vi.fn()
const readRange = vi.fn()
const release = vi.fn()
beforeEach(() => {
  vi.resetAllMocks()
  initI18n('en')
  vi.stubGlobal('window', {
    api: {
      packageAttachments: { resourceStatus: status },
      previewResources: { acquire, readRange, release }
    }
  })
})
afterEach(() => vi.unstubAllGlobals())

it('reads and imports only a verified attachment and rejects a new fork attachment before opening it', async () => {
  status.mockResolvedValue(null)
  await expect(importPackageAttachment(attachment, signal)).rejects.toThrow()
  expect(status).toHaveBeenCalledExactlyOnceWith({
    projectId: 'project',
    sessionId: 'fork',
    attachmentId: 'att_skill',
    expectedSha256: 'a'.repeat(64)
  })
  expect(acquire).not.toHaveBeenCalled()
  expect(importAttachedSkills).not.toHaveBeenCalled()
})

it('releases a failed read, retries the pinned Markdown and skips a later already-installed copy', async () => {
  const items = [{ name: 'methods', status: 'missing' }]
  status.mockResolvedValue({ kind: 'skill', items })
  acquire.mockResolvedValue({ id: 'lease', size: bytes.byteLength })
  readRange.mockRejectedValueOnce(new Error('ENOENT')).mockResolvedValueOnce({ data: bytes })
  await expect(importPackageAttachment(attachment, signal)).rejects.toThrow(
    'This file is no longer available'
  )
  expect(importAttachedSkills).not.toHaveBeenCalled()
  await importPackageAttachment(attachment, signal)
  expect(acquire).toHaveBeenLastCalledWith(
    expect.objectContaining({ source: 'packageAttachment', path: attachment.path })
  )
  expect(release.mock.calls).toEqual([[{ resourceId: 'lease' }], [{ resourceId: 'lease' }]])
  const [[file, passedSignal, passedItems]] = vi.mocked(importAttachedSkills).mock.calls
  expect(passedSignal).toBe(signal)
  expect(passedItems).toEqual(items)
  expect(unzipSync(new Uint8Array(await file.arrayBuffer()))['SKILL.md']).toEqual(bytes)

  status.mockResolvedValue({ kind: 'skill', items: [{ name: 'methods', status: 'imported' }] })
  await importPackageAttachment(attachment, signal)
  expect(acquire).toHaveBeenCalledTimes(2)
  expect(importAttachedSkills).toHaveBeenCalledTimes(1)
})
