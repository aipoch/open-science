import { expect, test } from '@playwright/test'

for (const unavailable of [false, true]) {
  test(`opens pasted references before a Session exists (${unavailable ? 'unavailable' : 'readable'})`, async ({
    page,
    context
  }, testInfo) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.goto(`/message-clipboard.html?new${unavailable ? '&unavailable' : ''}`)
    await page.getByRole('button', { name: 'Copy message', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible()
    const editor = page.getByRole('textbox', { name: 'Ask anything' })
    await editor.click()
    await editor.press('ControlOrMeta+V')
    await expect(editor.locator('[data-mention-type="artifact"]')).toHaveCount(2)
    await editor.locator('[data-mention-type="artifact"]').first().click()
    await expect(page.getByTestId('preview')).toBeVisible()
    await expect(page.getByTestId('preview-item')).toContainText('"managedFileId":"csv-file"')
    if (unavailable)
      await expect(
        page
          .getByTestId('preview-file-content-surface')
          .getByRole('button', { name: 'Retry', exact: true })
      ).toBeVisible()
    else await expect(page.getByTestId('preview')).toContainText('TP53')
    await page.screenshot({ path: testInfo.outputPath('pasted-file-preview.png'), fullPage: true })
  })
}

// The operating-system clipboard is shared across browser contexts.
test.describe.configure({ mode: 'serial' })

for (const copy of ['button', 'selection'] as const) {
  test(`pastes the scene Skill into an editable Session by ${copy}`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.goto('/message-clipboard.html?film')
    const editor = page.getByRole('textbox', { name: 'Ask anything' })
    await editor.fill('Draft ')
    const before = (await editor.boundingBox())!
    await page.getByRole('button', { name: 'Generate research film' }).click()
    await page.getByRole('button', { name: /Scene video/i }).click()
    const prompt = page.getByText(/^\/3D Assets Create a film-ready scene/)
    await expect(prompt).toBeVisible()
    if (copy === 'button') {
      await page.getByRole('button', { name: 'Copy prompt' }).click()
      await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible()
    } else {
      await prompt.selectText()
      await page.keyboard.press('ControlOrMeta+C')
    }
    await page.keyboard.press('Escape')
    await editor.focus()
    await editor.press('End')
    await editor.press('ControlOrMeta+V')
    const chip = editor.locator('[data-skill-id="3d-assets"]')
    await expect(chip).toHaveText('/3D Assets')
    await expect(editor).toContainText('Draft')
    const draft = JSON.parse((await page.getByTestId('draft').textContent())!)
    expect(draft.nodes.filter((n: { type: string }) => n.type === 'skill')).toEqual([
      { type: 'skill', id: '3d-assets', name: '3D Assets' }
    ])
    // At desktop width the short draft and prompt fit on one line.
    expect(Math.abs((await editor.boundingBox())!.height - before.height)).toBeLessThanOrEqual(1)
    await editor.press('ControlOrMeta+Z')
    await expect(chip).toHaveCount(0)
    expect(Math.abs((await editor.boundingBox())!.height - before.height)).toBeLessThanOrEqual(1)
  })
}

test('keeps single-line Session mentions and empty or filled template slots at text height', async ({
  page
}) => {
  for (const kind of ['session', 'slot', 'filled-slot']) {
    await page.goto(`/message-clipboard.html?layout=${kind}`)
    const editor = page.getByRole('textbox', { name: 'Ask anything' })
    await expect(
      editor.locator(
        kind === 'session' ? '[data-mention-type="session"]' : '[data-composer-node-type="slot"]'
      )
    ).toBeVisible()
    const withChip = (await editor.boundingBox())!
    await editor.fill('Example')
    expect(Math.abs((await editor.boundingBox())!.height - withChip.height)).toBeLessThanOrEqual(1)
  }
})

test('copies file references through the system clipboard, replaces selection and supports undo', async ({
  page,
  context
}, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto('/message-clipboard.html')
  const editor = page.getByRole('textbox', { name: 'Ask anything' })
  await page.getByRole('button', { name: 'Copy message', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible()
  await editor.fill('replace me')
  await editor.press('ControlOrMeta+A')
  await editor.press('ControlOrMeta+V')
  await expect(editor.locator('[data-mention-type="artifact"]')).toHaveCount(2)
  const draft = await page.getByTestId('draft').textContent()
  expect(
    JSON.parse(draft!).nodes.filter((node: { type: string }) => node.type === 'artifact')
  ).toMatchObject([
    { id: 'csv-file', versionId: 'csv-version' },
    { id: 'xlsx-file', versionId: 'xlsx-version' }
  ])
  await editor.press('ControlOrMeta+Z')
  await expect(editor).toHaveText('replace me')
  await editor.press('ControlOrMeta+Shift+Z')
  await expect(editor.locator('[data-mention-type="artifact"]')).toHaveCount(2)
  await page.screenshot({ path: testInfo.outputPath('restored-references.png'), fullPage: true })
  await editor.press('End')
  await editor.pressSequentially(' continued')
  await expect(editor).toContainText('continued')
  await expect(editor.locator('[data-mention-type="artifact"]')).toHaveCount(2)
})

test('pastes readable text into another Project', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto('/message-clipboard.html?project=other')
  await page.getByRole('button', { name: 'Copy message', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible()
  const editor = page.getByRole('textbox', { name: 'Ask anything' })
  await editor.click()
  await editor.press('ControlOrMeta+V')
  await expect(editor).toContainText('@volcano-plot.csv')
  await expect(editor.locator('[data-mention-type]')).toHaveCount(0)
})
