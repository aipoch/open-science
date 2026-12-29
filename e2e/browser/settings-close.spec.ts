import { visibleSource, fillSource } from '../fixtures/source-editor'
import { expect, test, type Locator } from '@playwright/test'

const observeExit = async (surface: Locator): Promise<void> => {
  await surface.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished))
    // Observe the real CSS exit boundary before Radix removes the dialog. Settings animates
    // a child of Dialog.Content, so Presence does not retain that child's final frame.
    element.addEventListener('animationend', (event) => {
      if (event.target !== element || element.getAttribute('data-state') !== 'closed') return
      document.body.dataset.closedSurfaceOpacity = getComputedStyle(element).opacity
    })
  })
}

for (const layout of ['restored', 'maximized', 'mobile'] as const) {
  for (const closeWith of ['button', 'Escape'] as const) {
    test(`${layout} Settings stays transparent when closed with ${closeWith}`, async ({
      page
    }, testInfo) => {
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      await page.setViewportSize({ width: layout === 'mobile' ? 390 : 1280, height: 800 })
      await page.goto('/')
      const trigger = page.getByRole('button', { name: 'Settings', exact: true })
      await trigger.click()
      if (layout === 'maximized') await page.getByRole('button', { name: 'Maximize' }).click()
      // Start inside content: Escape on an autofocus-opened tooltip dismisses that layer first.
      await page.locator('[data-slot="settings-main"] h2').first().click()
      const surface = page.locator('[data-slot="settings-surface"]')
      await observeExit(surface)
      if (closeWith === 'button') {
        await page.getByRole('button', { name: 'Close settings', exact: true }).click()
      } else {
        await page.keyboard.press('Escape')
      }
      await expect(surface).toHaveCount(0)
      expect(await page.locator('body').getAttribute('data-closed-surface-opacity')).toBe('0')
      await expect(trigger).toBeFocused()
      if (layout === 'restored' && closeWith === 'button') {
        await page.screenshot({ path: testInfo.outputPath('settings-closed.png') })
      }
      await trigger.click()
      await expect(surface).toHaveAttribute('data-state', 'open')
      await expect(surface).toHaveCSS('opacity', '1')
    })
  }
}

test('Settings closes and reopens with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/')
  const trigger = page.getByRole('button', { name: 'Settings', exact: true })
  const surface = page.locator('[data-slot="settings-surface"]')
  await trigger.click()
  await expect(surface).toHaveCSS('animation-name', 'none')
  await page.keyboard.press('Escape')
  await expect(surface).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await trigger.click()
  await expect(surface).toHaveCSS('opacity', '1')
})

for (const kind of ['dialog', 'alertdialog'] as const) {
  test(`shared ${kind} already retains its transparent exit frame`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.goto(kind === 'dialog' ? '/global-overlays.html' : '/error-surfaces.html')
    await page
      .getByRole('button', {
        name: kind === 'dialog' ? 'Open modal' : 'Open dangerous action',
        exact: true
      })
      .click()
    const surface = page.getByRole(kind)
    await observeExit(surface)
    await page.keyboard.press('Escape')
    await expect(surface).toHaveCount(0)
    expect(await page.locator('body').getAttribute('data-closed-surface-opacity')).toBe('0')
  })
}

test('mobile search dismisses results before navigation and Settings', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Open settings navigation', exact: true }).click()
  const nav = page.getByRole('navigation', { name: 'Settings', exact: true })
  const search = nav.getByRole('combobox', { name: 'Search settings', exact: true })
  await search.fill('proxy')
  await expect(nav.getByRole('listbox')).toBeVisible()
  await search.press('Escape')
  await expect(nav.getByRole('listbox')).toHaveCount(0)
  await expect(nav).not.toHaveAttribute('aria-hidden', 'true')
  await page.keyboard.press('Escape')
  await expect(page.locator('nav[aria-label="Settings"]')).toHaveAttribute('aria-hidden', 'true')
  await expect(page.locator('[data-slot="settings-surface"]')).toBeVisible()
})

for (const mobile of [false, true]) {
  test(`protects a skill draft through Back and resource navigation (${mobile ? 'mobile' : 'desktop'})`, async ({
    page
  }) => {
    if (mobile) await page.setViewportSize({ width: 390, height: 850 })
    await page.goto('/?search-shortcuts')
    await page.getByRole('button', { name: 'Resource center', exact: true }).click()
    const center = page.getByRole('main')
    await center.getByRole('button', { name: 'Add skill', exact: true }).click()
    await page.getByRole('menuitem', { name: /Write from scratch/ }).click()
    await center.getByRole('textbox', { name: 'Skill name', exact: true }).fill('research-draft')
    const body = center.getByRole('textbox', { name: 'Skill body', exact: true })
    await fillSource(body, 'Preserve these research instructions.')
    await page.screenshot({ path: test.info().outputPath('skill.png') })
    const back = center.getByRole('button', { name: 'Back', exact: true })
    await back.click()
    const confirmation = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' })
    await expect(confirmation).toBeVisible()
    await expect(confirmation.getByRole('button', { name: 'Keep editing' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(confirmation).toBeHidden()
    await expect(back).toBeFocused()
    await expect.poll(() => visibleSource(body)).toBe('Preserve these research instructions.')
    const useCases = page
      .getByRole('navigation', { name: 'Resource center' })
      .getByRole('button', { name: 'Use Cases' })
    await useCases.click()
    await expect(confirmation).toBeVisible()
    await confirmation.getByRole('button', { name: 'Keep editing' }).click()
    await expect.poll(() => visibleSource(body)).toBe('Preserve these research instructions.')
    await useCases.click()
    await confirmation.getByRole('button', { name: 'Discard changes' }).click()
    await expect(body).toBeHidden()
    await expect(center.getByRole('region', { name: 'Use Cases' })).toBeVisible()
  })
}

test('resource shortcuts return to the originating Settings page', async ({ page }, testInfo) => {
  await page.goto('/?search-shortcuts')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('navigation', { name: 'Settings', exact: true })
  const appearance = settings.getByRole('button', { name: 'Appearance', exact: true })
  await appearance.click()
  await expect(page.getByRole('combobox', { name: 'Interface language' })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('settings-resource-shortcuts.png') })
  for (const name of ['Connectors', 'Skills', 'Specialists']) {
    await settings.getByRole('button', { name, exact: true }).click()
    const resources = page.getByRole('navigation', { name: 'Resource center', exact: true })
    await expect(resources.getByRole('button', { name, exact: true })).toHaveAttribute(
      'aria-current',
      'page'
    )
    const back = page.getByRole('button', { name: 'Back to settings', exact: true })
    await expect(back).toBeVisible()
    await expect(
      page.getByRole('searchbox', { name: 'Search ' + name.toLowerCase(), exact: true })
    ).toBeVisible()
    if (name === 'Specialists')
      await page.screenshot({ path: testInfo.outputPath('specialists-return.png') })
    await back.click()
    await expect(appearance).toHaveAttribute('aria-current', 'page')
  }
})

test('Skill imports preserve manual fields through undo and route file drops through import', async ({
  page
}) => {
  await page.goto('/?search-shortcuts')
  await page.getByRole('button', { name: 'Resource center', exact: true }).click()
  const center = page.getByRole('main')
  await center.getByRole('button', { name: 'Add skill', exact: true }).click()
  await page.getByRole('menuitem', { name: /Write from scratch/ }).click()
  const body = center.getByRole('textbox', { name: 'Skill body' })
  const name = center.getByRole('textbox', { name: 'Skill name' })
  const description = center.getByRole('textbox', { name: 'Skill description' })
  const content = '---\nname: sample\ndescription: Sample\nlicense: MIT\n---\n# Body'
  await body.evaluate((el, text) => {
    const data = new DataTransfer()
    data.setData('text/plain', text)
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
    )
  }, content)
  await expect(name).toHaveValue('sample')
  await name.fill('manual')
  await description.fill('Manual edits')
  await body.press('ControlOrMeta+z')
  await expect(body.locator('.cm-placeholder')).toBeVisible()
  await expect.soft(name).toHaveValue('manual', { timeout: 1000 })
  await expect.soft(description).toHaveValue('Manual edits', { timeout: 1000 })
  await body.press('ControlOrMeta+Shift+z')
  await expect.soft(name).toHaveValue('manual', { timeout: 1000 })
  await name.fill('')
  await body.evaluate((el, text) => {
    const data = new DataTransfer()
    data.items.add(
      new File([text.replace('sample', 'file-drop')], 'SKILL.md', { type: 'text/markdown' })
    )
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }))
  }, content)
  await expect(name).toHaveValue('file-drop', { timeout: 3000 })
  await expect(description).toHaveValue('Manual edits')
  await page.screenshot({ path: test.info().outputPath('skill-import.png') })
  await body.evaluate((el) => {
    const data = new DataTransfer()
    const file = new File(['should not import'], 'too-large.md')
    Object.defineProperty(file, 'size', { value: Number.MAX_SAFE_INTEGER })
    data.items.add(file)
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }))
  })
  await expect(center.getByText(/exceeds the .* per-file limit/)).toBeVisible()
  await expect(body).toContainText('file-drop')
})
