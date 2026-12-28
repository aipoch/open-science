/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { expect, type Page } from '@playwright/test'
import { PDFDocument } from 'pdf-lib'
import { literatureItemInputSchema } from '@aipoch/literature-library/contracts'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from './fixtures/electron-app'
import { createProject } from './certification/helpers'
import { capabilityHost, lastUser } from './fixtures/capability-host'
import { submitPromptViaUi } from './fixtures/conversation'

async function configureOpenCodeSkill(page: Page, secret: string) {
  await page.evaluate(async (body) => {
    // A fresh desktop profile intentionally grants skill loading globally. Remove only that
    // fixture grant so a Session decision can actually be observed for each conversation.
    const { grants } = await window.api.permissions.list()
    const skillGrant = grants.find(
      (g) => g.capabilityKind === 'skill_operation' && g.scopeKind === 'global'
    )
    if (!skillGrant) throw new Error('Expected the default skill grant in this fixture')
    await window.api.permissions.revoke({
      grants: [{ id: skillGrant.id, revision: skillGrant.revision }]
    })
    const skills = await window.api.settings.createSkill({
      name: 'desktop-pair-skill',
      description: 'Display the test procedure.',
      body
    })
    const skill = skills.find((s) => s.name === 'desktop-pair-skill')!
    if (!skill.enabled) await window.api.settings.setSkillEnabled({ id: skill.id, enabled: true })
    await window.api.settings.detectOpencode()
    await window.api.settings.setAgentFramework({ id: 'opencode' })
  }, secret)
}

function sample(root: number) {
  const script = [
    '$all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine)',
    '$parents = @{}',
    'foreach($item in $all) { $parents[[int]$item.ProcessId] = [int]$item.ParentProcessId }',
    '$rows = @(foreach ($item in $all) {',
    'if ($item.Name -notmatch "^opencode\\.exe$" -or $item.CommandLine -notlike "*acp*") { continue }',
    '$p = [int]$item.ProcessId',
    'while($p -and $p -ne ' + root + ' -and $parents[$p] -ne $p) { $p = $parents[$p] }',
    'if ($p -eq ' +
      root +
      ') { Get-Process -Id $item.ProcessId | Select-Object Id,WorkingSet64,PrivateMemorySize64 }',
    '})',
    'ConvertTo-Json -Compress -InputObject $rows'
  ].join('\n')
  return JSON.parse(
    execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' })
  ) as Array<{ Id: number; WorkingSet64: number; PrivateMemorySize64: number }>
}

test('OpenCode desktop siblings isolate native skill and Notebook approvals during cancellation', async ({
  app
}) => {
  test.skip(
    process.platform !== 'win32' || process.env.OPEN_SCIENCE_TEST_OPENCODE_DESKTOP !== '1',
    'Uses a real OpenCode executable with desktop tool support.'
  )
  test.setTimeout(180_000)
  const issued = new Map<string, number>()
  const secret = 'DESKTOP_SKILL_BODY_8759'
  const skillResults = new Map<string, boolean>()
  const code = (label: string) => 'eval("console.log(\'APPROVED_' + label + '\')")'
  const hold = (label: string) =>
    'var who="' +
    label +
    '";var fs=require("node:fs");fs.writeFileSync("entered.txt",who);while(!fs.existsSync("continue.txt")) await new Promise(r=>setTimeout(r,80));console.log("FINISH_"+who)'
  const host = await capabilityHost(app, (body) => {
    if (!body.tools?.length) return 'Session title'
    // Notebook can append a tool-result reminder as a user message before the final reply.
    const marker = body.messages
      .filter((message) => message.role === 'user')
      .map(
        (message) =>
          JSON.stringify(message.content).match(/DESKTOP_PAIR_(B_BOOK|B_HOLD|NEXT|A|B)/)?.[1]
      )
      .findLast((value) => value !== undefined)
    if (!marker) return 'Done'
    const step = issued.get(marker) ?? 0
    issued.set(marker, step + 1)
    if (marker === 'B_BOOK')
      return step === 0
        ? { tool: 'open_science_notebook_repl_execute', args: { code: code('B') } }
        : 'BOOK_DENIED_B'
    if (marker === 'B_HOLD')
      return step === 0
        ? {
            tool: 'open_science_notebook_repl_execute',
            args: { code: hold('B'), timeoutMs: 100000 }
          }
        : 'TURN_DONE_B'
    if (marker === 'B' && step > 0) {
      skillResults.set(
        'B',
        body.messages
          .filter((m) => m.role === 'tool')
          .some((m) => JSON.stringify(m.content).includes(secret))
      )
      return 'SKILL_DENIED_B'
    }
    if (marker === 'NEXT') {
      if (step === 0) return { tool: 'skill', args: { name: 'desktop-pair-skill' } }
      if (step === 1) {
        skillResults.set(
          'NEXT',
          body.messages
            .filter((m) => m.role === 'tool')
            .some((m) => JSON.stringify(m.content).includes(secret))
        )
        return {
          tool: 'open_science_notebook_repl_execute',
          args: { code: 'console.log("SURVIVED_"+who)' }
        }
      }
      return 'FOLLOWUP_DONE'
    }
    if (step === 0) return { tool: 'skill', args: { name: 'desktop-pair-skill' } }
    if (step === 1) {
      skillResults.set(
        marker,
        body.messages
          .filter((m) => m.role === 'tool')
          .some((m) => JSON.stringify(m.content).includes(secret))
      )
      return { tool: 'open_science_notebook_repl_execute', args: { code: code(marker) } }
    }
    if (step === 2)
      return {
        tool: 'open_science_notebook_repl_execute',
        args: { code: hold(marker), timeoutMs: 100000 }
      }
    return 'TURN_DONE_' + marker
  })
  const { page } = host
  try {
    await configureOpenCodeSkill(page, secret)
    const project = await createProject(page, 'OpenCode desktop approvals')
    await submitPromptViaUi(page, 'DESKTOP_PAIR_A')
    const pending = () =>
      page.evaluate(async () => (await window.api.acp.getState()).pendingPermissions)
    await expect.poll(async () => (await pending()).length).toBe(1)
    const a = (await pending())[0].sessionId
    await page
      .getByRole('navigation', { name: 'Sessions' })
      .getByRole('button', { name: 'New', exact: true })
      .click()
    await submitPromptViaUi(page, 'DESKTOP_PAIR_B')
    await expect.poll(async () => (await pending()).length).toBe(2)
    const b = (await pending()).find((p) => p.sessionId !== a)!.sessionId
    const decide = async (id: string, allow: boolean, remember = false) => {
      const request = (await pending()).find((p) => p.sessionId === id)!
      const option = request.options.find((o) =>
        remember
          ? o.scope === 'session' && o.kind.startsWith('allow')
          : o.kind === (allow ? 'allow_once' : 'reject_once')
      )!
      await page.evaluate((input) => window.api.acp.respondToPermission(input), {
        requestId: request.requestId,
        optionId: option.optionId
      })
    }
    expect((await pending()).map((p) => p.title)).toEqual(['skill', 'skill'])
    await Promise.all([decide(a, true, true), decide(b, false)])
    await expect.poll(() => skillResults.get('A')).toBe(true)
    const stoppedB = () =>
      expect
        .poll(() =>
          page.evaluate(
            async (id) => !(await window.api.acp.getState()).promptInFlightSessionIds.includes(id),
            b
          )
        )
        .toBe(true)
    await stoppedB()
    expect(
      host.requests
        .filter((r) => lastUser(r).includes('DESKTOP_PAIR_B'))
        .some((r) =>
          r.messages.some((m) => m.role === 'tool' && JSON.stringify(m.content).includes(secret))
        )
    ).toBe(false)
    await submitPromptViaUi(page, 'DESKTOP_PAIR_B_BOOK')
    await expect
      .poll(
        async () => (await pending()).filter((p) => JSON.stringify(p).includes('APPROVED_')).length
      )
      .toBe(2)
    for (const [id, label] of [
      [a, 'A'],
      [b, 'B']
    ])
      expect(JSON.stringify((await pending()).find((p) => p.sessionId === id))).toContain(
        'APPROVED_' + label
      )
    await Promise.all([decide(a, true), decide(b, false)])
    await stoppedB()
    await submitPromptViaUi(page, 'DESKTOP_PAIR_B_HOLD')
    const data = await page.evaluate(async () => (await window.api.storage.getInfo()).dataRoot)
    const dir = (id: string) => join(data, 'notebooks', project, id, 'data')
    await expect
      .poll(
        async () => {
          for (const p of await pending()) {
            // Only approve the two explicitly requested long-running cells.
            if (JSON.stringify(p).includes('entered.txt')) await decide(p.sessionId, true)
          }
          return [a, b].every((id) => existsSync(join(dir(id), 'entered.txt')))
        },
        { timeout: 35000 }
      )
      .toBe(true)
    expect(
      await Promise.all([a, b].map((id) => readFile(join(dir(id), 'entered.txt'), 'utf8')))
    ).toEqual(['A', 'B'])
    const processes = sample((await app.captureProcessState()).pid)
    await writeFile(
      test.info().outputPath('opencode-active-notebooks.json'),
      JSON.stringify(processes)
    )
    await test.info().attach('opencode-active-notebooks.json', {
      body: JSON.stringify(processes),
      contentType: 'application/json'
    })
    expect(processes).toHaveLength(Number(process.env.OPEN_SCIENCE_TEST_OPENCODE_PROCESSES ?? 1))
    await page.evaluate((sessionId) => window.api.acp.cancel({ sessionId }), a)
    await writeFile(join(dir(b), 'continue.txt'), 'go')
    const read = (id: string) => app.readNotebookFixtureRuns(project, id)
    await expect
      .poll(async () => (await read(a)).find((r) => r.script.includes('entered.txt'))?.status)
      .toBe('cancelled')
    await expect
      .poll(async () => (await read(b)).some((r) => r.text.stdout.includes('FINISH_B')))
      .toBe(true)
    const approved = (await read(a)).find((r) => r.script === code('A'))
    const denied = (await read(b)).find((r) => r.script === code('B'))
    expect(approved?.text.stdout).toContain('APPROVED_A')
    expect(denied?.kernelDispatched).toBe(false)
    expect(approved?.executionInvocationId).toBeTruthy()
    expect(denied?.executionInvocationId).toBeTruthy()
    expect(approved?.executionInvocationId).not.toBe(denied?.executionInvocationId)
    await expect(page.getByText('TURN_DONE_B', { exact: true })).toBeVisible()
    await submitPromptViaUi(page, 'DESKTOP_PAIR_NEXT')
    await expect
      .poll(async () => (await pending()).some((p) => p.sessionId === b && p.title === 'skill'))
      .toBe(true)
    await decide(b, true)
    await expect.poll(() => skillResults.get('NEXT')).toBe(true)
    await expect
      .poll(async () => {
        for (const p of await pending())
          if (p.sessionId === b && JSON.stringify(p).includes('SURVIVED_')) await decide(b, true)
        return (await read(b)).some((r) => r.text.stdout.includes('SURVIVED_B'))
      })
      .toBe(true)
    await expect(page.getByText('FOLLOWUP_DONE', { exact: true })).toBeVisible()
    await stoppedB()
  } finally {
    await host.close()
  }
})

for (const change of ['enable upload', 'disable', 'enable library'] as const) {
  const enable = change !== 'disable'
  test(`OpenCode desktop Literature ${change} moves only the edited Session`, async ({ app }) => {
    test.skip(
      process.platform !== 'win32' || process.env.OPEN_SCIENCE_TEST_OPENCODE_DESKTOP !== '1'
    )
    test.setTimeout(180_000)
    const secret = 'MIGRATION_SKILL_BODY_1392'
    const history = 'ORIGINAL_ASSISTANT_HISTORY_7124'
    const hold =
      'var who="B";var fs=require("node:fs");fs.writeFileSync("entered.txt",who);while(!fs.existsSync("continue.txt")) await new Promise(r=>setTimeout(r,80));console.log("FINISH_"+who)'
    const isolatedCell = 'eval(\'console.log("A_KERNEL_"+typeof who)\')'
    const deniedCell = 'eval(\'console.log("B_KERNEL_"+who)\')'
    const issued = new Map<string, number>()
    const catalog = new Map<string, boolean>()
    const sawSecret = new Map<string, boolean>()
    let keptHistory = false
    const host = await capabilityHost(app, (body) => {
      if (!body.tools?.length) return 'Session title'
      const turn = body.messages
        .filter((m) => m.role === 'user')
        .map(
          (m) => JSON.stringify(m.content).match(/MIGRATE_(SEED|HOLD|FOLLOW|CHECK|NOTEBOOK)/)?.[1]
        )
        .findLast(Boolean)
      if (!turn) return 'Done'
      const step = issued.get(turn) ?? 0
      issued.set(turn, step + 1)
      catalog.set(
        turn,
        body.tools.some((t) => t.function.name.endsWith('_read_document'))
      )
      if (turn === 'SEED') return history
      if (turn === 'NOTEBOOK')
        return step === 0
          ? { tool: 'open_science_notebook_repl_execute', args: { code: deniedCell } }
          : 'NOTEBOOK_DENIED_B'
      if (turn === 'HOLD')
        return step === 0
          ? { tool: 'open_science_notebook_repl_execute', args: { code: hold, timeoutMs: 120000 } }
          : 'B_FINISHED_OLD_TURN'
      if (turn === 'FOLLOW' && step === 0)
        keptHistory = body.messages.some(
          (m) => m.role === 'assistant' && JSON.stringify(m.content).includes(history)
        )
      if (step === 0) return { tool: 'skill', args: { name: 'desktop-pair-skill' } }
      sawSecret.set(
        turn,
        body.messages.some((m) => m.role === 'tool' && JSON.stringify(m.content).includes(secret))
      )
      if (turn === 'FOLLOW' && step === 1)
        return { tool: 'open_science_notebook_repl_execute', args: { code: isolatedCell } }
      return turn === 'FOLLOW' ? 'A_FINISHED_NEW_TURN' : 'B_FINISHED_CHECK'
    })
    const { page } = host
    try {
      await configureOpenCodeSkill(page, secret)
      const project = await createProject(page, 'OpenCode Literature migration')
      const pdf = await PDFDocument.create()
      for (const label of ['First page', 'Second page']) pdf.addPage().drawText(label)
      const buffer = Buffer.from(await pdf.save())
      const attach = async () => {
        await page
          .locator('input[type="file"][multiple]')
          .setInputFiles({ name: 'paper.pdf', mimeType: 'application/pdf', buffer })
        await expect(
          page.getByTestId('automatic-reading-suggestion').getByRole('status')
        ).toHaveText('Link on send')
      }
      const state = () => page.evaluate(() => window.api.acp.getState())
      const decide = async (id: string, marker: string, allow: boolean, remember = false) => {
        const get = async () =>
          (await state()).pendingPermissions.find(
            (p) => p.sessionId === id && JSON.stringify(p).includes(marker)
          )
        await expect.poll(async () => Boolean(await get()), { timeout: 30000 }).toBe(true)
        const req = (await get())!
        const option = req.options.find((o) =>
          remember
            ? o.scope === 'session' && o.kind.startsWith('allow')
            : o.kind === (allow ? 'allow_once' : 'reject_once')
        )!
        await page.evaluate((input) => window.api.acp.respondToPermission(input), {
          requestId: req.requestId,
          optionId: option.optionId
        })
      }
      const open = async (id: string) => {
        await page.locator(`[data-session-id="${id}"] [data-slot="session-open-button"]`).click()
      }
      if (change !== 'enable library') await attach()
      if (change === 'enable upload')
        await page.getByRole('button', { name: 'Keep as attachments' }).click()
      await submitPromptViaUi(page, 'MIGRATE_SEED')
      await expect(page.getByText(history, { exact: true })).toBeVisible({ timeout: 30000 })
      const [a] = (await state()).sessionIds
      expect(catalog.get('SEED')).toBe(!enable)
      await page
        .getByRole('navigation', { name: 'Sessions' })
        .getByRole('button', { name: 'New', exact: true })
        .click()
      if (!enable) await attach()
      await submitPromptViaUi(page, 'MIGRATE_HOLD')
      await expect.poll(async () => (await state()).sessionIds.length, { timeout: 30000 }).toBe(2)
      const b = (await state()).sessionIds.find((id) => id !== a)!
      const data = await page.evaluate(async () => (await window.api.storage.getInfo()).dataRoot)
      const dir = (id: string) => join(data, 'notebooks', project, id, 'data')
      await expect
        .poll(
          async () => {
            if (
              (await state()).pendingPermissions.some(
                (p) => p.sessionId === b && JSON.stringify(p).includes('entered.txt')
              )
            )
              await decide(b, 'entered.txt', true)
            return existsSync(join(dir(b), 'entered.txt'))
          },
          { timeout: 30000 }
        )
        .toBe(true)
      const root = (await app.captureProcessState()).pid
      const before = sample(root)
      expect(before).toHaveLength(1)
      expect(catalog.get('HOLD')).toBe(!enable)

      await open(a)
      if (enable) {
        const library =
          change === 'enable library'
            ? await test.step('Import a Library PDF', () =>
                page.evaluate(
                  async ({ bytes, item }) => {
                    const created = await window.api.literature.transact({
                      kind: 'create-item',
                      item
                    })
                    const transferId = crypto.randomUUID()
                    const chunk = new Uint8Array(bytes)
                    await window.api.uploads.beginTransfer({
                      transferId,
                      name: 'paper.pdf',
                      mimeType: 'application/pdf',
                      size: chunk.length
                    })
                    await window.api.uploads.appendTransfer({ transferId, offset: 0, chunk })
                    const attachment = await window.api.uploads.finishTransfer({ transferId })
                    const imported = await window.api.literature.importPdf({
                      itemId: created.id,
                      attachment
                    })
                    const file = imported.item.attachments[0]
                    return {
                      sourceKind: 'literature-attachment-version' as const,
                      sourceFileId: file.id,
                      sourceVersionId: file.versions[0].id
                    }
                  },
                  {
                    bytes: [...buffer],
                    item: literatureItemInputSchema.parse({
                      itemType: 'journalArticle',
                      title: 'Migration paper'
                    })
                  }
                ))
            : undefined
        await page.evaluate(
          async ({ projectId, sessionId, library }) => {
            const session = await window.api.sessions.loadOne({ projectId, sessionId })
            const file = session?.messages
              .flatMap((m) => m.uploads ?? [])
              .find((f) => f.originalName === 'paper.pdf')
            const source =
              library ??
              (file?.versionId && {
                sourceKind: 'upload-version' as const,
                sourceFileId: file.id,
                sourceVersionId: file.versionId
              })
            if (!source) throw new Error('The test requires a versioned PDF source.')
            const context = await window.api.sessions.linkPdfContext({
              projectId,
              sessionId,
              expectedRevision: session?.runtimeContext?.revision ?? 0,
              sources: [source]
            })
            if (context.pdfContext?.bindings.length !== 1)
              throw new Error('The PDF was not linked.')
          },
          { projectId: project, sessionId: a, library }
        )
      } else {
        const remove = page.getByRole('button', {
          name: 'Remove PDF context paper.pdf',
          exact: true
        })
        await remove.click()
        await expect(remove).toHaveCount(0)
      }
      await submitPromptViaUi(page, 'MIGRATE_FOLLOW')
      await decide(a, 'skill', true, true)
      await decide(a, 'A_KERNEL_', true)
      await expect
        .poll(async () =>
          (await app.readNotebookFixtureRuns(project, a)).some((r) =>
            r.text.stdout.includes('A_KERNEL_undefined')
          )
        )
        .toBe(true)
      await expect(page.getByText('A_FINISHED_NEW_TURN', { exact: true })).toBeVisible()
      expect(keptHistory).toBe(true)
      expect(catalog.get('FOLLOW')).toBe(enable)
      expect(sawSecret.get('FOLLOW')).toBe(true)
      const after = sample(root)
      expect(after).toHaveLength(2)
      expect(after.map((p) => p.Id)).toContain(before[0].Id)
      expect((await state()).promptInFlightSessionIds).toContain(b)
      await writeFile(join(dir(b), 'continue.txt'), 'go')
      await open(b)
      await expect(page.getByText('B_FINISHED_OLD_TURN', { exact: true })).toBeVisible({
        timeout: 30000
      })
      expect(
        (await app.readNotebookFixtureRuns(project, b)).some((r) =>
          r.text.stdout.includes('FINISH_B')
        )
      ).toBe(true)
      expect(existsSync(join(dir(a), 'entered.txt'))).toBe(false)
      await submitPromptViaUi(page, 'MIGRATE_CHECK')
      await decide(b, 'skill', false)
      await expect
        .poll(async () => (await state()).promptInFlightSessionIds.includes(b))
        .toBe(false)
      expect(catalog.get('CHECK')).toBe(!enable)
      expect(sawSecret.get('CHECK') ?? false).toBe(false)
      await submitPromptViaUi(page, 'MIGRATE_NOTEBOOK')
      await decide(b, 'B_KERNEL_', false)
      await expect
        .poll(
          async () =>
            (await app.readNotebookFixtureRuns(project, b)).find((r) => r.script === deniedCell)
              ?.kernelDispatched
        )
        .toBe(false)
      const evidence = {
        before,
        after,
        keptHistory,
        catalog: Object.fromEntries(catalog),
        a,
        b,
        skillBodyAvailableToA: sawSecret.get('FOLLOW'),
        skillBodyAvailableToB: sawSecret.get('CHECK') ?? false,
        notebookOutputA: 'A_KERNEL_undefined',
        notebookOutputB: 'FINISH_B',
        rejectedCellDispatched: false
      }
      await writeFile(
        test.info().outputPath('literature-migration.json'),
        JSON.stringify(evidence, null, 2)
      )
    } finally {
      await host.close()
    }
  })
}

test('OpenCode Side chats share a restricted process and recover their own transcripts', async ({
  app
}) => {
  test.skip(process.platform !== 'win32' || process.env.OPEN_SCIENCE_TEST_OPENCODE_DESKTOP !== '1')
  test.setTimeout(240_000)
  const histories = new Map<string, string>()
  const models = new Map<string, string | undefined>()
  const catalogs = new Map<string, string[]>()
  const host = await capabilityHost(app, (body) => {
    if (!body.tools?.length) return 'Session title'
    const tag = body.messages
      .filter((m) => m.role === 'user')
      .flatMap((m) => [
        ...JSON.stringify(m.content).matchAll(
          /PAIRCHAT_(MAIN|STARTA|STARTB|RESUMEA|RESUMEB|SWITCHA|NEXTB)/g
        )
      ])
      .at(-1)?.[1]
    if (!tag) return 'OK'
    histories.set(tag, JSON.stringify(body.messages))
    catalogs.set(
      tag,
      body.tools.map((t) => t.function.name)
    )
    models.set(tag, body.model)
    return 'REPLY_' + tag
  })
  const { page } = host
  try {
    const second = await page.evaluate(async () => {
      const api = window.api.settings
      const s = await api.getSettings()
      const first = s.providers.find((p) => p.id === s.activeProviderId)!
      const updated = await api.upsertProvider({
        type: 'custom',
        name: 'Side chat alternate',
        baseUrl: first.baseUrl!,
        model: 'side-alternate',
        key: 'fixture',
        apiEndpoints: ['chat-completions'],
        supportsImageInput: true,
        contextWindow: 200000,
        maxOutputTokens: 4096
      })
      await api.setActiveProvider({ id: first.id, model: first.model! })
      await api.detectOpencode()
      await api.setAgentFramework({ id: 'opencode' })
      return updated.providers.find((p) => p.name === 'Side chat alternate')!.id
    })
    const projectId = await createProject(page, 'Side chat process lifecycle')
    await submitPromptViaUi(page, 'PAIRCHAT_MAIN')
    await expect(page.getByText('REPLY_MAIN', { exact: true })).toBeVisible({ timeout: 60000 })
    const [parentSessionId] = await page.evaluate(
      async () => (await window.api.acp.getState()).sessionIds
    )
    const root = (await app.captureProcessState()).pid
    const primary = sample(root)
    expect(primary).toHaveLength(1)
    const [a, b] = await page.evaluate(
      async ({ parentSessionId, projectId }) =>
        Promise.all(
          ['A', 'B'].map(async (suffix) => {
            const result = await window.api.sideChat.start({
              projectId,
              parentSessionId,
              text: 'PAIRCHAT_START' + suffix
            })
            return result.sideSessionId
          })
        ),
      { parentSessionId, projectId }
    )
    const chats = () => page.evaluate(async () => (await window.api.sideChat.list()).chats)
    const done = async (id: string, tag: string) => {
      await expect
        .poll(
          async () => {
            const chat = (await chats()).find((c) => c.sideSessionId === id)
            return !chat?.running &&
              chat?.entries.some((e) => e.kind === 'message' && e.text.includes('REPLY_' + tag))
              ? 'ok'
              : (chat?.error ?? (chat?.running ? 'waiting' : JSON.stringify(chat?.entries)))
          },
          { timeout: 45000 }
        )
        .toBe('ok')
      expect(catalogs.get(tag)).toEqual(['open_science_host_message_send_message'])
    }
    await Promise.all([done(a, 'STARTA'), done(b, 'STARTB')])
    const started = sample(root)
    expect(started).toHaveLength(2)
    expect(started.map((p) => p.Id)).toContain(primary[0].Id)
    // Limit the crash to the new OpenCode child of this test's isolated Electron tree.
    const side = started.find((p) => p.Id !== primary[0].Id)!
    process.kill(side.Id)
    await expect
      .poll(async () => (await chats()).filter((c) => c.notice === 'connection-ended').length, {
        timeout: 45000
      })
      .toBe(2)
    const send = (sideSessionId: string, tag: string, providerId?: string) =>
      page.evaluate(
        ({ sideSessionId, tag, providerId }) =>
          window.api.sideChat.send({
            sideSessionId,
            text: 'PAIRCHAT_' + tag,
            ...(providerId ? { modelSelection: { providerId, model: 'side-alternate' } } : {})
          }),
        { sideSessionId, tag, providerId }
      )
    await Promise.all([send(a, 'RESUMEA'), send(b, 'RESUMEB')])
    await Promise.all([done(a, 'RESUMEA'), done(b, 'RESUMEB')])
    const recovered = sample(root)
    expect(recovered).toHaveLength(2)
    expect(recovered.map((p) => p.Id)).toContain(primary[0].Id)
    expect(recovered.map((p) => p.Id)).not.toContain(side.Id)
    for (const letter of ['A', 'B']) {
      expect(histories.get('RESUME' + letter)).toContain('REPLY_START' + letter)
      expect(histories.get('RESUME' + letter)).not.toContain(
        'REPLY_START' + (letter === 'A' ? 'B' : 'A')
      )
    }
    await send(a, 'SWITCHA', second)
    await done(a, 'SWITCHA')
    await send(b, 'NEXTB')
    await done(b, 'NEXTB')
    expect(models.get('SWITCHA')).toContain('side-alternate')
    expect(models.get('NEXTB')).toBe(models.get('STARTB'))
    expect(histories.get('SWITCHA')).toContain('REPLY_RESUMEA')
    expect(histories.get('NEXTB')).toContain('REPLY_RESUMEB')
    expect(histories.get('NEXTB')).not.toContain('REPLY_SWITCHA')
    const switched = sample(root)
    expect(switched).toHaveLength(3)
    expect(switched.map((p) => p.Id)).toEqual(expect.arrayContaining(recovered.map((p) => p.Id)))
    await page.evaluate(
      async (ids) =>
        Promise.all(ids.map((sideSessionId) => window.api.sideChat.close({ sideSessionId }))),
      [a, b]
    )
    await expect
      .poll(() => sample(root).map((p) => p.Id), { timeout: 30000 })
      .toEqual([primary[0].Id])
    await writeFile(
      test.info().outputPath('side-chat-processes.json'),
      JSON.stringify(
        { primary, started, recovered, switched, models: Object.fromEntries(models) },
        null,
        2
      )
    )
  } finally {
    await host.close()
  }
})
