import { expect, type Page } from '@playwright/test'
import { basename } from 'node:path'

export const roots = (
  page: Page
): Promise<import('../../src/shared/local-fs').GrantedLocalRoot[]> =>
  page.evaluate(() => window.api.localFs.listGrantedRoots())

export const openFiles = async (page: Page): Promise<void> => {
  const filter = page.getByRole('button', { name: 'Filter project files' })
  if (!(await filter.isVisible()))
    await page.getByRole('button', { name: 'Files', exact: true }).click()
  await filter.click()
  await expect(page.getByTestId('add-local-folder')).toBeVisible()
}

export const openComposer = async (page: Page): Promise<void> => {
  await page.getByTestId('composer-plus-trigger').click()
  await page.getByTestId('composer-your-files-trigger').hover()
  await expect(page.getByTestId('your-files-grant-folder')).toBeVisible()
}

export const choose = async (
  page: Page,
  path: string,
  from: 'files' | 'composer'
): Promise<void> => {
  if (from === 'files') {
    await openFiles(page)
    await page.getByTestId('add-local-folder').click()
  } else {
    await openComposer(page)
    await page.getByTestId('your-files-grant-folder').click()
  }
  const crumb = page.getByTestId('grant-access-crumb-current')
  await expect(
    page.getByText("Your home folder itself can't be granted", { exact: false })
  ).toBeVisible({ timeout: 60_000 })
  await crumb.click()
  const input = page.getByRole('textbox', { name: 'Folder path' })
  await input.fill(path)
  await input.press('Enter')
  await expect(crumb).toHaveText(basename(path))
  await expect(page.getByTestId('grant-access-grant')).toBeEnabled()
}

export const submit = async (page: Page): Promise<void> => {
  await page.getByTestId('grant-access-grant').click()
  await expect(page.getByTestId('grant-folder-access-dialog')).toBeHidden()
}

export const manageFiles = async (page: Page, id: string, path: string): Promise<void> => {
  const row = page.getByTestId(`granted-root-${id}`)
  await row.getByLabel(`Manage access for ${basename(path)}`).click()
  const menu = page
    .getByRole('menu')
    .filter({ has: page.getByTestId(`granted-root-remove-${id}`) })
    .last()
  await expect(menu).toBeVisible()
}

export const dismissMenus = async (page: Page): Promise<void> => {
  for (let depth = 0; depth < 4 && (await page.getByRole('menu').count()); depth++) {
    await page.keyboard.press('Escape')
  }
  await expect(page.getByRole('menu')).toHaveCount(0)
}
