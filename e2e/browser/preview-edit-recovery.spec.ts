import { visibleSource, fillSource, pageSource } from '../fixtures/source-editor'
import { expect, test } from '@playwright/test'

test('Markdown footnotes do not leave an empty outer scroll region', async ({ page }) => {
  await page.goto('/preview-edit-recovery.html?footnotes')
  const preview = page.getByTestId('preview-file-content-surface')
  const markdown = page.locator('.agent-markdown')
  const footnote = markdown.locator('.footnotes li').last()
  await expect(footnote).toContainText('Final footnote.')
  expect(await markdown.evaluate((element) => element.clientHeight)).toBeGreaterThan(
    await preview.evaluate((element) => element.clientHeight)
  )
  await footnote.scrollIntoViewIfNeeded()
  await footnote.hover()
  await page.mouse.wheel(0, 1200)
  await expect
    .poll(() => preview.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBeLessThanOrEqual(1)
  await expect(footnote).toBeInViewport()
})

test('conflict keeps source editor undo and offers complete draft copy', async ({
  page,
  context
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto('/preview-edit-recovery.html')
  await page.getByRole('button', { name: 'Edit README.md', exact: true }).click()
  const editor = page.getByRole('textbox', { name: 'Edit README.md source' })
  await editor.press('ControlOrMeta+a')
  await editor.press('ArrowRight')
  await page.keyboard.insertText('Retained draft')
  const draft = page.locator('[data-source-draft]')
  await draft.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect(draft.locator('h1')).toHaveText('Current')
  await expect(draft.locator('.agent-markdown')).toContainText('Retained draft')
  await page.screenshot({ path: test.info().outputPath('markdown-preview.png') })
  await draft.getByRole('button', { name: 'Source', exact: true }).click()
  await page.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(page.getByText('This file has a newer version.')).toBeVisible()
  await expect.poll(() => visibleSource(editor)).toBe('# Current\nRetained draft')
  await page.screenshot({ path: test.info().outputPath('conflict.png') })
  await editor.focus()
  await editor.press('ControlOrMeta+z')
  await expect.poll(() => visibleSource(editor)).toBe('# Current\n')
  await editor.press('ControlOrMeta+Shift+z')
  await expect.poll(() => visibleSource(editor)).toBe('# Current\nRetained draft')
  await page.getByRole('button', { name: 'Copy draft', exact: true }).click()
  await expect
    // Windows exposes native clipboard line endings as CRLF.
    .poll(async () =>
      (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')
    )
    .toBe('# Current\nRetained draft')
  await page.getByRole('button', { name: 'View latest version', exact: true }).click()
  const confirmation = page.getByTestId('discard-preview-changes-confirmation')
  await expect(confirmation).toBeVisible()
  await confirmation.getByRole('button').first().click()
  await expect.poll(() => visibleSource(editor)).toBe('# Current\nRetained draft')
  await page.getByRole('button', { name: 'Save changes', exact: true }).click()
  const saves = await page.evaluate(
    () =>
      (window as unknown as { previewEditRecovery: { saves: unknown[] } }).previewEditRecovery.saves
  )
  expect(saves).toHaveLength(2)
  expect(saves[1]).toEqual(saves[0])
})

for (const dark of [false, true]) {
  test(
    'JSON diagnostics follow the accepted draft ' + (dark ? 'dark' : 'light'),
    async ({ page }, testInfo) => {
      const diagnostics: string[] = []
      page.on('request', (req) => {
        if (/\/diagnostics(?:-[^/]+\.js|\.ts)(?:\?|$)/.test(req.url())) diagnostics.push(req.url())
      })
      await page.goto('/preview-edit-recovery.html?json')
      await page.evaluate((mode) => document.documentElement.classList.toggle('dark', mode), dark)
      const reader = page.getByRole('textbox', { name: 'example.json' })
      await expect(reader).toHaveAttribute('aria-readonly', 'true')
      await page.screenshot({ path: testInfo.outputPath('reader.png') })
      expect(await pageSource(reader)).toBe('{"sample":true}')
      await reader.press('Backspace')
      await reader.press('ControlOrMeta+z')
      expect(await pageSource(reader)).toBe('{"sample":true}')
      expect(diagnostics).toHaveLength(0)
      await page.getByRole('button', { name: 'Edit example.json', exact: true }).click()
      const editor = page.getByRole('textbox', { name: 'Edit example.json source' })
      await fillSource(editor, '{')
      await expect.poll(() => visibleSource(editor)).toBe('{')
      const errors = page.locator('.cm-lintRange-error,.cm-lintPoint-error')
      await expect(errors.first()).toBeAttached()
      expect(diagnostics.length).toBeGreaterThan(0)
      await expect(page.locator('.cm-gutter-lint')).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Save changes' })).toBeEnabled()
      await page.screenshot({ path: testInfo.outputPath('diagnostic.png') })
      await fillSource(editor, '{"valid":true}')
      await expect(errors).toHaveCount(0)
      await page.screenshot({ path: testInfo.outputPath('corrected.png') })
      await editor.press('ControlOrMeta+z')
      await expect(errors.first()).toBeAttached()
      await editor.press('ControlOrMeta+Shift+z')
      await expect(errors).toHaveCount(0)
    }
  )
}

test('Markdown source and rendered preview keep separate reading positions', async ({ page }) => {
  await page.goto('/preview-edit-recovery.html?footnotes')
  const preview = page.getByTestId('preview-file-content-surface')
  await expect(preview.locator('.footnotes li').last()).toContainText('Final footnote.')
  const toggle = async (name: string): Promise<void> => {
    await preview.getByRole('button', { name, exact: true }).click()
  }
  await toggle('Source')
  const source = preview.getByRole('textbox', { name: 'README.md' })
  await expect(source).toHaveAttribute('aria-readonly', 'true')
  const scroller = preview.locator('.cm-scroller')
  await scroller.evaluate((el) => {
    el.scrollTop = 400
  })
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(350)
  await toggle('Preview')
  await expect(source).toHaveCount(0)
  await expect(preview.locator('.agent-markdown h1')).toBeInViewport()
  await toggle('Source')
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(350)
})

test('a failed editor download still allows the host to recover the draft', async ({ page }) => {
  let interrupted = false
  await page.route(/\/SourceEditor-[^/]+\.js$/, (route) => {
    interrupted = true
    return route.abort()
  })
  await page.goto('/preview-edit-recovery.html')
  await page.getByRole('button', { name: 'Edit README.md', exact: true }).click()
  const editor = page.getByRole('textbox', { name: 'Edit README.md source' })
  await expect(editor).toHaveValue('# Current\n')
  expect(interrupted).toBe(true)
  await editor.fill('# Offline')
  await page.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(page.getByText('This file has a newer version.')).toBeVisible()
  await expect(editor).toHaveValue('# Offline')
})

test('find marks every match and keyboard close clears them', async ({ page }) => {
  await page.goto('/preview-edit-recovery.html')
  await page.getByRole('button', { name: 'Edit README.md', exact: true }).click()
  const editor = page.getByRole('textbox', { name: 'Edit README.md source' })
  await fillSource(editor, 'Current and Current')
  const draft = page.locator('[data-source-draft]')
  await draft.getByRole('button', { name: 'Find in document' }).click()
  const search = draft.getByRole('textbox', { name: 'Find in document' })
  await search.fill('Current')
  await search.press('Enter')
  await expect.soft(editor.locator('.cm-searchMatch')).toHaveCount(2, { timeout: 1000 })
  await expect.soft(editor.locator('.cm-searchMatch-selected')).toHaveCount(1, { timeout: 1000 })
  await page.screenshot({ path: test.info().outputPath('find.png') })
  await draft.getByRole('button', { name: 'Close', exact: true }).press('Enter')
  await expect(search).toHaveCount(0, { timeout: 1000 })
  await expect(editor.locator('.cm-searchMatch')).toHaveCount(0)
})
