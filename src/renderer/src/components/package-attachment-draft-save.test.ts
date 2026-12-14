import { expect, it, vi } from 'vitest'
import { createPackageAttachmentDraftSave } from './package-attachment-draft-save'

it('coalesces queued edits and keeps the final text busy until it is saved', async () => {
  const first = Promise.withResolvers<void>()
  const last = Promise.withResolvers<void>()
  const save = vi
    .fn<(draft: string) => Promise<void>>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(last.promise)
  const state = vi.fn()
  const queue = createPackageAttachmentDraftSave(save, state)
  queue.enqueue('first')
  await Promise.resolve()
  queue.enqueue('intermediate')
  queue.enqueue('final')
  const afterSave = vi.fn()
  const flush = queue.flush().then(afterSave)
  expect(save.mock.calls).toEqual([['first']])
  first.resolve()
  await Promise.resolve()
  expect(save.mock.calls).toEqual([['first'], ['final']])
  expect(queue.hasUnsavedChanges()).toBe(true)
  expect(afterSave).not.toHaveBeenCalled()
  last.resolve()
  await flush
  expect(afterSave).toHaveBeenCalledWith(true)
  expect(queue.hasUnsavedChanges()).toBe(false)
  expect(state).toHaveBeenCalledTimes(2)
})

it('blocks operations after a failed final write and allows retrying the same draft', async () => {
  const error = new Error('Could not save')
  const save = vi
    .fn<(draft: string) => Promise<void>>()
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce(undefined)
  const state = vi.fn()
  const queue = createPackageAttachmentDraftSave(save, state)
  queue.enqueue('unsaved text')
  await expect(queue.flush()).resolves.toBe(false)
  expect(queue.hasUnsavedChanges()).toBe(true)
  expect(state).toHaveBeenLastCalledWith({ cause: error })
  queue.enqueue('unsaved text')
  await expect(queue.flush()).resolves.toBe(true)
  expect(queue.hasUnsavedChanges()).toBe(false)
  expect(save.mock.calls).toEqual([['unsaved text'], ['unsaved text']])
})
