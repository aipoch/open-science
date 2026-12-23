import { expect } from '@playwright/test'
import { test } from '@playwright/test'

test('plays a supported PCM answer stream through the production speech hook', async ({ page }) => {
  await page.goto('/provider-speech-production.html')
  await page.getByRole('button', { name: 'Read aloud' }).click()
  await expect(page.getByTestId('status')).toHaveText('playing', { timeout: 5_000 })
  await expect(page.getByTestId('reads')).toHaveText('2')
  await expect(page.getByTestId('status')).toHaveText('idle', { timeout: 5_000 })
})

test('cancels a supported PCM answer stream and stops the production hook', async ({ page }) => {
  await page.goto('/provider-speech-production.html')
  await page.getByRole('button', { name: 'Read aloud' }).click()
  await expect(page.getByTestId('status')).toHaveText('playing', { timeout: 5_000 })
  await page.getByRole('button', { name: 'Stop' }).click()
  await expect(page.getByTestId('status')).toHaveText('idle')
})
