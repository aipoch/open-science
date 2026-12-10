/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from './fixtures/electron-app'
import { createProject } from './certification/helpers'
import { capabilityHost, lastUser } from './fixtures/capability-host'
import { submitPromptViaUi } from './fixtures/conversation'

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
    'Uses the real OpenCode 1.19.5 executable.'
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
