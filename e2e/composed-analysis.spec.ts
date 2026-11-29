import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, type Locator } from '@playwright/test'
import type { AcpPermissionRequest } from '../src/shared/acp-permission-contract'
import type { PersistedBranchActivity } from '../src/shared/conversation-graph'
import type { NotebookRunRecord } from '../src/shared/notebook'
import type { PersistedChatSession } from '../src/shared/session-persistence'
import { createProject, openRecentSession } from './certification/helpers'
import { capabilityHost, type HarnessRequest, type HarnessReply } from './fixtures/capability-host'
import { submitPromptViaUi } from './fixtures/conversation'
import { test as desktopTest } from './fixtures/electron-app'
import { withNotebookProtection } from './fixtures/notebook-protection'

const test = desktopTest.extend({
  app: async ({ app }, runTest) => {
    if (process.platform === 'win32') {
      await withNotebookProtection(
        app,
        () => app.restart(),
        () => runTest(app)
      )
    } else await runTest(app)
  }
})

const prompt =
  'Plan an analysis of cohorts.csv, ask which cohort to total, and publish its bar chart.'
const filename = 'cohort-total.svg'
const rejectedFile = 'all-cohorts.csv'
const done = 'Selected cohort chart published.'

function ask(question: string, options: { label: string; description: string }[]): HarnessReply {
  return {
    tool: 'ask_user_question',
    args: { questions: [{ question, kind: 'single-select', options }] }
  }
}

// Script the model's decisions from production tool receipts and delivered user answers.
// Only the uploaded input path and selected cohort are needed while planning the calculation.
function cohortAnalyst(): (body: HarnessRequest) => HarnessReply {
  let notebookPath = ''
  let cohort = ''
  return (body) => {
    const last = body.messages.at(-1)!
    const content = Array.isArray(last.content)
      ? last.content
          .filter((part) => part?.type === 'text' && typeof part.text === 'string')
          .map((part) => part.text)
          .join('\n')
      : String(last.content)
    if (last.role === 'user') {
      const answer = content.match(/^Answer: (.+)$/m)?.[1]
      if (answer === 'Publish chart') {
        // The cold continuation gets the producer from the durable question, after relaunch.
        const producerRunId = content.match(
          /Publish the saved chart from Notebook Run ([\w-]+)\?/
        )?.[1]
        if (!producerRunId) return 'Missing producing Run in the recovered question.'
        return {
          tool: 'write_artifact_file',
          args: {
            filename,
            mimeType: 'image/svg+xml',
            source: { kind: 'localPath', path: filename },
            producerRunId
          }
        }
      }
      if (answer === 'Treated' || answer === 'Control') {
        cohort = answer
        // Fixed dynamic calls trigger real one-time code review for both proposed scopes.
        return {
          tool: 'repl_execute',
          args: {
            code: `const copy = eval("require('node:fs/promises').copyFile")
await copy(${JSON.stringify(notebookPath)}, '${rejectedFile}')`
          }
        }
      }
      const inputs = content.match(
        /<open_science_notebook_inputs>\s*([\s\S]*?)\s*<\/open_science_notebook_inputs>/
      )
      const input =
        inputs &&
        JSON.parse(inputs[1]).find((file: { filename: string }) => file.filename === 'cohorts.csv')
      if (!input || !content.includes(prompt)) return 'Missing uploaded measurements.'
      notebookPath = input.notebookPath
      const step = {
        title: 'Total the selected cohort',
        description: 'Calculate the total from the attached CSV.'
      }
      return {
        tool: 'generate_plan',
        args: {
          task_summary: 'Chart a selected cohort',
          phases: [{ name: 'Analyze', delegations: [{ name: 'Notebook', steps: [step] }] }],
          desired_outputs: [filename],
          feasibility: { confidence: 'high', rationale: 'The CSV is attached.' }
        }
      }
    }
    if (last.role !== 'tool') return 'Unexpected model input.'
    const receipt = JSON.parse(content)
    if (receipt.decision === 'approved')
      return ask('Which cohort should the chart total?', [
        { label: 'Control', description: 'Control samples' },
        { label: 'Treated', description: 'Treated samples' }
      ])
    if (receipt.action === 'pending') return 'Waiting for your decision.'
    if (receipt.kernelDispatched === false && receipt.stderr?.includes('execution declined')) {
      return {
        tool: 'repl_execute',
        args: {
          code: `{
  const fs = require('node:fs/promises')
  const cohort = ${JSON.stringify(cohort)}
  const csv = await fs.readFile(${JSON.stringify(notebookPath)}, 'utf8')
  const add = eval('(a, b) => a + b')
  const total = csv.trim().split('\\n').slice(1).map(row => row.split(','))
    .filter(([group]) => group === cohort).reduce((sum, [, value]) => add(sum, Number(value)), 0)
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><rect width="' + total + '" height="20"/><text y="36">' + cohort + ' ' + total + '</text></svg>'
  await fs.writeFile('${filename}', svg)
  return { cohort, total }
}`
        }
      }
    }
    if (receipt.status === 'completed' && receipt.runId)
      return ask(`Publish the saved chart from Notebook Run ${receipt.runId}?`, [
        { label: 'Publish chart', description: 'Make the chart available in this conversation' },
        { label: 'Keep private', description: 'Leave the result in the Notebook' }
      ])
    return receipt.artifact?.version_id && receipt.artifact.filename === filename
      ? done
      : 'Unexpected tool result.'
  }
}

test('resumes an approved CSV analysis and publishes its chosen measurement @pr-mainline-conversation', async ({
  app
}) => {
  test.setTimeout(process.platform === 'win32' ? 420_000 : 180_000)
  const kernelTimeout = process.platform === 'win32' ? 180_000 : 30_000
  const project = 'Cohort measurement research'
  const host = await capabilityHost(app, cohortAnalyst())
  try {
    let page = host.page
    const projectId = await createProject(page, project)
    await page.locator('input[type="file"][multiple]').setInputFiles({
      name: 'cohorts.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('cohort,value\nControl,29\nTreated,7\nControl,2\nTreated,11\n')
    })
    await expect(page.getByRole('button', { name: 'Remove attachment cohorts.csv' })).toBeVisible()
    await submitPromptViaUi(page, prompt)
    const card = (): Locator => page.getByTestId('permission-card')
    // A real keyboard activation also works when an OS memory-pressure toast overlaps the card.
    const decide = async (choice: 'allow-primary' | 'deny-button'): Promise<void> => {
      const button = card().getByTestId(choice)
      await expect(button).toBeEnabled()
      await button.press('Enter')
    }
    await expect(card()).toContainText(/plan/i)
    const session = (): Promise<PersistedChatSession> =>
      page.evaluate(
        async (id) =>
          (await window.api.sessions.loadAll()).sessions.find((s) => s.projectId === id)!,
        projectId
      )
    const initial = await session()
    const graph = initial.conversationGraph!
    const [message] = graph.messages.filter((m) => m.role === 'user')
    expect(message.content).toBe(prompt)
    const branch = graph.frames.find((f) => f.id === graph.activeFrameId)!.activeBranchId
    expect(message.introducedOnBranchId).toBe(branch)
    expect(message.uploads).toMatchObject([
      { name: 'cohorts.csv', versionId: expect.any(String), sha256: expect.any(String) }
    ])
    const runs = (): Promise<NotebookRunRecord[]> =>
      app.readNotebookFixtureRuns(projectId, initial.id)
    const readRequests = (): Promise<AcpPermissionRequest[]> =>
      page.evaluate(
        async (id) =>
          (await window.api.acp.getState()).pendingPermissions.filter((p) => p.sessionId === id),
        initial.id
      )
    const paused = async (
      requestCount: number,
      activePrompt: string | undefined
    ): Promise<void> => {
      const state = await session()
      expect(state.id).toBe(initial.id)
      expect(state.activeRun?.promptMessageId).toBe(activePrompt)
      expect(
        state.artifacts?.filter((a) => a.name === filename || a.name === rejectedFile) ?? []
      ).toEqual([])
      expect((await runs()).filter((r) => r.status === 'completed')).toEqual([])
      expect(host.requests).toHaveLength(requestCount)
    }
    const [planPermission] = await readRequests()
    expect(planPermission.sessionId).toBe(initial.id)
    expect(initial.runtimeContext?.plan).toBeUndefined()
    expect(await runs()).toEqual([])
    await paused(1, message.id)
    await decide('allow-primary')
    const approve = page
      .getByTestId('plan-composer')
      .getByRole('button', { name: 'Approve', exact: true })
    await expect(approve).toBeVisible()
    const context = (await session()).runtimeContext!
    const plan = context.plan!
    expect(plan).toMatchObject({
      approval: 'pending',
      originatingPromptMessageId: message.id,
      artifactVersionId: expect.any(String)
    })
    await expect(
      page.evaluate((command) => window.api.acp.respondPlan(command), {
        projectId,
        sessionId: initial.id,
        artifactVersionId: message.uploads![0].versionId!,
        expectedRevision: context.revision,
        expectedBranchId: branch,
        decision: 'approved' as const
      })
    ).rejects.toThrow(/newer Plan|stale.plan/i)
    expect((await session()).runtimeContext!.plan!.approval).toBe('pending')
    expect(await runs()).toEqual([])
    await paused(1, message.id)
    await approve.click()
    await expect(page.getByText('Treated', { exact: true }).first()).toBeVisible()
    const questions = async (): Promise<PersistedBranchActivity[]> =>
      (await session()).conversationGraph!.activities.filter((a) => a.elicitation)
    const [question] = await questions()
    expect(question).toMatchObject({
      messageBranchId: branch,
      promptMessageId: message.id,
      elicitation: { state: 'pending', durable: { requestId: expect.any(String) } }
    })
    await expect.poll(async () => (await session()).activeRun).toBeUndefined()
    expect(await runs()).toEqual([])
    await paused(3, undefined)
    await page.getByText('Treated', { exact: true }).first().click()
    await page.getByRole('button', { name: 'Finish', exact: true }).click()
    await expect(card()).toBeVisible()
    await expect
      .poll(async () => (await readRequests()).map((r) => r.rawInput))
      .toMatchObject([{ code: expect.stringContaining(rejectedFile) }])
    const [denied] = await readRequests()
    const [deniedRun] = await runs()
    expect(deniedRun).toMatchObject({
      script: expect.stringContaining(rejectedFile),
      status: 'running',
      promptMessageId: message.id,
      messageBranchId: branch
    })
    expect(denied.rawInput).toMatchObject({ notebookCodeRisk: { runId: deniedRun.runId } })
    await expect(stat(join(deniedRun.cwdBefore!, rejectedFile))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    await paused(4, message.id)
    await decide('deny-button')
    await expect
      .poll(async () => (await readRequests()).map((r) => r.rawInput))
      .toMatchObject([{ code: expect.stringContaining(filename) }])
    const [allowed] = await readRequests()
    expect(allowed.requestId).not.toBe(denied.requestId)
    const replayDenialRequest = (): ReturnType<Window['api']['acp']['respondToPermission']> =>
      page.evaluate(
        (request) =>
          window.api.acp.respondToPermission({
            requestId: request.requestId,
            optionId: request.options.find((o) => o.kind === 'allow_once')!.optionId
          }),
        denied
      )
    await expect(replayDenialRequest()).rejects.toThrow(/unknown permission request/i)
    expect((await readRequests()).map((r) => r.requestId)).toEqual([allowed.requestId])
    const beforeAllow = await runs()
    expect(beforeAllow.find((r) => r.runId === deniedRun.runId)).toMatchObject({
      status: 'failed',
      kernelDispatched: false
    })
    const admitted = beforeAllow.find((r) => r.runId !== deniedRun.runId)!
    expect(admitted).toMatchObject({
      status: 'running',
      messageBranchId: branch,
      promptMessageId: message.id
    })
    expect(allowed.rawInput).toMatchObject({ notebookCodeRisk: { runId: admitted.runId } })
    await expect(stat(join(admitted.cwdBefore!, filename))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    await paused(5, message.id)
    await decide('allow-primary')
    await expect
      .poll(async () => (await runs()).map((r) => r.status).sort(), { timeout: kernelTimeout })
      .toEqual(['completed', 'failed'])
    await expect(page.getByText('Publish chart', { exact: true }).first()).toBeVisible()
    await expect.poll(async () => (await session()).activeRun).toBeUndefined()
    const computed = (await runs()).find((r) => r.runId === admitted.runId)!
    expect(computed).toMatchObject({
      kernelDispatched: true,
      executionStarted: true,
      inputFiles: [
        {
          inputFileVersionId: message.uploads![0].versionId,
          checksum: message.uploads![0].sha256
        }
      ]
    })
    const checkDecisions = async (): Promise<void> => {
      const saved = await session()
      await expect(stat(join(computed.cwdBefore!, rejectedFile))).rejects.toMatchObject({
        code: 'ENOENT'
      })
      expect(saved.artifacts?.some((a) => a.name === rejectedFile)).toBeFalsy()
      expect(saved.id).toBe(initial.id)
      const savedGraph = saved.conversationGraph!
      expect(
        savedGraph.frames.find((frame) => frame.id === savedGraph.activeFrameId)?.activeBranchId
      ).toBe(branch)
      const activities = savedGraph.activities
      const owner = { messageBranchId: branch, promptMessageId: message.id }
      expect(
        activities.filter((a) => a.providerToolName?.endsWith('__generate_plan'))
      ).toMatchObject([{ ...owner, id: planPermission.toolCallId, status: 'completed' }])
      expect(
        saved.artifacts?.filter((a) => a.artifactId === plan.artifactId).map((a) => a.versionId)
      ).toEqual([plan.artifactVersionId])
      expect(activities.find((a) => a.id === denied.toolCallId)).toMatchObject({
        ...owner,
        toolDisposition: 'declined'
      })
      expect(activities.find((a) => a.id === allowed.toolCallId)).toMatchObject({
        ...owner,
        status: 'completed'
      })
      expect(saved.runtimeContext?.plan).toMatchObject({
        artifactVersionId: plan.artifactVersionId,
        approval: 'approved',
        originatingPromptMessageId: message.id
      })
      expect((await questions()).filter((q) => q.id === question.id)).toMatchObject([
        {
          id: question.id,
          messageBranchId: branch,
          promptMessageId: message.id,
          elicitation: {
            state: 'answered',
            durable: { requestId: question.elicitation!.durable!.requestId },
            answers: [{ value: 'Treated' }]
          }
        }
      ])
      expect(
        saved
          .conversationGraph!.messages.filter((m) => m.role === 'user')
          .map((m) => [m.introducedOnBranchId, m.id])
      ).toEqual([[branch, message.id]])
      expect((await runs()).map((r) => [r.runId, r.status]).sort()).toEqual(
        [
          [deniedRun.runId, 'failed'],
          [computed.runId, 'completed']
        ].sort()
      )
    }
    await checkDecisions()
    expect((await session()).artifacts?.some((a) => a.name === filename)).toBeFalsy()
    const publicationQuestions = await questions()
    expect(publicationQuestions).toHaveLength(2)
    const publication = publicationQuestions.find((q) => q.id !== question.id)!
    const publicationId = publication.elicitation!.durable!.requestId
    expect(publicationId).not.toBe(question.elicitation!.durable!.requestId)
    expect(publication).toMatchObject({
      messageBranchId: branch,
      promptMessageId: message.id,
      elicitation: {
        state: 'pending',
        message: `Publish the saved chart from Notebook Run ${computed.runId}?`
      }
    })
    const savedSvg = await readFile(join(computed.cwdBefore!, filename), 'utf8')
    const publicationState = await session()
    page = await app.restart()
    await openRecentSession(page, prompt)
    await expect(page.getByText('Publish chart', { exact: true }).first()).toBeVisible()
    await checkDecisions()
    const restoredQuestion = async (): Promise<PersistedBranchActivity | undefined> =>
      (await questions()).find((q) => q.id === publication.id)
    await expect(replayDenialRequest()).rejects.toThrow(/unknown permission request/i)
    await expect(
      page.evaluate(
        (requestId) => window.api.acp.respondToElicitation({ requestId, action: 'decline' }),
        question.elicitation!.durable!.requestId
      )
    ).rejects.toThrow(/unknown structured input request/i)
    expect(await restoredQuestion()).toMatchObject({
      elicitation: { durable: { requestId: publicationId }, state: 'pending' }
    })
    expect((await session()).artifacts?.some((a) => a.name === filename)).toBeFalsy()
    await page.getByText('Publish chart', { exact: true }).first().click()
    await page.getByRole('button', { name: 'Finish', exact: true }).click()
    await expect(page.getByText(done, { exact: true })).toBeVisible()
    await expect.poll(async () => (await session()).activeRun).toBeUndefined()
    await checkDecisions()
    const saved = await session()
    expect(await restoredQuestion()).toMatchObject({
      id: publication.id,
      messageBranchId: branch,
      promptMessageId: message.id,
      elicitation: {
        state: 'answered',
        durable: { requestId: publicationId },
        answers: [{ value: 'Publish chart' }]
      }
    })
    expect(await questions()).toHaveLength(2)
    expect(
      saved.conversationGraph!.activities.filter((a) =>
        a.providerToolName?.endsWith('__write_artifact_file')
      )
    ).toMatchObject([
      {
        messageBranchId: branch,
        promptMessageId: message.id,
        status: 'completed',
        rawInput: { producerRunId: computed.runId }
      }
    ])
    const charts = saved.artifacts!.filter((a) => a.name === filename)
    expect(charts).toHaveLength(1)
    const [chart] = charts
    expect(chart.versionNumber).toBe(1)
    const priorMessages = publicationState.conversationGraph!.messages.map((m) => m.id)
    expect(saved.conversationGraph!.messages.map((m) => m.id)).toEqual([
      ...priorMessages,
      saved.conversationGraph!.messages.at(-1)!.id
    ])
    const replies = saved.conversationGraph!.messages.filter((m) => m.content === done)
    expect(replies).toMatchObject([
      { role: 'agent', introducedOnBranchId: branch, parentMessageId: priorMessages.at(-1) }
    ])
    await page
      .getByRole('region', { name: 'Conversation' })
      .getByRole('button', { name: `Preview generated file ${filename}`, exact: true })
      .click()
    const preview = page
      .getByRole('tabpanel')
      .filter({ has: page.getByRole('button', { name: `Close preview of ${filename}` }) })
    const image = preview.getByRole('img', { name: filename, exact: true })
    await expect(image).toBeVisible()
    const barEnd = await image.evaluate(async (img: HTMLImageElement) => {
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0)
      return Array.from(ctx.getImageData(17, 5, 2, 1).data)
    })
    expect(barEnd).toEqual([0, 0, 0, 255, 0, 0, 0, 0])
    const result = await page.evaluate(
      async ({ projectId, sessionId, chart }) => {
        const versionId = chart.versionId!
        const fileId = chart.artifactId!
        const history = await window.api.managedFileVersions.inspect({
          source: 'artifact',
          projectId,
          fileId
        })
        if (!history.ok) throw new Error(history.error.message)
        const provenance = await window.api.artifacts.getVersionExecution({
          projectId,
          appSessionId: sessionId,
          artifactId: fileId,
          versionId
        })
        const { content } = await window.api.artifacts.readPreview({
          projectId,
          sessionId,
          fileId,
          versionId,
          path: chart.path,
          encoding: 'utf8'
        })
        const svg = new DOMParser().parseFromString(content, 'image/svg+xml')
        return {
          content,
          versions: history.value.versions.map((v) => v.id),
          provenance,
          label: svg.querySelector('text')?.textContent
        }
      },
      { projectId, sessionId: initial.id, chart }
    )
    expect(result).toMatchObject({
      content: savedSvg,
      versions: [chart.versionId],
      provenance: { execution: { producerRunId: computed.runId } },
      label: 'Treated 18'
    })
  } finally {
    await host.close()
  }
})
