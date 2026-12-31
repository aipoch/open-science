import { expect, type Locator } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { submitPromptViaUi } from './fixtures/conversation'
import { test } from './fixtures/electron-app'
import { createProjectViaUi } from './fixtures/project'
import { openSettingsPage } from './fixtures/settings-preferences'

for (const [region, catalogHost, chatHost] of [
  ['china', 'api.minimax.cn', 'api.minimaxi.com'],
  ['global', 'api.minimax.io', 'api.minimax.io']
] as const) {
  test(`sends hi with the refreshed MiniMax DeepSeek-Flash window (${region})`, async ({
    app
  }, testInfo) => {
    const models = [
      'DeepSeek-Flash',
      'MiniMax-M4',
      'MiniMax-M3.1-Flash',
      'MiniMax-M3',
      'MiniMax-M2.7',
      'MiniMax-M2.7-highspeed',
      'MiniMax-M2.5',
      'MiniMax-M2.5-highspeed',
      'MiniMax-M2.1',
      'MiniMax-M2.1-highspeed',
      'MiniMax-M2'
    ]
    const turns: { model: string; hasOutputLimit: boolean }[] = []
    const reply = 'Hello! How can I help with your research?'
    const gateway = createServer(async (request, response) => {
      const url = decodeURIComponent(request.url!.slice(1))
      if (request.method === 'GET' && url === `https://${catalogHost}/v1/models`) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ object: 'list', data: models.map((id) => ({ id })) }))
        return
      }
      if (request.method !== 'POST' || url !== `https://${chatHost}/v1/responses`) {
        response.writeHead(404).end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString())
      if (!body.stream) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ output: [] }))
        return
      }
      turns.push({ model: body.model, hasOutputLimit: Object.hasOwn(body, 'max_output_tokens') })
      const events = [
        { type: 'response.output_text.delta', delta: reply },
        {
          type: 'response.completed',
          response: { usage: { input_tokens: 30_000, output_tokens: 10 } }
        }
      ]
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
    })
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
    try {
      // The source fixture routes Node HTTP only. Settings, ACP and the built-in Agent run normally.
      await app.routeMarketplaceRequests(
        `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`
      )
      const page = await app.completeOnboarding()
      await page.evaluate(async (region) => {
        await window.api.settings.setSessionDetailsModel({ configuration: { mode: 'disabled' } })
        const snapshot = await window.api.settings.upsertProvider({
          type: 'official',
          vendorId: 'minimax',
          name: 'MiniMax',
          key: 'synthetic-catalog-key',
          region
        })
        const { id } = snapshot.providers.find((provider) => provider.vendorId === 'minimax')!
        await window.api.settings.setActiveProvider({ id, model: 'MiniMax-M4' })
      }, region)
      const settings = await openSettingsPage(page, 'Model')
      await settings
        .locator('[data-slot="settings-list-row"]')
        .filter({ hasText: 'MiniMax' })
        .getByRole('button', { name: 'Edit', exact: true })
        .click()
      await settings.getByRole('button', { name: 'Refresh model list', exact: true }).click()
      await expect(settings.getByText('DeepSeek-Flash', { exact: true })).toBeVisible()
      await settings.screenshot({ path: testInfo.outputPath('refreshed.png') })
      await settings.getByRole('button', { name: 'Close settings' }).click()

      await createProjectViaUi(page, 'MiniMax model refresh')
      const picker = page.getByRole('button', { name: 'Select model', exact: true })
      await expect(picker).toContainText('MiniMax-M4')
      await picker.click()
      await page.getByTestId('model-row').hover()
      await page.getByRole('menuitemradio', { name: 'DeepSeek-Flash', exact: true }).focus()
      await page.keyboard.press('Enter')
      await expect(picker).toContainText('DeepSeek-Flash')
      await submitPromptViaUi(page, 'hi')
      const result = page
        .getByText(reply, { exact: true })
        .or(page.locator('[data-slot="turn-outcome-notice"]'))
      await expect(result).toBeVisible({ timeout: 60_000 })
      expect(await result.innerText()).toBe(reply)
      await expect(page.getByRole('button', { name: 'Cancel run', exact: true })).toBeHidden()
      expect(turns).toEqual([{ model: 'DeepSeek-Flash', hasOutputLimit: false }])
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const { sessions } = await window.api.sessions.loadAll()
            const { contextUsageBySession } = await window.api.acp.getState()
            return sessions.map(({ id, agentFrameworkId }) => ({
              agentFrameworkId,
              size: contextUsageBySession[id]?.size
            }))
          })
        )
        .toEqual([{ agentFrameworkId: 'open-science-agent', size: 1_000_000 }])
      await page.getByRole('button', { name: /^Context used:/ }).click()
      await expect(page.locator('[data-slot="context-usage-summary"]')).toContainText(
        'Agent used 30k / 1M'
      )
      await page.screenshot({ path: testInfo.outputPath('response.png') })
    } finally {
      gateway.closeAllConnections()
      await new Promise<void>((resolve) => gateway.close(() => resolve()))
    }
  })
}

test('limits image catalog refresh to official providers and saves custom model IDs', async ({
  app
}) => {
  const page = await app.completeOnboarding()
  await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
  await page.reload({ waitUntil: 'domcontentloaded' })
  const settings = await openSettingsPage(page, 'Model')
  await settings.locator('[data-scenario-model="image-generation"]').click()
  await settings.getByRole('button', { name: 'Image services', exact: true }).click()
  await settings.getByRole('button', { name: 'Add image service', exact: true }).click()
  await settings.locator('[data-provider-kind="custom"]').click()

  const refresh = settings.getByRole('button', { name: 'Refresh model list', exact: true })
  const providerType = settings.getByRole('combobox', { name: 'Provider type', exact: true })
  const format = settings.getByRole('combobox', { name: 'API format', exact: true })
  const modelId = settings.getByLabel('Model ID', { exact: true })
  const baseUrl = 'http://127.0.0.1:9/v1'
  await expect(settings.getByLabel('Name', { exact: true })).toBeVisible({ timeout: 60_000 })
  await settings.getByLabel('Name', { exact: true }).fill('Manual image service')
  await settings.getByLabel('Base URL', { exact: true }).fill(baseUrl)
  for (const label of ['MiniMax', 'Qwen Images', 'Seedream', 'OpenAI Images']) {
    await format.click()
    await page.getByRole('option', { name: label, exact: true }).click()
    await expect(refresh).toHaveCount(0)
    await expect(modelId).toBeEditable()
  }

  const result = await page.evaluate(
    (baseUrl) =>
      window.api.settings.refreshImageModelCatalog({
        id: crypto.randomUUID(),
        adapter: 'openai-images',
        baseUrl
      }),
    baseUrl
  )
  expect(result).toEqual({ ok: false, code: 'unsupported' })
  await modelId.fill('manual-image')
  await settings.getByRole('button', { name: 'Save', exact: true }).click()
  await settings.getByRole('button', { name: 'Edit Manual image service' }).click()
  await expect(modelId).toHaveValue('manual-image')
  await expect(refresh).toHaveCount(0)

  for (const vendor of ['OpenAI', 'MiniMax', 'Bailian', 'Volcengine Ark']) {
    await providerType.click()
    await page.getByRole('option', { name: vendor, exact: true }).click()
    await expect(refresh).toBeVisible()
    await expect(refresh).toBeDisabled()
    await settings.getByLabel('API key', { exact: true }).fill('synthetic-catalog-key')
    await expect(refresh).toBeEnabled()
  }
})

// Run through the real Electron IPC, network owner and repository without using account credentials.
test('accepts public catalogs and reports missing discovery prerequisites', async ({
  app
}, testInfo) => {
  test.setTimeout(180_000)
  const page = await app.completeOnboarding()
  const evidence = process.env.OPEN_SCIENCE_CATALOG_EVIDENCE ?? testInfo.outputPath('catalog')
  await mkdir(evidence, { recursive: true })
  const results = await page.evaluate(async () => {
    const publicCatalog = await window.api.settings.refreshProviderModels({
      draft: { type: 'official', vendorId: 'opencode' }
    })
    const draftCatalog = await window.api.settings.refreshProviderModels({
      draft: { type: 'official', vendorId: 'opencode', key: 'synthetic-public-catalog-key' }
    })
    const missingKey = await window.api.settings.refreshProviderModels({
      draft: { type: 'official', vendorId: 'deepseek' }
    })
    const missingWorkspace = await window.api.settings.refreshProviderModels({
      draft: { type: 'official', vendorId: 'bailian', region: 'china', key: 'synthetic-key' }
    })
    const unsupported = await window.api.settings.refreshProviderModels({
      draft: { type: 'official', vendorId: 'zhipu', key: 'synthetic-key' }
    })
    return { publicCatalog, draftCatalog, missingKey, missingWorkspace, unsupported }
  })
  await writeFile(`${evidence}/public-results.json`, JSON.stringify(results, null, 2))
  expect(results.publicCatalog.ok).toBe(true)
  expect(results.publicCatalog.models?.length).toBeGreaterThan(0)
  expect(results.draftCatalog.ok).toBe(true)
  expect(results.missingKey).toMatchObject({ ok: false, code: 'missing-key' })
  expect(results.missingWorkspace).toMatchObject({ ok: false, code: 'missing-parameter' })
  expect(results.unsupported).toMatchObject({ ok: false, code: 'unsupported' })
  const before = await page.evaluate(() => window.api.settings.getSettings())
  expect(before.providers.some((p) => p.name === 'Catalog acceptance')).toBe(false)
  const go = results.draftCatalog as {
    draftToken: string
    catalog: { models: { id: string; routes?: Record<string, string> }[] }
  }
  expect(Object.values(go.catalog.models[0]?.routes ?? {}).length).toBeGreaterThan(0)
  const rejected = await page.evaluate(async (token) => {
    try {
      await window.api.settings.upsertProvider({
        type: 'official',
        vendorId: 'opencode',
        name: 'Wrong draft',
        key: 'changed-synthetic-key',
        catalogDraftToken: token
      })
      return false
    } catch {
      return true
    }
  }, go.draftToken)
  expect(rejected).toBe(true)
  await page.evaluate(async (token) => {
    await window.api.settings.upsertProvider({
      type: 'official',
      vendorId: 'opencode',
      name: 'Catalog acceptance',
      key: 'synthetic-public-catalog-key',
      catalogDraftToken: token
    })
  }, go.draftToken)
  const saved = await page.evaluate(() => window.api.settings.getSettings())
  const provider = saved.providers.find((p) => p.name === 'Catalog acceptance')!
  expect(provider.modelCatalog?.models.length).toBe(go.catalog.models.length)
  const settings = await openSettingsPage(page, 'Model')
  await settings
    .locator('[data-slot="settings-list-row"]')
    .filter({ hasText: 'Catalog acceptance' })
    .getByRole('button')
    .nth(1)
    .click()
  await expect(
    settings.getByRole('button', { name: 'Refresh model list', exact: true })
  ).toBeEnabled()
  await settings.getByRole('button', { name: 'Refresh model list', exact: true }).click()
  await expect(
    settings.getByText('Save to apply the refreshed model list.', { exact: true })
  ).toHaveCount(0)
  await expect(
    settings.getByRole('button', { name: 'Refresh model list', exact: true })
  ).toBeVisible({ timeout: 60_000 })
  await expect(
    settings.getByRole('button', { name: 'Refresh model list', exact: true })
  ).toBeEnabled()
  const refreshed = await page.evaluate(() => window.api.settings.getSettings())
  expect(
    refreshed.providers.find((p) => p.name === 'Catalog acceptance')?.modelCatalog?.fetchedAt
  ).toBeGreaterThan(0)
  await settings.screenshot({ path: `${evidence}/public-refresh.png` })
  const updated = settings.getByText(/Last updated:/)
  await expect(updated).toBeVisible()
  const keyInput = settings.locator('#provider-key')
  await keyInput.fill('replacement-synthetic-key')
  await expect(updated).toHaveCount(0)
  await settings.screenshot({ path: `${evidence}/replacement-key.png` })
  await keyInput.fill('')
  await expect(updated).toBeVisible()
  await app.captureMainLog('model-catalog.log')
})

for (const [vendorId, name] of [
  ['openrouter', 'OpenRouter'],
  ['requesty', 'Requesty']
] as const) {
  test(`shows only the curated ${name} catalog and offers no online refresh`, async ({
    app
  }, testInfo) => {
    const page = await app.completeOnboarding()
    const result = await page.evaluate(
      async ({ vendorId, name }) => {
        const draft = {
          type: 'official' as const,
          vendorId,
          name,
          key: 'synthetic-local-key'
        }
        const refresh = await window.api.settings.refreshProviderModels({ draft })
        const saved = await window.api.settings.upsertProvider(draft)
        return {
          refresh,
          models: saved.providers.find((provider) => provider.vendorId === vendorId)!.models
        }
      },
      { vendorId, name }
    )
    expect(result.refresh).toMatchObject({ ok: false, code: 'unsupported' })
    const settings = await openSettingsPage(page, 'Model')
    await settings
      .locator('[data-slot="settings-list-row"]')
      .filter({ hasText: name })
      .getByRole('button')
      .nth(1)
      .click()
    await expect(settings.getByText(result.models[0], { exact: true }).first()).toBeVisible()
    await expect(settings.getByRole('button', { name: 'Refresh model list' })).toHaveCount(0)
    await settings.screenshot({ path: testInfo.outputPath(`${vendorId}-curated.png`) })
  })
}

test('clears the previous vendor key and workspace when switching provider', async ({
  app
}, testInfo) => {
  const page = await app.completeOnboarding()
  const settings = await openSettingsPage(page, 'Model')
  await settings.locator('[data-settings-anchor="model.add-provider"]').click()
  const pick = (kind: string): Promise<void> =>
    settings.locator(`[data-provider-kind="${kind}"]`).click()
  const change = settings.getByRole('button', { name: 'Change provider', exact: true })
  await pick('official:anthropic')
  const key = settings.getByLabel('API key', { exact: true })
  const workspace = settings.getByLabel('Workspace ID', { exact: true })
  await key.fill('synthetic-draft-key')
  await workspace.fill('previous-workspace')
  // Changing the provider leaves the draft, so the typed key and workspace must be discarded.
  await change.click()
  await page.getByRole('button', { name: 'Discard changes', exact: true }).click()
  await pick('official:openai')
  await expect(key).toHaveValue('')
  await expect(settings.getByRole('button', { name: 'Refresh model list' })).toBeDisabled()
  await change.click()
  await pick('official:anthropic')
  await expect(workspace).toHaveValue('')
  await expect(key).toHaveValue('')
  await settings.screenshot({ path: testInfo.outputPath('switched-provider.png') })
})

// Real vendor acceptance: the key is supplied only by the test runner and is never persisted in
// evidence. The isolated Electron profile is discarded by the fixture after the test.
test('accepts OpenCode Go catalog with a real vendor key', async ({ app }, testInfo) => {
  const key = process.env.OPEN_SCIENCE_OPENCODE_GO_KEY
  test.skip(!key, 'Set OPEN_SCIENCE_OPENCODE_GO_KEY for the real vendor acceptance.')
  test.setTimeout(180_000)
  const page = await app.completeOnboarding()
  const evidence = process.env.OPEN_SCIENCE_CATALOG_EVIDENCE ?? testInfo.outputPath('catalog')
  await mkdir(evidence, { recursive: true })

  const result = await page.evaluate(async (vendorKey) => {
    return await window.api.settings.refreshProviderModels({
      draft: { type: 'official', vendorId: 'opencode-go', key: vendorKey }
    })
  }, key)
  await writeFile(
    `${evidence}/opencode-go-key-results.json`,
    JSON.stringify(
      {
        ok: result.ok,
        status: result.catalogStatus?.status,
        modelCount: result.models?.length,
        sample: result.catalog?.models.slice(0, 3).map((model) => ({
          id: model.id,
          contextWindow: model.contextWindow,
          maxOutputTokens: model.maxOutputTokens,
          supportsImageInput: model.supportsImageInput,
          supportsTools: model.supportsTools,
          supportsReasoning: model.supportsReasoning,
          routes: model.routes
        }))
      },
      null,
      2
    )
  )
  expect(result.ok).toBe(true)
  expect(result.models?.length).toBeGreaterThan(0)
  expect(Object.values(result.catalog?.models[0]?.routes ?? {}).length).toBeGreaterThan(0)
  expect(result.catalog?.models.some((model) => model.supportsImageInput)).toBe(true)

  const token = result.draftToken!
  await page.evaluate(
    async ({ vendorKey, draftToken }) => {
      await window.api.settings.upsertProvider({
        type: 'official',
        vendorId: 'opencode-go',
        name: 'OpenCode Go real acceptance',
        key: vendorKey,
        catalogDraftToken: draftToken
      })
    },
    { vendorKey: key, draftToken: token }
  )
  const saved = await page.evaluate(() => window.api.settings.getSettings())
  const provider = saved.providers.find((item) => item.name === 'OpenCode Go real acceptance')
  expect(provider?.modelCatalog?.models.length).toBe(result.catalog?.models.length)

  const settings = await openSettingsPage(page, 'Model')
  await settings
    .locator('[data-slot="settings-list-row"]')
    .filter({ hasText: 'OpenCode Go real acceptance' })
    .getByRole('button')
    .nth(1)
    .click()
  const refreshButton = settings.getByRole('button', {
    name: 'Refresh model list',
    exact: true
  })
  await expect(refreshButton).toBeEnabled()
  await refreshButton.click()
  await expect(refreshButton).toBeVisible({ timeout: 60_000 })
  await expect(refreshButton).toBeEnabled()
  await expect(
    settings.getByText('Save to apply the refreshed model list.', { exact: true })
  ).toHaveCount(0)
  await settings.screenshot({ path: `${evidence}/opencode-go-real-refresh.png` })
  await app.captureMainLog('opencode-go-real-acceptance.log')
})

test('configures Beijing speech presets and selects a saved voice without a paid request', async ({
  app
}, testInfo) => {
  const page = await app.completeOnboarding()
  await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
  await page.reload({ waitUntil: 'domcontentloaded' })
  const settings = await openSettingsPage(page, 'Model')
  const row = settings.locator('[data-scenario-model="text-to-speech"]')
  await row.click()
  const button = (name: string): Locator => settings.getByRole('button', { name, exact: true })
  const field = (name: string): Locator => settings.getByLabel(name, { exact: true })
  await button('Speech services').click()
  for (const vendor of ['bailian', 'volcengine']) {
    await button('Add speech service').click()
    await settings.locator(`[data-provider-kind="${vendor}"]`).click()
    await expect(field('Base URL')).toHaveCount(0)
    await expect(field('Voice language')).toContainText('Chinese')
    if (vendor === 'bailian') {
      await expect(field('Workspace ID')).toHaveAttribute('placeholder', 'llm-xxxxxxxxxxxxxxxx')
      await field('Region').click()
      await page.getByRole('option', { name: 'Singapore', exact: true }).click()
      await field('Workspace ID').fill('llm-singapore')
      await field('API key').fill('dummy')
      await field('Region').click()
      await page.getByRole('option', { name: 'China (Beijing)', exact: true }).click()
      await expect(field('API key')).toHaveValue('')
      await field('Workspace ID').fill('llm-beijing')
      await field('Model').click()
      await page.getByRole('option', { name: 'qwen-audio-3.1-tts-plus', exact: true }).click()
      await field('Region').click()
      await page.getByRole('option', { name: 'Germany (Frankfurt)', exact: true }).click()
      await expect(field('Model')).toContainText('Flash')
      await expect(field('Model')).not.toContainText('Plus')
      await field('Region').click()
      await page.getByRole('option', { name: 'China (Beijing)', exact: true }).click()
      await field('Workspace ID').fill('llm-beijing')
      await button('Add voice configuration').click()
      await expect(field('Model').last()).toContainText('Plus')
      await field('Voice language').last().click()
      await page.getByRole('option', { name: 'English', exact: true }).click()
    } else {
      await expect(field('Workspace ID')).toHaveCount(0)
      await expect(field('Model')).toContainText('Seed TTS 3.0')
    }
    await field('API key').fill('synthetic-local-test-key')
    await expect(button('Test voice').first()).toBeEnabled()
    await page.screenshot({ path: testInfo.outputPath(vendor + '.png') })
    await button('Save').click()
    await expect(button('Add speech service')).toBeVisible()
  }
  await button('Edit Bailian').click()
  await expect(field('Region')).toContainText('China (Beijing)')
  await expect(field('Workspace ID')).toHaveValue('llm-beijing')
  await button('Cancel').click()
  await button('Close settings').click()
  await openSettingsPage(page, 'Model')
  if ((await row.getAttribute('aria-expanded')) !== 'true') await row.click()
  const selector = settings.getByRole('combobox', { name: 'Default voice', exact: true })
  await expect(selector).toContainText('Local Kokoro')
  for (const model of [
    'qwen-audio-3.1-tts-flash',
    'qwen-audio-3.1-tts-plus',
    'doubao-seed-tts-3.0'
  ]) {
    await selector.click()
    await page.getByRole('option').filter({ hasText: model }).click()
    await expect(selector).toContainText(model)
  }
})

test('saves a MiniMax voice without activating it or carrying credentials across regions', async ({
  app
}, testInfo) => {
  const page = await app.completeOnboarding()
  await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
  await page.reload({ waitUntil: 'domcontentloaded' })
  const settings = await openSettingsPage(page, 'Model')
  await settings.locator('[data-scenario-model="text-to-speech"]').click()
  await settings.getByRole('button', { name: 'Speech services', exact: true }).click()
  await settings.getByRole('button', { name: 'Add speech service' }).click()
  await settings.locator('[data-provider-kind="minimax"]').click()
  await expect(settings.getByRole('group', { name: 'Provider type' })).not.toContainText(
    'api.minimax'
  )
  await settings.getByLabel('Region', { exact: true }).click()
  await expect(page.getByRole('option', { name: 'China', exact: true })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Global', exact: true })).toBeVisible()
  await expect(page.getByRole('option', { name: /api\.minimax/ })).toHaveCount(0)
  await page.getByRole('option', { name: 'Global', exact: true }).click()
  await expect(settings.getByLabel('Voice', { exact: true })).toContainText('Graceful Lady')
  await expect(settings.getByText(/The previous voice is unavailable/)).toBeVisible()
  await expect(settings.getByLabel('Custom voice ID', { exact: true })).toHaveCount(0)
  await settings.getByLabel('Region', { exact: true }).click()
  await page.getByRole('option', { name: 'China', exact: true }).click()
  await expect(settings.getByLabel('Voice', { exact: true })).toContainText('Graceful Lady')
  const save = settings.getByRole('button', { name: 'Save', exact: true })
  const key = settings.getByLabel('API key', { exact: true })
  const voice = settings.getByLabel('Voice', { exact: true })
  const custom = settings.getByLabel('Custom voice ID', { exact: true })
  await expect(save).toBeDisabled()
  await settings.getByLabel('Model', { exact: true }).click()
  await page.getByRole('option', { name: 'speech-2.8-turbo' }).click()
  await voice.click()
  await expect(page.getByRole('option', { name: /male-qn-qingse/ })).toBeVisible()
  await page.getByRole('option', { name: 'Custom voice ID' }).click()
  await custom.fill('male-qn-qingse')
  await expect(custom).toBeVisible()
  await custom.fill('account-voice')
  await key.fill('synthetic-local-test-key')
  await expect(settings.getByRole('button', { name: 'Test voice' })).toBeEnabled()
  await save.click()
  const card = settings.locator('[data-slot="settings-list-row"]').filter({ hasText: 'MiniMax' })
  await expect(card.getByText('speech-2.8-turbo', { exact: true })).toBeVisible()
  await expect(card).not.toContainText('api.minimax.cn')
  await expect(card).not.toContainText('account-voice')
  const edit = card.getByRole('button', { name: 'Edit MiniMax', exact: true })
  await edit.click()
  await expect(custom).toHaveValue('account-voice')
  await expect(settings.getByLabel('Model', { exact: true })).toContainText('speech-2.8-turbo')
  const snapshot = await page.evaluate(() => window.api.settings.getSpeechModels())
  expect(snapshot.binding).toBeUndefined()
  expect(snapshot.services[0]).toMatchObject({ vendorId: 'minimax', configured: true })
  expect(JSON.stringify(snapshot)).not.toContain('synthetic-local-test-key')
  await key.fill('replacement-key')
  await settings.getByLabel('Region', { exact: true }).click()
  await page.getByRole('option', { name: /Global/ }).click()
  await expect(key).toHaveValue('')
  await expect(custom).toHaveValue('')
  await voice.click()
  await expect(page.getByRole('option', { name: /male-qn-qingse/ })).toHaveCount(0)
  await page.getByRole('option', { name: /Chinese \(Mandarin\)_News_Anchor/ }).click()
  await expect(save).toBeDisabled()
  await page.screenshot({ path: testInfo.outputPath('minimax-region.png') })
  await settings.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(edit).toBeVisible()
  expect(await page.evaluate(() => window.api.settings.getSpeechModels())).toEqual(snapshot)
  const remove = card.getByRole('button', { name: 'Delete', exact: true })
  await remove.click()
  const dialog = page.getByRole('alertdialog', { name: 'Delete speech service?' })
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(remove).toBeFocused()
  await remove.click()
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(settings.getByText('No model services added')).toBeVisible()
  await expect(settings.getByRole('button', { name: 'Add speech service' })).toBeFocused()
})

// Real renderer, bridge, network policy and persisted selection, without external credentials.
test('previews a speech service without enabling it and explicitly selects a TTS voice', async ({
  app,
  browser
}, testInfo) => {
  const { createServer } = await import('node:http')
  const { encodeVideoWav } = await import('@aipoch/research-film')
  const wav = encodeVideoWav(
    Float32Array.from({ length: 12000 }, (_, i) => 0.2 * Math.sin(i * 0.1)),
    24000
  )
  const requests: unknown[] = []
  let failPreview = true
  let releaseSecondPreview: (() => void) | undefined
  const secondPreviewGate = new Promise<void>((resolve) => {
    releaseSecondPreview = resolve
  })
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    const payload = JSON.parse(body)
    requests.push({ path: req.url, body: payload })
    if (failPreview) {
      res.writeHead(503).end()
      return
    }
    if (payload.voice === 'second') await secondPreviewGate
    res.writeHead(200, { 'Content-Type': 'audio/wav' })
    res.end(wav)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing test port')
    const page = await app.completeOnboarding()
    await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
    await page.reload({ waitUntil: 'domcontentloaded' })
    const settings = await openSettingsPage(page, 'Model')
    const row = settings.locator('[data-scenario-model="text-to-speech"]')
    await expect(row.getByText('Text to speech', { exact: true })).toBeVisible()
    await expect(row).toContainText('Local Kokoro · English')
    await row.click()
    await expect(
      settings.getByRole('combobox', { name: 'Default voice', exact: true })
    ).toContainText('Local Kokoro · English')
    await expect(settings.getByText('Install before first use.')).toBeVisible()
    await settings.getByRole('button', { name: 'Manage local model' }).click()
    const kokoro = settings
      .locator('[data-slot="local-model-card"]')
      .filter({ hasText: 'Local speech model (Kokoro)' })
    await expect(kokoro).toBeFocused()
    await expect(kokoro).toBeInViewport({ ratio: 0.9 })
    await expect(kokoro.getByRole('button', { name: 'Install', exact: true })).toBeEnabled()
    await settings.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(row).toBeVisible()
    if ((await row.getAttribute('aria-expanded')) !== 'true') await row.click()
    await settings.getByRole('button', { name: 'Speech services', exact: true }).click()
    await settings.getByRole('button', { name: 'Add speech service' }).click()
    await settings.getByRole('button', { name: 'Custom HTTP service', exact: true }).click()
    await settings.getByLabel('Service name', { exact: true }).fill('Demo voice')
    await settings
      .getByLabel('Base URL', { exact: true })
      .fill(`http://127.0.0.1:${address.port}/v1`)
    await settings.getByLabel('Model ID', { exact: true }).fill('english')
    await settings.getByLabel('Voice ID', { exact: true }).fill('sample')
    const displayName = 'LaboratoryVoice'.repeat(5)
    await settings.getByLabel('Display name', { exact: true }).fill(displayName)
    const voiceOption = `Demo voice · ${displayName} · english · sample · Chinese`
    const language = settings.getByRole('combobox', { name: 'Voice language' })
    await expect(language).toContainText('English')
    if (
      await settings
        .locator('[data-slot="speech-voice-configurations"]')
        .evaluate((group) => group.clientWidth >= 576)
    ) {
      const fields = [
        settings.getByLabel('Model ID', { exact: true }),
        settings.getByLabel('Voice ID', { exact: true }),
        settings.getByLabel('Display name', { exact: true }),
        language
      ]
      await expect(async () => {
        const rects = await Promise.all(fields.map((field) => field.boundingBox()))
        for (const rect of rects) {
          expect(rect?.y).toBeCloseTo(rects[0]!.y, 0)
          expect(rect?.height).toBeCloseTo(rects[0]!.height, 0)
        }
      }).toPass({ timeout: 5000 })
    }
    await language.click()
    await page.getByRole('option', { name: 'Chinese', exact: true }).click()
    await settings.getByRole('button', { name: 'Add voice configuration', exact: true }).click()
    await settings.getByLabel('Model ID', { exact: true }).last().fill('english')
    await settings.getByLabel('Voice ID', { exact: true }).last().fill('second')
    await page.evaluate(() => window.api.locale.setPreference({ preference: 'zh-Hans' }))
    const chineseSettings = page.getByRole('dialog', { name: '设置', exact: true })
    const testVoice = chineseSettings.getByRole('button', { name: '试听', exact: true }).first()
    await testVoice.click()
    const warning = chineseSettings.locator('[data-alert-variant="inline"]').filter({
      hasText: '语音合成失败'
    })
    await expect(warning).toBeVisible()
    await warning.scrollIntoViewIfNeeded()
    const warningBox = (await warning.boundingBox())!
    const buttonBox = (await testVoice.boundingBox())!
    expect(warningBox.y).toBeGreaterThanOrEqual(buttonBox.y + buttonBox.height)
    const voiceGroup = chineseSettings.locator('[data-slot="speech-voice-configurations"]')
    expect(warningBox.width).toBeCloseTo((await voiceGroup.boundingBox())!.width, 0)
    expect(warningBox.height).toBeLessThan(100)
    await expect(chineseSettings.getByRole('button', { name: '保存', exact: true })).toBeEnabled()
    await chineseSettings.screenshot({ path: testInfo.outputPath('speech-error-zh.png') })
    failPreview = false
    await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
    const testButtons = settings.getByRole('button', { name: 'Test voice', exact: true })
    const secondVoice = settings.getByLabel('Voice ID', { exact: true }).last()
    await secondVoice.fill('')
    await expect(testButtons.first()).toBeEnabled()
    await expect(testButtons.last()).toBeDisabled()
    await expect(settings.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    await testButtons.first().click()
    await expect(settings.getByText('Speech synthesis failed.', { exact: false })).toHaveCount(0)
    await expect(settings.locator('audio')).toBeVisible()
    await expect
      .poll(() => settings.locator('audio').evaluate((n) => (n as HTMLAudioElement).duration))
      .toBeCloseTo(0.5)
    await expect
      .poll(() =>
        settings
          .locator('audio')
          .evaluate(
            (player: HTMLAudioElement) =>
              !player.muted && player.volume > 0 && player.currentTime > 0
          )
      )
      .toBe(true)
    const sample = await settings.locator('audio').getAttribute('src')
    await secondVoice.fill('second')
    await settings.getByLabel('Display name', { exact: true }).first().fill('Renamed')
    await expect(settings.locator('audio')).toHaveAttribute('src', sample!)
    await settings.getByLabel('Display name', { exact: true }).first().fill(displayName)
    await expect(settings.locator('audio')).toHaveAttribute('src', sample!)
    await page.screenshot({ path: testInfo.outputPath('speech-preview.png') })
    const previews = settings.locator('[data-slot="speech-preview"]')
    const previewPositions = (): Promise<number[][]> =>
      previews.evaluateAll((rows) => {
        const origin = rows[0].getBoundingClientRect().top
        return rows.map((row) => {
          const { top, height } = row.getBoundingClientRect()
          return [top - origin, height]
        })
      })
    const positions = await previewPositions()
    expect(positions).toHaveLength(2)
    expect(positions[0][1]).toBe(positions[1][1])
    await testButtons.last().click()
    await expect(previews.last().getByRole('button', { name: 'Cancel', exact: true })).toBeVisible()
    await expect(settings.locator('audio')).toHaveCount(0)
    expect(await previewPositions()).toEqual(positions)
    releaseSecondPreview?.()
    await expect(previews.last().locator('audio')).toBeVisible()
    expect(await previewPositions()).toEqual(positions)
    await testButtons.first().click()
    await expect(previews.first().locator('audio')).toBeVisible()
    expect(await previewPositions()).toEqual(positions)
    await settings.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(settings.getByText('Demo voice', { exact: true })).toBeVisible()
    expect(
      (await page.evaluate(() => window.api.settings.getSpeechModels())).binding
    ).toBeUndefined()
    await settings.getByRole('button', { name: 'Close settings' }).click()
    await openSettingsPage(page, 'Model')
    if ((await row.getAttribute('aria-expanded')) !== 'true') await row.click()
    await settings.getByRole('combobox', { name: 'Default voice', exact: true }).click()
    await page.getByRole('option', { name: voiceOption, exact: true }).click()
    await expect(row).toContainText('Demo voice')
    await expect(
      settings.getByText(/External voices do not require a local model.*may charge/)
    ).toBeVisible()
    await expect(settings.getByRole('button', { name: 'Manage local model' })).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('speech-selection.png') })
    expect(requests).toHaveLength(4)
    const web = await browser.newPage({ viewport: { width: 550, height: 760 } })
    try {
      await web.goto(await app.authenticatedWebUrl())
      const localSettings = await openSettingsPage(web, 'Model')
      const localRow = localSettings.locator('[data-scenario-model="text-to-speech"]')
      await expect(localRow).toContainText('Demo voice')
      await localRow.click()
      await localSettings.getByRole('combobox', { name: 'Default voice', exact: true }).click()
      const option = web.getByRole('option', { name: voiceOption, exact: true })
      await expect(option).toBeVisible()
      const optionBox = (await option.boundingBox())!
      expect(optionBox.x).toBeGreaterThanOrEqual(0)
      expect(optionBox.x + optionBox.width).toBeLessThanOrEqual(550)
      expect(await option.evaluate((item) => item.scrollWidth)).toBeLessThanOrEqual(
        await option.evaluate((item) => item.clientWidth + 1)
      )
      await web.keyboard.press('Escape')
      await expect(option).toBeHidden()
      await localSettings.getByRole('button', { name: 'Speech services', exact: true }).click()
      const edit = localSettings.getByRole('button', { name: 'Edit Demo voice', exact: true })
      await expect(edit).toBeInViewport()
      const summary = localSettings.getByTitle(`${displayName} · english`, { exact: true })
      await expect(summary).toBeVisible()
      expect(await summary.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true)
      await edit.click()
      const voiceLanguage = localSettings.getByRole('combobox', { name: 'Voice language' }).first()
      await expect(voiceLanguage).toContainText('Chinese')
      const narrowGroup = localSettings.locator('[data-slot="speech-voice-configurations"]')
      const modelId = localSettings.getByLabel('Model ID', { exact: true }).first()
      const voiceId = localSettings.getByLabel('Voice ID', { exact: true }).first()
      await expect(async () => {
        const [model, voice, language] = await Promise.all([
          modelId.boundingBox(),
          voiceId.boundingBox(),
          voiceLanguage.boundingBox()
        ])
        expect(voice!.y).toBeCloseTo(model!.y, 0)
        expect(language!.y).toBeGreaterThan(model!.y)
      }).toPass()
      for (const width of [550, 360]) {
        if (width === 360) await web.setViewportSize({ width, height: 760 })
        await expect(async () => {
          const [group, model, voice] = await Promise.all([
            narrowGroup.boundingBox(),
            modelId.boundingBox(),
            voiceId.boundingBox()
          ])
          expect(group!.x).toBeGreaterThanOrEqual(0)
          expect(group!.x + group!.width).toBeLessThanOrEqual(width)
          expect(
            await narrowGroup.evaluate((el) => el.scrollWidth - el.clientWidth)
          ).toBeLessThanOrEqual(1)
          if (width === 360) expect(voice!.y).toBeGreaterThan(model!.y)
        }).toPass()
      }
      const narrowPreview = localSettings.locator('[data-slot="speech-preview"]').first()
      const idleHeight = (await narrowPreview.boundingBox())!.height
      await narrowPreview.getByRole('button', { name: 'Test voice' }).click()
      await expect(localSettings.locator('audio')).toBeVisible()
      expect((await narrowPreview.boundingBox())!.height).toBe(idleHeight)
      await web.screenshot({ path: testInfo.outputPath('web-speech.png') })
      await expect(settings.getByText(/Reading aloud sends the AI answer text/)).toBeVisible()
      // The Web bridge reuses the completed answer cached by the desktop request.
      for (const surface of [page, web]) {
        const result = await surface.evaluate(async () => {
          const requestId = crypto.randomUUID()
          const first = await window.api.speech.readAnswerSegment({
            requestId,
            messageId: 'answer',
            content: 'A 组 p < 0.05，B 组 p > 0.10。\n\n' + 'b'.repeat(475),
            sequence: 0
          })
          const last = await window.api.speech.readAnswerSegment({ requestId, sequence: 1 })
          return [first, last].map(({ sequence, isLast, audioBase64 }) => [
            sequence,
            isLast,
            atob(audioBase64).slice(0, 4)
          ])
        })
        expect(result).toEqual([
          [0, false, 'RIFF'],
          [1, true, 'RIFF']
        ])
      }
    } finally {
      await web.close()
    }
    expect(requests.slice(5)).toMatchObject([
      { body: { input: 'A 组 p < 0.05，B 组 p > 0.10。' } },
      { body: { input: 'b'.repeat(475) } }
    ])
    expect(requests[1]).toEqual(requests[0])
    expect(requests[2]).toMatchObject({ path: '/v1/audio/speech', body: { voice: 'second' } })
    expect(requests[3]).toEqual(requests[0])
    expect(requests[4]).toEqual(requests[0])
    expect(requests.slice(0, 1)).toEqual([
      {
        path: '/v1/audio/speech',
        body: {
          model: 'english',
          voice: 'sample',
          input: '你好，这是语音合成的中文试听示例。',
          response_format: 'wav'
        }
      }
    ])
  } finally {
    releaseSecondPreview?.()
    server.closeAllConnections()
    server.close()
  }
})
