import { expect, test } from '@playwright/test'

test('storage rejection preserves input and adoption can retry at a narrow viewport', async ({
  page
}) => {
  await page.setViewportSize({ width: 700, height: 500 })
  await page.goto('/storage-recovery.html')
  await expect(
    page.getByText('Cleanup from an earlier move is still pending.', { exact: false })
  ).toBeVisible()
  await page.getByRole('button', { name: 'Session workspaces', exact: true }).click()
  await expect(page.getByText('Retained after deletion')).toBeVisible()
  await page.getByRole('button', { name: 'Change location', exact: true }).click()
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.getByRole('button', { name: 'Browse…', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveText('Could not check this folder. Try again.')
  await expect(page.getByLabel('New location')).toHaveValue('/candidate')
  await page.getByRole('button', { name: 'Browse…', exact: true }).click()
  await page.getByRole('button', { name: 'Use this folder', exact: true }).click()
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Use this folder', exact: true })
    .click()
  await expect(page.getByRole('alert')).toHaveText('Could not switch to this folder.')
  await expect(page.getByLabel('New location')).toHaveValue('/candidate')
  await page.getByRole('button', { name: 'Use this folder', exact: true }).click()
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Use this folder', exact: true })
    .click()
  await expect(page.getByRole('button', { name: 'Switching…', exact: true })).toBeDisabled()
  await expect(page.getByLabel('New location')).toBeDisabled()
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { storageRegression: { adoptions: number } }).storageRegression
          .adoptions
    )
  ).toBe(2)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true
  )
})

test('clearing Notebook caches refreshes disk usage even with a scan in progress', async ({
  page
}) => {
  await page.goto('/storage-recovery.html?notebook-cache')
  await expect(page.getByText('5.1 KB on disk', { exact: true })).toBeVisible()
  await page.evaluate(async () => {
    const before = await window.api.storage.getInfo()
    const after = {
      ...before,
      usage: {
        ...before.usage,
        totalBytes: 1000,
        categories: before.usage.categories.filter((c) => c.key !== 'runtime')
      }
    }
    window.api.storage.getInfo = () => {
      window.api.storage.getInfo = async () => after
      return new Promise((resolve) => {
        window.addEventListener('finish-storage-scan', () => resolve(before), { once: true })
      })
    }
    window.api.storage.clearNotebookCache = async () => ({
      ok: true,
      removedBytes: 4096,
      retainedEntries: 0
    })
  })
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await page.getByRole('button', { name: 'Clear Notebook caches', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Clear', exact: true }).click()
  await expect(page.getByText('Notebook caches cleared. 4.1 KB freed.')).toBeVisible()
  await expect(page.locator('[role="alertdialog"]')).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('finish-storage-scan')))
  await expect(page.getByText('1.0 KB on disk', { exact: true })).toBeVisible()
})
