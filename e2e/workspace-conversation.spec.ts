import { expect } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { AxeResults } from 'axe-core'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { JSHandle, Page } from 'playwright'
import { INTERFACE_SCALE_OPTIONS } from '../src/shared/interface-scale'
import type { PersistedChatSession } from '../src/shared/session-persistence'
import type { NotebookRunRecord } from '../src/shared/notebook'
import { test } from './fixtures/electron-app'
import { createProjectViaUi, homeNewProjectButton } from './fixtures/project'
import {
  activatePermissionDecisionViaDom,
  dragIntoTemporaryTabStrip,
  submitPromptViaUi,
  waitForBackgroundRelease
} from './fixtures/conversation'

const PROJECT_NAME = 'Agent journey project'
const USER_MESSAGE = 'Summarize the deterministic fixture.'
const EDITED_USER_MESSAGE = 'Summarize the revised deterministic fixture.'
const AGENT_REPLY = `Deterministic reply: ${USER_MESSAGE}`
const PERMISSION_PROMPT = 'Request fixture permission.'
const CONTEXT_COMPACTION_PROMPT = 'Preview context compaction.'
const CITATION_PREVIEW_PROMPT = 'Preview a cited source.'
const AXE_PATH = resolve(process.cwd(), 'node_modules/axe-core/axe.min.js')

test('keeps the input help arrow centered at fractional interface scales', async ({ app }) => {
  const page = await app.completeOnboarding()
  await createProject(page)

  const trigger = page.getByRole('button', { name: 'Input help', exact: true })
  const panel = page.getByRole('dialog', { name: 'Input help' })
  const arrow = panel.locator('svg[aria-hidden="true"]')
  const pixelRatio = (): Promise<number> => page.evaluate(() => window.devicePixelRatio)
  const baseline = await pixelRatio()
  for (const scale of INTERFACE_SCALE_OPTIONS) {
    await app.setMainWindowZoomFactor(scale)
    await expect.poll(pixelRatio).toBeCloseTo(baseline * scale, 2)
    await trigger.click()
    await expect(arrow, `arrow at ${scale * 100}%`).toBeVisible()
    const buttonBox = (await trigger.boundingBox())!
    const arrowBox = (await arrow.boundingBox())!
    const offset = arrowBox.x + arrowBox.width / 2 - (buttonBox.x + buttonBox.width / 2)
    expect(Math.abs(offset)).toBeLessThan(1)
    const panelBox = (await panel.boundingBox())!
    const radius = await panel.evaluate((el) =>
      parseFloat(getComputedStyle(el).borderTopRightRadius)
    )
    const inset = arrowBox.x - panelBox.x
    expect(Math.min(inset, panelBox.width - inset - arrowBox.width)).toBeGreaterThan(radius)
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
  }
})

test('truncates the model name before wrapping the composer send buttons', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1280, 900)
  const model = 'long-model-name-for-composer'
  await page.evaluate(async (model) => {
    const name = 'Composer layout provider'
    const snapshot = await window.api.settings.upsertProvider({
      type: 'custom',
      name,
      apiEndpoints: ['chat-completions'],
      baseUrl: 'http://127.0.0.1:9/v1',
      key: 'e2e-key',
      model
    })
    const provider = snapshot.providers.find((provider) => provider.name === name)!
    await window.api.settings.setActiveProvider({ id: provider.id, model })
  }, model)
  await createProject(page)

  const composer = page.getByTestId('ordinary-composer-form')
  const modelPicker = composer.getByRole('button', { name: 'Select model', exact: true })
  const modelName = modelPicker.getByText(model, { exact: true })
  const add = composer.getByTestId('composer-plus-trigger')
  const send = composer.getByRole('button', { name: 'Send message', exact: true })
  const modelWidth = async (): Promise<number> => modelName.evaluate((name) => name.clientWidth)
  await expect(modelName).toBeVisible()
  const wideModelWidth = await modelWidth()

  await page.setViewportSize({ width: 320, height: 900 })
  await expect.poll(modelWidth).toBeLessThan(wideModelWidth)
  await expect.poll(async () => (await send.boundingBox())!.y).toBe((await add.boundingBox())!.y)
  expect((await send.boundingBox())!.x).toBeGreaterThan((await modelPicker.boundingBox())!.x)
  await composer.screenshot({ path: testInfo.outputPath('narrow-composer.png') })
  await modelPicker.click()
  await expect(
    page.getByRole('menuitem', { name: /Model Provider and model for this chat/ })
  ).toBeVisible()
})

test('preserves an unavailable saved model until an explicit replacement is selected', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page)
  await submitPromptViaUi(page, USER_MESSAGE)
  await expect(page.getByText(AGENT_REPLY, { exact: false })).toBeVisible()
  const saved = await page.evaluate(async () => {
    const loaded = await window.api.sessions.loadAll()
    return loaded.sessions[0].agentConfiguration!
  })
  expect(saved?.providerId).toBeTruthy()
  const fallback = await page.evaluate(async () => {
    const snapshot = await window.api.settings.upsertProvider({
      type: 'custom',
      name: 'Replacement provider',
      apiEndpoints: ['chat-completions'],
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'replacement-model',
      key: 'e2e-key',
      reasoningEffortPreset: 'standard-5'
    })
    return snapshot.providers.find((provider) => provider.name === 'Replacement provider')!.id
  })
  await page.evaluate(async (id) => window.api.settings.deleteProvider({ id }), saved.providerId)
  const unavailable = page.getByRole('button', { name: 'Session model unavailable', exact: true })
  await expect(unavailable).toBeVisible()
  await page.getByRole('textbox', { name: 'Ask anything' }).fill('Do not send this draft.')
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled()
  await unavailable.click()
  await page.getByRole('menuitem', { name: /Model Provider and model for this chat/ }).hover()
  await expect(page.getByRole('menuitemradio', { name: /replacement-model/ })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('unavailable-session-model.png') })
  await expect
    .poll(async () =>
      page.evaluate(
        async () => (await window.api.sessions.loadAll()).sessions[0].agentConfiguration
      )
    )
    .toEqual(saved)
  await page.getByRole('menuitemradio', { name: /replacement-model/ }).focus()
  await page.keyboard.press('Enter')
  await expect(unavailable).toHaveCount(0)
  await expect
    .poll(async () =>
      page.evaluate(
        async () => (await window.api.sessions.loadAll()).sessions[0].agentConfiguration
      )
    )
    .toMatchObject({ providerId: fallback, model: 'replacement-model' })
})

test('keeps source icons inside table cells after expanding a message table', async ({ app }) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await allowCitationPreviewDomain(page)
  await page.route('https://citation.example/favicon.ico', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="teal"/></svg>'
    })
  )
  await createProject(page)
  await submitPromptViaUi(page, 'Expand a table with source links.')

  const table = page.getByRole('region', { name: 'Conversation' }).locator('table')
  await expect(table).toBeVisible()
  await expect(table.locator('[data-session-link-favicon]')).toHaveCount(2)
  await expect(table.locator('[data-session-link-favicon][data-state="local"]')).toHaveCount(1)
  await table.hover()
  await page.evaluate(() => navigator.clipboard.writeText('before-table-copy'))
  await page.getByTitle('Copy table', { exact: true }).click()
  await page.getByRole('menuitem', { name: 'Markdown', exact: true }).click()
  await expect.poll(() => app.readClipboardText()).toContain('| PMID | Journal |')

  await table.hover()
  await page.getByTitle('View fullscreen', { exact: true }).click()

  const fullscreen = page.locator('[data-streamdown="table-fullscreen"]')
  await expect(fullscreen).toBeVisible()
  await expect(fullscreen.locator('[data-session-link-favicon]')).toHaveCount(2)
  // Exercise the actual portal and stylesheet: jsdom cannot detect an icon covering the dialog.
  await expect
    .poll(() =>
      fullscreen.locator('[data-session-link-favicon]').evaluateAll((icons) =>
        icons.every((icon) => {
          const cell = icon.closest('td')!.getBoundingClientRect()
          return [...icon.querySelectorAll('svg, img')].every((image) => {
            const bounds = image.getBoundingClientRect()
            return (
              bounds.width > 0 &&
              bounds.width <= 20 &&
              bounds.height > 0 &&
              bounds.height <= 20 &&
              bounds.left >= cell.left &&
              bounds.right <= cell.right &&
              bounds.top >= cell.top &&
              bounds.bottom <= cell.bottom
            )
          })
        })
      )
    )
    .toBe(true)
  await fullscreen.getByTitle('Download table', { exact: true }).click()
  await expect(fullscreen.getByRole('button', { name: 'CSV', exact: true })).toBeVisible()
  await fullscreen.getByTitle('Exit fullscreen', { exact: true }).click()
  await expect(fullscreen).toHaveCount(0)
})

test('expands the selected table across repeated portal lifecycles', async ({ app }) => {
  await app.completeOnboarding()
  await expect.poll(() => app.page.evaluate(() => window.api.storage.detectActive())).toEqual([])
  const page = await app.configureFakeAgent()
  await createProject(page)
  await submitPromptViaUi(page, 'Expand distinct tables.')
  const wrappers = page
    .getByRole('region', { name: 'Conversation' })
    .locator('[data-streamdown="table-wrapper"]')
  await expect(wrappers).toHaveCount(2)
  const inline = await wrappers.locator('table').allTextContents()
  for (const index of [1, 0, 1]) {
    await wrappers.nth(index).hover()
    await wrappers.nth(index).getByTitle('View fullscreen', { exact: true }).click()
    const fullscreen = page.locator('[data-streamdown="table-fullscreen"]')
    await expect(fullscreen).toBeVisible()
    // The regression happens after portal insertion, not on the first React commit.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    )
    await expect(fullscreen.locator('table')).toHaveText(inline[index])
    expect(await wrappers.locator('table').allTextContents()).toEqual(inline)
    if (index === 0) await page.keyboard.press('Escape')
    else await fullscreen.getByTitle('Exit fullscreen', { exact: true }).click()
    await expect(fullscreen).toHaveCount(0)
  }
})

const persistedMemoryState = async (
  page: Page
): Promise<{
  memoryEnabled: boolean
  autoReviewEnabled: boolean
  pendingHistoryReplay: unknown
} | null> =>
  page.evaluate(async (title) => {
    const session = (await window.api.sessions.loadAll()).sessions.find(
      (candidate) => candidate.title === title
    )
    if (!session) return null
    return {
      memoryEnabled: session.memoryEnabled !== false,
      autoReviewEnabled: session.autoReviewEnabled === true,
      pendingHistoryReplay: session.pendingHistoryReplay ?? null
    }
  }, USER_MESSAGE)

const createProject = async (page: Page): Promise<void> => {
  await createProjectViaUi(page, PROJECT_NAME)
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()
}

test('returns from Library to the originating conversation and New Conversation draft', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1280, 900)
  await createProject(page)
  const composer = page.getByRole('textbox', { name: 'Ask anything' })
  const earlierPrompt = 'Review the evidence for our literature study.'
  const laterPrompt = 'Outline a separate research question.'
  for (const prompt of [earlierPrompt, laterPrompt]) {
    await composer.fill(prompt)
    await page.getByRole('button', { name: 'Send message' }).click()
    await expect(page.getByText(AGENT_REPLY, { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible()
    if (prompt === earlierPrompt)
      await page.getByRole('button', { name: 'New', exact: true }).click()
  }
  const earlier = page
    .locator('[data-slot="session-open-button"]')
    .filter({ hasText: earlierPrompt })
  await earlier.click()
  const draft = 'Compare these findings with the references in our library.'
  await composer.fill(draft)
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Library preview' })).toBeVisible()
  await expect(composer).toBeVisible()
  await page.getByRole('button', { name: 'Open in Literature', exact: true }).click()
  const back = page.getByRole('button', { name: 'Back to Project', exact: true })
  await expect(back).toBeVisible()
  await expect(page.getByRole('button', { name: 'Back to Home', exact: true })).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('library-return-project.png') })
  await back.focus()
  await page.keyboard.press('Enter')
  await expect(earlier).toHaveAttribute('aria-current', 'page')
  await expect(
    page.getByRole('region', { name: 'Conversation' }).getByText(earlierPrompt, { exact: true })
  ).toBeVisible()
  await expect(composer).toHaveText(draft)
  await composer.focus()
  await expect(composer).toBeFocused()
  await page.screenshot({ path: testInfo.outputPath('library-return-conversation.png') })

  await page.getByRole('button', { name: 'New', exact: true }).click()
  await composer.fill('Unsent new conversation draft')
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Library preview' })).toBeVisible()
  await expect(composer).toBeVisible()
  await page.getByRole('button', { name: 'Open in Literature', exact: true }).click()
  await back.click()
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()
  await expect(composer).toHaveText('Unsent new conversation draft')

  await page.getByRole('button', { name: 'All projects', exact: true }).click()
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await page.getByRole('button', { name: 'Back to Home', exact: true }).click()
  await expect(homeNewProjectButton(page)).toBeVisible()
})

const allowCitationPreviewDomain = async (page: Page): Promise<void> => {
  await page.evaluate(async () => {
    await window.api.settings.setNotebookNetwork({
      allowedDomains: ['citation.example'],
      disabledOpenScienceDomainGroups: [],
      disabledOpenScienceDomains: []
    })
  })
  await page.reload({ waitUntil: 'domcontentloaded' })
}

test('explains disabled revision navigation while a turn is running', async ({ app }, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page)

  await page.getByRole('textbox', { name: 'Ask anything' }).fill(USER_MESSAGE)
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled()
  await page.getByRole('button', { name: 'Send message' }).click()

  const conversation = page.getByRole('region', { name: 'Conversation' })
  await expect(conversation.getByText(USER_MESSAGE, { exact: true })).toBeVisible()
  await expect(conversation.getByText(AGENT_REPLY, { exact: true })).toBeVisible()
  // Reply text can arrive before the Agent turn ends. Wait for Main to observe completion
  // before editing history and restarting, which otherwise can open a native quit dialog.
  await expect.poll(() => page.evaluate(() => window.api.storage.detectActive())).toEqual([])

  await conversation.getByText(USER_MESSAGE, { exact: true }).hover()
  await conversation.getByRole('button', { name: 'Edit message' }).click()
  await conversation.getByRole('textbox', { name: 'Edit message' }).fill(EDITED_USER_MESSAGE)
  await conversation.getByRole('button', { name: 'Send', exact: true }).click()

  const previous = conversation.getByRole('button', { name: 'Previous message revision' })
  await expect(previous).toBeEnabled()
  const releaseFile = resolve(await app.createTestDirectory('revision-hint'), 'release')
  await submitPromptViaUi(
    page,
    `Hold the queue until the reveal finishes. Release file: ${JSON.stringify(releaseFile)}`
  )
  try {
    await expect(page.getByRole('button', { name: 'Cancel run', exact: true })).toBeVisible()
    await expect(previous).toBeDisabled()
    const explanation = 'Message revisions are unavailable while this session is busy or blocked.'
    const trigger = previous.locator('..')
    // Wait for the gated Agent to finish streaming before scrolling to the revision control.
    // A later scroll dismisses the tooltip while the test is inspecting it.
    await expect(
      conversation.getByText('Queue gate lead-in chunk 3.', { exact: true })
    ).toBeVisible()
    // Release the active turn's scroll anchor with a reader-originated wheel gesture.
    await conversation.hover()
    await page.mouse.wheel(0, -100_000)
    await trigger.scrollIntoViewIfNeeded()
    await expect(trigger).toBeInViewport()
    await trigger.focus()
    await expect(page.getByRole('tooltip', { name: explanation })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('revision-navigation-running.png') })
    await expect(conversation.getByLabel('Message revision', { exact: true })).toHaveText('2/2')
  } finally {
    // Release even after an assertion failure so the fixture can close the active session.
    await writeFile(releaseFile, '')
  }
  await expect(previous).toBeEnabled()
  await previous.click()
  await expect(conversation.getByText(USER_MESSAGE, { exact: true })).toBeVisible()
  await expect(conversation.getByLabel('Message revision', { exact: true })).toHaveText('1/2')
  await page.screenshot({ path: testInfo.outputPath('revision-navigation-idle.png') })
})

test('edits and navigates message revisions that persist after relaunch', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  let page = await app.configureFakeAgent()
  await createProject(page)

  await page.getByRole('textbox', { name: 'Ask anything' }).fill(USER_MESSAGE)
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled()
  await page.getByRole('button', { name: 'Send message' }).click()

  let conversation = page.getByRole('region', { name: 'Conversation' })
  await expect(conversation.getByText(USER_MESSAGE, { exact: true })).toBeVisible()
  await expect(conversation.getByText(AGENT_REPLY, { exact: true })).toBeVisible()
  // Reply text can arrive before the Agent turn ends. Wait for Main to observe completion
  // before editing history and restarting, which otherwise can open a native quit dialog.
  await expect.poll(() => page.evaluate(() => window.api.storage.detectActive())).toEqual([])

  await conversation.getByText(USER_MESSAGE, { exact: true }).hover()
  await conversation.getByRole('button', { name: 'Edit message' }).click()
  await conversation.getByRole('textbox', { name: 'Edit message' }).fill(EDITED_USER_MESSAGE)
  await conversation.getByRole('button', { name: 'Send', exact: true }).click()

  const revision = conversation.getByLabel('Message revision', { exact: true })
  const previousRevision = conversation.getByRole('button', {
    name: 'Previous message revision'
  })
  const nextRevision = conversation.getByRole('button', { name: 'Next message revision' })
  await expect(conversation.getByText(EDITED_USER_MESSAGE, { exact: true })).toBeVisible()
  await expect(revision).toHaveText(['2/2'])
  await expect(previousRevision).toBeEnabled()
  await expect(nextRevision).toBeDisabled()
  // Main can be idle while the renderer still drains the edited send. This existing control
  // also waits for the active run, pending queue and branch-switch guard to clear.
  await expect(conversation.getByRole('button', { name: 'Branch in new session' })).toBeEnabled()

  // The edit starts another Agent turn. Let it finish before switching branches or restarting,
  // otherwise application.close() can wait indefinitely on the native active-session quit dialog.
  await expect(conversation.getByText(AGENT_REPLY, { exact: true })).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.api.storage.detectActive())).toEqual([])

  await previousRevision.click()
  await expect(conversation.getByText(USER_MESSAGE, { exact: true })).toBeVisible()
  await expect(revision).toHaveText(['1/2'])
  await expect(previousRevision).toBeDisabled()
  await expect(nextRevision).toBeEnabled()

  await page
    .getByRole('button', {
      name: 'Add attachment, save as skill, view context window, or request review',
      exact: true
    })
    .click()
  await expect(page.getByTestId('menu-save-as-skill')).toBeEnabled()
  await page.screenshot({ path: testInfo.outputPath('completed-branch-save-as-skill.png') })
  await page.keyboard.press('Escape')

  await nextRevision.click()
  await expect(conversation.getByText(EDITED_USER_MESSAGE, { exact: true })).toBeVisible()
  await expect(revision).toHaveText(['2/2'])
  await previousRevision.click()
  await expect(conversation.getByText(USER_MESSAGE, { exact: true })).toBeVisible()
  await expect(revision).toHaveText(['1/2'])

  // Branch content renders before the asynchronous history switch and persistence drain finish.
  // Wait for the same idle control used above before asking Electron to quit for the restart.
  await expect(conversation.getByRole('button', { name: 'Branch in new session' })).toBeEnabled()
  await expect.poll(() => page.evaluate(() => window.api.storage.detectActive())).toEqual([])
  page = await app.restart()
  await page
    .getByRole('region', { name: 'Recent sessions' })
    .getByRole('button', { name: USER_MESSAGE })
    .click()
  conversation = page.getByRole('region', { name: 'Conversation' })
  await expect(conversation.getByText(USER_MESSAGE, { exact: true })).toBeVisible()
  await expect(conversation.getByText(AGENT_REPLY, { exact: true })).toBeVisible()
  await expect(conversation.getByLabel('Message revision', { exact: true })).toHaveText(['1/2'])
  await expect(
    conversation.getByRole('button', { name: 'Previous message revision' })
  ).toBeDisabled()
  await expect(conversation.getByRole('button', { name: 'Next message revision' })).toBeEnabled()

  await conversation.getByRole('button', { name: 'Next message revision' }).click()
  await expect(conversation.getByText(EDITED_USER_MESSAGE, { exact: true })).toBeVisible()
  await expect(conversation.getByLabel('Message revision', { exact: true })).toHaveText(['2/2'])
})

test('continues on the branch selected through Research MCP while Desktop is attached', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page)
  const original = 'Original branch acceptance prompt.'
  const revised = 'Edited branch acceptance prompt.'
  const followUp = 'Continue the newly selected branch.'
  await submitPromptViaUi(page, original)
  const conversation = page.getByRole('region', { name: 'Conversation' })
  await expect(conversation.getByText(AGENT_REPLY, { exact: true })).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.api.storage.detectActive())).toEqual([])
  await conversation.getByText(original, { exact: true }).hover()
  await conversation.getByRole('button', { name: 'Edit message' }).click()
  await conversation.getByRole('textbox', { name: 'Edit message' }).fill(revised)
  await conversation.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(conversation.getByText(revised, { exact: true })).toBeVisible()
  await expect(conversation.getByText(AGENT_REPLY, { exact: true })).toBeVisible()
  await expect(conversation.getByRole('button', { name: 'Branch in new session' })).toBeEnabled()
  await expect.poll(() => page.evaluate(() => window.api.storage.detectActive())).toEqual([])

  const { scope, previousProviderSession } = await page.evaluate(async () => {
    const session = (await window.api.sessions.loadAll()).sessions[0]
    return {
      scope: { projectId: session.projectId, sessionId: session.id },
      previousProviderSession: session.providerSessionId
    }
  })
  expect(previousProviderSession).toBeTruthy()
  const profile = dirname(await app.isolatedDataRoot())
  const cli = resolve('packages/open-science/cli.mjs')
  const observed = await promisify(execFile)(process.execPath, [
    cli,
    'status',
    '--profile',
    profile,
    '--json'
  ])
  expect(JSON.parse(observed.stdout)).toMatchObject({ running: true })
  const core = new Client({ name: 'phase2-branch-core', version: '1' })
  const research = new Client({ name: 'phase2-branch-research', version: '1' })
  const call = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const reply = await research.callTool({ name, arguments: args })
    expect(reply.isError, JSON.stringify(reply.structuredContent)).not.toBe(true)
    return (reply.structuredContent as { result: Record<string, unknown> }).result
  }
  let target: string
  try {
    for (const [group, client] of [
      ['core', core],
      ['research', research]
    ] as const) {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [cli, 'mcp', '--group', group, '--profile', profile]
        })
      )
      await client.listTools()
    }
    const prior = await call('list_session_branches', scope)
    const branches = prior.items as Array<{ branchId: string; active: boolean }>
    expect(branches).toHaveLength(2)
    target = branches.find(({ active }) => !active)!.branchId
    const previous = branches.find(({ active }) => active)!.branchId
    const switched = await call('switch_session_branch', {
      ...scope,
      frameId: prior.activeFrameId,
      branchId: target,
      previousBranchId: previous,
      expectedRevision: prior.revision
    })
    expect(switched).toMatchObject({ changed: true, branchId: target })
    expect(await call('list_session_branches', scope)).toMatchObject({
      activeBranchId: target,
      revision: switched.revision
    })

    const requestId = randomUUID()
    const started = await call('start_run', { ...scope, requestId, prompt: followUp })
    const receipt = started.runId
      ? started
      : ((await call('wait_submission', { requestId, timeoutMs: 15000 })).receipt as Record<
          string,
          unknown
        >)
    // wait_run can return early for Notebook attention. This text-only turn must finish
    // on the selected branch without continuing Notebook execution.
    const getRun = (): Promise<Record<string, unknown>> => call('get_run', { runId: receipt.runId })
    await expect.poll(getRun, { timeout: 20_000 }).toMatchObject({ status: 'completed' })
    const targetHistory = await call('list_session_history', { ...scope, branchId: target })
    const previousHistory = await call('list_session_history', { ...scope, branchId: previous })
    const contents = (history: Record<string, unknown>): string[] =>
      (history.items as Array<{ content: string }>).map(({ content }) => content)
    expect(contents(targetHistory)).toEqual([
      original,
      AGENT_REPLY,
      followUp,
      'Branch replay: original=true edited=false'
    ])
    expect(contents(previousHistory)).toEqual([revised, AGENT_REPLY])
    await testInfo.attach('branch-continuation', {
      contentType: 'application/json',
      body: JSON.stringify({
        switched,
        requestId,
        run: await getRun(),
        targetHistory,
        previousHistory
      })
    })
  } finally {
    await Promise.allSettled([core.close(), research.close()])
  }

  const restarted = await app.restart()
  const saved = await restarted.evaluate(async () => {
    const session = (await window.api.sessions.loadAll()).sessions[0]
    const graph = session.conversationGraph!
    return {
      activeBranchId: graph.frames.find(({ id }) => id === graph.activeFrameId)?.activeBranchId,
      providerSessionId: session.providerSessionId
    }
  })
  expect(saved.activeBranchId).toBe(target)
  expect(saved.providerSessionId).toBeTruthy()
  expect(saved.providerSessionId).not.toBe(previousProviderSession)
})

test('persists Memory toggles after idle provider release and restart', async ({
  app
}, testInfo) => {
  test.setTimeout(180_000)
  let page = await app.completeOnboarding()
  page = await app.configureFakeAgent()
  await page.evaluate(async () => window.api.memory.setEnabled({ enabled: true }))
  await createProject(page)

  await submitPromptViaUi(page, USER_MESSAGE)
  await expect(page.getByText(AGENT_REPLY, { exact: true })).toBeVisible()
  const sessionId = await page.evaluate(async () => (await window.api.acp.getState()).sessionId)
  expect(sessionId).toBeTruthy()
  const mainScopeMarkers = async (text: string): Promise<boolean[]> =>
    (await app.readFakeAgentPrompts())
      .filter((entry) => entry.sessionId === sessionId && entry.prompt.includes(text))
      .map(({ prompt }) => prompt.includes('<open_science_main_agent_scope>'))
  await expect.poll(() => mainScopeMarkers(USER_MESSAGE)).toEqual([false])
  const session = await waitForBackgroundRelease(page)
  await session.click()
  await expect(page.getByText(AGENT_REPLY, { exact: true })).toBeVisible()

  await page.getByRole('button', { name: /Agent controls:/ }).click()
  const memory = page.getByRole('menuitem', { name: 'Memory', exact: true })
  await expect(memory).toBeEnabled()
  await memory.click()

  await expect
    .poll(() => persistedMemoryState(page))
    .toEqual({
      memoryEnabled: false,
      autoReviewEnabled: false,
      pendingHistoryReplay: null
    })

  await page.keyboard.press('Escape')
  const followUp = 'Summarize the fixture after the provider reconnects.'
  await submitPromptViaUi(page, followUp)
  await expect(page.getByText(AGENT_REPLY, { exact: true })).toHaveCount(2)
  await expect.poll(() => mainScopeMarkers(followUp)).toEqual([false])
  await expect.poll(() => page.evaluate(() => window.api.storage.detectActive())).toEqual([])

  page = await app.restart()
  await page
    .getByRole('region', { name: 'Recent sessions' })
    .getByRole('button', { name: USER_MESSAGE })
    .click()
  await expect(page.getByText(AGENT_REPLY, { exact: true })).toHaveCount(2)

  await page.getByRole('button', { name: /Agent controls:/ }).click()
  const restoredMemory = page.getByRole('menuitem', { name: 'Memory', exact: true })
  await expect(restoredMemory).toBeEnabled()
  await restoredMemory.click()

  await expect
    .poll(() => persistedMemoryState(page))
    .toEqual({
      memoryEnabled: true,
      autoReviewEnabled: false,
      pendingHistoryReplay: null
    })
  await page.screenshot({ path: testInfo.outputPath('memory-restored-after-restart.png') })
})

test('resolves Agent permission requests through both Allow and Deny decisions @pr-mainline-conversation', async ({
  app
}) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page)

  const composer = page.getByRole('textbox', { name: 'Ask anything' })
  await composer.fill(`${PERMISSION_PROMPT} allow`)
  await page.getByRole('button', { name: 'Send message' }).click()

  await expect(page.getByText('Write fixture output', { exact: true })).toBeVisible()
  await expect(page.getByTestId('permission-composer')).toBeVisible()
  await expect(composer).toBeHidden()
  const permissionHeader = page.getByTestId('permission-header')
  await expect(permissionHeader).toHaveCSS('position', 'sticky')
  await expect(permissionHeader).toHaveCSS('top', '0px')
  const permissionActions = page.getByTestId('permission-actions')
  await expect(permissionActions).toHaveCSS('position', 'sticky')
  await expect(permissionActions).toHaveCSS('bottom', '0px')
  const resizeHandle = page.getByRole('separator', { name: 'Resize permission panel' })
  await expect(resizeHandle).toHaveCount(0)
  await activatePermissionDecisionViaDom(page, 'allow')
  await expect(page.getByText('Fixture permission allowed.', { exact: true })).toBeVisible()
  await expect(composer).toBeVisible()

  await composer.fill(`${PERMISSION_PROMPT} deny`)
  await page.getByRole('button', { name: 'Send message' }).click()

  await expect(page.getByText('Write fixture output', { exact: true })).toBeVisible()
  await expect(page.getByTestId('permission-composer')).toBeVisible()
  await expect(composer).toBeHidden()
  await activatePermissionDecisionViaDom(page, 'deny')
  await expect(page.getByText('Fixture permission denied.', { exact: true })).toBeVisible()
  await expect(composer).toBeVisible()
})

test('shows context compaction loading and completion inside the Session transcript', async ({
  app
}) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page)

  await submitPromptViaUi(page, CONTEXT_COMPACTION_PROMPT)

  const conversation = page.getByRole('region', { name: 'Conversation' })
  const compaction = conversation.getByTestId('context-compaction-activity')
  await expect(compaction).toContainText('Compacting context')
  await expect(compaction).toContainText('Summarizing earlier context')
  await expect(compaction).toHaveAttribute('role', 'status')
  await expect(compaction).toContainText('Context compacted')
  await expect(compaction).toContainText(
    'Earlier context was summarized so the session can continue.'
  )
  await expect(compaction).not.toHaveAttribute('role', 'status')
  await expect(compaction.getByTestId('tool-chip')).toHaveCount(0)

  for (const width of [320, 375, 414, 768]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(compaction).toBeVisible()
    expect(await compaction.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    )
  }
})

test('previews and opens an Agent HTTPS source link in the isolated preview tab', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await allowCitationPreviewDomain(page)
  await app.showMainWindow()
  let sourceDocumentRequestCount = 0
  let replicationDocumentRequestCount = 0
  await page.context().route('https://citation.example/paper', async (route) => {
    sourceDocumentRequestCount++
    await route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><body><main><h1>Fixture source</h1><p>Peer-reviewed evidence.</p><p data-preview-context-menu-passthrough>Native area</p></main></body></html>'
    })
  })
  await page.context().route('https://citation.example/replication', async (route) => {
    replicationDocumentRequestCount++
    await route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><body><main><h1>Replication source</h1></main></body></html>'
    })
  })
  await createProject(page)

  await submitPromptViaUi(page, CITATION_PREVIEW_PROMPT)

  const sourceLink = page.getByRole('link', { name: 'Torre et al. 2026' })
  await expect(sourceLink).toBeVisible()
  await page.evaluate(await readFile(AXE_PATH, 'utf8'))
  const citationAccessibility = (await sourceLink.evaluate(async (element) => {
    const axe = (
      globalThis as unknown as {
        axe: { run: (context: Element, options: unknown) => Promise<unknown> }
      }
    ).axe

    return axe.run(element, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] }
    })
  })) as AxeResults
  expect(
    citationAccessibility.violations.filter(
      ({ impact }) => impact === 'critical' || impact === 'serious'
    )
  ).toEqual([])
  const hoverCard = page.locator('[data-source-preview-hover-card]')

  await sourceLink.dispatchEvent('pointerdown', { pointerType: 'touch' })
  await sourceLink.evaluate((element) => (element as HTMLElement).click())
  await expect(hoverCard).toBeVisible()
  expect(sourceDocumentRequestCount).toBe(0)
  await expect(page.locator('[data-source-preview-frame]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(hoverCard).toHaveCount(0)
  await expect(sourceLink).toBeFocused()
  await sourceLink.evaluate((element) => (element as HTMLElement).blur())
  await expect(sourceLink).not.toBeFocused()
  await page.mouse.move(5, 5)
  await sourceLink.hover()
  const hoverTitle = hoverCard.locator('[data-source-preview-hover-title]')
  await expect(hoverTitle).toHaveCount(0)
  const hoverUrl = hoverCard.locator('[data-source-preview-hover-url]')
  await expect(hoverUrl).toHaveText('citation.example')
  await expect(hoverUrl).toHaveAttribute('href', 'https://citation.example/paper')
  const externalButton = hoverCard.getByRole('button', { name: 'Open source in browser' })
  await expect(externalButton).toBeVisible()
  const linkColor = await hoverCard.evaluate((card) => {
    const swatch = document.createElement('span')
    swatch.style.color = 'var(--primary)'
    card.append(swatch)
    const color = getComputedStyle(swatch).color
    swatch.remove()
    return color
  })
  await expect(sourceLink).toHaveCSS('color', linkColor)
  expect(sourceDocumentRequestCount).toBe(0)
  await expect(page.locator('[data-source-preview-frame]')).toHaveCount(0)
  const hoverAccessibility = (await hoverCard.evaluate(async (element) => {
    const axe = (
      globalThis as unknown as {
        axe: { run: (context: Element, options: unknown) => Promise<unknown> }
      }
    ).axe

    return axe.run(element, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] }
    })
  })) as AxeResults
  expect(
    hoverAccessibility.violations.filter(
      ({ impact }) => impact === 'critical' || impact === 'serious'
    )
  ).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('source-link-hover-card.png') })
  await externalButton.hover()
  await expect(page.getByRole('tooltip')).toHaveText('Open source in browser')
  expect(sourceDocumentRequestCount).toBe(0)
  await sourceLink.focus()
  await page.keyboard.press('Tab')
  await expect(hoverUrl).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Open external link?' })).toHaveCount(0)

  await expect(page.getByRole('tab', { name: 'Fixture study' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  const sourceFrame = page.locator(
    '[data-source-preview-frame][data-source-url="https://citation.example/paper"]'
  )
  await expect(sourceFrame).toHaveAttribute('data-source-url', 'https://citation.example/paper')
  await expect.poll(() => sourceDocumentRequestCount).toBe(1)
  const sourceProgress = page.locator('[data-source-preview-progress]')
  const sourceSkeleton = page.locator('[data-source-preview-skeleton]')
  expect(await sourceFrame.evaluate((element) => element.tagName)).toBe('WEBVIEW')
  const sourceHeader = page.locator('[data-source-preview-header]')
  const sourceHeaderTitle = sourceHeader.locator('[data-source-preview-header-title]')
  const sourceHeaderUrl = sourceHeader.locator('[data-source-preview-header-url]')
  const sourceHeaderButtons = sourceHeader.locator('button')
  await expect(sourceHeader.locator('.lucide-link-2')).toHaveCount(0)
  await expect(sourceHeaderButtons).toHaveCount(2)
  await expect(sourceHeaderButtons.nth(0)).toHaveAttribute(
    'data-source-preview-header-external',
    ''
  )
  await expect(sourceHeaderButtons.nth(1)).toHaveAttribute('data-source-preview-header-close', '')
  await expect(sourceHeaderTitle).toHaveText('Fixture study')
  await expect(
    sourceHeaderUrl.getByText('https://citation.example/paper', { exact: true })
  ).toBeVisible()
  const sourceHeaderVisuals = await sourceHeader.evaluate((header) => {
    const title = header.querySelector<HTMLElement>('[data-source-preview-header-title]')
    const url = header.querySelector<HTMLElement>('[data-source-preview-header-url]')
    const externalButton = header.querySelector<HTMLElement>(
      '[data-source-preview-header-external]'
    )
    const closeButton = header.querySelector<HTMLElement>('[data-source-preview-header-close]')
    const externalIcon = header.querySelector<SVGElement>(
      '[data-source-preview-header-external-icon]'
    )
    if (!title || !url || !externalButton || !closeButton || !externalIcon) {
      throw new Error('Source header layout is incomplete')
    }
    const headerRect = header.getBoundingClientRect()
    const titleRect = title.getBoundingClientRect()
    const externalButtonRect = externalButton.getBoundingClientRect()
    const closeButtonRect = closeButton.getBoundingClientRect()
    return {
      titleColor: getComputedStyle(title).color,
      urlColor: getComputedStyle(url).color,
      actionColor: getComputedStyle(externalButton).color,
      closeColor: getComputedStyle(closeButton).color,
      externalButtonWidth: externalButtonRect.width,
      externalButtonHeight: externalButtonRect.height,
      closeButtonWidth: closeButtonRect.width,
      closeButtonHeight: closeButtonRect.height,
      externalIconWidth: externalIcon.getBoundingClientRect().width,
      actionTopOffset: externalButtonRect.top - headerRect.top,
      actionTitleTopDelta: Math.abs(externalButtonRect.top - titleRect.top)
    }
  })
  expect(sourceHeaderVisuals.titleColor).not.toBe(sourceHeaderVisuals.urlColor)
  expect(sourceHeaderVisuals.actionColor).toBe(sourceHeaderVisuals.closeColor)
  expect(sourceHeaderVisuals.actionColor).not.toBe(sourceHeaderVisuals.titleColor)
  expect(sourceHeaderVisuals.externalButtonWidth).toBe(24)
  expect(sourceHeaderVisuals.externalButtonHeight).toBe(24)
  expect(sourceHeaderVisuals.closeButtonWidth).toBe(24)
  expect(sourceHeaderVisuals.closeButtonHeight).toBe(24)
  expect(sourceHeaderVisuals.externalIconWidth).toBe(12)
  expect(sourceHeaderVisuals.actionTopOffset).toBeCloseTo(4, 0)
  expect(sourceHeaderVisuals.actionTitleTopDelta).toBeLessThanOrEqual(1)
  const sourcePanel = page.getByRole('tabpanel').filter({ has: sourceFrame })
  const sourceIslandVisuals = await sourcePanel.evaluate((panel) => {
    const parent = panel.parentElement
    if (!parent) throw new Error('Source preview island has no layout parent')
    const panelRect = panel.getBoundingClientRect()
    const parentRect = parent.getBoundingClientRect()
    const style = getComputedStyle(panel)
    return {
      leftInset: panelRect.left - parentRect.left,
      rightInset: parentRect.right - panelRect.right,
      borderRadius: Number.parseFloat(style.borderTopLeftRadius),
      boxShadow: style.boxShadow
    }
  })
  expect(sourceIslandVisuals.leftInset).toBeCloseTo(8, 0)
  expect(sourceIslandVisuals.rightInset).toBeCloseTo(4, 0)
  expect(sourceIslandVisuals.borderRadius).toBeGreaterThan(0)
  expect(sourceIslandVisuals.boxShadow).not.toBe('none')
  await expect
    .poll(() => sourceFrame.evaluate((element) => (element as Electron.WebviewTag).getURL()))
    .toBe('https://citation.example/paper')
  await expect
    .poll(() =>
      page
        .context()
        .pages()
        .some((candidate) => candidate.url() === 'https://citation.example/paper')
    )
    .toBe(true)
  const nativePage = page
    .context()
    .pages()
    .find((candidate) => candidate.url() === 'https://citation.example/paper')!
  await expect(nativePage.getByRole('heading', { name: 'Fixture source' })).toBeVisible()
  await expect(sourceProgress).toHaveCount(0)
  await expect(sourceSkeleton).toHaveCount(0)
  await app.showMainWindow()
  const guestId = await sourceFrame.evaluate((element) =>
    (element as Electron.WebviewTag).getWebContentsId()
  )
  await nativePage.evaluate(() => {
    sessionStorage.setItem('overlay-session', 'retained')
    const form = document.createElement('input')
    form.id = 'overlay-form'
    form.value = '页面表单保留'
    document.body.append(form)
    const canvas = document.createElement('canvas')
    canvas.id = 'overlay-animation'
    canvas.width = 240
    canvas.height = 80
    canvas.style.cssText = 'display:block;width:240px;height:80px'
    document.body.append(canvas)
    const state = { frames: 0, marker: crypto.randomUUID() }
    Object.assign(window, { overlayState: state })
    const draw = (): void => {
      state.frames++
      const context = canvas.getContext('2d')!
      context.fillStyle = Math.floor(state.frames / 20) % 2 ? '#008080' : '#ff8000'
      context.fillRect(0, 0, 240, 80)
      context.fillStyle = 'white'
      context.font = '24px sans-serif'
      context.fillText(String(state.frames), 20, 48)
      requestAnimationFrame(draw)
    }
    requestAnimationFrame(draw)
  })
  const readSourceState = (): Promise<{
    frames: number
    marker: string
    session: string | null
    form: string
  }> =>
    nativePage.evaluate(() => ({
      ...(window as unknown as { overlayState: { frames: number; marker: string } }).overlayState,
      session: sessionStorage.getItem('overlay-session'),
      form: (document.getElementById('overlay-form') as HTMLInputElement).value
    }))
  const initialState = await readSourceState()
  for (let iteration = 0; iteration < 3; iteration++) {
    await page.getByRole('button', { name: PROJECT_NAME, exact: true }).click()
    await page.getByRole('menuitem', { name: 'New project', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New project' })
    await expect(dialog).toBeVisible()
    await expect
      .poll(() => dialog.evaluate((element) => element.contains(document.activeElement)))
      .toBe(true)
    const before = await readSourceState()
    await expect
      .poll(async () => (await readSourceState()).frames)
      .toBeGreaterThan(before.frames + 5)
    await expect(sourceFrame).toBeVisible()
    expect(
      await sourceFrame.evaluate((element) => (element as Electron.WebviewTag).getWebContentsId())
    ).toBe(guestId)
    await page.screenshot({ path: testInfo.outputPath(`source-under-dialog-${iteration}.png`) })
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.tagName !== 'WEBVIEW'))
      .toBe(true)
  }
  expect(await readSourceState()).toMatchObject({
    marker: initialState.marker,
    session: 'retained',
    form: '页面表单保留'
  })
  expect(sourceDocumentRequestCount).toBe(1)
  const pixelRatio = (): Promise<number> => page.evaluate(() => window.devicePixelRatio)
  const baseline = await pixelRatio()
  await app.setMainWindowSize(1400, 950)
  await app.setMainWindowZoomFactor(1.25)
  await expect.poll(pixelRatio).toBeCloseTo(baseline * 1.25, 2)
  await expect(sourceFrame).toBeVisible()
  const rightClickTarget = nativePage.getByRole('heading', { name: 'Fixture source' })
  // Capture the real guest click: resize/zoom can invalidate bounds read before input dispatch.
  await rightClickTarget.evaluate((element) => {
    element.addEventListener(
      'contextmenu',
      (event) => {
        const pointer = event as MouseEvent
        element.setAttribute(
          'data-e2e-context-pointer',
          JSON.stringify({ x: pointer.clientX, y: pointer.clientY })
        )
      },
      { once: true }
    )
  })
  await rightClickTarget.click({ button: 'right', position: { x: 8, y: 10 } })
  const sourceMenu = page.getByRole('menu')
  await expect(sourceMenu.getByText('Copy link', { exact: true })).toBeVisible()
  const sourceMenuAnchor = page.getByTestId('preview-tab-context-menu-anchor')
  await expect(sourceMenuAnchor).toHaveCount(1)
  const sourceBounds = (await sourceFrame.boundingBox())!
  const clickPointer = JSON.parse(
    (await rightClickTarget.getAttribute('data-e2e-context-pointer'))!
  )
  await expect
    .poll(async () => {
      const currentSourceBounds = (await sourceFrame.boundingBox())!
      const anchorBounds = await sourceMenuAnchor.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        return { x: rect.left, y: rect.top }
      })
      return Math.max(
        Math.abs(anchorBounds.x - (currentSourceBounds.x + clickPointer.x)),
        Math.abs(anchorBounds.y - (currentSourceBounds.y + clickPointer.y))
      )
    })
    .toBeLessThan(5)
  await page.screenshot({ path: testInfo.outputPath('source-context-menu-zoom.png') })
  await page.keyboard.press('Escape')
  await expect(sourceMenu).toHaveCount(0)
  await expect.poll(() => nativePage.evaluate(() => document.hasFocus())).toBe(true)
  await nativePage.getByText('Native area', { exact: true }).click({ button: 'right' })
  await expect(sourceMenu).toHaveCount(0)
  await nativePage.locator('#overlay-form').click({ button: 'right' })
  await expect(sourceMenu).toHaveCount(0)
  await page.context().route('https://nested.citation.example/frame', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<h2>Nested source</h2><p data-preview-context-menu-passthrough>Nested native area</p>'
    })
  )
  await nativePage.evaluate(() => {
    const frame = document.createElement('iframe')
    frame.id = 'nested-source'
    frame.src = 'https://nested.citation.example/frame'
    frame.style.cssText = 'display:block;width:260px;height:130px'
    document.body.prepend(frame)
  })
  const nested = nativePage.frameLocator('#nested-source')
  const nestedHeading = nested.getByRole('heading', { name: 'Nested source' })
  await expect(nestedHeading).toBeVisible()
  const nestedBounds = (await nestedHeading.boundingBox())!
  await nestedHeading.click({ button: 'right', position: { x: 8, y: 10 } })
  await expect(sourceMenu.getByText('Copy link', { exact: true })).toBeVisible()
  const nestedMenuBounds = (await sourceMenu.boundingBox())!
  expect(Math.abs(nestedMenuBounds.x - (sourceBounds.x + nestedBounds.x + 8))).toBeLessThan(5)
  expect(Math.abs(nestedMenuBounds.y - (sourceBounds.y + nestedBounds.y + 10))).toBeLessThan(5)
  await page.keyboard.press('Escape')
  await expect(sourceMenu).toHaveCount(0)
  await nested.getByText('Nested native area').click({ button: 'right' })
  await expect(sourceMenu).toHaveCount(0)
  await nativePage.locator('#nested-source').evaluate((element) => element.remove())
  await app.setMainWindowZoomFactor(1)
  // Exercise Chromium composition events without changing the operating system's input source.
  const composition = await page.context().newCDPSession(nativePage)
  await nativePage.locator('#overlay-form').fill('')
  await composition.send('Input.imeSetComposition', {
    text: '中文输入',
    selectionStart: 4,
    selectionEnd: 4
  })
  await composition.send('Input.insertText', { text: '中文输入' })
  await expect(nativePage.locator('#overlay-form')).toHaveValue('中文输入')
  await composition.detach()

  await app.showMainWindow()
  // Native content must forward window shortcuts and search its own document when focused.
  await nativePage.getByRole('heading', { name: 'Fixture source' }).click()
  await app.pressSourcePreviewShortcut(
    nativePage.url(),
    'F',
    process.platform === 'darwin' ? ['meta'] : ['control']
  )
  await expect.poll(() => app.findOverlayIsVisible()).toBe(true)
  const findPage = page
    .context()
    .pages()
    .find((candidate) => candidate.url().includes('/find-overlay/'))!
  await findPage.getByRole('textbox').fill('Peer-reviewed evidence')
  await expect(findPage.locator('#find-overlay-count')).toHaveText('1 / 1')
  await findPage.getByRole('textbox').press('Escape')
  await expect.poll(() => app.findOverlayIsVisible()).toBe(false)
  await expect.poll(() => nativePage.evaluate(() => document.hasFocus())).toBe(true)
  await app.pressSourcePreviewShortcut(
    nativePage.url(),
    'F',
    process.platform === 'darwin' ? ['meta'] : ['control']
  )
  await expect.poll(() => app.findOverlayIsVisible()).toBe(true)
  const reopenedFindPage = page
    .context()
    .pages()
    .find((candidate) => candidate.url().includes('/find-overlay/'))!
  await reopenedFindPage.getByRole('textbox').fill('Fixture source')
  await expect(reopenedFindPage.locator('#find-overlay-count')).toHaveText('1 / 1')
  await reopenedFindPage.getByRole('textbox').press('Escape')
  await expect.poll(() => app.findOverlayIsVisible()).toBe(false)

  // Use real Chromium same-document navigations; IPC injection cannot verify this adapter.
  const sourceDocument = nativePage.locator('body')
  for (const operation of ['anchor', 'push', 'replace', 'back', 'forward']) {
    const previousUrl = await sourceHeaderUrl.textContent()
    await sourceDocument.evaluate((_body, action) => {
      if (action === 'anchor') location.hash = 'methods'
      else if (action === 'push') history.pushState({}, '', '?section=results')
      else if (action === 'replace') history.replaceState({}, '', '?section=discussion')
      else if (action === 'back') history.back()
      else history.forward()
    }, operation)
    await expect.poll(() => sourceDocument.evaluate(() => location.href)).not.toBe(previousUrl)
    await expect(sourceHeaderUrl).toHaveText(await sourceDocument.evaluate(() => location.href))
    await expect(sourceSkeleton).toHaveCount(0)
    await expect(sourceProgress).toHaveCount(0)
    await expect(sourceFrame).toHaveAttribute('data-source-url', 'https://citation.example/paper')
  }

  await page.screenshot({ path: testInfo.outputPath('citation-source-preview.png') })

  const replicationLink = page.getByRole('link', { name: 'Chen et al. 2026' })
  await replicationLink.focus()
  await page.keyboard.press('Tab')
  await expect(page.locator('[data-source-preview-hover-url]')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('tab', { name: 'Replication study' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await expect.poll(() => replicationDocumentRequestCount).toBe(1)
  await expect(page.locator('[data-source-preview-frame]')).toHaveCount(2)
  await expect(sourceFrame).toBeHidden()

  const fixtureTab = page.getByRole('tab', { name: 'Fixture study' })
  await fixtureTab.click()
  await expect(fixtureTab).toHaveAttribute('aria-selected', 'true')
  await expect(sourceFrame).toBeVisible()
  expect(sourceDocumentRequestCount).toBe(1)

  await sourcePanel.locator('[data-source-preview-header-close]').click()
  await expect(sourceFrame).toHaveCount(0)
  await expect.poll(() => nativePage.isClosed()).toBe(true)
  await sourceLink.focus()
  await page.keyboard.press('Tab')
  await expect(page.locator('[data-source-preview-hover-url]')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(() => sourceDocumentRequestCount).toBe(2)

  // Close the searched source while the native find overlay is still open. The overlay must not
  // restore focus to the destroyed guest when Escape dismisses it.
  const reopenedSourceFrame = page.locator(
    '[data-source-preview-frame][data-source-url="https://citation.example/paper"]'
  )
  await expect(reopenedSourceFrame).toBeVisible()
  await expect
    .poll(() =>
      page
        .context()
        .pages()
        .some((candidate) => candidate.url() === 'https://citation.example/paper')
    )
    .toBe(true)
  const reopenedNativePage = page
    .context()
    .pages()
    .find((candidate) => candidate.url() === 'https://citation.example/paper')!
  await reopenedNativePage.getByRole('heading', { name: 'Fixture source' }).click()
  await app.pressSourcePreviewShortcut(
    reopenedNativePage.url(),
    'F',
    process.platform === 'darwin' ? ['meta'] : ['control']
  )
  await expect.poll(() => app.findOverlayIsVisible()).toBe(true)
  const closingFindPage = page
    .context()
    .pages()
    .find((candidate) => candidate.url().includes('/find-overlay/'))!
  await closingFindPage.getByRole('textbox').fill('Peer-reviewed evidence')
  await expect(closingFindPage.locator('#find-overlay-count')).toHaveText('1 / 1')
  await page
    .getByRole('tabpanel')
    .filter({ has: reopenedSourceFrame })
    .locator('[data-source-preview-header-close]')
    .click()
  await expect(reopenedSourceFrame).toHaveCount(0)
  await expect.poll(() => reopenedNativePage.isClosed()).toBe(true)
  await closingFindPage.getByRole('textbox').press('Escape')
  await expect.poll(() => app.findOverlayIsVisible()).toBe(false)
  await expect(page.getByRole('tab', { name: 'Replication study' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
})

test('shows the Electron failure reason when a source request fails', async ({ app }, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await allowCitationPreviewDomain(page)
  app.allowRendererConsoleError('Failed to load resource: net::ERR_CONNECTION_REFUSED')
  let sourceDocumentRequestCount = 0
  await page.context().route('https://citation.example/paper', async (route) => {
    sourceDocumentRequestCount += 1
    await route.abort('connectionrefused')
  })
  await page.context().route('https://citation.example/replication', async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><body><main><h1>Replication source</h1></main></body></html>'
    })
  })
  await createProject(page)

  await submitPromptViaUi(page, CITATION_PREVIEW_PROMPT)

  const sourceLink = page.getByRole('link', { name: 'Torre et al. 2026' })
  await sourceLink.hover()
  await page.locator('[data-source-preview-hover-url]').click()

  const sourceError = page.locator('[data-source-preview-error]')
  await expect(sourceError).toContainText('Could not load this source')
  await expect(sourceError).toContainText('The site refused the connection.')
  await expect(sourceError).toContainText('ERR_CONNECTION_REFUSED (-102)')
  await expect(page.locator('[data-source-preview-skeleton]')).toHaveCount(0)
  await expect(page.locator('[data-source-preview-progress]')).toHaveCount(0)
  const errorNotice = sourceError.locator('[data-source-preview-error-content] > section')
  const [errorBounds, noticeBounds] = await Promise.all([
    sourceError.boundingBox(),
    errorNotice.boundingBox()
  ])
  expect(errorBounds).not.toBeNull()
  expect(noticeBounds).not.toBeNull()
  const centeredTopGap = (errorBounds!.height - noticeBounds!.height) / 2
  const actualTopGap = noticeBounds!.y - errorBounds!.y
  expect(actualTopGap).toBeCloseTo(centeredTopGap * 0.8, 0)
  expect(sourceDocumentRequestCount).toBe(1)
  await page.screenshot({ path: testInfo.outputPath('source-preview-error.png') })

  await page.getByRole('link', { name: 'Chen et al. 2026' }).hover()
  await page.locator('[data-source-preview-hover-url]').click()
  await expect(page.getByRole('tab', { name: 'Replication study' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await page.getByRole('tab', { name: 'Fixture study' }).click()
  await expect(sourceError).toContainText('ERR_CONNECTION_REFUSED (-102)')
  expect(sourceDocumentRequestCount).toBe(1)

  await sourceError.getByRole('button', { name: 'Try again' }).click()
  await expect.poll(() => sourceDocumentRequestCount).toBe(2)
  await expect(sourceError).toContainText('ERR_CONNECTION_REFUSED (-102)')
  await page.context().route('https://citation.example/paper', (route) =>
    route.fulfill({
      status: 302,
      headers: { location: 'http://blocked.example/paper' }
    })
  )
  await sourceError.getByRole('button', { name: 'Try again' }).click()
  await expect(sourceError).toContainText(
    'The link leads to an address that cannot be opened in the sidebar.'
  )
  await expect(page.locator('[data-source-preview-skeleton]')).toHaveCount(0)
  await expect(page.locator('[data-source-preview-progress]')).toHaveCount(0)
})

test('archives a completed session from its mobile sidebar actions', async ({ app }, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page)

  await submitPromptViaUi(page, USER_MESSAGE)
  await expect(page.getByText(AGENT_REPLY, { exact: true })).toBeVisible()

  const advanceRevision = async (): Promise<void> => {
    const session = await page.evaluate(async (title) => {
      const session = (await window.api.sessions.loadAll()).sessions.find(
        (candidate) => candidate.title === title
      )
      if (!session) throw new Error('Archive fixture Session was not persisted.')
      return session
    }, USER_MESSAGE)
    await page.getByRole('menuitem', { name: 'Archive' }).evaluate((element, session) => {
      // Queue another client's write immediately before the menu submits its captured version.
      element.addEventListener(
        'click',
        () => {
          void window.api.sessions.editDetails({
            projectId: session.projectId!,
            sessionId: session.id,
            title: session.title,
            description: `${session.description ?? ''} concurrent edit`,
            expectedTitle: session.title,
            expectedDescription: session.description ?? ''
          })
        },
        { capture: true, once: true }
      )
    }, session)
  }

  await page.setViewportSize({ width: 375, height: 900 })
  await page.getByRole('button', { name: 'Open navigation' }).click()
  await page.getByRole('button', { name: `Open actions for ${USER_MESSAGE}` }).click()
  // Chromium names a popup menu from its trigger, so the computed accessible name is the
  // session-specific trigger label rather than the content aria-label "Session actions".
  const sessionActions = page.getByRole('menu', {
    name: `Open actions for ${USER_MESSAGE}`
  })
  await expect(sessionActions).toBeVisible()
  expect(await sessionActions.evaluate((element) => Number(getComputedStyle(element).zIndex))).toBe(
    80
  )

  await sessionActions.getByRole('menuitem', { name: 'Export', exact: true }).hover()
  await page.getByRole('menuitem', { name: 'Export conversation…' }).click()
  const exportDialog = page.getByRole('dialog', { name: 'Export conversation' })
  await expect(exportDialog).toBeVisible()
  await expect(exportDialog.getByRole('radio', { name: 'Markdown' })).toBeVisible()
  await exportDialog.getByRole('button', { name: 'Close' }).click()
  await expect(exportDialog).toBeHidden()

  const undo = page.getByTestId('archive-undo-snackbar')
  const conflict = page.getByText(/Session revision conflict:/)
  // Exercise two consecutive authority changes, not just one lucky retry. Each conflict
  // must finish refreshing the projection before a fresh user action opens the menu again.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.getByRole('button', { name: 'Open navigation' }).click()
    await page.getByRole('button', { name: `Open actions for ${USER_MESSAGE}` }).click()
    const archive = page.getByRole('menuitem', { name: 'Archive' })
    await expect(archive).toBeEnabled()
    if (attempt < 2) await advanceRevision()
    await archive.click()
    if (attempt < 2) {
      const error = page.getByTestId('composer-notice-slot')
      await expect(error.locator('pre')).toContainText('Session revision conflict:')
      if (!(await error.locator('pre').isVisible())) await error.locator('summary').click()
      await expect(conflict).toBeVisible()
      await expect(undo).toBeHidden()
    } else {
      await expect(undo).toContainText('Archived session')
    }
  }
  await expect(page.getByRole('button', { name: `Open actions for ${USER_MESSAGE}` })).toBeHidden()
  await page.screenshot({
    path: testInfo.outputPath('mobile-session-archived.png'),
    animations: 'disabled'
  })
})

test('identifies the Project before deleting a workspace Session', async ({ app }, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page)
  await submitPromptViaUi(page, USER_MESSAGE)
  await expect(page.getByText(AGENT_REPLY, { exact: true })).toBeVisible()

  await page.setViewportSize({ width: 375, height: 900 })
  await page.getByRole('button', { name: 'Open navigation' }).click()
  await page.getByRole('button', { name: `Open actions for ${USER_MESSAGE}` }).click()
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
  const confirmation = page.getByRole('alertdialog', { name: 'Delete Session?' })
  await expect(confirmation).toContainText(`Project: ${PROJECT_NAME}`)
  await expect(confirmation).toContainText(USER_MESSAGE)
  await page.screenshot({
    path: testInfo.outputPath('workspace-delete-project.png'),
    animations: 'disabled'
  })
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(confirmation).toBeHidden()
})

test('exports a CLI conversation first opened after completion', async ({ app }, testInfo) => {
  test.setTimeout(300_000)
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page)
  await submitPromptViaUi(page, USER_MESSAGE)
  await expect(page.getByText(AGENT_REPLY, { exact: true })).toBeVisible()
  const projectId = await page.evaluate(
    async () =>
      (await window.api.projects.list()).find((p) => p.name === 'Agent journey project')!.id
  )
  // Slow projection delivery so the renderer's reply save overlaps Main's Task completion.
  const runtimeProjection = await page.context().newCDPSession(page)
  await runtimeProjection.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await app.authenticatedWebUrl()
  const directory = await app.createTestDirectory('cli-export')
  const output = await promisify(execFile)(
    process.execPath,
    [
      'cli/index.mjs',
      'run',
      '--config-root',
      join(dirname(directory), 'storage'),
      '--project',
      projectId,
      '--prompt',
      'CLI export completed before opening.',
      '--no-memory',
      '--no-auto-review',
      '--wait',
      '--json'
    ],
    { cwd: process.cwd(), timeout: 60_000 }
  )
  const run = JSON.parse(output.stdout)
  expect(run.status).toBe('completed')
  // Match the report's settled-before-export interval without forcing a persistence flush.
  await new Promise((resolve) => setTimeout(resolve, 30_000))
  const saved = await page.evaluate(
    async ({ projectId, sessionId }) => window.api.sessions.loadOne({ projectId, sessionId }),
    { projectId, sessionId: run.sessionId }
  )
  expect(saved).toBeTruthy()
  expect(saved!.status).toBe('idle')
  expect(saved!.activeRun).toBeUndefined()
  expect(saved!.messages.filter((message) => message.role === 'agent')).toHaveLength(1)
  const destination = await app.configureSessionPackageDialogs()
  await page
    .getByRole('navigation', { name: 'Sessions' })
    .locator('button[data-slot="session-open-button"]')
    .filter({ hasText: saved!.title })
    .click()
  await expect(
    page
      .getByRole('region', { name: 'Conversation' })
      .getByText('CLI export completed before opening.', { exact: true })
  ).toBeVisible()
  // The first visible message does not mean the throttled renderer has finished presenting the
  // completed transcript. Open the menu only after its existing export prerequisite is visible.
  await expect(
    page
      .getByRole('navigation', { name: 'Sessions' })
      .locator('button[data-slot="session-open-button"]')
      .filter({ hasText: saved!.title })
      .getByText('Session status: Idle', { exact: true })
  ).toBeVisible()
  await page.getByRole('button', { name: `Open actions for ${saved!.title}` }).click()
  await page.getByRole('menuitem', { name: 'Export', exact: true }).hover()
  await page.getByRole('menuitem', { name: 'Export conversation…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Export conversation', exact: true })
  await dialog.getByRole('radio', { name: 'Markdown' }).click()
  await dialog.getByTestId('conversation-export-confirm').click()
  await expect(dialog).toBeHidden()
  // The report retries a freshly reviewed snapshot after two idle minutes.
  await new Promise((resolve) => setTimeout(resolve, 120_000))
  await page.getByRole('button', { name: `Open actions for ${saved!.title}` }).click()
  await page.getByRole('menuitem', { name: 'Export', exact: true }).hover()
  await page.getByRole('menuitem', { name: 'Export conversation…' }).click()
  await dialog.getByRole('radio', { name: 'Markdown' }).click()
  await dialog.getByTestId('conversation-export-confirm').click()
  await expect(dialog).toBeHidden()
  const markdown = await readFile(destination, 'utf8')
  expect(markdown).toContain('CLI export completed before opening.')
  expect(markdown).toContain(AGENT_REPLY)
  await page.screenshot({ path: testInfo.outputPath('cli-export-completed.png') })
  await submitPromptViaUi(page, 'Continue after export.')
  await expect(page.getByText(AGENT_REPLY, { exact: true })).toHaveCount(2)
})

test.describe('New conversation transition', () => {
  test.use({ windowMode: 'normal' })
  test('keeps new conversation starters stable and docks the same editor after sending', async ({
    app
  }, testInfo) => {
    await app.completeOnboarding()
    const page = await app.configureFakeAgent()
    await app.setMainWindowSize(1270, 925)
    await createProject(page)
    const capture = async (name: string): Promise<void> => {
      await page.evaluate(() => window.api.locale.setPreference({ preference: 'zh-Hans' }))
      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans')
      await page.screenshot({ path: testInfo.outputPath(name) })
      await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
      await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    }
    const dock = page.getByTestId('conversation-composer-dock')
    const start = page.getByTestId('new-conversation-start')
    const composer = page.getByRole('textbox', { name: 'Ask anything' })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const originalEditor = await composer.elementHandle()
    // Observe every DOM commit, including the brief seed notification before pending binding.
    const sidebarRows = await page.evaluateHandle(() => {
      const samples: number[] = []
      const sidebar = document.querySelector('aside[aria-label="Workspace navigation"]')!
      const observer = new MutationObserver(() => {
        samples.push(sidebar.querySelectorAll('[data-session-id]').length)
      })
      observer.observe(sidebar, { childList: true, subtree: true })
      return { samples, observer }
    })
    const observeDockMotion = (): Promise<JSHandle<number[]>> =>
      page.evaluateHandle(() => {
        const result: number[] = []
        const dock = document.querySelector('[data-testid="conversation-composer-dock"]')!
        const observer = new MutationObserver(() => {
          if (dock.getAttribute('data-placement') !== 'bottom') return
          const form = dock.querySelector('form')!
          result.push(
            ...form
              .getAnimations()
              .map((animation) => Number(animation.effect?.getTiming().duration))
          )
          observer.disconnect()
        })
        observer.observe(dock, { attributes: true, attributeFilter: ['data-placement'] })
        return result
      })
    await expect(dock).toHaveAttribute('data-placement', 'start')
    await capture('01-new-conversation.png')
    const initialTop = (await composer.boundingBox())!.y
    await composer.fill('Study the relationship between dose and response.')
    await expect(start).toBeVisible()
    expect(Math.abs((await composer.boundingBox())!.y - initialTop)).toBeLessThan(2)
    await start.getByRole('button', { name: 'Statistical analysis', exact: true }).click()
    await expect(composer).not.toContainText('Study the relationship between dose and response.')
    await expect(composer).toContainText('select appropriate statistical methods')
    await expect(composer).toBeFocused()
    await composer.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z')
    await expect(composer).toHaveText('Study the relationship between dose and response.')
    await composer.press(process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+Shift+z')
    await expect(composer).toContainText('select appropriate statistical methods')
    await expect(dock).toHaveAttribute('data-placement', 'start')
    await capture('02-draft-and-starters.png')
    const rail = page.getByTestId('research-scenario-rail')
    await expect(page.getByRole('button', { name: 'Previous research ideas' })).toBeHidden()
    await page.getByRole('button', { name: 'Next research ideas' }).click()
    await expect.poll(() => rail.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0)
    await expect(page.getByRole('button', { name: 'Previous research ideas' })).toBeVisible()
    await capture('05-scenario-rail-scrolled.png')
    // Reset the pointer scenario: Next may already be hidden at the scroll boundary.
    await page.getByRole('button', { name: 'Previous research ideas' }).click()
    await expect(page.getByRole('button', { name: 'Previous research ideas' })).toBeHidden()
    // A keyboard-activated arrow remains focusable at the boundary until the user leaves it.
    await page.keyboard.press('Tab')
    const nextIdeas = page.getByRole('button', { name: 'Next research ideas' })
    await nextIdeas.focus()
    await expect
      .poll(
        async () => {
          await nextIdeas.press('Enter')
          return nextIdeas.getAttribute('aria-disabled')
        },
        { intervals: [500] }
      )
      .toBe('true')
    await expect(nextIdeas).toBeFocused()
    await expect(nextIdeas).toBeVisible()
    await page.getByRole('button', { name: 'Draft a report', exact: true }).focus()
    expect(
      await rail.evaluate((node) => {
        const last = node.lastElementChild!.getBoundingClientRect()
        const viewport = node.getBoundingClientRect()
        return last.left >= viewport.left && last.right <= viewport.right + 1
      })
    ).toBe(true)
    await expect(page.getByRole('button', { name: 'Next research ideas' })).toBeHidden()
    const scrollBeforeTyping = await rail.evaluate((node) => node.scrollLeft)
    await composer.fill(USER_MESSAGE)
    expect(await rail.evaluate((node) => node.scrollLeft)).toBe(scrollBeforeTyping)
    const motion = await observeDockMotion()
    await page.getByRole('button', { name: 'Send message' }).click()
    await expect(dock).toHaveAttribute('data-placement', 'bottom')
    await expect(page.getByText(AGENT_REPLY, { exact: false })).toBeVisible()
    expect(await originalEditor!.evaluate((node) => node.isConnected)).toBe(true)
    await expect(start).toHaveCount(0)
    expect(await motion.jsonValue()).toEqual([200])
    expect((await composer.boundingBox())!.y).toBeGreaterThan(initialTop + 100)
    expect(await sidebarRows.evaluate(({ samples }) => Math.max(...samples))).toBe(1)
    await capture('03-conversation-bottom.png')
    await page.getByRole('button', { name: 'New', exact: true }).click()
    await expect(dock).toHaveAttribute('data-placement', 'start')
    await expect(start).toBeVisible()
    await page.setViewportSize({ width: 820, height: 760 })
    await capture('04-narrow-new-conversation.png')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const reducedMotion = await observeDockMotion()
    await composer.fill('Check reduced motion.')
    await page.getByRole('button', { name: 'Send message' }).click()
    await expect(dock).toHaveAttribute('data-placement', 'bottom')
    await expect(page.getByText(AGENT_REPLY, { exact: false })).toBeVisible()
    expect(await reducedMotion.jsonValue()).toEqual([])
    expect(await sidebarRows.evaluate(({ samples }) => Math.max(...samples))).toBe(2)
    await sidebarRows.evaluate(({ observer }) => observer.disconnect())
    await capture('06-sidebar-after-new-session.png')
  })
})

test.describe('Notebook memory recovery from a new message', () => {
  test.skip(
    process.platform !== 'win32' || Boolean(process.env.OPEN_SCIENCE_E2E_EXECUTABLE),
    'Uses the isolated Windows source-build memory sampler'
  )

  for (const outcome of ['execute', 'reply', 'pressured'] as const) {
    test(`keeps the Notebook outcome for a new message with ${outcome}`, async ({ app }) => {
      test.setTimeout(180_000)
      await app.completeOnboarding()
      const page = await app.configureFakeAgent()
      await createProjectViaUi(page, 'Notebook memory recovery')
      const readSession = (): Promise<PersistedChatSession> =>
        page.evaluate(async () => (await window.api.sessions.loadAll()).sessions[0])
      if (outcome === 'reply') {
        await app.setNotebookMemorySample('healthy')
        await submitPromptViaUi(page, 'Verify Notebook history before a memory continuation.')
        await expect(page.getByText('The historical Notebook cell ran.')).toBeVisible()
        await expect.poll(async () => (await readSession()).activeRun).toBeUndefined()
      }

      const directory = await app.createTestDirectory('notebook-continuation')
      const gate = {
        outcome,
        proceed: join(directory, 'proceed'),
        finish: join(directory, 'finish')
      }
      const original = 'Verify a Notebook memory refusal.'
      await app.setNotebookMemorySample('pressured')
      await submitPromptViaUi(page, `${original} Continuation fixture: ${JSON.stringify(gate)}`)
      const notice = page.getByTestId('notebook-memory-notice')
      await expect(notice).toBeVisible()
      await expect(page.getByText('The original Notebook request was refused.')).toBeVisible()
      await expect.poll(async () => (await readSession()).activeRun).toBeUndefined()
      const before = await readSession()
      const readRuns = (): Promise<NotebookRunRecord[]> =>
        app.readNotebookFixtureRuns(before.projectId, before.id)
      const priorRuns = await readRuns()
      expect(priorRuns).toHaveLength(outcome === 'reply' ? 1 : 0)

      if (outcome === 'reply') {
        await notice.getByRole('button', { name: 'Manage Notebook resources' }).click()
        await expect(page.getByRole('heading', { name: 'Notebook resources' })).toBeVisible()
      } else {
        await notice.getByRole('button', { name: 'Cancel' }).click()
      }
      await expect(notice).toBeHidden()

      await app.setNotebookMemorySample('healthy')
      const followUp = 'Try the Notebook again with a smaller dataset.'
      await submitPromptViaUi(page, followUp)
      await expect.poll(async () => (await readSession()).activeRun?.promptMessageId).toBeDefined()
      const promptId = (await readSession()).activeRun!.promptMessageId
      expect(await readRuns()).toEqual(priorRuns)

      if (outcome === 'pressured') await app.setNotebookMemorySample('pressured')
      await writeFile(gate.proceed, '')
      if (outcome === 'execute') {
        await expect.poll(readRuns).toEqual([
          expect.objectContaining({
            promptMessageId: promptId,
            source: 'agent',
            status: 'completed',
            executionStarted: true,
            script: 'return { marker: "memory-continuation-new-cell" }'
          })
        ])
        await writeFile(gate.finish, '')
        await expect(page.getByText('The new Notebook continuation cell ran.')).toBeVisible()
      } else {
        const reply =
          outcome === 'reply'
            ? 'Notebook status checked. Which dataset should I use?'
            : 'Memory pressure prevented the continuation cell from running.'
        await expect(page.getByText(reply)).toBeVisible()
        expect(await readRuns()).toEqual(priorRuns)
        if (outcome === 'pressured') await expect(notice).toBeVisible()
      }
      await expect.poll(async () => (await readSession()).activeRun).toBeUndefined()
      expect((await readSession()).id).toBe(before.id)
    })
  }
})

test('moves session and preview tabs through the opposite tab strip and keeps the two composers independent', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  const capture = async (name: string): Promise<void> => {
    await testInfo.attach(name, {
      body: await page.screenshot({ scale: 'css' }),
      contentType: 'image/png'
    })
  }
  await createProject(page)
  const main = page.locator('#main-content'),
    right = page.locator('#right-panel-resizable')
  const editor = (pane: typeof main): typeof main =>
    pane.getByRole('textbox', { name: 'Ask anything' })
  const firstPrompt = 'First conversation for paired tabs'
  const secondPrompt = 'Second conversation for paired tabs'
  await editor(main).fill(firstPrompt)
  await main.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(main.getByText(AGENT_REPLY, { exact: true })).toBeVisible()
  await expect(main.getByTestId('conversation-tab-strip')).toHaveCount(0)
  await capture('01-single-session')
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await expect(main.getByTestId('conversation-tab-strip').getByRole('tab')).toHaveCount(2)
  await capture('02-new-conversation')
  await editor(main).fill(secondPrompt)
  await main.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(main.getByText(AGENT_REPLY, { exact: true })).toBeVisible()
  await editor(main).fill('Second session draft')
  await page.getByRole('button', { name: 'Files', exact: true }).click()
  const leftStrip = main.getByTestId('conversation-tab-strip'),
    rightStrip = right.getByTestId('preview-tab-strip')
  await expect(leftStrip.getByRole('tab')).toHaveCount(2)
  await expect(rightStrip.getByRole('tab', { name: 'Files', selected: true })).toBeVisible()
  await capture('03-open-preview')
  await leftStrip.getByRole('tab').first().click()
  await expect(main.getByText(firstPrompt, { exact: true }).last()).toBeVisible()
  await capture('04-switch-session')
  await leftStrip.getByRole('tab').last().click()
  await expect(editor(main)).toHaveText('Second session draft')
  await leftStrip.getByRole('tab', { selected: true }).dragTo(rightStrip)
  await expect(leftStrip).toHaveCount(0)
  await expect(editor(right)).toHaveText('Second session draft')
  await editor(main).fill('First session draft')
  await capture('05-session-in-preview')
  const followUp = 'Follow-up in the right session'
  const transcript = right.getByRole('region', { name: 'Conversation' })
  const replies = transcript.getByText(AGENT_REPLY, { exact: true })
  await expect(replies).toHaveCount(1)
  const readSessions = async (): Promise<PersistedChatSession[]> =>
    page.evaluate(async () => (await window.api.sessions.loadAll()).sessions)
  const sessions = await readSessions()
  const leftSession = sessions.find(({ messages }) => messages[0]?.content === firstPrompt)
  const rightSession = sessions.find(({ messages }) => messages[0]?.content === secondPrompt)
  expect(leftSession?.id).toBeTruthy()
  expect(rightSession?.id).toBeTruthy()

  await editor(right).fill(followUp)
  await right.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(transcript.getByText(followUp, { exact: true })).toBeVisible()
  await expect(replies).toHaveCount(2)
  await expect(replies.last()).toBeVisible()
  await expect
    .poll(async () =>
      (await readSessions()).find(({ id }) => id === rightSession!.id)?.messages.slice(-2)
    )
    .toEqual([
      expect.objectContaining({ role: 'user', content: followUp }),
      expect.objectContaining({ role: 'agent', content: AGENT_REPLY, status: 'complete' })
    ])
  expect((await readSessions()).find(({ id }) => id === leftSession!.id)?.messages).toEqual(
    leftSession!.messages
  )
  await expect(editor(main)).toHaveText('First session draft')
  await capture('06-send-from-right')
  await editor(right).fill('Newer draft edited in the right pane')
  await dragIntoTemporaryTabStrip(page, rightStrip.getByRole('tab', { selected: true }), leftStrip)
  await expect(editor(main)).toHaveText('Newer draft edited in the right pane')
  await capture('07-draft-moved-back')
  await leftStrip.getByRole('tab', { selected: true }).dragTo(rightStrip)
  await expect(editor(main)).toHaveText('First session draft')
  const file = rightStrip.getByRole('tab', { name: 'Files', exact: true })
  const box = await file.boundingBox()
  if (!box) throw new Error('Missing Files tab')
  await page.mouse.move(box.x + 8, box.y + 8)
  await page.mouse.down()
  await page.mouse.move(box.x - 14, box.y + 8, { steps: 4 })
  await page.mouse.move(box.x - 22, box.y + 8)
  await expect(leftStrip).toHaveAttribute('data-tab-drop-target', 'conversation')
  const target = await leftStrip.boundingBox()
  if (!target) throw new Error('Missing receiving strip')
  await page.mouse.move(target.x + 20, target.y + 10, { steps: 5 })
  await capture('08-temporary-drop-strip')
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(leftStrip).toHaveCount(0)
  await capture('09-escape-cancelled')
  await file.dragTo(editor(main))
  await expect(file).toBeVisible()
  await expect(leftStrip).toHaveCount(0)
  await capture('10-outside-cancelled')
  await dragIntoTemporaryTabStrip(page, file, leftStrip)
  await expect(leftStrip.getByRole('tab', { name: 'Files', selected: true })).toBeVisible()
  await capture('11-preview-in-conversation')
  await expect(editor(right)).toHaveText('Newer draft edited in the right pane')
})

test('persists two turns in each of ten concurrent Research MCP conversations', async ({
  app
}, testInfo) => {
  test.setTimeout(300_000)
  await app.completeOnboarding()
  let page = await app.configureFakeAgent()
  await createProject(page)
  const projectId = await page.evaluate(async (name) => {
    await window.api.settings.setSessionDetailsModel({ configuration: { mode: 'disabled' } })
    return (await window.api.projects.list()).find((project) => project.name === name)!.id
  }, PROJECT_NAME)
  // Remember transient failures even when they disappear between Playwright assertions.
  const storageFailure = await page.evaluateHandle(() => {
    const state = { seen: false }
    const observer = new MutationObserver(() => {
      if (
        document.querySelector('[data-testid="session-persistence-alert"] [role="alert"]') ||
        [...document.querySelectorAll('[role="alert"]')].some((alert) =>
          alert.textContent?.includes('Conversation storage needs attention')
        )
      ) {
        state.seen = true
        observer.disconnect()
      }
    })
    observer.observe(document.body, { childList: true, subtree: true, attributes: true })
    return state
  })
  const profile = dirname(await app.isolatedDataRoot())
  const core = new Client({ name: 'concurrent-session-core', version: '1' })
  const client = new Client({ name: 'concurrent-session-storage', version: '1' })
  const call = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const response = await client.callTool({ name, arguments: args }, undefined, {
      timeout: 60_000
    })
    expect(response.isError, JSON.stringify(response.structuredContent)).not.toBe(true)
    return (response.structuredContent as { result: Record<string, unknown> }).result
  }
  const turns = Array.from({ length: 10 }, (_, i) => ({
    first: `Session ${i + 1}. Run the official science UI storage stream.`,
    firstReply: `Official science UI stream complete. Session ${i + 1}.`,
    followup: `Continue storage conversation ${i + 1}.`
  }))
  try {
    for (const [group, connection] of [
      ['core', core],
      ['research', client]
    ] as const) {
      await connection.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [
            resolve('packages/open-science/cli.mjs'),
            'mcp',
            '--group',
            group,
            '--profile',
            profile
          ]
        })
      )
      await connection.listTools()
    }
    const runs = await Promise.all(
      turns.map(async ({ first }) => {
        const requestId = randomUUID()
        const start = await call('start_run', { projectId, requestId, prompt: first })
        const receipt = start.runId
          ? start
          : ((await call('wait_submission', { requestId, timeoutMs: 30_000 })).receipt as Record<
              string,
              unknown
            >)
        expect(receipt.runId).toEqual(expect.any(String))
        return receipt.runId
      })
    )
    await expect
      .poll(
        async () =>
          (await Promise.all(runs.map((runId) => call('get_run', { runId })))).map(
            (run) => run.status
          ),
        { timeout: 100_000 }
      )
      .toEqual(runs.map(() => 'completed'))
  } finally {
    await Promise.allSettled([client.close(), core.close()])
  }
  expect(
    await storageFailure.evaluate((state) => state.seen),
    'storage fault during the first ten sends'
  ).toBe(false)
  const sessions = await page.evaluate(
    async (id) =>
      (await window.api.sessions.loadAll()).sessions
        .filter((s) => s.projectId === id)
        .map((s) => ({ id: s.id, first: s.messages.find((m) => m.role === 'user')?.content })),
    projectId
  )
  const expected = turns.map((turn) => {
    const session = sessions.find((s) => s.first === turn.first)
    expect(session, turn.first).toBeDefined()
    return { ...turn, id: session!.id }
  })
  expect(sessions).toHaveLength(10)
  for (const { id, followup } of expected) {
    const row = page
      .getByRole('navigation', { name: 'Sessions' })
      .locator(`[data-session-id="${id}"] [data-slot="session-open-button"]`)
    await row.click()
    const panel = page.getByRole('region', { name: 'Conversation' })
    await expect(page.getByTestId('workspace-file-drop-zone')).toHaveAttribute(
      'data-session-id',
      id
    )
    await submitPromptViaUi(page, followup)
    await expect(panel.getByText(`Saved reply: ${followup}`, { exact: true })).toBeVisible()
  }
  expect(
    await storageFailure.evaluate((state) => state.seen),
    'storage fault during desktop follow-ups'
  ).toBe(false)
  page = await app.restart({ retryPersistence: false })
  await page.getByRole('button', { name: PROJECT_NAME, exact: true }).click()
  const records = []
  for (const { id, first, firstReply, followup } of expected) {
    const messages = await page.evaluate(
      async (identity) =>
        (await window.api.sessions.loadOne(identity))?.messages
          .filter((m) => m.role === 'user' || m.role === 'agent')
          .map((m) => ({ role: m.role, content: m.content, status: m.status })),
      { projectId, sessionId: id }
    )
    expect(messages).toEqual([
      expect.objectContaining({ role: 'user', content: first }),
      expect.objectContaining({
        role: 'agent',
        status: 'complete',
        content: expect.stringContaining(firstReply)
      }),
      expect.objectContaining({ role: 'user', content: followup }),
      expect.objectContaining({
        role: 'agent',
        status: 'complete',
        content: `Saved reply: ${followup}`
      })
    ])
    records.push({ first, followup, persistedMessages: messages!.length })
  }
  const invocations = await app.readFakeAgentPrompts()
  expect(invocations).toHaveLength(20)
  for (const { first, followup } of expected) {
    // Context replay can include the first prompt before the latest user input.
    const firstInvocations = invocations.filter(
      ({ prompt }) => prompt.includes(first) && !prompt.includes('Continue storage conversation ')
    )
    expect(firstInvocations, first).toHaveLength(1)
    expect(
      invocations.filter(({ prompt }) => prompt.includes(followup)),
      followup
    ).toHaveLength(1)
  }
  await testInfo.attach('concurrent-storage-results', {
    contentType: 'application/json',
    body: JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      sessions: records,
      modelInvocations: invocations.length
    })
  })
})
