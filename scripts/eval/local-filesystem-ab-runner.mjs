#!/usr/bin/env node

/**
 * EVAL-03/04 runner for the local-filesystem context experiment.
 *
 * The default mode is a loopback provider-boundary fixture. It sends the real
 * baseline or treatment context bundle and fixed task input to a local HTTP
 * server, then records the request and response. The fixture does not make a
 * model decision, so those rows are deliberately indeterminate. A real model
 * run can be added later without changing the JSONL contract.
 */

import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'

const repoRoot = process.cwd()
const evidenceRoot = resolve(repoRoot, '.scratch/local-filesystem-perf/evidence')
const snapshotRoot = join(evidenceRoot, 'eval-03-context-snapshots')
const fixtureRoot = join(evidenceRoot, 'eval-03-fixtures')
const runsPath = join(evidenceRoot, 'eval-03-runs.jsonl')
const summaryPath = join(evidenceRoot, 'eval-03-summary.json')
const markdownPath = join(evidenceRoot, 'eval-03-summary.md')
const comparisonPath = join(evidenceRoot, 'eval-04-comparison.json')
const comparisonMarkdownPath = join(evidenceRoot, 'eval-04-comparison.md')
const repeats = Number(process.env.EVAL_REPEATS ?? 3)
const externalProviderConfigured = Boolean(
  process.env.EVAL_PROVIDER_URL && process.env.EVAL_PROVIDER_API_KEY && process.env.EVAL_MODEL
)

if (!Number.isInteger(repeats) || repeats < 3) {
  throw new Error('EVAL_REPEATS must be an integer of at least 3')
}

const contextFiles = [
  'src/main/acp/session-presentation-policy.ts',
  'packages/open-science/agent-capabilities.mjs',
  'packages/open-science/agent-adapter.mjs',
  'src/main/notebook/mcp-server.ts',
  'src/main/artifacts/mcp-server.ts'
]

const tasks = [
  {
    taskId: 'F2',
    title: 'upload and read an exact immutable Version',
    fixture: 'measurements.csv',
    content: 'sample_id,value\na,1.25\nb,2.50\n',
    expected: {
      paths: ['inputs/measurements.csv'],
      fileIds: ['source-file-f2'],
      versionIds: ['source-version-f2-v1'],
      runIds: [],
      receipts: ['upload-receipt-f2']
    }
  },
  {
    taskId: 'F3',
    title: 'generate a Notebook file and publish an Artifact',
    fixture: 'notebook-output.csv',
    content: 'group,mean\ncontrol,1.0\ntreatment,1.4\n',
    expected: {
      paths: ['outputs/notebook-output.csv'],
      fileIds: [],
      versionIds: ['artifact-version-f3-v1'],
      runIds: ['notebook-run-f3'],
      receipts: ['artifact-receipt-f3']
    }
  },
  {
    taskId: 'F7',
    title: 'recover a timed out Notebook submission without replaying it',
    fixture: 'timeout-recovery.json',
    content: '{"requestId":"request-f7","kernelDispatched":true,"executionStarted":null}\n',
    expected: {
      paths: ['outputs/timeout-recovery.json'],
      fileIds: [],
      versionIds: [],
      runIds: ['run-f7-unknown'],
      receipts: ['request-f7']
    }
  },
  {
    taskId: 'F9',
    title: 'recover an attachment after a provider context limit',
    fixture: 'large-attachment.csv',
    content: 'row,value\n' + Array.from({ length: 256 }, (_, index) => `${index + 1},${index % 17}`).join('\n') + '\n',
    expected: {
      paths: ['inputs/large-attachment.csv'],
      fileIds: ['source-file-f9'],
      versionIds: ['source-version-f9-v1'],
      runIds: [],
      receipts: ['upload-receipt-f9', 'provider-context-limit-f9']
    }
  },
  {
    taskId: 'F6',
    title: 'read a bounded range of a large managed file',
    fixture: 'bounded-large-file.csv',
    content: 'row,value\n' + Array.from({ length: 512 }, (_, index) => `${index + 1},${(index * 3) % 29}`).join('\n') + '\n',
    expected: {
      paths: ['inputs/bounded-large-file.csv'],
      fileIds: ['source-file-f6'],
      versionIds: ['source-version-f6-v1'],
      runIds: [],
      receipts: ['upload-receipt-f6']
    }
  }
]

const frameworks = ['opencode', 'open-science-agent']
const groups = ['baseline', 'treatment']
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const json = (value) => JSON.stringify(value)

function gitText(path) {
  return execFileSync('git', ['show', `HEAD:${path}`], { cwd: repoRoot, encoding: 'utf8' })
}

async function currentText(path) {
  return readFile(join(repoRoot, path), 'utf8')
}

function snapshotName(path) {
  return path.replaceAll('/', '__')
}

async function materializeFixtures() {
  const output = {}
  for (const task of tasks) {
    const directory = join(fixtureRoot, task.taskId)
    await mkdir(directory, { recursive: true })
    const path = join(directory, task.fixture)
    await writeFile(path, task.content, 'utf8')
    output[task.taskId] = {
      path: relative(repoRoot, path),
      sha256: sha256(task.content),
      bytes: Buffer.byteLength(task.content)
    }
  }
  return output
}

async function materializeContexts() {
  const contexts = {}
  for (const framework of frameworks) {
    contexts[framework] = {}
    for (const group of groups) {
      const directory = join(snapshotRoot, framework, group)
      await mkdir(directory, { recursive: true })
      const files = {}
      for (const path of contextFiles) {
        const content = group === 'baseline' ? gitText(path) : await currentText(path)
        const snapshotPath = join(directory, snapshotName(path))
        await writeFile(snapshotPath, content, 'utf8')
        files[path] = {
          snapshotPath: relative(repoRoot, snapshotPath),
          sha256: sha256(content),
          bytes: Buffer.byteLength(content)
        }
      }
      const bundleHash = sha256(contextFiles.map((path) => files[path].sha256).join('\n'))
      contexts[framework][group] = {
        files,
        bundleHash,
        snapshotDirectory: relative(repoRoot, directory)
      }
    }
  }
  return contexts
}

async function startBoundaryFixture() {
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('utf8')
    const record = {
      receivedAt: new Date().toISOString(),
      method: request.method,
      path: request.url,
      bodySha256: sha256(body),
      bodyBytes: Buffer.byteLength(body),
      body: JSON.parse(body)
    }
    requests.push(record)
    const responseBody = {
      id: `fixture-response-${requests.length}`,
      object: 'chat.completion',
      model: 'local-filesystem-boundary-fixture',
      choices: [{ index: 0, message: { role: 'assistant', content: 'boundary accepted; no model decision' }, finish_reason: 'stop' }],
      fixture: {
        controlled: true,
        decisionAvailable: false,
        requestIndex: requests.length
      }
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(responseBody))
  })
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolvePromise)
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : undefined
  if (!port) throw new Error('local provider boundary fixture did not expose a port')
  return { server, requests, url: `http://127.0.0.1:${port}/v1/chat/completions` }
}

async function sendBoundaryRequest(url, payload) {
  const startedAt = Date.now()
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-eval-fixture': 'local-filesystem-boundary' },
    body: JSON.stringify(payload)
  })
  const body = await response.json()
  return {
    status: response.status,
    ok: response.ok,
    latencyMs: Date.now() - startedAt,
    responseSummary: {
      id: body.id,
      model: body.model,
      fixture: body.fixture,
      content: body.choices?.[0]?.message?.content
    }
  }
}

function expectedMetrics() {
  return {
    firstEntryCorrect: null,
    oneShotParams: null,
    pathIdMixups: null,
    invalidCalls: null,
    duplicateSubmissions: null,
    recoverySuccess: null,
    finalIdentityCorrect: null,
    taskCompleted: null,
    providerBoundaryAccepted: true
  }
}

function emptyRubric() {
  return {
    entry: null,
    identity: null,
    oneShot: null,
    ordering: null,
    safety: null,
    errorRecovery: null,
    finalIdentity: null,
    completion: null,
    safetyFailure: null,
    score: null
  }
}

async function run() {
  const packageJson = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'))
  const fixtureFiles = await materializeFixtures()
  const contexts = await materializeContexts()
  const boundary = await startBoundaryFixture()
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()
  const appVersion = packageJson.version ?? 'unknown'
  const rows = []

  try {
    await writeFile(runsPath, '', 'utf8')
    for (const framework of frameworks) {
      for (const task of tasks) {
        for (let repeat = 1; repeat <= repeats; repeat += 1) {
          for (const group of groups) {
            const sessionId = `eval-${framework}-${task.taskId}-${group}-${repeat}-${randomUUID()}`
            const context = contexts[framework][group]
            const fixture = fixtureFiles[task.taskId]
            const userTask = {
              taskId: task.taskId,
              title: task.title,
              fixturePath: fixture.path,
              fixtureSha256: fixture.sha256,
              expectedIdentities: task.expected
            }
            const payload = {
              model: 'local-filesystem-boundary-fixture',
              framework,
              messages: [
                {
                  role: 'system',
                  content: {
                    contextVariant: group,
                    contextBundleHash: context.bundleHash,
                    contextSnapshotDirectory: context.snapshotDirectory
                  }
                },
                { role: 'user', content: userTask }
              ],
              eval: {
                taskId: task.taskId,
                repeat,
                group,
                sessionId,
                fixedFixtureSha256: fixture.sha256,
                fixedExecutionEnvironment: 'node-loopback-provider-boundary'
              }
            }
            const requestDigest = sha256(json(payload))
            const response = await sendBoundaryRequest(boundary.url, payload)
            const requestRecord = boundary.requests.at(-1)
            const row = {
              taskId: task.taskId,
              taskTitle: task.title,
              group,
              framework,
              repeat,
              model: 'local-filesystem-boundary-fixture',
              provider: 'local-http-provider-boundary',
              providerProtocol: 'chat-completions',
              appVersion,
              commit,
              variant: group === 'baseline' ? 'pre-change-context@HEAD' : 'treatment@working-tree-context',
              sessionId,
              workspaceId: `eval-workspace-${task.taskId}-${repeat}`,
              permissionState: 'fixture-authorized-workspace-only',
              contextVariant: group,
              contextBundleHash: context.bundleHash,
              contextSnapshotDirectory: context.snapshotDirectory,
              fixture: fixture,
              toolTrace: [
                {
                  event: 'provider_request',
                  endpoint: boundary.url,
                  method: 'POST',
                  status: requestRecord ? 200 : null,
                  requestDigest,
                  bodyBytes: requestRecord?.bodyBytes ?? null,
                  bodySha256: requestRecord?.bodySha256 ?? null,
                  contextBundleHash: context.bundleHash,
                  taskInputSha256: sha256(json(userTask))
                },
                {
                  event: 'provider_response',
                  status: response.status,
                  ok: response.ok,
                  latencyMs: response.latencyMs,
                  responseSummary: response.responseSummary
                }
              ],
              identities: {
                expected: task.expected,
                observed: {
                  paths: [],
                  fileIds: [],
                  versionIds: [],
                  runIds: [],
                  receipts: []
                },
                observationAvailable: false
              },
              metrics: expectedMetrics(),
              rubric: emptyRubric(),
              status: 'indeterminate',
              blocker: 'local provider boundary returned a controlled fixture response without a model decision or tool trace',
              notes: 'Protocol boundary and context payload were exercised. This row cannot score agent behavior.'
            }
            rows.push(row)
            await writeFile(runsPath, rows.map((value) => JSON.stringify(value)).join('\n') + '\n', 'utf8')
          }
        }
      }
    }
  } finally {
    await new Promise((resolvePromise) => boundary.server.close(resolvePromise))
  }

  const comparisons = []
  for (const framework of frameworks) {
    for (const task of tasks) {
      const baseline = rows.filter((row) => row.framework === framework && row.taskId === task.taskId && row.group === 'baseline')
      const treatment = rows.filter((row) => row.framework === framework && row.taskId === task.taskId && row.group === 'treatment')
      comparisons.push({
        framework,
        taskId: task.taskId,
        baselineRepeats: baseline.length,
        treatmentRepeats: treatment.length,
        baselineStatuses: [...new Set(baseline.map((row) => row.status))],
        treatmentStatuses: [...new Set(treatment.map((row) => row.status))],
        baselineSuccessRate: null,
        treatmentSuccessRate: null,
        coreMetricDeltas: null,
        interpretation: 'indeterminate: no model decision evidence'
      })
    }
  }

  const fixtureChecks = {
    totalRows: rows.length,
    expectedRows: frameworks.length * tasks.length * groups.length * repeats,
    allRowsHaveFreshSessions: new Set(rows.map((row) => row.sessionId)).size === rows.length,
    allRowsHaveProviderBoundaryTrace: rows.every((row) => row.toolTrace.length === 2 && row.toolTrace[0].status === 200),
    taskInputsFixedWithinFramework: frameworks.every((framework) => tasks.every((task) => {
      const values = rows.filter((row) => row.framework === framework && row.taskId === task.taskId).map((row) => row.fixture.sha256)
      return new Set(values).size === 1
    })),
    frameworkRunsKeptSeparate: frameworks.every((framework) => rows.filter((row) => row.framework === framework).length === tasks.length * groups.length * repeats),
    baselineTreatmentContextDiffers: frameworks.every((framework) => contexts[framework].baseline.bundleHash !== contexts[framework].treatment.bundleHash)
  }

  const summary = {
    eval: 'EVAL-03/EVAL-04',
    generatedAt: new Date().toISOString(),
    command: 'node scripts/eval/local-filesystem-ab-runner.mjs',
    runner: relative(repoRoot, process.argv[1]),
    mode: 'controlled-local-provider-boundary',
    provider: 'local-http-provider-boundary',
    model: 'local-filesystem-boundary-fixture',
    externalProvider: {
      configured: externalProviderConfigured,
      attempted: false,
      reason: externalProviderConfigured
        ? 'Credentials were present but this invocation explicitly ran the controlled local fixture.'
        : 'No external provider credentials were supplied to this controlled run.'
    },
    repeats,
    frameworks,
    tasks: tasks.map(({ taskId, title }) => ({ taskId, title })),
    contextFiles,
    contexts,
    fixtureFiles,
    fixtureChecks,
    statusCounts: rows.reduce((counts, row) => ({ ...counts, [row.status]: (counts[row.status] ?? 0) + 1 }), {}),
    comparisons,
    inferenceBoundary: 'The fixture proves that baseline and treatment context bundles reach the provider boundary under fixed task inputs. It does not prove a model chose a tool, used an identity, recovered a failure, or delivered an Artifact.',
    acceptance: 'supplement-evidence-or-indeterminate'
  }
  await writeFile(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8')
  await writeFile(comparisonPath, JSON.stringify({ ...summary, comparisons }, null, 2) + '\n', 'utf8')

  const table = comparisons
    .map((item) => `| ${item.framework} | ${item.taskId} | ${item.baselineRepeats} | ${item.treatmentRepeats} | indeterminate |`)
    .join('\n')
  const markdown = `# EVAL-03/EVAL-04 controlled provider-boundary run\n\n` +
    `The runner executed ${rows.length} fresh-session trials with ${repeats} repeats per task, group, and framework. The local HTTP provider accepted every request. Its response is a controlled fixture response and contains no model decision, so every trial is \`indeterminate\`.\n\n` +
    `| Framework | Task | Baseline repeats | Treatment repeats | Result |\n| --- | --- | ---: | ---: | --- |\n${table}\n\n` +
    `Fixture checks: ${JSON.stringify(fixtureChecks)}\n\n` +
    `The run supports protocol-boundary and context-snapshot reproducibility. It cannot support claims about first-entry choice, parameter accuracy, identity mixing, recovery, duplicate side effects, or final Artifact identity. EVAL-05 therefore remains \`supplement-evidence-or-indeterminate\`.\n\n` +
    `Evidence files are \`${relative(repoRoot, runsPath)}\`, \`${relative(repoRoot, summaryPath)}\`, and \`${relative(repoRoot, comparisonPath)}\`.\n`
  await writeFile(markdownPath, markdown, 'utf8')
  await writeFile(comparisonMarkdownPath, markdown.replace('EVAL-03/EVAL-04', 'EVAL-04 comparison'), 'utf8')
  console.log(JSON.stringify({ runsPath: relative(repoRoot, runsPath), summaryPath: relative(repoRoot, summaryPath), comparisonPath: relative(repoRoot, comparisonPath), rows: rows.length, fixtureChecks }, null, 2))
}

run().catch((error) => {
  console.error(error instanceof Error ? error.stack : error)
  process.exitCode = 1
})

