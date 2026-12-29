import { expect, test } from '@playwright/test'

test('reviews built-in search parameters and preserves allow and deny responses', async ({
  page
}) => {
  await page.goto('/web-permission.html?built-in-search=1&light=1&sites=1')
  const card = page.getByTestId('web-search-permission-card')
  await expect(card).toContainText('new foundation model release 2026')
  await expect(card.getByText('Search query', { exact: true })).toBeVisible()
  await expect(card.getByRole('term')).toHaveText([
    'Time range',
    'Result limit',
    'Limit to these sites'
  ])
  await expect(card.getByRole('definition')).toHaveText([
    'Past month',
    'Up to 10 results',
    'nature.comscience.org'
  ])
  await expect(card).toContainText('Past month')
  await expect(card).toContainText('Up to 10 results')
  await expect(card).toContainText('nature.com')
  await expect(card).toContainText('science.org')
  await expect(card.getByTestId('tool-code-block')).toHaveCount(0)
  await expect(card.locator('details')).toHaveCount(0)
  await page.getByRole('button', { name: 'Choose authorization scope' }).click()
  await expect(page.getByRole('menuitemradio')).toHaveCount(2)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Allow for this conversation', exact: true }).click()
  expect(
    await page.evaluate(
      () => (window as unknown as { webPermissionResponses: unknown[] }).webPermissionResponses
    )
  ).toEqual([{ requestId: 'built-in-search', optionId: 'session' }])

  await page.setViewportSize({ width: 375, height: 700 })
  await page.goto('/web-permission.html?built-in-search=1&lang=zh-Hans&sites=1&embedded=1')
  await expect(card).toContainText('过去一个月')
  await expect(card).toContainText('最多 10 条结果')
  for (const width of [320, 375, 414, 768]) {
    await page.setViewportSize({ width, height: 700 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width
    )
    await expect(page.getByTestId('allow-primary')).toBeInViewport()
    await expect(page.getByRole('button', { name: '拒绝', exact: true })).toBeInViewport()
  }
  await page.getByRole('button', { name: '拒绝', exact: true }).click()
  expect(
    await page.evaluate(
      () => (window as unknown as { webPermissionResponses: unknown[] }).webPermissionResponses
    )
  ).toEqual([{ requestId: 'built-in-search', optionId: 'deny' }])
})

test('withdraws a cancelled network approval on an incremental state update', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1000, height: 550 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/web-permission.html?network=1')
  const approval = page.getByTestId('permission-card')
  await expect(approval).toBeVisible()
  await expect(approval).toContainText('tcga-xena-hub.s3.us-east-1.amazonaws.com')
  await page.screenshot({
    path: testInfo.outputPath('network-approval-pending.png'),
    fullPage: true,
    animations: 'disabled'
  })
  await page.evaluate(() =>
    (window as unknown as { cancelNetworkApproval: () => void }).cancelNetworkApproval()
  )
  await expect(approval).toHaveCount(0)
  await expect(page.getByTestId('network-approval-fixture')).not.toContainText(
    'tcga-xena-hub.s3.us-east-1.amazonaws.com'
  )
  await expect(page.getByRole('heading', { name: 'TCGA-XENA' })).toBeInViewport({ ratio: 1 })
  await page.screenshot({
    path: testInfo.outputPath('network-approval-cancelled.png'),
    fullPage: true,
    animations: 'disabled'
  })
  expect(
    await page.evaluate(
      () => (window as unknown as { webPermissionResponses: unknown[] }).webPermissionResponses
    )
  ).toEqual([])
})

test('shows the web-reading scope and keeps Once available', async ({ page }) => {
  await page.goto('/web-permission.html')
  await expect(page.getByText('Allow web reading?', { exact: true })).toBeVisible()
  await expect(
    page.getByText(
      'Conversation approval allows web reading across websites for this conversation and its subagents.',
      { exact: true }
    )
  ).toBeVisible()
  await page.getByRole('button', { name: 'Choose authorization scope' }).click()
  await expect(page.getByRole('menuitemradio')).toHaveCount(2)
  await page.getByRole('menuitemradio', { name: /Once/ }).click()
  await page.getByRole('button', { name: 'Allow once', exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { webPermissionResponses: unknown[] }).webPermissionResponses
      )
    )
    .toEqual([{ requestId: 'web-read', optionId: 'once' }])
})

test('approves conversation web reading and captures the scope card', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 900, height: 450 })
  await page.goto('/web-permission.html')
  await expect(
    page.getByText(
      'Conversation approval allows web reading across websites for this conversation and its subagents.',
      { exact: true }
    )
  ).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('web-reading.png') })
  await page.getByRole('button', { name: 'Choose authorization scope' }).click()
  await page.screenshot({ path: testInfo.outputPath('web-reading-scopes.png') })
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Allow for this conversation', exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { webPermissionResponses: unknown[] }).webPermissionResponses
      )
    )
    .toEqual([{ requestId: 'web-read', optionId: 'session' }])
})

test('offers conversation search approval with the scope visible', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 550 })
  await page.goto('/web-permission.html?search=1')
  await expect(
    page.getByTestId('permission-header').getByText('Allow web search?', { exact: true })
  ).toBeVisible()
  await expect(
    page.getByText(
      'Conversation approval allows text searches on the web for this conversation and its subagents.',
      { exact: true }
    )
  ).toBeVisible()
  await page.getByRole('button', { name: 'Choose authorization scope' }).click()
  await expect(page.getByRole('menuitemradio')).toHaveCount(2)
  await page.screenshot({ path: testInfo.outputPath('web-search-scopes.png') })
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Allow for this conversation', exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { webPermissionResponses: unknown[] }).webPermissionResponses
      )
    )
    .toEqual([{ requestId: 'web-search', optionId: 'session' }])
})

for (const language of ['en', 'zh-Hans']) {
  test(`reviews risky code without duplicate header information (${language})`, async ({
    page
  }, testInfo) => {
    const chinese = language === 'zh-Hans'
    await page.emulateMedia({ reducedMotion: 'reduce' })
    for (const light of [true, false]) {
      await page.goto(`/web-permission.html?risk=1&lang=${language}${light ? '&light=1' : ''}`)
      const review = page.getByTestId('notebook-code-review')
      await expect(page.getByTestId('permission-header')).toHaveText(
        chinese ? '检查高风险代码default-python' : 'Review risky codedefault-python'
      )
      await expect(page.getByTestId('permission-impact-info')).toHaveCount(0)
      await expect(page.getByTestId('permission-category-badge')).toHaveCount(0)
      await expect(page.getByTestId('scope-chevron')).toHaveCount(0)
      await expect(review.locator('li')).toHaveCount(1)
      await expect(review.locator('li')).toContainText('os.unlink(a_path)')
      await expect(review.locator('[data-code-line="9"]')).toHaveAttribute(
        'data-highlighted',
        'true'
      )
      await expect(review.locator('[data-code-line="9"]')).toContainText('os.unlink(a_path)')
      await expect(
        review.locator('.cm-lineNumbers .cm-gutterElement').filter({ hasText: /^9$/ })
      ).toBeVisible()
      await expect(review.getByTestId('tool-code-block')).toHaveAttribute('data-language', 'python')
      await expect(review.locator('details')).toHaveCount(0)
      for (const width of [320, 375, 414, 768]) {
        await page.setViewportSize({ width, height: 850 })
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width
        )
        await page.screenshot({
          path: testInfo.outputPath(`risk-${language}-${light ? 'light' : 'dark'}-${width}.png`),
          fullPage: true,
          animations: 'disabled'
        })
      }
      await expect(
        page.getByTestId('permission-header').getByTestId('permission-env-badge')
      ).toHaveText('default-python')
      await expect(review).not.toContainText('/workspace/open-science/')
      const optionId = light ? 'allow-once' : 'deny'
      await page
        .getByRole('button', {
          name: light ? (chinese ? '允许' : 'Allow') : chinese ? '拒绝' : 'Deny',
          exact: true
        })
        .click()
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { webPermissionResponses: unknown[] }).webPermissionResponses
          )
        )
        .toEqual([{ requestId: 'code-risk', optionId }])
    }
  })
}

test('reveals a risky line inside a long code block without scrolling the conversation', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 768, height: 850 })
  await page.goto('/web-permission.html?risk=1&long=1&light=1')
  const review = page.getByTestId('notebook-code-review')
  const block = review.getByTestId('tool-code-block')
  const line = block.locator('[data-code-line="57"]')
  const scroller = block.locator('.cm-scroller')
  await expect(scroller).toBeVisible()
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0)
  const scrollY = await page.evaluate(() => window.scrollY)
  await review.getByRole('button', { name: 'Line 57', exact: true }).click()
  await expect(line).toBeFocused()
  await expect(line).toHaveAttribute('data-highlighted', 'true')
  expect(await scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  const bounds = await block.boundingBox()
  const target = await line.boundingBox()
  expect(target!.y).toBeGreaterThanOrEqual(bounds!.y)
  expect(target!.y + target!.height).toBeLessThanOrEqual(bounds!.y + bounds!.height)
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollY)
  await page.screenshot({ path: testInfo.outputPath('risk-reveal-line.png'), fullPage: true })
})

for (const state of ['declined', 'allowed', 'closed']) {
  test(`hides the ${state} code-review receipt in the message`, async ({ page }) => {
    await page.goto(`/web-permission.html?receipt=${state}&light=1`)
    await expect(page.getByTestId('risk-receipt-fixture')).toBeVisible()
    await expect(page.getByTestId('tool-chip')).toHaveCount(1)
    await expect(page.getByTestId('tool-chip').filter({ hasText: 'Code risk review' })).toHaveCount(
      0
    )
    await expect(page.getByTestId('notebook-code-review-receipt')).toHaveCount(0)
    await expect(page.getByTestId('tool-code-block')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Allow', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Deny', exact: true })).toHaveCount(0)
  })
}

for (const failed of [false, true])
  test(
    (failed ? 'fallback ' : '') +
      'windows large review source, reveals distant risks and preserves exact full-source copy',
    async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 768, height: 850 })
      if (failed) await page.route(/\/SourceEditor-[^/]+\.js$/, (route) => route.abort())
      await page.goto('/web-permission.html?risk=1&large=1&light=1')
      const review = page.getByTestId('notebook-code-review'),
        block = review.getByTestId('tool-code-block')
      if (failed) {
        await expect(block.getByRole('button', { name: 'Retry' })).toBeVisible()
        await expect(block.locator('[data-code-line="1509"]')).toContainText('1509', {
          timeout: 2000
        })
      } else {
        await expect(block.locator('.cm-scroller')).toBeVisible()
        expect(await block.locator('.cm-line').count()).toBeLessThan(1511)
        await expect(block.locator('[data-code-line="1509"]')).toHaveCount(0)
      }
      const scrollY = await page.evaluate(() => window.scrollY)
      await review.getByRole('button', { name: 'Line 1509', exact: true }).click()
      const target = block.locator('[data-code-line="1509"]')
      await expect(target).toBeFocused()
      await expect(target).toHaveAttribute('data-highlighted', 'true')
      const bounds = await block.boundingBox(),
        line = await target.boundingBox()
      expect(line!.y).toBeGreaterThanOrEqual(bounds!.y)
      expect(line!.y + line!.height).toBeLessThanOrEqual(bounds!.y + bounds!.height)
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollY)
      await page.evaluate(() =>
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (value: string) => Object.assign(window, { copiedSource: value })
          }
        })
      )
      await review.getByRole('button', { name: 'Copy code', exact: true }).click()
      const source = await page.evaluate(
        () => (window as unknown as { copiedSource: string }).copiedSource
      )
      expect(source.split('\n').length).toBe(1511)
      expect(source.startsWith('# context\n'.repeat(1500))).toBe(true)
      expect(source).toContain('os.unlink(a_path)')
      await page.screenshot({ path: testInfo.outputPath('large-code-review.png'), fullPage: true })
      await page.getByRole('button', { name: 'Deny', exact: true }).click()
      expect(
        await page.evaluate(
          () => (window as unknown as { webPermissionResponses: unknown[] }).webPermissionResponses
        )
      ).toEqual([{ requestId: 'code-risk', optionId: 'deny' }])
    }
  )

test('presents environment switch and variable loss without raw runtime JSON', async ({
  page
}, testInfo) => {
  await page.goto('/web-permission.html?runtime=1&light=1')
  const selection = page.getByTestId('notebook-runtime-selection')
  await expect(selection).toContainText('Python base')
  await expect(selection).toContainText('Python research')
  await expect(selection).toContainText(
    "Switching environments clears the current kernel's variables."
  )
  await expect(page.getByTestId('tool-code-block')).toHaveCount(0)
  await page.screenshot({
    path: testInfo.outputPath('kernel-environment-review.png'),
    fullPage: true
  })
  await page.getByRole('button', { name: 'Allow', exact: true }).click()
  expect(
    await page.evaluate(
      () => (window as unknown as { webPermissionResponses: unknown[] }).webPermissionResponses
    )
  ).toEqual([{ requestId: 'runtime-selection', optionId: 'allow-once' }])
})

test('shows PowerShell syntax in approval and Shell run with hidden review receipts', async ({
  page
}, testInfo) => {
  await page.goto('/web-permission.html?risk=1&powershell=1&light=1')
  const review = page.getByTestId('notebook-code-review')
  await expect(review.getByTestId('tool-code-block')).toHaveAttribute('data-language', 'powershell')
  await expect(review.locator('[data-code-line="3"]')).toHaveAttribute('data-highlighted', 'true')
  await review.getByRole('button', { name: 'Line 3', exact: true }).click()
  await expect(review.locator('[data-code-line="3"]')).toBeFocused()
  await page.screenshot({ path: testInfo.outputPath('powershell-approval.png') })
  await page.goto('/web-permission.html?receipt=allowed&powershell=1&light=1')
  await expect(page.getByTestId('tool-code-block')).toHaveAttribute('data-language', 'powershell')
  await expect(page.getByTestId('tool-chip').filter({ hasText: 'Code risk review' })).toHaveCount(0)
  await expect(page.getByTestId('notebook-code-review-receipt')).toHaveCount(0)
  await expect(
    page.locator('[data-testid="tool-code-block"][data-language="powershell"]')
  ).toHaveCount(1)
  await page.screenshot({ path: testInfo.outputPath('powershell-receipt.png') })
})

test('window find preserves numbered risk navigation', async ({ page }) => {
  await page.goto('/web-permission.html?risk=1&large=1&light=1')
  const block = page.getByTestId('tool-code-block')
  await expect(block.locator('.cm-scroller')).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('test-show')))
  await page.getByRole('button', { name: 'Line 1509', exact: true }).click()
  const line = block.locator('pre [data-code-line="1509"]')
  await expect(line).toBeFocused()
  await expect(line).toBeInViewport()
  await expect(line).toHaveAttribute('data-highlighted', 'true')
  await page.evaluate(() => window.dispatchEvent(new Event('test-hide')))
  await expect(block.locator('[data-code-line="1509"]')).toBeInViewport()
})

test('keeps the full review readable while the editor is downloading', async ({ page }) => {
  let resume!: () => void
  const deferred = new Promise<void>((resolve) => {
    resume = resolve
  })
  await page.route(/\/SourceEditor-[^/]+\.js$/, async (route) => {
    await deferred
    await route.continue()
  })
  try {
    await page.goto('/web-permission.html?risk=1&large=1&light=1', {
      waitUntil: 'domcontentloaded'
    })
    const block = page.getByTestId('tool-code-block')
    await expect(block.locator('pre')).toBeVisible({ timeout: 3000 })
    expect((await block.locator('pre').textContent())?.split('\n')).toHaveLength(1511)
    await expect(block.locator('pre')).toContainText('os.unlink(a_path)')
    await expect(block.locator('.cm-content')).toHaveCount(0)
    await page.getByRole('button', { name: 'Line 1509', exact: true }).click()
  } finally {
    resume()
  }
  await expect(page.locator('[data-code-line="1509"]')).toBeFocused()
})
