// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { i18next } from '@/i18n'
import { useStorageInfoStore } from '@/stores/storage-info-store'
import { NotebookCacheAction } from './NotebookCacheAction'

let container: HTMLDivElement
let root: Root
let previousApi: Window['api']
let refresh: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  await i18next.changeLanguage('en')
  previousApi = window.api
  refresh = vi.spyOn(useStorageInfoStore.getState(), 'refresh').mockResolvedValue({} as never)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  window.api = previousApi
  refresh.mockRestore()
})

const renderWith = async (clearNotebookCache: ReturnType<typeof vi.fn>): Promise<void> => {
  window.api = { storage: { clearNotebookCache } } as unknown as Window['api']
  await act(async () =>
    root.render(<NotebookCacheAction formatBytes={(bytes) => `${bytes} bytes`} />)
  )
}

const confirmClear = async (): Promise<void> => {
  await act(async () => container.querySelector('button')!.click())
  const dialog = document.querySelector('[role="alertdialog"]')!
  expect(dialog.textContent).toContain('downloaded again the next time they are needed')
  const confirm = [...dialog.querySelectorAll('button')].find(
    (button) => button.textContent === 'Clear'
  )!
  await act(async () => confirm.click())
}

it('requires confirmation, clears Notebook caches and reports released space', async () => {
  const clearNotebookCache = vi
    .fn()
    .mockResolvedValue({ ok: true, removedBytes: 4096, retainedEntries: 0 })
  await renderWith(clearNotebookCache)

  await act(async () => container.querySelector('button')!.click())
  expect(clearNotebookCache).not.toHaveBeenCalled()
  await act(async () =>
    [...document.querySelectorAll('[role="alertdialog"] button')]
      .find((button) => button.textContent === 'Cancel')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
  )
  expect(clearNotebookCache).not.toHaveBeenCalled()

  await confirmClear()
  expect(clearNotebookCache).toHaveBeenCalledOnce()
  expect(refresh).toHaveBeenCalledOnce()
  expect(container.querySelector('[role="status"]')!.textContent).toBe(
    'Notebook caches cleared. 4096 bytes freed.'
  )
})

it('explains an active-work refusal inline without refreshing storage usage', async () => {
  const clearNotebookCache = vi.fn().mockResolvedValue({ ok: false, reason: 'notebook-active' })
  await renderWith(clearNotebookCache)

  await confirmClear()
  expect(refresh).not.toHaveBeenCalled()
  expect(container.querySelector('[role="alert"]')!.textContent).toContain(
    'Notebook kernels, shells or package installs are still active. Stop them, then try again.'
  )
})

it('reports a failed clear through the shared error notice', async () => {
  const clearNotebookCache = vi.fn().mockRejectedValue(new Error('denied'))
  await renderWith(clearNotebookCache)

  await confirmClear()
  expect(container.querySelector('[role="alert"]')!.textContent).toContain(
    'Could not clear Notebook caches.'
  )
  expect(container.querySelector('button')!.hasAttribute('disabled')).toBe(false)
})
