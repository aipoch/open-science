import { expect } from '@playwright/test'
import { test } from './fixtures/electron-app'
import type { PendingElicitationRequest } from '../src/shared/acp'
import type { PersistedChatSession } from '../src/shared/session-persistence'
import type { SessionPermissionRuntimeContext } from '../src/shared/session-runtime-context'
import type { NotebookRunRecord } from '../src/shared/notebook'
import { createProjectViaUi } from './fixtures/project'
import { submitPromptViaUi } from './fixtures/conversation'

const scenarios = [
  { action: 'approve', restart: true },
  { action: 'dismiss', restart: true },
  { action: 'comment', restart: true },
  { action: 'comment', restart: 'crash' },
  { action: 'comment', restart: false },
  { action: 'question', restart: true },
  { action: 'question', restart: false },
  { action: 'permission-allow', restart: true },
  { action: 'permission-deny', restart: true }
] as const

for (const dataset of ['Alpha', 'Beta']) {
  test(`answers a live form with dataset ${dataset}`, async ({ app }, testInfo) => {
    await app.completeOnboarding()
    const page = await app.configureFakeAgent()
    await createProjectViaUi(page, 'Live form')
    await submitPromptViaUi(page, 'Ask which dataset to analyze.')
    const pending = (): Promise<PendingElicitationRequest | undefined> =>
      page.evaluate(async () =>
        (await window.api.acp.getState()).pendingElicitations?.find(
          (request) => request.toolCallId === 'e2e-live-dataset'
        )
      )
    await expect.poll(pending).toMatchObject({
      requestId: expect.stringMatching(/\S/),
      message: 'Which dataset should I analyze?',
      fields: [
        {
          id: 'dataset',
          kind: 'single-select',
          options: [
            { label: 'Dataset Alpha', value: 'alpha' },
            { label: 'Dataset Beta', value: 'beta' }
          ]
        }
      ]
    })
    const request = await pending()
    if (!request) throw new Error('The live dataset request disappeared before selection')
    expect(request.durable).toBeUndefined()
    const option = page.getByRole('radio', { name: `Dataset ${dataset}` })
    await expect(option).toHaveCount(1)
    await page.getByText(`Dataset ${dataset}`, { exact: true }).click()
    await expect(option).toBeChecked()
    if (dataset === 'Beta') {
      const { sessionId, requestId } = request
      await page.getByRole('button', { name: 'New', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()
      await expect(page.getByTestId('elicitation-composer')).toHaveCount(0)
      await submitPromptViaUi(page, '你好？')
      await expect(page.getByText('Monthly or yearly?', { exact: true })).toBeVisible()
      await expect(page.getByTestId('elicitation-composer')).toHaveCount(0)
      await submitPromptViaUi(page, 'Monthly, please.')
      await expect(
        page.getByText('Deterministic reply: Summarize the deterministic fixture.', { exact: true })
      ).toBeVisible()
      await expect(page.getByTestId('elicitation-composer')).toHaveCount(0)

      await page
        .getByRole('navigation', { name: 'Sessions' })
        .locator(`[data-session-id="${sessionId}"] [data-slot="session-open-button"]`)
        .click()
      await expect(page.getByTestId('workspace-file-drop-zone')).toHaveAttribute(
        'data-session-id',
        sessionId
      )
      await expect(option).toHaveCount(1)
      await expect(option).toBeChecked()
      expect(await pending()).toMatchObject({ sessionId, requestId })
    }
    await page.screenshot({ path: testInfo.outputPath('selection.png') })
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await expect(page.getByText(`Analyzing dataset ${dataset.toLowerCase()}.`)).toBeVisible()
    await expect.poll(pending).toBeUndefined()
    await expect(page.getByRole('textbox', { name: 'Ask anything' })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('answered.png') })
  })
}

for (const transition of ['live', 'restart', 'crash'] as const) {
  test(`keeps native questions answerable after ${transition}`, async ({ app }, testInfo) => {
    test.setTimeout(180_000)
    await app.completeOnboarding()
    let page = await app.configureFakeAgent()
    await createProjectViaUi(page, 'Question authority')
    const prompt = 'Ask a restart verification question. Include four questions.'
    await submitPromptViaUi(page, prompt)
    await expect(page.getByRole('status', { name: 'Question 1 of 4', exact: true })).toBeVisible()
    const identity = await page.evaluate(async () => {
      const session = (await window.api.sessions.loadAll()).sessions[0]
      return { projectId: session.projectId, sessionId: session.id }
    })
    await expect
      .poll(async () =>
        page.evaluate(async (id) => {
          const session = (await window.api.sessions.loadAll()).sessions.find((s) => s.id === id)
          return session?.activities?.some((a) => a.elicitation?.state === 'pending')
        }, identity.sessionId)
      )
      .toBe(true)

    if (transition === 'restart' || transition === 'crash') {
      if (transition === 'crash') {
        page = await app.restartAfterCrash({ force: true })
      } else {
        const quittingPage = page
        const restarting = app.restart()
        await quittingPage
          .getByRole('button', { name: 'Quit', exact: true })
          .waitFor({ state: 'visible', timeout: 5_000 })
          .then(() => quittingPage.getByRole('button', { name: 'Quit', exact: true }).click())
          .catch(() => undefined)
        page = await restarting
      }
    }
    if (transition !== 'live') {
      await page
        .getByRole('region', { name: 'Recent sessions', exact: true })
        .getByRole('button', { name: /^Ask a restart verification question\./ })
        .click()
      await testInfo.attach('session-after-transition', {
        body: JSON.stringify(
          await page.evaluate(async (id) => {
            const session = (await window.api.sessions.loadAll()).sessions.find((s) => s.id === id)
            return {
              projectId: session?.projectId,
              sessionId: session?.id,
              elicitation: session?.activities?.find((a) => a.elicitation)?.elicitation
            }
          }, identity.sessionId),
          null,
          2
        ),
        contentType: 'application/json'
      })
    }

    for (let index = 1; index <= 4; index += 1) {
      await expect(
        page.getByRole('status', { name: `Question ${index} of 4`, exact: true })
      ).toBeVisible()
      await page.getByText('Dataset Alpha', { exact: true }).first().click()
      if (index < 4) await page.getByRole('button', { name: 'Next question', exact: true }).click()
    }
    await page.screenshot({ path: testInfo.outputPath('fourth-question.png') })
    await page.getByRole('button', { name: 'Finish', exact: true }).click()
    await expect(
      page.getByText('Restart verification: Question answer delivered.', { exact: false })
    ).toBeVisible({ timeout: 40_000 })
    const saved = await page.evaluate(async (id) => {
      const session = (await window.api.sessions.loadAll()).sessions.find((s) => s.id === id)!
      return {
        projectId: session.projectId,
        sessionId: session.id,
        answerCount: session.activities?.find((a) => a.elicitation)?.elicitation?.answers?.length
      }
    }, identity.sessionId)
    expect(saved).toEqual({ ...identity, answerCount: 4 })
    await page.screenshot({ path: testInfo.outputPath('answered.png') })
  })
}

for (const { action, restart } of scenarios) {
  test(`delivers ${action} ${restart === 'crash' ? 'after an application crash with a parked Plan' : restart ? 'after a real application restart' : 'in the live session'}`, async ({
    app
  }, testInfo) => {
    test.setTimeout(180_000)
    await app.completeOnboarding()
    let page = await app.configureFakeAgent()
    await createProjectViaUi(page, `Restart ${action}`)
    const permission = action === 'permission-allow' || action === 'permission-deny'
    const prompt = permission
      ? 'Request restart verification permission.'
      : action === 'question'
        ? 'Ask a restart verification question.'
        : 'Create a restart verification Plan.'
    await submitPromptViaUi(page, prompt)
    if (permission) await expect(page.getByTestId('permission-card')).toBeVisible()
    else if (action === 'question')
      await expect(
        page.getByText('Restart verification dataset?', { exact: true }).first()
      ).toBeVisible()
    else
      await expect(page.getByRole('button', { name: 'Approve', exact: true }).first()).toBeVisible()
    if (permission) {
      await expect
        .poll(async () =>
          page.evaluate(async () => {
            const { sessions } = await window.api.sessions.loadAll()
            return sessions[0]?.runtimeContext?.permission?.state
          })
        )
        .toBe('pending')
    }
    if (permission)
      await testInfo.attach('permission-before', {
        body: JSON.stringify(
          await page.evaluate(async () => (await window.api.sessions.loadAll()).sessions[0])
        ),
        contentType: 'application/json'
      })
    await page.screenshot({ path: testInfo.outputPath('before-restart.png') })
    if (action === 'comment' && restart === true) {
      const panel = page.getByTestId('plan-composer')
      const expandedHeight = (await panel.boundingBox())!.height
      await expect(
        panel.locator('article').getByRole('button', { name: 'Collapse Plan' })
      ).toHaveCount(0)
      const toggleBounds = (await page
        .getByRole('button', { name: 'Collapse Plan' })
        .boundingBox())!
      expect(toggleBounds.y + toggleBounds.height).toBeLessThanOrEqual(
        (await panel.locator('article').boundingBox())!.y
      )
      await panel.screenshot({ path: testInfo.outputPath('expanded-plan-control.png') })
      const panelBounds = (await panel.boundingBox())!
      expect(
        Math.abs(toggleBounds.x + toggleBounds.width / 2 - panelBounds.x - panelBounds.width / 2)
      ).toBeLessThan(1)
      await page.getByRole('button', { name: 'Collapse Plan' }).hover()
      await panel.screenshot({ path: testInfo.outputPath('hover-plan-control.png') })
      const controlX = toggleBounds.x + toggleBounds.width / 2
      const controlY = toggleBounds.y + toggleBounds.height / 2
      await page.mouse.move(controlX, controlY)
      await page.mouse.down()
      await page.mouse.move(controlX, controlY - 24, { steps: 4 })
      await page.mouse.move(controlX, controlY, { steps: 4 })
      await page.mouse.up()
      await expect(page.getByRole('button', { name: 'Collapse Plan' })).toHaveAttribute(
        'aria-expanded',
        'true'
      )
      await page.getByRole('textbox', { name: 'Respond to Plan' }).fill('Keep this revision draft.')
      await page.getByRole('button', { name: 'Collapse Plan' }).click()
      await expect(page.getByRole('textbox', { name: 'Respond to Plan' })).toBeHidden()
      await expect(page.getByRole('button', { name: 'Approve', exact: true }).first()).toBeVisible()
      expect((await panel.boundingBox())!.height).toBeLessThan(expandedHeight)
      await page.screenshot({ path: testInfo.outputPath('collapsed-plan.png') })
      await panel.screenshot({ path: testInfo.outputPath('collapsed-plan-control.png') })
      await page.getByRole('button', { name: 'Expand Plan' }).focus()
      await page.keyboard.press('Enter')
      await expect(page.getByRole('textbox', { name: 'Respond to Plan' })).toHaveValue(
        'Keep this revision draft.'
      )
      await page.getByRole('button', { name: 'Collapse Plan' }).click()
    }
    if (restart) {
      if (restart === 'crash') {
        await expect
          .poll(async () =>
            page.evaluate(async () =>
              (await window.api.sessions.loadAll()).sessions[0]?.activities?.some(
                ({ id }) => id === 'e2e-restart-plan-generation'
              )
            )
          )
          .toBe(true)
        expect(
          await page.evaluate(async () =>
            Boolean((await window.api.sessions.loadAll()).sessions[0]?.activeRun)
          )
        ).toBe(true)
        page = await app.restartAfterCrash({ force: true })
      } else {
        const quittingPage = page
        const restarting = app.restart()
        // A live generate_plan waiter triggers the ordinary running-work quit confirmation.
        const confirmQuit = quittingPage.getByRole('button', { name: 'Quit', exact: true })
        await confirmQuit
          .waitFor({ state: 'visible', timeout: 5_000 })
          .then(() => confirmQuit.click())
          .catch(() => undefined)
        page = await restarting
      }
      await page
        .getByRole('region', { name: 'Recent sessions' })
        .getByRole('button', { name: prompt })
        .click()
      if (action === 'comment' && restart === true) {
        await expect(page.getByRole('button', { name: 'Collapse Plan' })).toBeVisible()
        await expect(page.getByRole('textbox', { name: 'Respond to Plan' })).toBeVisible()
      }
    }
    if (action === 'comment' && !restart) {
      await page.evaluate(async () => {
        const session = (await window.api.sessions.loadAll()).sessions[0]
        await window.api.acp.cancel({ sessionId: session.id })
      })
      await expect
        .poll(async () =>
          page.evaluate(async () =>
            Boolean((await window.api.sessions.loadAll()).sessions[0]?.activeRun)
          )
        )
        .toBe(false)
    }
    if (action === 'approve' || action === 'dismiss' || action === 'comment') {
      const stoppedPlan = await page.evaluate(async () => {
        const session = (await window.api.sessions.loadAll()).sessions[0]
        return {
          owner: session.runtimeTranscriptOwner,
          status: session.activities?.find(({ id }) => id === 'e2e-restart-plan-generation')?.status
        }
      })
      expect(stoppedPlan).toEqual({ owner: 'main', status: 'failed' })
      await expect(page.getByText('Created execution Plan', { exact: true })).toBeVisible()
      await expect(page.getByText('Failed to create execution Plan', { exact: true })).toHaveCount(
        0
      )
    }
    if (permission) {
      await testInfo.attach('permission-after', {
        body: JSON.stringify(
          await page.evaluate(async () => (await window.api.sessions.loadAll()).sessions[0])
        ),
        contentType: 'application/json'
      })
      await page
        .getByTestId('permission-actions')
        .getByTestId(action === 'permission-allow' ? 'allow-primary' : 'deny-button')
        .click()
    } else if (action === 'question') {
      await expect(
        page.getByText('Restart verification dataset?', { exact: true }).first()
      ).toBeVisible()
      await page.getByText('Dataset Alpha', { exact: true }).first().click()
      await page.getByRole('button', { name: 'Finish', exact: true }).click()
    } else if (action === 'approve') {
      await page.getByRole('button', { name: 'Approve', exact: true }).first().click()
    } else if (action === 'dismiss') {
      await page.getByRole('button', { name: 'Open', exact: true }).first().click()
      await page.getByRole('button', { name: 'Dismiss', exact: true }).click()
    } else {
      await page
        .getByRole('textbox', { name: 'Respond to Plan' })
        .fill('Please verify cohort boundaries.')
      await page.getByRole('button', { name: 'Send Plan feedback' }).click()
    }
    const expected = `Restart verification: ${action === 'approve' ? 'Plan approval' : action === 'dismiss' ? 'Plan dismissal' : action === 'comment' ? 'Plan feedback' : action === 'permission-allow' ? 'Permission approval' : action === 'permission-deny' ? 'Permission denial' : 'Question answer'} delivered.`
    try {
      await expect(page.getByText(expected, { exact: false })).toBeVisible({ timeout: 40_000 })
    } finally {
      if (action === 'comment') {
        await testInfo.attach('plan-feedback-delivery', {
          body: JSON.stringify(
            await page.evaluate(async () => ({
              sessions: (await window.api.sessions.loadAll()).sessions,
              runtime: await window.api.acp.getState()
            }))
          ),
          contentType: 'application/json'
        })
      }
    }
    await expect
      .poll(async () =>
        page.evaluate(async (text) => {
          const { sessions } = await window.api.sessions.loadAll()
          return sessions
            .flatMap((session) => session.messages)
            .filter((message) => message.role === 'agent' && message.content.includes(text)).length
        }, expected)
      )
      .toBe(1)
    if (action === 'comment') {
      await expect(page.getByRole('button', { name: 'Approve', exact: true }).first()).toBeVisible()
      await page.getByRole('button', { name: 'Approve', exact: true }).first().click()
      await expect(
        page.getByText('Restart verification: Plan approval delivered.', { exact: false })
      ).toBeVisible()
    }
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const { sessions } = await window.api.sessions.loadAll()
          return sessions.map((session) => ({
            status: session.status,
            active: Boolean(session.activeRun)
          }))
        })
      )
      .toEqual([{ status: 'idle', active: false }])
    await submitPromptViaUi(page, 'Verify interaction follow-up.')
    await expect(page.getByText('Interaction follow-up completed.', { exact: false })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('after-response.png') })
  })
}

for (const secondDecision of ['allow', 'deny'] as const) {
  test(`preserves a second permission across another restart and requires explicit ${secondDecision}`, async ({
    app
  }, testInfo) => {
    test.setTimeout(240_000)
    await app.completeOnboarding()
    let page = await app.configureFakeAgent()
    await createProjectViaUi(page, `Permission handoff ${secondDecision}`)
    const prompt = 'Verify consecutive permissions after restart.'
    await submitPromptViaUi(page, prompt)
    await expect(page.getByTestId('permission-card')).toBeVisible()
    const readSession = async (): Promise<PersistedChatSession> =>
      page.evaluate(async () => (await window.api.sessions.loadAll()).sessions[0])
    await expect
      .poll(async () => (await readSession()).runtimeContext?.permission?.state)
      .toBe('pending')
    const initial = await readSession()
    expect(initial.runtimeContext?.permission?.request.rawInput).toMatchObject({
      code: 'return { marker: "permission-handoff-first" }'
    })
    expect(initial.runtimeContext?.permission?.request.isMcp).toBe(true)
    const firstRequestId = initial.runtimeContext!.permission!.request.requestId

    page = await app.restart()
    await page
      .getByRole('region', { name: 'Recent sessions' })
      .getByRole('button', { name: prompt })
      .click()
    await expect(page.getByTestId('permission-card')).toBeVisible()
    expect((await readSession()).runtimeContext?.permission?.request.requestId).toBe(firstRequestId)
    const allowOnce = async (): Promise<void> => {
      const approval = page.getByTestId('permission-actions').getByTestId('allow-primary')
      await expect(approval).toHaveText('Allow')
      await approval.click()
    }
    const readRuns = async (): Promise<NotebookRunRecord[]> =>
      page.evaluate(async (session) => {
        const state = await window.api.notebook.state({
          projectId: session.projectId,
          sessionId: session.id,
          workspaceCwd: session.cwd
        })
        return state.runs.filter((run) => run.script.includes('permission-handoff-'))
      }, initial)
    const continueParkedCall = async (
      parked: SessionPermissionRuntimeContext,
      completed: NotebookRunRecord[]
    ): Promise<string> => {
      // Settling the parked decision cannot restore its Notebook execution authority.
      await allowOnce()
      await expect.poll(async () => (await readSession()).activeRun).toBeUndefined()
      expect(await readRuns()).toEqual(completed)
      await submitPromptViaUi(page, 'Continue the pending permission handoff.')
      await expect(page.getByTestId('permission-card')).toBeVisible()
      const renewed = (await readSession()).runtimeContext!.permission!
      expect(renewed.request.rawInput).toEqual(parked.request.rawInput)
      expect(renewed.request.requestId).not.toBe(parked.request.requestId)
      expect(renewed.originatingPromptMessageId).not.toBe(parked.originatingPromptMessageId)
      expect(await readRuns()).toEqual(completed)
      await allowOnce()
      return renewed.originatingPromptMessageId
    }
    const resumedPrompt = await continueParkedCall(initial.runtimeContext!.permission!, [])

    // The next provider-owned MCP call asks separately within the new human turn.
    await expect
      .poll(async () => (await readSession()).runtimeContext?.permission?.request.rawInput, {
        timeout: 40_000
      })
      .toMatchObject({ code: 'return { marker: "permission-handoff-second" }' })
    await expect(page.getByTestId('permission-card')).toBeVisible()
    const next = await readSession()
    const secondPermission = next.runtimeContext!.permission!
    expect(secondPermission.state).toBe('pending')
    expect(secondPermission.request.requestId).not.toBe(firstRequestId)
    expect(secondPermission.originatingPromptMessageId).toBe(resumedPrompt)
    const beforeSecondDecision = await readRuns()
    expect(beforeSecondDecision).toHaveLength(1)
    expect(beforeSecondDecision[0]).toMatchObject({
      script: 'return { marker: "permission-handoff-first" }',
      status: 'completed'
    })
    await page.screenshot({ path: testInfo.outputPath('second-permission-before-restart.png') })
    await testInfo.attach('second-permission', {
      body: JSON.stringify(secondPermission),
      contentType: 'application/json'
    })

    page = await app.restart()
    await page
      .getByRole('region', { name: 'Recent sessions' })
      .getByRole('button', { name: prompt })
      .click()
    await expect(page.getByTestId('permission-card')).toBeVisible()
    const restored = await readSession()
    expect(restored.id).toBe(initial.id)
    expect(restored.runtimeContext?.permission).toEqual(secondPermission)
    expect(restored.messages.filter((message) => message.role === 'user')).toHaveLength(2)
    expect(await readRuns()).toEqual(beforeSecondDecision)
    await page.screenshot({ path: testInfo.outputPath('second-permission-restored.png') })
    if (secondDecision === 'allow') await continueParkedCall(secondPermission, beforeSecondDecision)
    else await page.getByTestId('permission-actions').getByTestId('deny-button').click()
    const answer =
      secondDecision === 'allow'
        ? 'Permission handoff: both calls executed once.'
        : 'Permission handoff: second call denied without execution.'
    await expect(page.getByText(answer, { exact: false })).toBeVisible({ timeout: 40_000 })
    await expect.poll(async () => (await readSession()).status).toBe('idle')
    const final = await readSession()
    expect(final.runtimeContext?.permission).toBeUndefined()
    expect(final.messages.filter((message) => message.role === 'user')).toHaveLength(
      secondDecision === 'allow' ? 3 : 2
    )
    const runs = await readRuns()
    expect(runs.filter((run) => run.script.includes('permission-handoff-first'))).toHaveLength(1)
    expect(runs.filter((run) => run.script.includes('permission-handoff-second'))).toHaveLength(
      secondDecision === 'allow' ? 1 : 0
    )
    expect(runs.every((run) => run.status === 'completed')).toBe(true)
    const providerPrompts = await app.readFakeAgentPrompts()
    await testInfo.attach('provider-prompts', {
      body: JSON.stringify(providerPrompts),
      contentType: 'application/json'
    })
    // Session-title generation may use a separate provider Session. Count only this task's
    // original prompt, its two restored decisions and explicit Notebook continuations.
    expect(providerPrompts.filter((entry) => entry.sessionId === initial.id)).toHaveLength(
      secondDecision === 'allow' ? 5 : 4
    )
    await page.screenshot({ path: testInfo.outputPath('permission-handoff-finished.png') })
  })
}

test('keeps a committed Artifact Version when cancelled and immediately followed up', async ({
  app
}) => {
  test.setTimeout(180_000)
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProjectViaUi(page, 'Cancellation publication')
  await submitPromptViaUi(page, 'Publish then wait for cancellation.')
  await expect(
    page.getByText('Artifact published; waiting for cancellation.', { exact: false })
  ).toBeVisible({ timeout: 60_000 })
  const publication = await page
    .getByText('Artifact provenance verified for session', { exact: false })
    .innerText()
  const versionId = publication.match(/version ([^.]+)\./u)?.[1]
  expect(versionId).toBeTruthy()
  await page.getByRole('button', { name: 'Cancel run', exact: true }).click()
  await expect
    .poll(async () =>
      page.evaluate(async () =>
        Boolean((await window.api.sessions.loadAll()).sessions[0].activeRun)
      )
    )
    .toBe(false)
  await expect
    .poll(async () =>
      page.evaluate(async () => (await window.api.sessions.loadAll()).sessions[0].artifacts?.length)
    )
    .toBe(1)
  const before = await page.evaluate(async () => (await window.api.sessions.loadAll()).sessions[0])
  const artifact = before.artifacts![0]
  expect(artifact.versionId).toBe(versionId)
  const owner = before.conversationGraph!.messages.find((message) =>
    message.artifactIds?.includes(artifact.id)
  )!
  expect(owner).toBeDefined()
  await submitPromptViaUi(page, 'Verify interaction follow-up.')
  await expect(page.getByText('Interaction follow-up completed.', { exact: false })).toBeVisible()
  await expect
    .poll(async () =>
      page.evaluate(async () => (await window.api.sessions.loadAll()).sessions[0].status)
    )
    .toBe('idle')
  const after = await page.evaluate(async () => (await window.api.sessions.loadAll()).sessions[0])
  expect(after.artifacts).toEqual(before.artifacts)
  expect(
    after
      .conversationGraph!.messages.filter((message) => message.artifactIds?.includes(artifact.id))
      .map((message) => message.id)
  ).toEqual([owner.id])
  expect(after.activeRun).toBeUndefined()
  expect(after.messages.filter((message) => message.role === 'user')).toHaveLength(2)
})

test('cancels an active provider turn on ordinary quit and resumes it after restart', async ({
  app
}, testInfo) => {
  test.setTimeout(180_000)
  await app.completeOnboarding()
  let page = await app.configureFakeAgent()
  await createProjectViaUi(page, 'Quit active conversation')
  const prompt = 'Hold the turn outcome fixture.'
  await submitPromptViaUi(page, prompt)
  await expect(
    page.getByText('Turn outcome cancellation checkpoint.', { exact: true })
  ).toBeVisible()
  const before = await page.evaluate(async () => (await window.api.sessions.loadAll()).sessions[0])
  expect(before.status).toBe('running')
  expect(before.activeRun).toBeDefined()

  const [restart, quit] = await Promise.allSettled([
    app.restart(),
    page.getByRole('button', { name: 'Quit', exact: true }).click()
  ])
  // Settle both operations before fixture cleanup, even if the window closes before the click.
  if (restart.status === 'rejected') throw restart.reason
  if (quit.status === 'rejected') throw quit.reason
  page = restart.value
  const restored = await page.evaluate(
    async () => (await window.api.sessions.loadAll()).sessions[0]
  )
  await testInfo.attach('active-turn-after-ordinary-quit', {
    body: JSON.stringify(restored),
    contentType: 'application/json'
  })
  expect(restored.id).toBe(before.id)
  expect(restored.activeRun).toBeUndefined()
  expect(restored.messages.find((message) => message.role === 'user')?.turnOutcome).toMatchObject({
    kind: 'cancelled',
    recovery: 'resume'
  })
  await page
    .getByRole('region', { name: 'Recent sessions' })
    .getByRole('button', { name: prompt })
    .click()
  await expect(page.getByText('Turn outcome resumed successfully.', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Resume session', exact: true }).click()
  await expect(page.getByText('Turn outcome resumed successfully.', { exact: true })).toBeVisible()
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.api.sessions.loadAll()).sessions[0]?.status)
    )
    .toBe('idle')
})

test('delivers consecutive live answers to the same Agent turn', async ({ app }) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProjectViaUi(page, 'Monthly analysis')
  await submitPromptViaUi(page, 'Ask which dataset to analyze. Then ask for the period.')
  const composer = page.getByRole('textbox', { name: 'Ask anything' })
  const proceed = page.getByRole('button', { name: 'Continue', exact: true })
  await page.getByText('Dataset Beta', { exact: true }).click()
  await proceed.click()

  const monthly = page.getByRole('radio', { name: 'Monthly' })
  await expect(monthly).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Dataset Beta' })).toHaveCount(0)
  await expect(composer).toBeHidden()
  await page.getByText('Monthly', { exact: true }).click()
  await expect(monthly).toBeChecked()
  await proceed.click()

  await expect(page.getByText('Analyzing dataset beta monthly.')).toBeVisible()
  await expect(monthly).toHaveCount(0)
  await expect(composer).toBeVisible()
  await expect(composer).toBeEditable()
})

test('returns decline to the Agent when a live dataset question is skipped', async ({ app }) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProjectViaUi(page, 'Skip dataset')
  await submitPromptViaUi(page, 'Ask which dataset to analyze.')
  const option = page.getByRole('radio', { name: 'Dataset Beta' })
  await expect(option).toBeVisible()
  await page.getByRole('button', { name: 'Skip', exact: true }).click()

  await expect(page.getByText('Dataset selection: decline.')).toBeVisible()
  await expect(option).toHaveCount(0)
  const composer = page.getByRole('textbox', { name: 'Ask anything' })
  await expect(composer).toBeVisible()
  await expect(composer).toBeEditable()
})
