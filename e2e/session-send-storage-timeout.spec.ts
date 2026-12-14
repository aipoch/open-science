import { expect } from '@playwright/test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ElectronApplication, Locator, Page } from 'playwright'
import type { RendererFailureReport } from '../src/shared/diagnostics'
import type { SendAttemptEvent } from '../src/shared/send-attempt-diagnostics'
import type { PersistedChatSession } from '../src/shared/session-persistence'
import { createProject } from './certification/helpers'
import { submitPromptViaUi } from './fixtures/conversation'
import { test } from './fixtures/electron-app'

test.use({ windowMode: 'hidden' })

const projectA = 'Storage timeout project A'
const projectB = 'Storage timeout project B'
const seedA = 'Previous prompt in A'
const seedB = 'Previous prompt in B'
const promptA = 'Retry the slow save in A'
const promptB = 'Send independently in B'
const attachment = 'timeout-notes.txt'
const markers = [seedA, seedB, promptA, promptB]
const thinking = (page: Page): Locator => page.getByTestId('open-science-thinking-indicator')
const transcript = (page: Page): Locator =>
  page.getByRole('region', { name: 'Conversation', exact: true })
const reply = (page: Page, marker: string): Locator =>
  transcript(page).getByText(`Reply for ${marker}`, { exact: true })

async function openProjectSession(page: Page, name: string, id: string): Promise<void> {
  await page
    .getByRole('region', { name: 'Projects', exact: true })
    .getByRole('button', { name: new RegExp(`^${name}(?:$|[, ])`) })
    .click()
  const row = page.locator(`[data-session-id="${id}"] [data-slot="session-open-button"]`)
  if ((await row.getAttribute('aria-current')) !== 'page') await row.click()
}

type StorageProbe = {
  held: boolean
  released: boolean
  appendIds: string[]
  messageId?: string
  cleanups: number
  sendTrace: SendAttemptEvent[]
}

for (const [phase, stop] of [
  ['earlier-save', undefined],
  ['prepare-prompt', undefined],
  ['append-user', undefined],
  ['append-user', 'after commit'],
  ['prepare-prompt', 'before commit']
] as const) {
  test(`recovers a slow ${phase} acknowledgement${stop ? ` with Stop ${stop}` : ''} across projects without submitting twice`, async ({
    app
  }, testInfo) => {
    const requests: string[] = []
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks).toString()
      if (!JSON.parse(body).stream) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] })
        )
        return
      }
      const marker = markers.reduce(
        (last, value) => (body.lastIndexOf(value) > body.lastIndexOf(last) ? value : last),
        markers[0]
      )
      requests.push(marker)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `Reply for ${marker}` }, finish_reason: null }] })}\n\n`
      )
      response.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
      response.end('data: [DONE]\n\n')
    })
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(0, '127.0.0.1', resolve)
    )
    let releaseWrite: (() => Promise<void>) | undefined
    try {
      let page = await app.completeOnboarding()
      await app.setMainWindowSize(1280, 900)
      await page.evaluate(
        async (baseUrl) => {
          await window.api.settings.setSessionDetailsModel({ configuration: { mode: 'disabled' } })
          const name = 'Local storage timeout provider'
          const state = await window.api.settings.upsertProvider({
            type: 'custom',
            name,
            baseUrl,
            model: 'repro-model',
            key: 'local-fixture',
            apiEndpoints: ['chat-completions'],
            contextWindow: 200_000,
            maxOutputTokens: 4096
          })
          const provider = state.providers.find((item) => item.name === name)!
          await window.api.settings.setActiveProvider({ id: provider.id, model: provider.model! })
        },
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
      )
      await createProject(page, projectA)
      await submitPromptViaUi(page, seedA)
      await expect(reply(page, seedA)).toBeVisible()
      await expect(thinking(page)).toHaveCount(0)
      await page.getByRole('button', { name: 'All projects', exact: true }).click()
      await createProject(page, projectB)
      await submitPromptViaUi(page, seedB)
      await expect(reply(page, seedB)).toBeVisible()
      await expect(thinking(page)).toHaveCount(0)
      const [a, b] = await page.evaluate(
        async (prompts) => {
          const { sessions } = await window.api.sessions.loadAll()
          return prompts.map(
            (prompt) =>
              sessions.find((session) =>
                session.messages.some((item) => item.role === 'user' && item.content === prompt)
              )!.id
          )
        },
        [seedA, seedB]
      )

      const electron = (app as unknown as { application: ElectronApplication }).application
      await electron.evaluate(
        ({ ipcMain }, { sessionId, phase, stop }) => {
          const handlers = (
            ipcMain as unknown as {
              _invokeHandlers: Map<
                string,
                (event: unknown, request: { id?: string }, options?: SaveOptions) => unknown
              >
            }
          )._invokeHandlers
          type SaveOptions = {
            conflictRebaseFields?: string[]
            conversationCommands?: Array<{
              kind: string
              promptMessageId?: string
              message?: { id: string }
            }>
          }
          const channel = 'sessions:save-session'
          const original = handlers.get(channel)!
          const gate = Promise.withResolvers<void>()
          const state: StorageProbe = {
            held: false,
            released: false,
            appendIds: [],
            cleanups: 0,
            sendTrace: []
          }
          Object.assign(globalThis, { sendStorageFixture: { state, release: gate.resolve } })
          ipcMain.on('diagnostics:renderer-failure', (_, report: RendererFailureReport) => {
            const send = report.sendAttempt
            if (send?.sessionId === sessionId) state.sendTrace.push(send)
          })
          const delayAcknowledgement = async (): Promise<void> => {
            state.held = true
            await gate.promise
            state.released = true
          }
          const pin = handlers.get('sessions:set-pinned')!
          handlers.set('sessions:set-pinned', async (...args) => {
            const result = await pin(...args)
            if (
              phase === 'earlier-save' &&
              Reflect.get(args[1], 'sessionId') === sessionId &&
              !state.held
            )
              await delayAcknowledgement()
            return result
          })
          handlers.set(channel, async (event, request, options) => {
            const commands = request.id === sessionId ? (options?.conversationCommands ?? []) : []
            for (const command of commands) {
              if (command.kind === 'prepare-prompt') state.messageId ??= command.promptMessageId
              if (command.kind === 'append-user' && command.message)
                state.appendIds.push(command.message.id)
            }
            const matches = commands.some((command) => command.kind === phase)
            if (stop === 'before commit' && matches && !state.held) {
              state.held = true
              await gate.promise
              try {
                return await original(event, request, options)
              } finally {
                state.released = true
              }
            }
            const result = await original(event, request, options)
            if (commands.some((command) => command.kind === 'rollback-prompt')) state.cleanups += 1
            // Delay the database acknowledgement so the message can be durable while the sender still awaits confirmation.
            if (
              !state.held &&
              request.id === sessionId &&
              (matches ||
                (phase === 'earlier-save' && options?.conflictRebaseFields?.includes('pinned')))
            )
              await delayAcknowledgement()
            return result
          })
        },
        { sessionId: a, phase, stop }
      )
      releaseWrite = () =>
        electron.evaluate(() => {
          const target = globalThis as unknown as { sendStorageFixture: { release: () => void } }
          target.sendStorageFixture.release()
        })
      const probe = (): Promise<StorageProbe> =>
        electron.evaluate(
          () =>
            (
              globalThis as unknown as {
                sendStorageFixture: { state: StorageProbe }
              }
            ).sendStorageFixture.state
        )
      const persisted = (): Promise<
        Array<{ id: string; outcome: string | undefined; attachments: string[] | undefined }>
      > =>
        page.evaluate(
          async ({ id, content }) => {
            const session = (await window.api.sessions.loadAll()).sessions.find(
              (item) => item.id === id
            )!
            return session.messages
              .filter((item) => item.role === 'user' && item.content.includes(content))
              .map(({ id, turnOutcome, uploads }) => ({
                id,
                outcome: turnOutcome?.kind,
                attachments: uploads?.map(({ name }) => name)
              }))
          },
          { id: a, content: promptA }
        )

      await page.getByRole('button', { name: 'All projects', exact: true }).click()
      await openProjectSession(page, projectA, a)
      await page.locator('input[type="file"][multiple]').setInputFiles({
        name: attachment,
        mimeType: 'text/plain',
        buffer: Buffer.from('Retain this attachment on retry.')
      })
      await expect(page.getByText(attachment, { exact: true })).toBeVisible()
      if (phase === 'earlier-save') {
        await page.getByRole('button', { name: `Open actions for ${seedA}`, exact: true }).click()
        await page.getByRole('menuitem', { name: 'Pin', exact: true }).click()
        await expect.poll(async () => (await probe()).held).toBe(true)
      }
      await submitPromptViaUi(page, promptA)
      await expect.poll(async () => (await probe()).held).toBe(true)
      expect(await persisted()).toHaveLength(phase === 'append-user' ? 1 : 0)

      await page.getByRole('button', { name: 'All projects', exact: true }).click()
      await openProjectSession(page, projectB, b)
      await submitPromptViaUi(page, promptB)
      await expect(reply(page, promptB)).toBeVisible()
      expect((await probe()).released).toBe(false)
      expect(requests.filter((marker) => marker === promptA)).toHaveLength(0)

      const operation =
        phase === 'earlier-save'
          ? 'flush-before-send'
          : phase === 'append-user'
            ? 'flush-before-dispatch'
            : phase
      await expect
        .poll(
          async () =>
            (await probe()).sendTrace.some(
              (event) => event.phase === operation && event.result === 'slow'
            ),
          { timeout: 30_000 }
        )
        .toBe(true)
      const storageStatus = page
        .getByRole('status')
        .filter({ hasText: 'Checking conversation storage…' })
      await expect(storageStatus).toHaveCount(0)
      await page.getByRole('button', { name: 'All projects', exact: true }).click()
      await openProjectSession(page, projectA, a)
      await expect(storageStatus).toBeVisible()
      await expect(page.getByTestId('composer-running-control-slot')).toBeVisible()
      await expect(page.getByRole('heading', { name: 'Message not sent' })).toHaveCount(0)
      expect(requests.filter((marker) => marker === promptA)).toHaveLength(0)
      if (stop) {
        await page.getByRole('button', { name: 'Cancel run' }).click()
        await expect(storageStatus).toHaveCount(0)
        await expect(page.getByRole('textbox', { name: 'Ask anything' })).toHaveText(promptA)
        await expect.poll(async () => (await probe()).cleanups).toBeGreaterThan(0)
        expect((await probe()).released).toBe(false)
        await page.getByRole('button', { name: 'Send message', exact: true }).click()
        await expect(reply(page, promptA)).toBeVisible()
        expect((await probe()).released).toBe(false)
        if (stop === 'after commit') {
          await page.screenshot({ path: testInfo.outputPath('resent-before-original-ack.png') })
        }
        await releaseWrite()
        await expect.poll(async () => (await probe()).released).toBe(true)
        expect(await persisted()).toEqual([
          { id: expect.any(String), outcome: 'completed', attachments: [attachment] }
        ])
        expect(requests.filter((marker) => marker === promptA)).toHaveLength(1)
        return
      }
      await releaseWrite()
      await expect(reply(page, promptA)).toBeVisible()
      await expect(storageStatus).toHaveCount(0)
      const { messageId, appendIds, sendTrace, cleanups } = await probe()
      expect(cleanups).toBe(0)
      expect([...new Set(appendIds)]).toEqual([messageId])
      const slow = sendTrace.find((event) => event.phase === operation && event.result === 'slow')
      expect(slow).toMatchObject({ promptMessageId: messageId })
      expect(sendTrace).toContainEqual(
        expect.objectContaining({
          sendAttemptId: slow!.sendAttemptId,
          phase: operation,
          result: 'completed'
        })
      )
      expect(sendTrace).not.toContainEqual(
        expect.objectContaining({
          sendAttemptId: slow!.sendAttemptId,
          phase: operation,
          result: 'timed-out'
        })
      )
      await expect
        .poll(persisted)
        .toEqual([{ id: messageId, outcome: 'completed', attachments: [attachment] }])
      expect(requests.filter((marker) => marker === promptA)).toHaveLength(1)
      if (phase === 'earlier-save') {
        page = await app.restart()
        await openProjectSession(page, projectA, a)
        await expect(reply(page, promptA)).toBeVisible()
        await expect(page.getByRole('heading', { name: 'Message not sent' })).toHaveCount(0)
        await expect
          .poll(persisted)
          .toEqual([{ id: messageId, outcome: 'completed', attachments: [attachment] }])
      }
    } finally {
      await releaseWrite?.().catch(() => undefined)
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
}

test('keeps the first send in progress until its seed acknowledgement arrives', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1280, 900)
  const projectId = await createProject(page, 'First conversation')
  const electron = (app as unknown as { application: ElectronApplication }).application
  await electron.evaluate(({ ipcMain }, id) => {
    const handlers = Reflect.get(ipcMain, '_invokeHandlers') as Map<
      string,
      (...args: unknown[]) => Promise<unknown>
    >
    const channel = 'sessions:save-session'
    const save = handlers.get(channel)!
    const gate = Promise.withResolvers<void>()
    Reflect.set(globalThis, 'releaseFirstSessionSave', gate.resolve)
    ipcMain.on('diagnostics:renderer-failure', (_, report: RendererFailureReport) => {
      if (report.sendAttempt?.phase === 'save-session' && report.sendAttempt.result === 'slow')
        Reflect.set(globalThis, 'observedSlowSeed', true)
    })
    handlers.set(channel, async (...args) => {
      if ((args[1] as { projectId: string }).projectId !== id) return save(...args)
      handlers.set(channel, save)
      const result = await save(...args)
      await gate.promise
      return result
    })
  }, projectId)
  const release = (): Promise<void> =>
    electron.evaluate(() => {
      Reflect.get(globalThis, 'releaseFirstSessionSave')()
    })
  const text = 'Summarize the deterministic fixture.'
  try {
    await submitPromptViaUi(page, text)
    await page.evaluate(() => window.api.locale.setPreference({ preference: 'zh-Hans' }))
    await expect
      .poll(() => electron.evaluate(() => Boolean(Reflect.get(globalThis, 'observedSlowSeed'))), {
        timeout: 30_000
      })
      .toBe(true)
    await expect(page.getByTestId('composer-running-control-slot')).toBeVisible()
    await expect(page.getByRole('heading', { name: '消息未发送' })).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('first-send-waiting.png') })
    await release()
    await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
    await expect(
      transcript(page).getByText('Deterministic reply: Summarize the deterministic fixture.', {
        exact: true
      })
    ).toBeVisible()
    const messages = await page.evaluate(
      async (id) =>
        (await window.api.sessions.loadAll()).sessions
          .filter((session) => session.projectId === id)
          .flatMap((session) =>
            session.messages
              .filter((message) => message.role === 'user')
              .map((message) => message.content)
          ),
      projectId
    )
    expect(messages).toEqual([text])
  } finally {
    await release()
  }
})

test('continues sending after retrying a refused prompt preparation', async ({ app }) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await page.evaluate(() =>
    window.api.settings.setSessionDetailsModel({ configuration: { mode: 'disabled' } })
  )
  const projectId = await createProject(page, 'Prompt preparation retry')
  const first = 'Summarize the deterministic fixture.'
  await submitPromptViaUi(page, first)
  const output = transcript(page).getByText(`Deterministic reply: ${first}`, { exact: true })
  await expect(output).toHaveCount(1)
  const sessionId = await page.evaluate(async (projectId) => {
    const { sessions } = await window.api.sessions.loadAll()
    return sessions.find((session) => session.projectId === projectId)!.id
  }, projectId)
  const read = (): Promise<PersistedChatSession | undefined> =>
    page.evaluate((scope) => window.api.sessions.loadOne(scope), { projectId, sessionId })
  await expect.poll(async () => (await read())?.status).toBe('idle')
  const electron = (app as unknown as { application: ElectronApplication }).application
  await electron.evaluate(({ ipcMain }, id) => {
    const handlers = Reflect.get(ipcMain, '_invokeHandlers') as Map<
      string,
      (...args: unknown[]) => unknown
    >
    const channel = 'sessions:save-session'
    const save = handlers.get(channel)!
    handlers.set(channel, (...args) => {
      const options = args[2] as { conversationCommands?: { kind: string }[] } | undefined
      if (
        (args[1] as { id: string }).id === id &&
        options?.conversationCommands?.some(({ kind }) => kind === 'prepare-prompt')
      ) {
        handlers.set(channel, save)
        return {
          ok: false,
          error: { code: 'payload-capacity-busy', message: 'Fixture refused prompt preparation.' }
        }
      }
      return save(...args)
    })
  }, sessionId)
  await submitPromptViaUi(page, 'Refused second prompt.')
  const alert = page.getByTestId('composer-notice-slot').filter({
    hasText: 'Conversation storage needs attention'
  })
  await expect(alert).toBeVisible()
  expect((await read())?.promptPreparation).toBeUndefined()
  await alert.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(alert).toHaveCount(0)
  const third = 'Continue after retrying storage.'
  await submitPromptViaUi(page, third)
  await expect
    .poll(async () => {
      const session = await read()
      return session?.status === 'idle' && !session.promptPreparation
        ? session.messages.map(({ role, content }) => [role, content])
        : undefined
    })
    .toEqual([
      ['user', first],
      ['agent', `Deterministic reply: ${first}`],
      ['user', third],
      ['agent', `Deterministic reply: ${first}`]
    ])
  expect(await app.readFakeAgentPrompts()).toHaveLength(2)
})
