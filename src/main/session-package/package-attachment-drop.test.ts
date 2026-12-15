import { lstat, opendir } from 'node:fs/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { PACKAGE_ATTACHMENT_DROP_VISIT_LIMIT } from '../../shared/package-attachment'
import type { ApplicationCallerLease } from '../application-command-router'
import {
  createPackageAttachmentDropControl,
  expandPackageAttachmentDrop
} from './package-attachment-drop'

vi.mock('node:fs/promises', () => ({ lstat: vi.fn(), opendir: vi.fn() }))

const lease = (leaseId: string): ApplicationCallerLease => ({
  leaseId,
  generation: 1,
  signal: new AbortController().signal,
  isCurrent: () => true
})
const scanId = 'd4f45196-6602-4358-ab3d-eb258ec85bcc'
const root = process.platform === 'win32' ? 'C:\\drop' : '/drop'
const status = (file: boolean, directory = !file): Awaited<ReturnType<typeof lstat>> =>
  ({ isFile: () => file, isDirectory: () => directory }) as Awaited<ReturnType<typeof lstat>>

afterEach(() => vi.resetAllMocks())

it('stops native enumeration on cancellation from the same caller and closes the iterator', async () => {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const closed = vi.fn()
  vi.mocked(lstat).mockImplementation(async (path) => {
    if (path === root) return status(false)
    entered.resolve()
    await resume.promise
    return status(true)
  })
  vi.mocked(opendir).mockResolvedValue({
    async *[Symbol.asyncIterator]() {
      try {
        for (let i = 0; i < 100; i++) yield { name: `file-${i}` }
      } finally {
        closed()
      }
    }
  } as Awaited<ReturnType<typeof opendir>>)
  const control = createPackageAttachmentDropControl()
  const traversal = control.expand(lease('first'), [root], scanId)
  await entered.promise
  control.cancel(lease('other'), scanId)
  expect(closed).not.toHaveBeenCalled()
  control.cancel(lease('first'), scanId)
  resume.resolve()
  await expect(traversal).rejects.toMatchObject({ name: 'AbortError' })
  expect(lstat).toHaveBeenCalledTimes(2)
  expect(closed).toHaveBeenCalledOnce()
})

it('bounds directory work and leaves no partial result when a drop is too large', async () => {
  vi.mocked(lstat).mockImplementation(async (path) => status(path !== root))
  vi.mocked(opendir).mockResolvedValue({
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < PACKAGE_ATTACHMENT_DROP_VISIT_LIMIT * 2; i++) yield { name: `file-${i}` }
    }
  } as Awaited<ReturnType<typeof opendir>>)
  await expect(expandPackageAttachmentDrop([root], new AbortController().signal)).resolves.toEqual({
    files: [],
    skipped: 0,
    limitReached: true
  })
  expect(lstat).toHaveBeenCalledTimes(PACKAGE_ATTACHMENT_DROP_VISIT_LIMIT)
})
