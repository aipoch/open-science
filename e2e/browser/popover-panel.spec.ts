import { expect, test, type Locator, type Page } from '@playwright/test'

type Side = 'left' | 'right' | 'top' | 'bottom'
type Contact = 'body' | 'seam' | 'footer'

async function expectArrowContact(
  page: Page,
  panel: Locator,
  side: Side,
  contact: Contact
): Promise<void> {
  await expect(panel).toHaveAttribute('data-side', side)
  const arrow = panel.locator('svg[aria-hidden="true"]')
  const footer = panel.locator('[data-slot="popover-panel-footer"]')
  await expect(arrow).toBeVisible()
  const lateral = side === 'left' || side === 'right'
  if (lateral) {
    await expect
      .poll(async () => {
        const arrowBox = (await arrow.boundingBox())!
        const footerBox = (await footer.boundingBox())!
        if (arrowBox.y + arrowBox.height < footerBox.y) return 'body'
        if (arrowBox.y > footerBox.y) return 'footer'
        return 'seam'
      })
      .toBe(contact)
  }

  // Viewport changes can land between Radix positioning the panel and Chromium painting it.
  await expect(async () => {
    const shot = await page.screenshot({ animations: 'disabled', scale: 'css' })
    const panelBox = (await panel.boundingBox())!
    const arrowBox = (await arrow.boundingBox())!
    const centerX = Math.floor(arrowBox.x + arrowBox.width / 2)
    const centerY = Math.floor(arrowBox.y + arrowBox.height / 2)
    const arrowX = side === 'left' ? Math.ceil(arrowBox.x) + 1 : Math.floor(panelBox.x) - 2
    const surfaceX =
      side === 'left' ? Math.floor(panelBox.x + panelBox.width) - 5 : Math.ceil(panelBox.x) + 4
    const arrowY = side === 'top' ? Math.ceil(arrowBox.y) + 1 : Math.floor(panelBox.y) - 2
    const surfaceY =
      side === 'top' ? Math.floor(panelBox.y + panelBox.height) - 5 : Math.ceil(panelBox.y) + 4
    const samples = lateral
      ? [-3, 3].map((dy) => [arrowX, centerY + dy, surfaceX, centerY + dy])
      : [[centerX, arrowY, centerX, surfaceY]]
    const colors = await page.evaluate(
      async ({ png, samples }) => {
        const image = new Image()
        image.src = `data:image/png;base64,${png}`
        await image.decode()
        const canvas = document.createElement('canvas')
        canvas.width = image.width
        canvas.height = image.height
        const context = canvas.getContext('2d')!
        context.drawImage(image, 0, 0)
        const pixel = (x: number, y: number): number[] =>
          Array.from(context.getImageData(x, y, 1, 1).data)
        return samples.map(([ax, ay, sx, sy]) => ({
          arrow: pixel(ax, ay),
          surface: pixel(sx, sy)
        }))
      },
      { png: shot.toString('base64'), samples }
    )
    if (contact === 'seam') expect(colors[0].surface).not.toEqual(colors[1].surface)
    for (const { arrow, surface } of colors) {
      const channelDifference = arrow.map((channel, index) => Math.abs(channel - surface[index]))
      expect(
        Math.max(...channelDifference),
        `${side} arrow against ${contact}`
      ).toBeLessThanOrEqual(1)
    }
  }).toPass({ timeout: 5000 })
}

for (const theme of ['light', 'dark']) {
  for (const side of ['left', 'right'] as const) {
    test(`${theme} ${side} arrow follows its contact as the open panel collides with the viewport`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width: 840, height: 510 })
      await page.goto(`/popover-panel.html?side=${side}&theme=${theme}`)
      await page.getByRole('button', { name: 'Edit details' }).click()
      const panel = page.getByRole('dialog', { name: 'Edit details' })
      await expectArrowContact(page, panel, side, 'body')

      await page.setViewportSize({ width: 840, height: 404 })
      await expectArrowContact(page, panel, side, 'seam')
      await page.setViewportSize({ width: 840, height: 392 })
      await expectArrowContact(page, panel, side, 'footer')
      if (theme === 'dark') {
        await page.screenshot({ path: testInfo.outputPath(`${side}.png`), animations: 'disabled' })
      }

      // The trigger still fits, but centering the arrow would put its base on the corner.
      await page.setViewportSize({ width: 840, height: 385 })
      await expect(panel.locator('svg[aria-hidden="true"]')).toHaveCSS('visibility', 'hidden')
      await expect(panel).toBeVisible()

      await page.setViewportSize({ width: 840, height: 510 })
      await expectArrowContact(page, panel, side, 'body')
    })
  }

  test(`${theme} bottom arrow matches the body and the flipped top arrow matches the footer`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 840, height: 550 })
    await page.goto(`/popover-panel.html?theme=${theme}`)
    await page.getByRole('button', { name: 'Edit details' }).click()
    const panel = page.getByRole('dialog', { name: 'Edit details' })
    await expectArrowContact(page, panel, 'bottom', 'body')

    await page.setViewportSize({ width: 840, height: 430 })
    await expectArrowContact(page, panel, 'top', 'footer')
  })
}
