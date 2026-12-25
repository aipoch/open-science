import { expect, test } from '@playwright/test'

for (const width of [320, 375, 414, 768]) {
  for (const dark of [false, true]) {
    test(`localized link confirmation and recovery fit ${width}px ${dark ? 'dark' : 'light'}`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 600 })
      await page.goto(`/notice-styles.html?locale=zh-Hans${dark ? '&dark' : ''}`)
      await page.getByRole('button', { name: 'External link', exact: true }).click()
      const link = page.getByRole('dialog')
      const heading = link.getByRole('heading')
      await expect(heading).toBeVisible()
      expect(await heading.textContent()).toBe(await link.getAttribute('aria-label'))
      expect(await heading.textContent()).not.toBe('Open external link?')
      expect(await link.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      for (const button of await link.getByRole('button').all()) {
        const bounds = (await button.boundingBox())!
        expect(bounds.x).toBeGreaterThanOrEqual(0)
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width)
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(600)
      }
      await page.keyboard.press('Escape')
      await expect(link).toHaveCount(0)
      await page.getByRole('button', { name: 'Verified copy', exact: true }).click()
      const recovery = page.getByRole('dialog')
      await expect(recovery).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(recovery).toBeVisible()
      expect(await recovery.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      const keep = recovery.getByRole('button').first()
      await keep.click()
      await expect(recovery).toHaveCount(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      )
    })
  }
}

for (const dark of [false, true]) {
  test(`Alert recovery and details share a row and the open panel fills the next row (${dark ? 'dark' : 'light'})`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto(`/notice-styles.html?locale=zh-Hans${dark ? '&dark' : ''}`)
    const card = page
      .locator('[data-alert-variant="card"][data-alert-level="error"]')
      .filter({ hasText: 'E_READ:' })
    const primary = card.locator('button[data-variant="default"]')
    const toggle = card.locator('summary')
    await primary.focus()
    await page.keyboard.press('Tab')
    await expect(toggle).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const panel = card.locator('.alert-diagnostic')
    await expect(panel).toBeVisible()
    await expect(panel).toHaveCSS(
      'background-color',
      dark ? 'rgb(57, 57, 57)' : 'rgb(240, 240, 240)'
    )
    const action = (await primary.boundingBox())!
    const details = (await toggle.boundingBox())!
    const expanded = (await panel.boundingBox())!
    expect(details.y + details.height / 2).toBeCloseTo(action.y + action.height / 2, 0)
    expect(details.x).toBeGreaterThanOrEqual(action.x + action.width)
    expect(expanded.y).toBeGreaterThanOrEqual(details.y + details.height)
    expect(expanded.x).toBeCloseTo(action.x, 0)
    expect(expanded.width).toBeGreaterThan(details.x + details.width - action.x)
    await page.keyboard.press('Space')
    await expect(panel).toBeHidden()
  })
}

test('external-link confirmation calls its owner once and dismisses', async ({ page }) => {
  await page.goto('/notice-styles.html')
  await page.getByRole('button', { name: 'External link', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Open link', exact: true }).click()
  await expect(page.getByTestId('actions')).toHaveText('1')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

for (const width of [320, 375, 414, 639, 640, 768]) {
  for (const dark of [false, true]) {
    test(`notices keep local guidance and recoverable errors readable at ${width}px ${dark ? 'dark' : 'light'}`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 812 })
      await page.goto(`/notice-styles.html?locale=zh-Hans${dark ? '&dark' : ''}`)
      const examples = page.getByTestId('inline-notice-examples')
      await expect(examples).toBeVisible()
      expect(await examples.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      const network = page.getByTestId('notebook-network-protection-banner')
      const networkButton = network.getByRole('button')
      const buttonBounds = (await networkButton.boundingBox())!
      expect(buttonBounds.height).toBe(width < 640 ? 44 : 32)
      if (width < 640) {
        const innerWidth = await network.evaluate((el) => {
          const style = getComputedStyle(el)
          return el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
        })
        expect(buttonBounds.width).toBeGreaterThanOrEqual(44)
        expect(buttonBounds.width).toBeLessThanOrEqual(innerWidth)
      }
      const undo = page.getByTestId('archive-undo-snackbar')
      expect(await undo.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      await page.getByRole('button', { name: 'Notebook environment error', exact: true }).click()
      const environment = page.getByTestId('env-status-banner')
      await expect(environment).toBeVisible()
      expect(await environment.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      const details = environment.locator('details')
      await expect(details).not.toHaveAttribute('open', '')
      await details.locator('summary').click()
      const reason = details.locator('pre')
      expect(await reason.textContent()).toContain('python-runtime-package '.repeat(20).trim())
      await environment.getByTestId('env-status-banner-retry').click()
      await expect(page.getByTestId('actions')).toHaveText('1')
      await environment.getByTestId('env-status-banner-dismiss').focus()
      await page.keyboard.press('Enter')
      await expect(environment).toHaveCount(0)
      await page.goto(`/notice-styles.html?locale=zh-Hans${dark ? '&dark' : ''}`)
      await page.getByRole('button', { name: 'Bottom storage error', exact: true }).click()
      const storage = page.getByTestId('session-persistence-alert')
      await expect(storage).toBeVisible()
      expect(await storage.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      await storage.getByTestId('session-persistence-retry').click()
      await expect(page.getByTestId('actions')).toHaveText('1')
      await storage.getByTestId('session-persistence-dismiss').click()
      await expect(storage).toHaveCount(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      )
    })
  }
}

for (const width of [320, 1000]) {
  test(`Notebook recovery stacks above other bottom notices at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 })
    await page.goto('/notice-styles.html?locale=zh-Hans')
    await page.getByRole('button', { name: 'Environment and storage errors', exact: true }).click()
    const environment = page.getByTestId('env-status-banner')
    const storage = page.getByTestId('session-persistence-alert')
    const stack = page.locator('[data-bottom-notice-stack]')
    await expect(environment).toHaveCSS('box-shadow', 'none')
    await expect(storage.locator('[data-alert-variant="card"]')).not.toHaveCSS('box-shadow', 'none')
    expect(
      await stack.evaluate((el) => {
        const style = getComputedStyle(el)
        return [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft]
      })
    ).toEqual(['12px', '12px', '12px', '12px'])
    const envBounds = (await environment.boundingBox())!
    const storageBounds = (await storage.boundingBox())!
    expect(envBounds.x + envBounds.width).toBe(width - 12)
    expect(envBounds.y + envBounds.height).toBeLessThanOrEqual(storageBounds.y - 8)
    expect(storageBounds.y + storageBounds.height).toBe(800)
    await environment.getByTestId('env-status-banner-retry').click()
    await storage.getByTestId('session-persistence-retry').click()
    await expect(page.getByTestId('actions')).toHaveText('2')
    await storage.getByTestId('session-persistence-dismiss').click()
    await expect(storage).toHaveCount(0)
    await expect(environment).toBeVisible()
    const remaining = (await environment.boundingBox())!
    expect(remaining.y + remaining.height).toBe(800)
    await page.goto('/notice-styles.html?locale=zh-Hans')
    await page.getByRole('button', { name: 'Notebook update progress', exact: true }).click()
    const progress = page.getByTestId('env-status-banner')
    await expect(progress).toContainText('60%')
    expect(await progress.getAttribute('role')).toBe('status')
    const progressBounds = (await progress.boundingBox())!
    expect(progressBounds.x + progressBounds.width).toBe(width - 12)
    expect(progressBounds.y + progressBounds.height).toBe(800)
  })
}

for (const dark of [false, true]) {
  test(`inline, card and banner alerts keep distinct surfaces in ${dark ? 'dark' : 'light'} theme`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1000, height: 1100 })
    await page.goto(`/notice-styles.html?locale=zh-Hans${dark ? '&dark' : ''}`)
    const banner = page.locator('[data-alert-variant="banner"]')
    const trigger = banner.getByRole('button')
    const warning = page.locator('[data-alert-variant="card"][data-alert-level="warning"]').first()
    const fill = await warning.evaluate((el) => getComputedStyle(el).backgroundColor)
    await expect(banner).toHaveCSS('background-color', fill)
    await expect(banner).toHaveCSS('border-width', '0px')
    await expect(banner).toHaveCSS('box-shadow', 'none')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await trigger.press('Enter')
    const panel = page.getByRole('dialog')
    await expect(panel).toHaveCSS('border-width', '0px')
    await expect(panel).toHaveCSS('transition-property', 'none')
    await expect(panel).toHaveCSS('animation-name', 'none')
    await expect(banner).toHaveCSS('border-bottom-left-radius', '0px')
    const details = await panel.evaluate((el) => {
      const shadow = getComputedStyle(el, '::before')
      return {
        fill: getComputedStyle(el).backgroundColor,
        shadow: shadow.boxShadow,
        top: parseFloat(shadow.top)
      }
    })
    const lightness = (color: string): number => parseFloat(color.slice('oklch('.length))
    expect(lightness(details.fill)).toBeGreaterThan(lightness(fill))
    expect(details.shadow).not.toBe('none')
    const bounds = (await banner.boundingBox())!
    expect(details.top).toBeCloseTo(-bounds.height)
    expect((await panel.getByTestId('banner-content').boundingBox())!.width).toBeCloseTo(
      bounds.width
    )
    await trigger.press('Space')
    await expect(panel).toHaveCount(0)
    await page.emulateMedia({ reducedMotion: null })

    // Exercise local guidance before the floating recovery card can cover the gallery below.
    const network = page.getByTestId('notebook-network-protection-banner')
    await network.getByRole('button').click()
    await expect(page.getByTestId('actions')).toHaveText('1')
    await page.getByRole('button', { name: 'Notebook environment error', exact: true }).click()
    const surfaces = page.locator('[data-alert-variant="card"]')
    const styles = await surfaces.evaluateAll((nodes) =>
      nodes.map((node) => {
        const style = getComputedStyle(node)
        const icon = node.querySelector('svg')
        return {
          level: node.getAttribute('data-alert-level'),
          surface: [
            style.backgroundColor,
            style.borderRadius,
            style.borderTopWidth,
            style.padding
          ].join('|'),
          icon: icon ? getComputedStyle(icon).color : null
        }
      })
    )
    expect(new Set(styles.map((style) => style.surface)).size).toBe(
      new Set(styles.map((style) => style.level)).size
    )
    const info = page.getByTestId('info-notice-example')
    await expect(info).not.toHaveCSS('box-shadow', 'none')
    await expect(info).toHaveCSS('background-color', `oklch(${dark ? '0.3' : '0.945'} 0 0)`)
    await expect(info.locator('svg')).toHaveCSS(
      'color',
      dark ? 'rgb(163, 163, 163)' : 'rgb(115, 115, 115)'
    )
    const hues = { success: 158, warning: 78, error: 15 }
    for (const [level, hue] of Object.entries(hues)) {
      const card = surfaces.and(page.locator(`[data-alert-level="${level}"]`)).first()
      await expect(card).not.toHaveCSS('box-shadow', 'none')
      await expect(card).toHaveCSS(
        'background-color',
        `oklch(${dark ? '0.3 0.036' : '0.945 0.023'} ${hue})`
      )
    }
    for (const card of await surfaces.all()) {
      await expect(card).toHaveCSS('border-top-width', '0px')
    }
    for (const inline of await page.locator('[data-alert-variant="inline"]').all()) {
      await expect(inline).toHaveCSS('box-shadow', 'none')
      expect(
        await inline.evaluate((node) => {
          const style = getComputedStyle(node)
          return [style.borderTopWidth, style.padding, style.backgroundColor]
        })
      ).toEqual(['0px', '0px', 'rgba(0, 0, 0, 0)'])
    }
    expect(
      new Set(
        ['info', 'warning', 'error'].map(
          (level) => styles.find((style) => style.level === level)?.icon
        )
      ).size
    ).toBe(3)
    await page.getByTestId('env-status-banner-retry').click()
    await expect(page.getByTestId('actions')).toHaveText('2')
  })
}

for (const width of [320, 1000]) {
  test(`short messages fit their content and stay centered at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/notice-styles.html?locale=zh-Hans')
    const standalone = page.getByTestId('short-action-notice')
    expect((await standalone.boundingBox())!.width).toBeLessThan(Math.min(384, width - 24))
    await page.getByRole('button', { name: 'Short message stack', exact: true }).click()
    const short = page.getByTestId('stacked-short-message')
    const long = page.getByTestId('stacked-long-message')
    const shortBounds = (await short.boundingBox())!
    const longBounds = (await long.boundingBox())!
    expect(shortBounds.width).toBeLessThan(longBounds.width)
    expect(shortBounds.x + shortBounds.width / 2).toBeCloseTo(width / 2, 0)
    expect(longBounds.x + longBounds.width / 2).toBeCloseTo(width / 2, 0)
    expect(longBounds.width).toBeLessThanOrEqual(Math.min(384, width - 24))
    expect(longBounds.height).toBe(shortBounds.height)
    expect(await long.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await short.getByRole('button').click()
    await expect(short).toHaveCount(0)
  })
}

for (const width of [320, 1000]) {
  test(`long messages use a single line and retain existing actions at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/notice-styles.html?locale=zh-Hans&longArchive')
    const archive = page.getByTestId('archive-undo-snackbar')
    await archive.scrollIntoViewIfNeeded()
    const text = archive.locator('span[title]')
    expect(await text.getAttribute('title')).toBe(await text.textContent())
    expect(
      await text.evaluate((node) => {
        const style = getComputedStyle(node)
        return (
          style.whiteSpace === 'nowrap' &&
          style.textOverflow === 'ellipsis' &&
          node.scrollWidth > node.clientWidth
        )
      })
    ).toBe(true)
    expect((await archive.boundingBox())!.height).toBe(50)
    await expect(archive.getByRole('button')).toHaveCount(2)
    await expect(archive.getByRole('button', { name: /撤销/ }).first()).toBeVisible()
    expect(await archive.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    await page.goto('/notice-styles.html?locale=zh-Hans')
    await expect(page.getByTestId('short-action-notice').getByRole('button')).toHaveCount(1)
    await page.getByRole('button', { name: 'Short message stack', exact: true }).click()
    const long = page.getByTestId('stacked-long-message')
    await expect(long.getByRole('button')).toHaveCount(1)
    expect((await long.boundingBox())!.height).toBe(50)
  })
}

for (const width of [320, 1000]) {
  for (const dark of [false, true]) {
    test(`Settings keeps operation messages and input validation distinct at ${width}px ${dark ? 'dark' : 'light'}`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 1100 })
      await page.goto(`/notice-styles.html?locale=zh-Hans&settingsInline${dark ? '&dark' : ''}`)
      await page.getByRole('button', { name: '保存', exact: true }).click()
      const error = page.locator('[data-alert-level="error"]')
      await expect(error).toContainText('无法保存代理配置。')
      await expect(error.getByRole('alert')).toBeVisible()
      const warning = page.locator('[data-alert-level="warning"]')
      await expect(warning).toContainText('Notebook 网络保护尚未设置。')
      const styles = await page.locator('[data-alert-level]').evaluateAll((nodes) =>
        nodes.map((node) => {
          const style = getComputedStyle(node)
          return [style.backgroundColor, style.borderRadius, style.padding].join('|')
        })
      )
      expect(new Set(styles).size).toBe(1)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      )
      const server = page.locator('#network-proxy-server')
      await server.fill('invalid-proxy')
      await server.blur()
      await expect(error).toHaveCount(0)
      const validation = page.locator('#network-proxy-server-help')
      await expect(validation).toHaveAttribute('role', 'alert')
      await expect(server).toHaveAttribute('aria-describedby', 'network-proxy-server-help')
      expect(await validation.evaluate((node) => node.closest('[data-alert-level]'))).toBeNull()
      expect(await validation.evaluate((node) => getComputedStyle(node).fontSize)).toBe('12px')
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      )
    })
  }
}

for (const width of [320, 1000]) {
  for (const dark of [false, true]) {
    test(`archive feedback is centered with unclipped shadow space at ${width}px, dark=${dark}`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 700 })
      await page.goto(`/notice-styles.html?floatingArchive&longArchive${dark ? '&dark' : ''}`)
      const archive = page.getByTestId('archive-undo-snackbar')
      const bounds = (await archive.boundingBox())!
      expect(bounds.x + bounds.width / 2).toBeCloseTo(width / 2, 0)
      expect(bounds.y).toBeLessThan(25)
      expect(bounds.height).toBeCloseTo(50, 2)
      const stack = page.locator('[data-action-toast-stack]')
      const stackBounds = (await stack.boundingBox())!
      expect(stackBounds.x).toBe(0)
      expect(stackBounds.width).toBe(width)
      expect(stackBounds.y + stackBounds.height - bounds.y - bounds.height).toBeGreaterThanOrEqual(
        40
      )
      expect(
        await archive.evaluate((el) => {
          for (
            let parent = el.parentElement;
            parent && !parent.hasAttribute('data-action-toast-stack');
            parent = parent.parentElement
          ) {
            const style = getComputedStyle(parent)
            if (style.overflowX !== 'visible' || style.overflowY !== 'visible') return false
          }
          return true
        })
      ).toBe(true)
      // The viewport-wide shadow space must not intercept interactions with the page below.
      expect(
        await page.evaluate(() =>
          document.elementFromPoint(2, 40)?.closest('[data-action-toast-stack]')
        )
      ).toBeNull()
      await archive.getByRole('button', { name: 'Dismiss archive Undo' }).click()
      await expect(archive).toHaveCount(0)
    })
  }
}

for (const width of [320, 375, 768, 1280]) {
  for (const dark of [false, true]) {
    test(`About errors use the available row width at ${width}px, dark=${dark}`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 850 })
      await page.goto(`/notice-styles.html?about&locale=zh-Hans${dark ? '&dark' : ''}`)
      const error = page.getByRole('alert')
      await expect(error).toHaveText('net::ERR_NAME_NOT_RESOLVED')
      const layout = await error.evaluate((node) => {
        const notice = node.closest('section')!
        const column = notice.parentElement!
        const row = column.parentElement!
        const rowStyle = getComputedStyle(row)
        const icon = notice.querySelector('svg')!.getBoundingClientRect()
        const text = node.getBoundingClientRect()
        const style = getComputedStyle(notice)
        return {
          columnWidth: column.clientWidth,
          availableWidth:
            row.clientWidth - parseFloat(rowStyle.paddingLeft) - parseFloat(rowStyle.paddingRight),
          border: style.borderTopWidth,
          padding: style.padding,
          iconOffset: icon.y - text.y,
          textBesideIcon: text.x > icon.right
        }
      })
      expect(layout.columnWidth).toBeCloseTo(layout.availableWidth, 0)
      expect(layout.border).toBe('0px')
      expect(layout.padding).toBe('0px')
      expect(Math.abs(layout.iconOffset)).toBeLessThanOrEqual(4)
      expect(layout.textBesideIcon).toBe(true)
      await page.getByRole('button', { name: '立即检查' }).click()
      await expect(error).toHaveCount(0)
      await expect(page.getByRole('status')).toBeVisible()
      await page.goto(`/notice-styles.html?about&long&locale=zh-Hans${dark ? '&dark' : ''}`)
      await expect(page.getByRole('alert')).toContainText('net::ERR_NAME_NOT_RESOLVED_'.repeat(20))
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      )
    })
  }
}

for (const width of [320, 768]) {
  test(`inset notices and narrow cards keep icons beside text at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 })
    await page.goto('/notice-styles.html?layout')
    const inline = page.getByTestId('margin-inline')
    const host = (await page.getByTestId('margin-host').boundingBox())!
    const bounds = (await inline.boundingBox())!
    expect(bounds.x).toBeGreaterThan(host.x)
    expect(bounds.x + bounds.width).toBeLessThan(host.x + host.width)
    for (const id of ['margin-inline', 'narrow-card', 'inline-dismiss', 'inline-retry']) {
      const surface = page.getByTestId(id)
      expect(
        await surface.evaluate((node) => {
          const icon = node.querySelector('svg')!.getBoundingClientRect()
          const text = node.querySelector('p, [role="alert"]')!.getBoundingClientRect()
          return Math.abs(icon.y - text.y) <= 5 && icon.right < text.x
        })
      ).toBe(true)
      expect(await surface.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    }
    const retry = page.getByTestId('compact-retry')
    const text = (await retry.locator('p').boundingBox())!
    expect(text.width).toBeGreaterThan(120)
    expect(text.height).toBeGreaterThan(24)
    for (const control of [retry.locator('svg'), retry.getByRole('button')]) {
      const box = (await control.boundingBox())!
      expect(box.y + box.height / 2).toBeCloseTo(text.y + 12, 0)
    }
    expect(await retry.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    const scrollHost = page.getByTestId('scroll-host')
    const shortMessage = scrollHost.getByRole('alert')
    await expect(shortMessage).toBeVisible()
    await shortMessage.hover()
    await page.mouse.wheel(0, 100)
    await expect.poll(() => scrollHost.evaluate((node) => node.scrollTop)).toBeGreaterThan(0)
    await page.getByTestId('inline-dismiss').getByRole('button').click()
    await page.getByTestId('inline-retry').getByRole('button').click()
    await expect(page.getByTestId('actions')).toHaveText('2')
    for (const id of ['inline-retry', 'inline-content']) {
      const surface = page.getByTestId(id)
      const summary = (await surface.locator('[role]').boundingBox())!
      const action = (await surface.getByRole('button').boundingBox())!
      expect(action.y).toBeGreaterThanOrEqual(summary.y + summary.height)
      const bounds = (await surface.boundingBox())!
      expect(summary.x + summary.width).toBeCloseTo(bounds.x + bounds.width, 0)
      expect(await surface.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    }
    if (width >= 640) {
      const titleOnly = page.getByTestId('title-only')
      const title = (await titleOnly.getByRole('heading').boundingBox())!
      const action = (await titleOnly.getByRole('button').boundingBox())!
      expect(action.y).toBeLessThan(title.y + title.height)
      expect(action.x).toBeGreaterThanOrEqual(title.x + title.width)
    }
    await page.getByText('Details', { exact: true }).click()
    await expect(page.locator('pre')).toHaveText('diagnostic/'.repeat(40))
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

for (const stacked of [false, true]) {
  test(`update toast respects titlebar and viewport bounds (${stacked ? 'stacked' : 'standalone'})`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1000, height: 600 })
    await page.goto(`/notice-styles.html?locale=zh-Hans&toastPosition${stacked ? '&stacked' : ''}`)
    const toast = page.getByTestId('update-outcome-toast')
    // The scroll container clips the card, so it must own the only shadow.
    await expect(toast).not.toHaveCSS('box-shadow', 'none')
    await expect(toast.locator('[data-alert-variant="card"]')).toHaveCSS('box-shadow', 'none')
    for (const titlebar of ['', 'fullscreen', null]) {
      await page.evaluate((value) => {
        if (value === null) document.documentElement.removeAttribute('data-windows-titlebar')
        else document.documentElement.setAttribute('data-windows-titlebar', value)
      }, titlebar)
      const top = titlebar === '' ? 48 : 12
      await expect.poll(async () => (await toast.boundingBox())?.y).toBe(top)
      const bounds = (await toast.boundingBox())!
      expect(bounds.x + bounds.width / 2).toBeCloseTo(500, 0)
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(600)
    }
    await page.evaluate(() => document.documentElement.setAttribute('data-windows-titlebar', ''))
    await page.setViewportSize({ width: 320, height: 160 })
    const scroller = stacked ? page.locator('[data-action-toast-stack]') : toast
    const bounds = (await scroller.boundingBox())!
    expect(bounds.y).toBe(stacked ? 36 : 48)
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(160)
    const dismiss = toast.getByRole('button')
    await dismiss.scrollIntoViewIfNeeded()
    await dismiss.click()
    await expect(toast).toHaveCount(0)
  })
}
