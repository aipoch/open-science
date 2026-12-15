import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import type { JSONReport } from '@playwright/test/reporter'
import { load } from 'js-yaml'
import { expect, it } from 'vitest'

type Step = {
  name?: string
  id?: string
  uses?: string
  run?: string
  if?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
}
type Job = {
  if?: string
  needs?: string | string[]
  permissions?: Record<string, string>
  'runs-on': string
  'timeout-minutes'?: number
  strategy?: { 'fail-fast': boolean; matrix: { shard: number[] | string } }
  steps: Step[]
}
const readWorkflow = (
  file: string
): {
  on: Record<string, unknown>
  permissions: Record<string, string>
  jobs: Record<string, Job>
} => load(readFileSync(`.github/workflows/${file}`, 'utf8')) as ReturnType<typeof readWorkflow>
const workflow = readWorkflow('windows-e2e-regression.yml')
const pr = readWorkflow('pr-gate.yml')
const step = (job: Job, name: string): Step =>
  job.steps.find((candidate) => candidate.name === name)!
const suites = [
  ['renderer_layout', 'test:e2e:browser', 0],
  ['e2e_functional_windows', 'test:e2e:journey', 3],
  ['e2e_workspace_windows', 'test:e2e:workspace', 4]
] as const

it.each([
  ['PR mainlines', pr.jobs.e2e_reports],
  ['scheduled regression', workflow.jobs.e2e_reports]
])('downloads verified report archives before extracting them for %s', (_, job) => {
  const download = job.steps.find(({ uses }) => uses?.startsWith('actions/download-artifact@'))!
  const merge = step(job, 'Summarize timing and merge reports')
  expect(download.with).toMatchObject({
    pattern: 'e2e-reports-*',
    path: 'test-results/e2e-report-archives',
    'skip-decompress': true
  })
  expect(download.with?.['digest-mismatch'] ?? 'error').toBe('error')
  expect(merge.run).toBe('node scripts/ci/merge-e2e-reports.mjs test-results/e2e-report-archives')
  expect(job.steps.indexOf(merge)).toBeGreaterThan(job.steps.indexOf(download))
})

it.each([
  ['PR mainlines', pr.jobs.windows_e2e_setup, 'Pack E2E setup'],
  ['scheduled regression', workflow.jobs.windows_e2e_setup, 'Pack E2E setup']
])('builds the candidate native sandbox after staging dependencies for %s', (_, job, consumer) => {
  const build = step(job, 'Build Windows sandbox native host')
  expect(build).toEqual({
    name: 'Build Windows sandbox native host',
    run: 'node packages/notebook-network-sandbox/vendor/windows/build.mjs x64'
  })
  expect(job.steps.indexOf(build)).toBeGreaterThan(
    job.steps.indexOf(step(job, 'Build Electron application'))
  )
  expect(job.steps.indexOf(build)).toBeLessThan(job.steps.indexOf(step(job, consumer)))
})

it('schedules independent complete Windows E2E and keeps the manual full entry point', () => {
  expect(workflow.on.schedule).toEqual([{ cron: '17 15 * * *' }])
  expect(workflow.on.workflow_dispatch).toEqual({
    inputs: {
      diagnostic_suite: {
        description: 'Suite for a focused Windows diagnostic',
        type: 'choice',
        options: ['browser', 'functional', 'workspace'],
        default: 'browser'
      },
      test_pattern: {
        description:
          'Optional Playwright title regex for the selected diagnostic suite (10 repetitions)',
        type: 'string',
        default: ''
      }
    }
  })
  expect(workflow.jobs.windows_e2e).toMatchObject({
    'runs-on': 'windows-latest',
    needs: ['plan', 'windows_e2e_setup'],
    strategy: {
      'fail-fast': false,
      matrix: {
        shard:
          "${{ fromJSON(github.event_name == 'workflow_dispatch' && inputs.test_pattern != '' && '[1]' || '[1,2,3,4,5,6]') }}"
      }
    }
  })
  const preparation = workflow.jobs.windows_e2e_setup
  expect(preparation.needs).toEqual(['plan', 'windows_notebook_runtime'])
  expect(workflow.jobs.windows_notebook_runtime).toMatchObject({
    needs: 'plan',
    if: "${{ needs.plan.outputs.should_test == 'true' }}",
    uses: './.github/workflows/windows-notebook-runtime.yml'
  })
  expect(preparation.if).toContain("needs.plan.outputs.should_test == 'true'")
  for (const name of ['Install dependencies', 'Build Electron application']) {
    expect(step(preparation, name)).toEqual(step(pr.jobs.windows_e2e_setup, name))
  }
  expect(step(preparation, 'Download Windows Notebook runtime').with).toEqual(
    step(pr.jobs.windows_e2e_setup, 'Download Windows Notebook runtime').with
  )
  expect(step(preparation, 'Pack E2E setup').run).toContain('e2e-setup-snapshot.mjs pack')
  const execution = workflow.jobs.windows_e2e
  expect(execution.if).toContain("needs.windows_e2e_setup.result == 'success'")
  expect(step(execution, 'Setup Node').with).toMatchObject({
    'node-version': '${{ needs.windows_e2e_setup.outputs.node_version }}',
    'package-manager-cache': false
  })
  expect(step(execution, 'Download E2E setup').with).toMatchObject({
    'artifact-ids': '${{ needs.windows_e2e_setup.outputs.artifact_id }}',
    'merge-multiple': true
  })
  expect(step(execution, 'Restore E2E setup').run).toContain('e2e-setup-snapshot.mjs restore')
  for (const [id, command] of suites) {
    const run = execution.steps.find((candidate) => candidate.id === id)!
    expect(run.if).toBe(
      "${{ steps.setup.outcome == 'success' && (github.event_name != 'workflow_dispatch' || inputs.test_pattern == '') }}"
    )
    expect(run.run).toContain(`npm run ${command} --`)
    expect(run.run).toContain('--workers=1')
    expect(run.run).toContain('--shard=${{ matrix.shard }}/6')
    expect(run.run).toContain('--fail-on-flaky-tests')
    expect(run.run).not.toContain('--grep')
    expect(run.run).not.toContain('--pass-with-no-tests')
  }
  expect(step(execution, 'Upload E2E timing and blob reports')).toMatchObject({
    if: '${{ always() }}',
    with: { name: 'e2e-reports-windows-${{ matrix.shard }}', 'retention-days': 5 }
  })
})

it('budgets complete serial journeys and teardown within the shard job', () => {
  const execution = workflow.jobs.windows_e2e
  const budgets = suites.map(([id]) => {
    const run = execution.steps.find((candidate) => candidate.id === id)!.run!
    return Number(run.match(/--global-timeout=(\d+)/)![1])
  })
  expect(budgets).toEqual([600000, 900000, 1200000])
  // Include the one permitted browser resource-exhaustion retry, then reserve setup/teardown.
  expect(
    execution['timeout-minutes']! * 60000 - budgets.reduce((a, b) => a + b, 0) - budgets[0]
  ).toBeGreaterThanOrEqual(600000)
})

it('fails a scheduled shard when setup or any required suite does not succeed', () => {
  const enforce = step(workflow.jobs.windows_e2e, 'Enforce complete Windows E2E suites')
  expect(enforce.if).toBe(
    "${{ always() && (github.event_name != 'workflow_dispatch' || inputs.test_pattern == '') }}"
  )
  const baseline = Object.fromEntries(Object.keys(enforce.env!).map((key) => [key, 'success']))
  for (const key of Object.keys(baseline)) {
    for (const outcome of ['success', 'failure', 'cancelled', 'skipped', '']) {
      const result = spawnSync('bash', ['-c', enforce.run!], {
        encoding: 'utf8',
        env: { ...process.env, ...baseline, [key]: outcome }
      })
      expect(result.status, `${key}: ${outcome}`).toBe(outcome === 'success' ? 0 : 1)
    }
  }
})

it('isolates selected manual diagnostics while retaining full scheduled coverage', () => {
  const execution = workflow.jobs.windows_e2e
  const diagnostics = [
    ['browser', 'browser_diagnostic', 'Diagnose selected browser journey'],
    ['functional', 'functional_diagnostic', 'Diagnose selected functional journey'],
    ['workspace', 'workspace_diagnostic', 'Diagnose selected workspace journey']
  ] as const
  const fullGate = step(execution, 'Enforce complete Windows E2E suites')
  const evaluate = (expression: string, event: string, pattern: string): unknown =>
    runInNewContext(expression.slice(3, -2), {
      github: { event_name: event },
      inputs: { test_pattern: pattern, diagnostic_suite: 'browser' },
      steps: { setup: { outcome: 'success' } },
      always: () => true,
      fromJSON: JSON.parse
    })
  for (const event of ['schedule', 'workflow_dispatch']) {
    for (const pattern of ['', 'finds offscreen cells']) {
      const focused = event === 'workflow_dispatch' && pattern !== ''
      expect(evaluate(String(execution.strategy!.matrix.shard), event, pattern)).toEqual(
        focused ? [1] : [1, 2, 3, 4, 5, 6]
      )
      expect(evaluate(fullGate.if!, event, pattern)).toBe(!focused)
      for (const [id] of suites) {
        expect(
          evaluate(execution.steps.find((candidate) => candidate.id === id)!.if!, event, pattern)
        ).toBe(!focused)
      }
    }
  }
  for (const [suite, id, name] of diagnostics) {
    const diagnostic = step(execution, name)
    expect(diagnostic.if).toContain(`inputs.diagnostic_suite == '${suite}'`)
    expect(diagnostic.env?.TEST_PATTERN).toBe('${{ inputs.test_pattern }}')
    expect(diagnostic.run).toContain('--grep')
    expect(diagnostic.run).toContain('--repeat-each=10 --retries=0')
    expect(diagnostic.run).not.toContain('--pass-with-no-tests')
    expect(diagnostic.run).not.toContain('--shard')
    expect(diagnostic.id).toBe(id)
  }
  const diagnosticGate = step(execution, 'Enforce selected diagnostic')
  expect(diagnosticGate.env).toMatchObject({
    SUITE: '${{ inputs.diagnostic_suite }}',
    BROWSER: '${{ steps.browser_diagnostic.outcome }}',
    FUNCTIONAL: '${{ steps.functional_diagnostic.outcome }}',
    DIAGNOSTIC: '${{ steps.workspace_diagnostic.outcome }}'
  })
  expect(diagnosticGate.run).toContain('case "$SUITE"')
})

it('reports scheduled failures with the shared issue lifecycle and never closes on skipped coverage', () => {
  const { report, ...jobs } = workflow.jobs
  expect(report.needs).toEqual(Object.keys(jobs))
  expect(workflow.permissions).toEqual({ actions: 'read', contents: 'read' })
  expect(report.permissions).toEqual({ contents: 'read', issues: 'write' })
  for (const job of Object.values(jobs)) expect(job.permissions).toBeUndefined()
  const reporter = step(report, 'Open, refresh, or close the tracking issue')
  expect(reporter.with?.script).toContain("workflowFile: 'windows-e2e-regression.yml'")
  expect(reporter.with?.script).toContain('await reportScheduledOutcome({')
  expect(reporter.with?.script).toContain('/scripts/ci/report-scheduled-failure.mjs')
  const evaluate = (
    expression: string,
    event: string,
    results: Record<string, string>,
    selected = 'true'
  ): unknown =>
    runInNewContext(expression.slice(3, -2), {
      github: { event_name: event },
      always: () => true,
      needs: Object.fromEntries(
        Object.entries(results).map(([id, result]) => [
          id,
          { result, outputs: { should_test: selected } }
        ])
      )
    })
  const successful = Object.fromEntries(Object.keys(jobs).map((id) => [id, 'success']))
  expect(evaluate(report.if!, 'schedule', successful)).toBe(true)
  expect(evaluate(report.if!, 'workflow_dispatch', successful)).toBe(false)
  expect(evaluate(report.if!, 'schedule', successful, 'false')).toBe(false)
  expect(evaluate(reporter.env!.CONCLUSION, 'schedule', successful)).toBe('success')
  for (const id of Object.keys(jobs)) {
    for (const result of ['failure', 'cancelled', 'skipped']) {
      const results = { ...successful, [id]: result }
      expect(evaluate(reporter.env!.CONCLUSION, 'schedule', results)).toBe('failure')
    }
  }
  expect(evaluate(report.if!, 'schedule', { ...successful, plan: 'failure' }, '')).toBe(true)
  for (const job of Object.values(workflow.jobs)) {
    for (const candidate of job.steps ?? []) {
      if (candidate.uses && !candidate.uses.startsWith('./')) {
        expect(candidate.uses).toMatch(/^[^@]+@[0-9a-f]{40}$/)
      }
    }
  }
})

it('discovers the reviewed mainline subset and retains every other case in the full commands', () => {
  const require = createRequire(import.meta.url)
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts as Record<string, string>
  const collect = (command: string, grep?: string): string[] => {
    const result = spawnSync(
      process.execPath,
      [
        require.resolve('@playwright/test/cli'),
        ...scripts[command].split(/\s+/).slice(1),
        '--list',
        '--reporter=json',
        ...(grep ? ['--grep', grep] : [])
      ],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: 20 * 1024 * 1024 }
    )
    expect(result.status, result.stderr).toBe(0)
    const visit = (suites: JSONReport['suites']): string[] =>
      suites.flatMap((suite) => [
        ...suite.specs.map((spec) => `${spec.file}: ${spec.title}`),
        ...visit(suite.suites ?? [])
      ])
    return visit((JSON.parse(result.stdout) as JSONReport).suites).sort()
  }
  // New regression cases stay untagged unless the reviewed representative journey changes.
  for (const [group, titles] of Object.entries({
    projects: [
      'electron-foundation.spec.ts: creates a project through the desktop stack and reloads it after relaunch'
    ],
    conversation: [
      'composed-analysis.spec.ts: resumes an approved CSV analysis and publishes its chosen measurement',
      'custom-provider-http.spec.ts: explains shared HTTP access in the provider form and grants it only on save',
      'custom-provider-http.spec.ts: restores the blocked conversation across restart and resumes after reauthorization',
      'custom-provider-http.spec.ts: starts a clean draft after the first message in a new session was blocked',
      'workspace-conversation.spec.ts: resolves Agent permission requests through both Allow and Deny decisions'
    ],
    files: [
      'markdown-publication-policy.spec.ts: new Markdown publications replace the head while edits, restoration and drafts survive',
      'workspace-files.spec.ts: edits uploaded Markdown versions and keeps diff navigation coherent'
    ],
    notebook: [
      'electron-foundation.spec.ts: plots uploaded measurements in Python and reopens the published chart'
    ],
    windows: [
      'windows-window-system.spec.ts: persists minimize-to-tray across titlebar close, relaunch, and Ctrl+W'
    ]
  })) {
    const selected = collect('test:e2e', `@pr-mainline-${group}(?:\\s|$)`)
    expect(selected).toEqual(titles.map((title) => `${title} @pr-mainline-${group}`).sort())
  }
  for (const [, command, count] of suites) {
    const full = collect(command)
    const mainline = count ? collect(command, '@pr-mainline-') : []
    expect(mainline).toHaveLength(count)
    expect(mainline).toEqual(full.filter((title) => title.includes(' @pr-mainline-')))
    expect(full.length).toBeGreaterThan(mainline.length)
    expect(new Set(mainline).size).toBe(mainline.length)
  }
}, 90_000)
