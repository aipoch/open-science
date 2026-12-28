import { expect, test } from '@playwright/test'

for (const width of [320, 1000, 1600]) {
  test(`inline catalog recovery fills its content area at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/error-surfaces.html?inline-catalog')
    const host = page.getByTestId('inline-catalog-host')
    const recovery = host.getByTestId('session-persistence-alert')
    await expect(recovery).toBeVisible()
    const hostBounds = (await host.boundingBox())!
    const cardBounds = (await recovery.locator('section').boundingBox())!
    expect(cardBounds.x).toBeCloseTo(hostBounds.x, 0)
    expect(cardBounds.width).toBeCloseTo(hostBounds.width, 0)
    const summaryBounds = (await recovery.getByRole('alert').boundingBox())!
    for (const action of await recovery.getByRole('button').all()) {
      const actionBounds = (await action.boundingBox())!
      expect(actionBounds.y).toBeGreaterThanOrEqual(summaryBounds.y + summaryBounds.height)
    }
    // The explanation owns the row after the icon, even when action labels are long.
    expect(summaryBounds.x + summaryBounds.width).toBeCloseTo(
      cardBounds.x + cardBounds.width - 16,
      0
    )
    expect(await recovery.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await recovery.getByTestId('session-persistence-retry').click()
    await expect(page.getByTestId('retry-count')).toHaveText('1')
    await recovery.getByTestId('session-persistence-action').click()
    await expect(page.getByTestId('session-recovery-details-dialog')).toBeVisible()
  })
}

for (const theme of ['', '&dark']) {
  test(`narrow notices keep recovery reachable${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 600 })
    await page.goto(`/error-surfaces.html?locale=zh-Hans${theme}`)
    await expect(page.getByTestId('error-gallery')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    const storage = page.getByTestId('session-persistence-alert')
    await storage.getByTestId('session-persistence-retry').click()
    await expect(page.getByTestId('retry-count')).toHaveText('1')
    await storage.getByTestId('session-persistence-dismiss').click()
    await expect(storage).toHaveCount(0)
    const diagnostics = page.locator('details')
    await expect(diagnostics).not.toHaveAttribute('open')
    await diagnostics.locator('summary').click()
    await expect(diagnostics).toHaveAttribute('open')
    expect(await diagnostics.evaluate((el) => el.closest('[role="alert"]') === null)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

test('long destructive confirmation keeps safe focus and buttons inside the viewport', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 400 })
  await page.goto('/error-surfaces.html')
  const trigger = page.getByRole('button', { name: 'Open dangerous action' })
  await trigger.click()
  const dialog = page.getByRole('alertdialog')
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true })
  await expect(cancel).toBeFocused()
  const confirm = dialog.getByRole('button', { name: 'Delete permanently' })
  const rect = await confirm.boundingBox()
  expect(rect!.y).toBeGreaterThanOrEqual(0)
  expect(rect!.y + rect!.height).toBeLessThanOrEqual(400)
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.keyboard.press('Shift+Tab')
  await expect(confirm).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(cancel).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('confirm-count')).toHaveText('0')
  await trigger.click()
  await confirm.click()
  await expect(page.getByTestId('confirm-count')).toHaveText('1')
})

test('simultaneous global notices stack without fixed-offset overlap', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 600 })
  await page.goto('/error-surfaces.html?toasts')
  const notices = page.locator(
    '[data-action-toast-stack] > div:has([role="status"]), [data-action-toast-stack] > [role="status"]'
  )
  await expect(notices).toHaveCount(2)
  const first = (await notices.nth(0).boundingBox())!
  const second = (await notices.nth(1).boundingBox())!
  expect(second.y).toBeGreaterThanOrEqual(first.y + first.height)
  for (const rect of [first, second]) {
    expect(rect.x).toBeGreaterThanOrEqual(0)
    expect(rect.x + rect.width).toBeLessThanOrEqual(360)
  }
  await notices.nth(0).getByRole('button', { name: 'Open Storage' }).click()
  await expect(page.getByTestId('retry-count')).toHaveText('1')
})

test('storage recovery and Undo share the global stack without horizontal overflow', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 500 })
  await page.goto('/error-surfaces.html?toasts&undo')
  const stack = page.locator('[data-action-toast-stack]')
  const undo = stack.getByTestId('archive-undo-snackbar')
  await expect(undo).toBeVisible()
  await undo.scrollIntoViewIfNeeded()
  expect(await stack.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  const undoStack = stack.getByTestId('permission-undo-stack')
  await expect(undoStack).toHaveCSS('pointer-events', 'none')
  await expect(undo).toHaveCSS('pointer-events', 'auto')
  // The root is wider than its cards. Its empty left edge must hit the page below.
  expect(
    await undoStack.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + 1, (rect.top + rect.bottom) / 2)
      return hit !== null && !el.contains(hit)
    })
  ).toBe(true)
  const close = undo.locator('button[aria-label]')
  await close.click()
  await expect(undo).toHaveCount(0)
  const recovery = stack.getByTestId('session-persistence-alert')
  await recovery.getByTestId('session-persistence-retry').click()
  await expect(page.getByTestId('retry-count')).toHaveText('1')
})

test('persistent catalog recovery leaves the Settings control reachable', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 })
  await page.goto('/error-surfaces.html?catalog')
  const recovery = page.locator('[data-testid="session-persistence-alert"]').last()
  await expect(recovery).toBeVisible()
  const rect = (await recovery.boundingBox())!
  expect(rect.y + rect.height).toBeLessThanOrEqual(700)
  expect(rect.y).toBeGreaterThan(100)
  await page.getByRole('button', { name: 'Open Settings', exact: true }).click()
  await expect(page.getByTestId('retry-count')).toHaveText('1')
  await recovery.getByTestId('session-persistence-retry').click()
  await expect(page.getByTestId('retry-count')).toHaveText('2')
})

for (const fixture of ['error-surfaces.html?toasts', 'notice-styles.html?']) {
  test(`connector recovery remains localized in ${fixture}`, async ({ page }) => {
    await page.goto(`/${fixture}&locale=zh-Hans`)
    await expect(
      page.getByText('此连接器无法验证凭证。请重新登录以恢复访问。', { exact: true })
    ).toBeVisible()
    await expect(page.getByRole('button', { name: '打开连接器', exact: true })).toBeVisible()
  })
}

for (const width of [360, 1000]) {
  test(`damaged recovery files can be confirmed, retried and cleared at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/error-surfaces.html?delete-recovery')
    await page
      .getByTestId('delete-recovery-host')
      .getByRole('button', { name: 'View affected conversations' })
      .click()
    const dialog = page.getByTestId('session-recovery-details-dialog')
    const confirmation = page.getByTestId('session-recovery-delete-dialog')
    await dialog
      .getByText('conversation.json', { exact: true })
      .locator('..')
      .getByRole('button', { name: 'Delete damaged file' })
      .click()
    await expect(confirmation.getByText('This cannot be undone.', { exact: false })).toBeVisible()
    await expect(dialog).toHaveCount(0)
    await expect(confirmation.getByRole('button')).toHaveCount(2)
    await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
    await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page.getByTestId('deletion-count')).toHaveText('0')
    await expect(
      dialog.getByText('conversation.json', { exact: true }).locator('..').getByRole('button')
    ).toBeFocused()
    await dialog
      .getByText('conversation.json', { exact: true })
      .locator('..')
      .getByRole('button', { name: 'Delete damaged file' })
      .click()
    await confirmation.getByRole('button', { name: 'Permanently delete', exact: true }).click()
    await expect(confirmation.getByRole('alert')).toContainText(
      'Could not delete all recovery copies'
    )
    await expect(page.getByTestId('retry-count')).toHaveText('1')
    expect(
      await confirmation.evaluate((element) => element.scrollWidth <= element.clientWidth)
    ).toBe(true)
    await page.screenshot({ path: `test-results/recovery-delete-${width}.png` })
    await confirmation.getByRole('button', { name: 'Permanently delete', exact: true }).click()
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('conversation.json', { exact: true })).toHaveCount(0)
    await expect(dialog.getByText('second-conversation.json', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: 'Delete damaged file' }).click()
    await confirmation.getByRole('button', { name: 'Permanently delete', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(confirmation).toHaveCount(0)
    await expect(
      page.getByTestId('delete-recovery-host').getByTestId('session-persistence-alert')
    ).toHaveCount(0)

    await page.goto('/error-surfaces.html?delete-recovery&locale=zh-Hans')
    await page.getByRole('button', { name: '查看受影响的对话', exact: true }).click()
    await page.screenshot({
      path: `test-results/recovery-list-zh-${width}.png`,
      animations: 'disabled'
    })
    await dialog
      .getByText('conversation.json', { exact: true })
      .locator('..')
      .getByRole('button', { name: '删除损坏文件', exact: true })
      .click()
    await expect(confirmation.getByRole('button')).toHaveCount(2)
    await expect(confirmation.getByRole('button', { name: '取消', exact: true })).toBeFocused()
    await expect(dialog).toHaveCount(0)
    await confirmation.screenshot({
      path: `test-results/recovery-confirm-zh-${width}.png`,
      animations: 'disabled'
    })
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    await expect(confirmation).toHaveCount(0)
  })
}
