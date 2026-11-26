import { expect, test } from '@playwright/test'

for (const [marker, checked] of [
  ['- [ ] ', false],
  ['- [x] ', true]
] as const) {
  test(`typing ${JSON.stringify(marker)} creates an editable task on fresh and continued list lines`, async ({
    page
  }) => {
    await page.goto('/manuscript-editor.html')
    const editor = page.getByRole('textbox', { name: 'Draft.md' })
    await editor.focus()
    await editor.evaluate((el) => document.getSelection()!.collapse(el, el.childNodes.length))
    await page.keyboard.press('Enter')
    await page.keyboard.type(marker)
    const items = editor.getByRole('listitem')
    await expect(items.first().getByRole('checkbox')).toBeChecked({ checked })
    await expect(items.first()).toHaveText('')
    await page.keyboard.type('First task')
    await expect(items.first()).toHaveText('First task')

    // Start an ordinary list; Enter supplies the next bullet before the author types the full marker.
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await page.keyboard.type('- Keep this bullet')
    await page.keyboard.press('Enter')
    await page.keyboard.type(marker)
    await expect(items.nth(2).getByRole('checkbox')).toBeChecked({ checked })
    await expect(items.nth(2)).toHaveText('')
    await page.keyboard.type('Next task')
    await expect(items.nth(2)).toHaveText('Next task')
    await expect(items.nth(1)).toHaveText('Keep this bullet')
    await expect(items.nth(1).getByRole('checkbox')).toHaveCount(0)
    await expect(items.first()).toHaveText('First task')
  })
}
