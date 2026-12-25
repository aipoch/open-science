import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { NotebookRunRecord } from './analysis-test-support'
import {
  NotebookDependencyAnalyzer,
  projectNotebookDependencies,
  type AnalyzeNotebookScripts,
  unavailableNotebookDependencyProjection
} from './analysis-test-support'
import { NotebookDependencyProjector } from './dependency-projection'
import { analyzePythonSources } from './dependency-analysis-python'
import type {
  NotebookDependencyAnalysisSidecar,
  NotebookDependencyProjection,
  NotebookDependencyTypeSummary
} from './dependency-analysis-types'

const temporaryRoots: string[] = []
const unusedPython = { command: 'unused-python' }
const unusedR = { command: 'unused-rscript' }
const analyzedPythonPath = (value: string): string =>
  process.platform === 'win32' ? value.replaceAll('/', '\\') : value

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((path) => rm(path, { recursive: true, maxRetries: 5, retryDelay: 100 }))
  )
})

const run = (
  runId: string,
  cellId: string,
  script: string,
  executionCount: number
): NotebookRunRecord => ({
  runId,
  cellId,
  source: 'agent',
  inputKind: 'cell',
  kernelKind: 'python',
  kernelEpochId: 'epoch-1',
  environment: 'default-python',
  script,
  status: 'completed',
  startedAt: executionCount,
  endedAt: executionCount,
  executionCount,
  text: { stdout: '', stderr: '', traceback: '', plain: [] },
  outputs: [],
  artifacts: [],
  workingFiles: [],
  inputFiles: []
})

it('keeps scalar cells small while resolving chained methods and later scientific imports', async () => {
  const scripts = [
    'n = 1',
    'label = " sample "',
    'parts = label.strip().split()',
    'import numpy as np',
    'a = np.array([n])',
    'n = 2'
  ]
  const facts = await analyzePythonSources(scripts)
  const scalarTypes = facts[0]!.typeSummaries ?? []
  expect(scalarTypes.map((type) => type.name)).toContain('python.scalar')
  expect(scalarTypes.map((type) => type.name)).not.toContain('pandas.DataFrame')
  const projection = projectNotebookDependencies(
    facts.map((facts, index) => ({
      run: run('run-' + index, 'cell-' + index, scripts[index]!, index + 1),
      facts
    }))
  )
  expect(projection.stalenessByRunId['run-2']).toEqual({ state: 'clear' })
  expect(projection.stalenessByRunId['run-4']).toMatchObject({
    state: 'stale',
    causedByRunId: 'run-5'
  })
})

it('reads earlier scripts a bounded number of times during a cold batch', async () => {
  const storageRoot = await mkdtemp(join(tmpdir(), 'notebook-history-scan-'))
  temporaryRoots.push(storageRoot)
  const runs = Array.from({ length: 80 }, (_, index) =>
    run('r' + index, 'c' + index, 'v = 1', index)
  )
  let firstScriptReads = 0
  Object.defineProperty(runs[0], 'script', {
    get() {
      firstScriptReads++
      return 'v = 1'
    }
  })
  const analyzer = new NotebookDependencyAnalyzer({
    storageRoot,
    repository: { readSessionRuns: async () => runs }
  })
  await analyzer.project({ projectId: 'p', sessionId: 's' })
  // Hashing and analyzing a run take a few reads. Replaying it for every later run takes 79 more.
  expect(firstScriptReads).toBeLessThan(20)
})

it('keeps interleaved kernel contexts equivalent to analyzing one additional run at a time', async () => {
  const storageRoot = await mkdtemp(join(tmpdir(), 'notebook-batch-context-'))
  temporaryRoots.push(storageRoot)
  const history = [
    run('r0', 'c0', 'path = "a.csv"', 0),
    { ...run('r1', 'c1', 'path = "b.csv"', 1), environment: 'other' },
    run('r2', 'c2', 'result = open(path).read()', 2),
    { ...run('r3', 'c3', 'result = open(path).read()', 3), environment: 'other' },
    { ...run('r4', 'c4', 'path = unknown()', 4), status: 'failed' as const },
    { ...run('r5', 'c5', 'path = "new.csv"', 5), kernelEpochId: 'epoch-2' },
    run('r6', 'c6', 'result = open(path).read()', 6),
    { ...run('r7', 'c7', 'result = open(path).read()', 7), kernelEpochId: 'epoch-2' }
  ]
  const project = async (
    sessionId: string,
    incremental: boolean
  ): Promise<{
    runs: NotebookDependencyAnalysisSidecar['runs']
    projection: NotebookDependencyProjection
  }> => {
    let length = incremental ? 1 : history.length
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: async () => history.slice(0, length) }
    })
    for (; length < history.length; length++) await analyzer.project({ projectId: 'p', sessionId })
    const projection = await analyzer.project({ projectId: 'p', sessionId })
    const cache = JSON.parse(
      await readFile(
        join(storageRoot, 'notebooks', 'p', sessionId, 'cache', 'dependency-analysis.json'),
        'utf8'
      )
    )
    return { runs: cache.runs, projection }
  }
  expect(await project('batch', false)).toEqual(await project('one-at-a-time', true))
})

describe('Python lexical summary boundaries', () => {
  const summarize = async (
    body: string[],
    surface: 'function' | 'method'
  ): Promise<NotebookDependencyTypeSummary['methods'][number]> => {
    const source = [
      'def helper(values):',
      '    return GLOBAL_CAPTURE',
      ...(surface === 'method'
        ? ['class Runner:', '    def callback(self, values):']
        : ['def callback(values):']),
      ...body.map((line) => `${surface === 'method' ? '        ' : '    '}${line}`)
    ].join('\n')
    const [facts] = await analyzePythonSources([source])
    const summary = facts?.typeSummaries?.find(
      (entry) => entry.name === (surface === 'method' ? 'Runner' : 'python-function:callback')
    )
    const method = summary?.methods.find(
      (entry) => entry.name === (surface === 'method' ? 'callback' : '__call__')
    )
    expect(method).toBeDefined()
    return method!
  }

  it.each([
    ['function', 'def'],
    ['function', 'async def'],
    ['method', 'def'],
    ['method', 'async def']
  ] as const)(
    'keeps lexical %s %s bindings out of global captures',
    async (surface, declaration) => {
      const method = await summarize(
        [
          `${declaration} helper(values):`,
          '    return NESTED_CAPTURE',
          'selected = helper',
          'return OUTER_CAPTURE'
        ],
        surface
      )
      expect(method.effect).toBe('unknown')
      expect(method.usedNames).toContain('OUTER_CAPTURE')
      expect(method.usedNames).not.toContain('helper')
      expect(method.usedNames).not.toContain('NESTED_CAPTURE')
      expect(method.usedNames).not.toContain('GLOBAL_CAPTURE')
    }
  )

  it.each(['function', 'method'] as const)(
    'retains lexical global captures beside a nested class in a %s',
    async (surface) => {
      const method = await summarize(
        [
          'class Inner:',
          '    def helper(self):',
          '        return NESTED_CAPTURE',
          'return helper(values)'
        ],
        surface
      )
      expect(method.effect).toBe('unknown')
      expect(method.usedNames).toContain('helper')
      expect(method.usedNames).not.toContain('NESTED_CAPTURE')
    }
  )

  it.each(['function', 'method'] as const)(
    'preserves an explicit lexical global declaration in a %s',
    async (surface) => {
      const method = await summarize(
        ['global helper', 'def helper(values):', '    return 1.0', 'return helper(values)'],
        surface
      )
      expect(method).toMatchObject({ effect: 'unknown', unknownScope: 'namespace' })
      expect(method.usedNames).toContain('helper')
    }
  )

  it.each(['function', 'method'] as const)(
    'keeps a local class binding out of global captures in a %s',
    async (surface) => {
      const method = await summarize(
        [
          'class LossMetadata:',
          '    def helper(self):',
          '        return NESTED_CAPTURE',
          'selected = LossMetadata',
          'return helper(values) + OUTER_CAPTURE'
        ],
        surface
      )
      expect(method.effect).toBe('unknown')
      expect(method.usedNames).toEqual(['OUTER_CAPTURE', 'helper'])
    }
  )

  it.each([
    'helper = 1.0',
    'helper: float = 1.0',
    'helper = 1.0\n    helper += 1.0',
    'helper = 1.0\n    del helper'
  ])('isolates class-body bindings from enclosing captures: %s', async (binding) => {
    for (const surface of ['function', 'method'] as const) {
      const method = await summarize(
        [
          'class Inner:',
          ...binding.split('\n').map((line) => `    ${line.trim()}`),
          'return helper(values)'
        ],
        surface
      )
      expect(method.effect).toBe('unknown')
      expect(method.usedNames).toContain('helper')
    }
  })

  it.each([
    ['class Inner((helper := BASE)):', '    pass'],
    ['class Inner(metaclass=(helper := META)):', '    pass'],
    ['@(helper := DECORATOR)', 'class Inner:', '    pass']
  ])('keeps class-header bindings in their enclosing scope: %s', async (...header) => {
    const method = await summarize([...header, 'return helper(values) + OUTER_CAPTURE'], 'function')
    expect(method.effect).toBe('unknown')
    expect(method.usedNames).toContain('OUTER_CAPTURE')
    expect(method.usedNames).not.toContain('helper')
  })

  it('keeps a nested class header in the outer class namespace', async () => {
    const method = await summarize(
      [
        'class Outer:',
        '    class Inner((helper := BASE)):',
        '        pass',
        'return helper(values) + OUTER_CAPTURE'
      ],
      'function'
    )
    expect(method.effect).toBe('unknown')
    expect(method.usedNames).toEqual(['BASE', 'OUTER_CAPTURE', 'helper'])
  })

  it.each([
    ['function', 'helper = helper(1.0)'],
    ['method', 'helper = helper(1.0)'],
    ['function', 'helper += 1.0'],
    ['method', 'helper += 1.0']
  ] as const)(
    'retains conservative class-body loads beside enclosing locals in a %s: %s',
    async (surface, binding) => {
      const method = await summarize(
        [
          'def helper(values):',
          '    return 1.0',
          'class Inner:',
          `    ${binding}`,
          'return helper(values) + OUTER_CAPTURE'
        ],
        surface
      )
      expect(method.effect).toBe('unknown')
      expect(method.usedNames).toEqual(['OUTER_CAPTURE', 'helper'])
    }
  )

  it('keeps a class load from certifying an enclosing builtin shadow', async () => {
    const method = await summarize(
      [
        'def len(values):',
        '    return 1.0',
        'class Inner:',
        '    len = len([1.0])',
        'return len(values)'
      ],
      'function'
    )
    expect(method).toMatchObject({ effect: 'unknown', unknownScope: 'namespace' })
    expect(method.usedNames).toContain('len')
    expect(method.safeCallNames ?? []).not.toContain('len')
  })

  it('keeps a lexical nonlocal mutation opaque without exporting its enclosing locals', async () => {
    const method = await summarize(
      [
        'helper = 1.0',
        'def replace():',
        '    nonlocal helper',
        '    helper = 2.0',
        'replace()',
        'return helper + OUTER_CAPTURE'
      ],
      'function'
    )
    expect(method).toMatchObject({ effect: 'unknown', unknownScope: 'namespace' })
    expect(method.usedNames).toContain('OUTER_CAPTURE')
    expect(method.usedNames).not.toContain('helper')
    expect(method.usedNames).not.toContain('replace')
  })

  it.each(['function', 'method'] as const)(
    'does not certify a lexical builtin shadow in a %s',
    async (surface) => {
      const method = await summarize(
        ['def len(values):', '    return NESTED_CAPTURE', 'return len(values)'],
        surface
      )
      expect(method).toMatchObject({ effect: 'unknown', unknownScope: 'namespace' })
      expect(method.usedNames).not.toContain('len')
      expect(method.safeCallNames ?? []).not.toContain('len')
      expect(method.usedNames).not.toContain('NESTED_CAPTURE')
    }
  )

  it.each([
    'def inner(helper, scale=helper(values)):',
    'async def inner(helper, scale=helper(values)):',
    'def inner(helper, *, required, scale=helper(values)):',
    'async def inner(helper, *, required, scale=helper(values)):'
  ])('retains executed definition defaults in both summary surfaces: %s', async (header) => {
    for (const surface of ['function', 'method'] as const) {
      const method = await summarize(
        [header, '    return NESTED_CAPTURE', 'return OUTER_CAPTURE'],
        surface
      )
      expect(method.effect).toBe('unknown')
      expect(method.usedNames).toEqual(['OUTER_CAPTURE', 'helper'])
      expect(method.usedNames).not.toContain('values')
      expect(method.usedNames).not.toContain('required')
    }
  })

  it.each(['def', 'async def'])(
    'retains executed %s decorators without visiting the deferred body',
    async (declaration) => {
      for (const surface of ['function', 'method'] as const) {
        const method = await summarize(
          [
            '@DECORATOR(helper(values))',
            `${declaration} inner(value):`,
            '    return NESTED_CAPTURE',
            'return OUTER_CAPTURE'
          ],
          surface
        )
        expect(method.effect).toBe('unknown')
        expect(method.usedNames).toEqual(['DECORATOR', 'OUTER_CAPTURE', 'helper'])
      }
    }
  )

  it('retains a class method default without exporting its deferred method body', async () => {
    const method = await summarize(
      [
        'class Inner:',
        '    def method(self, scale=helper(1.0)):',
        '        return NESTED_CAPTURE',
        'return OUTER_CAPTURE'
      ],
      'function'
    )
    expect(method.effect).toBe('unknown')
    expect(method.usedNames).toEqual(['OUTER_CAPTURE', 'helper'])
  })

  it('does not certify a local builtin invoked in a definition default', async () => {
    const method = await summarize(
      [
        'def len(value):',
        '    return NESTED_CAPTURE',
        'def inner(value=len(values)):',
        '    return NESTED_CAPTURE',
        'return OUTER_CAPTURE'
      ],
      'function'
    )
    expect(method).toMatchObject({ effect: 'unknown', unknownScope: 'namespace' })
    expect(method.usedNames).toEqual(['OUTER_CAPTURE'])
    expect(method.safeCallNames ?? []).not.toContain('len')
  })
})

describe('projectNotebookDependencies', { timeout: 60_000 }, () => {
  it('produces the same projection when runs are appended incrementally', () => {
    const analyzedRuns = [
      {
        run: run('run-1', 'prepare-data', 'x = 1', 1),
        facts: {
          state: 'available' as const,
          definedNames: ['x'],
          usedNames: [],
          mutatedNames: []
        }
      },
      {
        run: run('run-2', 'make-result', 'y = x + 1', 2),
        facts: {
          state: 'available' as const,
          definedNames: ['y'],
          usedNames: ['x'],
          mutatedNames: []
        }
      },
      {
        run: run('run-3', 'replace-data', 'x = 2', 3),
        facts: {
          state: 'available' as const,
          definedNames: ['x'],
          usedNames: [],
          mutatedNames: []
        }
      }
    ]
    const projector = new NotebookDependencyProjector()

    for (const analyzedRun of analyzedRuns) projector.append(analyzedRun)

    expect(projector.projection()).toEqual(projectNotebookDependencies(analyzedRuns))
  })

  it('keeps a result clear when it only reads a variable after its first definition', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-0', 'define-x', 'x = [10, 20, 30]', 0),
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-1', 'sum-x', 'y = sum(x)', 1),
        facts: {
          state: 'available',
          definedNames: ['y'],
          usedNames: ['x'],
          mutatedNames: [],
          safeCallNames: ['sum'],
          safeCallArgumentNames: ['x']
        }
      }
    ])

    expect(projection.stalenessByRunId['run-0']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId).toEqual({ 'run-0': [], 'run-1': ['run-0'] })
  })

  it('marks an earlier dependent run stale when a new cell redefines its input', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'prepare-data', 'x = 1', 1),
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-2', 'make-result', 'y = x + 1', 2),
        facts: { state: 'available', definedNames: ['y'], usedNames: ['x'], mutatedNames: [] }
      },
      {
        run: run('run-3', 'new-call', 'x = 2', 3),
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      }
    ])

    expect(projection.stalenessByRunId['run-2']).toEqual({
      state: 'stale',
      causedByRunId: 'run-3',
      names: ['x'],
      path: ['run-1', 'run-2']
    })
    expect(projection.invalidatedByRunId['run-3']).toEqual([
      { runId: 'run-2', cellId: 'make-result', names: ['x'], state: 'stale' }
    ])
  })

  it('keeps later results stale when they consume an invalidated value', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'prepare', 'x = 1', 1),
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-2', 'derive', 'y = x + 1', 2),
        facts: { state: 'available', definedNames: ['y'], usedNames: ['x'], mutatedNames: [] }
      },
      {
        run: run('run-3', 'replace', 'x = 2', 3),
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-4', 'consume-old', 'z = y + 1', 4),
        facts: { state: 'available', definedNames: ['z'], usedNames: ['y'], mutatedNames: [] }
      }
    ])

    expect(projection.stalenessByRunId['run-4']).toEqual({
      state: 'stale',
      causedByRunId: 'run-3',
      names: ['x'],
      path: ['run-1', 'run-2', 'run-4']
    })
  })

  it('shares dependency state across root provenance in the same kernel epoch', () => {
    const projection = projectNotebookDependencies([
      {
        run: { ...run('run-1', 'prepare-data', 'x = 1', 1), agentFrameId: 'root-before' },
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      },
      {
        run: { ...run('run-2', 'make-result', 'y = x', 2), agentFrameId: 'root-after' },
        facts: {
          state: 'available',
          definedNames: ['y'],
          usedNames: ['x'],
          mutatedNames: []
        }
      },
      {
        run: { ...run('run-3', 'update-data', 'x = 2', 3), agentFrameId: 'root-before' },
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      }
    ])

    expect(projection.stalenessByRunId['run-2']).toEqual({
      state: 'stale',
      causedByRunId: 'run-3',
      names: ['x'],
      path: ['run-1', 'run-2']
    })
  })

  it('keeps dependency state isolated across kernel epochs', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'prepare-data', 'x = 1', 1),
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      },
      {
        run: { ...run('run-2', 'update-data', 'x = 2', 2), kernelEpochId: 'epoch-2' },
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      }
    ])

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-2']).toEqual({ state: 'clear' })
  })

  it('keeps later results unknown after dynamic namespace code', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'dynamic', "exec('x = 1')", 1),
        facts: { state: 'unknown', reasons: ['dynamic-namespace'] }
      },
      {
        run: run('run-2', 'consume', 'y = x + 1', 2),
        facts: { state: 'available', definedNames: ['y'], usedNames: ['x'], mutatedNames: [] }
      }
    ])

    expect(projection.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: ['dynamic-namespace']
    })
  })

  it('propagates definite Python aliases when either root is mutated', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-source', 'a = []', 1),
        facts: { state: 'available', definedNames: ['a'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-2', 'alias-source', 'b = a', 2),
        facts: {
          state: 'available',
          definedNames: ['b'],
          usedNames: ['a'],
          mutatedNames: [],
          aliases: [{ target: 'b', source: 'a', kind: 'reference' }]
        }
      },
      {
        run: run('run-3', 'consume-source', 'result = len(a)', 3),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['a'],
          mutatedNames: []
        }
      },
      {
        run: run('run-4', 'mutate-alias', 'b.append(1)', 4),
        facts: { state: 'available', definedNames: [], usedNames: ['b'], mutatedNames: ['b'] }
      }
    ])

    expect(projection.stalenessByRunId['run-3']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-4',
      names: ['a']
    })
  })

  it('propagates possible R aliases as unknown instead of stale', () => {
    const projection = projectNotebookDependencies([
      {
        run: { ...run('run-1', 'define-source', 'a <- list()', 1), kernelKind: 'r' },
        facts: { state: 'available', definedNames: ['a'], usedNames: [], mutatedNames: [] }
      },
      {
        run: { ...run('run-2', 'alias-source', 'b <- a', 2), kernelKind: 'r' },
        facts: {
          state: 'available',
          definedNames: ['b'],
          usedNames: ['a'],
          mutatedNames: [],
          aliases: [{ target: 'b', source: 'a', kind: 'possible-reference' }]
        }
      },
      {
        run: { ...run('run-3', 'consume-source', 'result <- a$value', 3), kernelKind: 'r' },
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['a'],
          mutatedNames: []
        }
      },
      {
        run: { ...run('run-4', 'mutate-alias', 'b$value <- 1', 4), kernelKind: 'r' },
        facts: { state: 'available', definedNames: [], usedNames: ['b'], mutatedNames: ['b'] }
      },
      {
        run: { ...run('run-5', 'consume-after-mutation', 'later <- a$value', 5), kernelKind: 'r' },
        facts: {
          state: 'available',
          definedNames: ['later'],
          usedNames: ['a'],
          mutatedNames: []
        }
      }
    ])

    expect(projection.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
    expect(projection.stalenessByRunId['run-5']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
  })

  it('does not retain an R alias for a statically known copy-on-modify value', () => {
    const projection = projectNotebookDependencies([
      {
        run: { ...run('run-1', 'define-source', 'a <- list(1, 2, 3)', 1), kernelKind: 'r' },
        facts: {
          state: 'available',
          definedNames: ['a'],
          usedNames: ['list'],
          mutatedNames: [],
          copyOnModifyNames: ['a']
        }
      },
      {
        run: { ...run('run-2', 'copy-source', 'b <- a', 2), kernelKind: 'r' },
        facts: {
          state: 'available',
          definedNames: ['b'],
          usedNames: ['a'],
          mutatedNames: [],
          aliases: [{ target: 'b', source: 'a', kind: 'possible-reference' }]
        }
      },
      {
        run: { ...run('run-3', 'consume-source', 'result <- length(a)', 3), kernelKind: 'r' },
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['a', 'length'],
          mutatedNames: []
        }
      },
      {
        run: { ...run('run-4', 'mutate-copy', 'b[[1]] <- 99', 4), kernelKind: 'r' },
        facts: { state: 'available', definedNames: [], usedNames: ['b'], mutatedNames: ['b'] }
      }
    ])

    expect(projection.stalenessByRunId).toMatchObject({
      'run-1': { state: 'clear' },
      'run-2': { state: 'clear' },
      'run-3': { state: 'clear' },
      'run-4': { state: 'clear' }
    })
    expect(projection.invalidatedByRunId['run-4']).toBeUndefined()
  })

  it('uses R statement order when reading an uncertain name around a local replacement', () => {
    const projection = projectNotebookDependencies([
      {
        run: { ...run('run-1', 'define', 'a <- new.env(); c <- new.env()', 1), kernelKind: 'r' },
        facts: {
          state: 'available',
          definedNames: ['a', 'c'],
          usedNames: [],
          priorUsedNames: [],
          mutatedNames: []
        }
      },
      {
        run: { ...run('run-2', 'alias', 'b <- a; d <- c', 2), kernelKind: 'r' },
        facts: {
          state: 'available',
          definedNames: ['b', 'd'],
          usedNames: ['a', 'c'],
          priorUsedNames: ['a', 'c'],
          mutatedNames: [],
          aliases: [
            { target: 'b', source: 'a', kind: 'possible-reference' },
            { target: 'd', source: 'c', kind: 'possible-reference' }
          ]
        }
      },
      {
        run: { ...run('run-3', 'mutate', 'b$x <- 1; d$x <- 1', 3), kernelKind: 'r' },
        facts: {
          state: 'available',
          definedNames: [],
          usedNames: ['b', 'd'],
          priorUsedNames: ['b', 'd'],
          mutatedNames: ['b', 'd']
        }
      },
      {
        run: {
          ...run('run-4', 'replace-then-read', 'a <- list(1); resultA <- a[[1]]', 4),
          kernelKind: 'r'
        },
        facts: {
          state: 'available',
          definedNames: ['a', 'resultA'],
          usedNames: ['a', 'list'],
          priorUsedNames: ['list'],
          mutatedNames: [],
          copyOnModifyNames: ['a']
        }
      },
      {
        run: {
          ...run('run-5', 'read-then-replace', 'resultC <- c$x; c <- list(1)', 5),
          kernelKind: 'r'
        },
        facts: {
          state: 'available',
          definedNames: ['c', 'resultC'],
          usedNames: ['c', 'list'],
          priorUsedNames: ['c', 'list'],
          mutatedNames: [],
          copyOnModifyNames: ['c']
        }
      }
    ])

    expect(projection.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-5']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
  })

  it('breaks a definite alias when its target is rebound', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-source', 'a = []', 1),
        facts: { state: 'available', definedNames: ['a'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-2', 'alias-source', 'b = a', 2),
        facts: {
          state: 'available',
          definedNames: ['b'],
          usedNames: ['a'],
          mutatedNames: [],
          aliases: [{ target: 'b', source: 'a', kind: 'reference' }]
        }
      },
      {
        run: run('run-3', 'rebind-alias', 'b = []', 3),
        facts: { state: 'available', definedNames: ['b'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-4', 'consume-source', 'result = len(a)', 4),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['a'],
          mutatedNames: []
        }
      },
      {
        run: run('run-5', 'mutate-rebound', 'b.append(1)', 5),
        facts: { state: 'available', definedNames: [], usedNames: ['b'], mutatedNames: ['b'] }
      }
    ])

    expect(projection.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('uses the final simple assignment when one Python run rebinds an alias target', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-source', 'a = []', 1),
        facts: { state: 'available', definedNames: ['a'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-2', 'rebind-in-run', 'b = a\nb = []', 2),
        facts: { state: 'available', definedNames: ['b'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-3', 'consume-target', 'result = len(b)', 3),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['b'],
          mutatedNames: []
        }
      },
      {
        run: run('run-4', 'mutate-source', 'a.append(1)', 4),
        facts: { state: 'available', definedNames: [], usedNames: ['a'], mutatedNames: ['a'] }
      }
    ])

    expect(projection.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
  })

  it('treats arguments to a shadowed safe call as possible mutations', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-items', 'items = []', 1),
        facts: { state: 'available', definedNames: ['items'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-2', 'consume-items', 'size = len(items)', 2),
        facts: {
          state: 'available',
          definedNames: ['size'],
          usedNames: ['items', 'len'],
          mutatedNames: [],
          safeCallNames: ['len'],
          safeCallArgumentNames: ['items']
        }
      },
      {
        run: run('run-3', 'shadow-len', 'len = custom_len', 3),
        facts: {
          state: 'available',
          definedNames: ['len'],
          usedNames: ['custom_len'],
          mutatedNames: [],
          aliases: [{ target: 'len', source: 'custom_len', kind: 'reference' }]
        }
      },
      {
        run: run('run-4', 'call-shadow', 'value = len(items)', 4),
        facts: {
          state: 'available',
          definedNames: ['value'],
          usedNames: ['items', 'len'],
          mutatedNames: [],
          safeCallNames: ['len'],
          safeCallArgumentNames: ['items']
        }
      }
    ])

    expect(projection.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: ['opaque-call']
    })
  })

  it('does not project dependency state onto non-data runs', () => {
    const controlRun = { ...run('run-1', 'shell', 'echo ok', 1), kernelKind: 'bash' as const }

    expect(
      projectNotebookDependencies([
        {
          run: controlRun,
          facts: { state: 'available', definedNames: [], usedNames: [], mutatedNames: [] }
        }
      ]).stalenessByRunId
    ).toEqual({})
    expect(unavailableNotebookDependencyProjection([controlRun]).stalenessByRunId).toEqual({})
  })

  it.each(['failed', 'timeout', 'interrupted', 'cancelled'] as const)(
    'scopes uncertainty from a %s run to variables it may have changed',
    (status) => {
      const incompleteRun = {
        ...run('run-3', 'partial-update', 'partial = 1\nx.append(2)\nraise RuntimeError()', 3),
        status
      }
      const projection = projectNotebookDependencies([
        {
          run: run('run-1', 'prepare-data', 'x = []', 1),
          facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
        },
        {
          run: run('run-2', 'consume-data', 'size = len(x)', 2),
          facts: {
            state: 'available',
            definedNames: ['size'],
            usedNames: ['x'],
            mutatedNames: []
          }
        },
        {
          run: incompleteRun,
          facts: {
            state: 'available',
            definedNames: ['partial'],
            usedNames: ['x'],
            mutatedNames: ['x']
          }
        },
        {
          run: run('run-4', 'read-partial', 'value = partial', 4),
          facts: {
            state: 'available',
            definedNames: ['value'],
            usedNames: ['partial'],
            mutatedNames: []
          }
        },
        {
          run: run('run-5', 'unrelated', 'other = 1', 5),
          facts: {
            state: 'available',
            definedNames: ['other'],
            usedNames: [],
            mutatedNames: []
          }
        }
      ])

      expect(projection.stalenessByRunId['run-2']).toEqual({
        state: 'unknown',
        reasons: ['incomplete-run']
      })
      expect(projection.stalenessByRunId['run-3']).toBeUndefined()
      expect(projection.stalenessByRunId['run-4']).toEqual({
        state: 'unknown',
        reasons: ['incomplete-run']
      })
      expect(projection.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
    }
  )

  it('ignores a failed run when execution never reached the kernel', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'prepare-data', 'x = 1', 1),
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-2', 'consume-data', 'result = x + 1', 2),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['x'],
          mutatedNames: []
        }
      },
      {
        run: {
          ...run('run-3', 'rejected-update', 'x = 2', 3),
          status: 'failed',
          kernelDispatched: false
        },
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      }
    ])

    expect(projection.stalenessByRunId['run-2']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-3']).toBeUndefined()
  })

  it('follows aliases when an incomplete run may mutate their shared root', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'prepare-data', 'a = []', 1),
        facts: { state: 'available', definedNames: ['a'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-2', 'consume-data', 'size = len(a)', 2),
        facts: {
          state: 'available',
          definedNames: ['size'],
          usedNames: ['a'],
          mutatedNames: []
        }
      },
      {
        run: {
          ...run('run-3', 'partial-alias-update', 'b = a\nb.append(1)\nraise RuntimeError()', 3),
          status: 'failed'
        },
        facts: {
          state: 'available',
          definedNames: ['b'],
          usedNames: ['a', 'b'],
          mutatedNames: ['b'],
          aliases: [{ target: 'b', source: 'a', kind: 'reference' }]
        }
      }
    ])

    expect(projection.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
    expect(projection.stalenessByRunId['run-3']).toBeUndefined()
  })

  it('follows statically known return aliases within an incomplete run', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'prepare-array', 'arr = np.arange(3)', 1),
        facts: {
          state: 'available',
          definedNames: ['arr'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [
            {
              name: 'numpy.ndarray',
              kind: 'python-class',
              complete: true,
              fields: [],
              methods: [
                { name: 'reshape', effect: 'read', returnType: 'numpy.ndarray' },
                { name: 'sort', effect: 'mutate' }
              ]
            }
          ],
          typeBindings: [{ target: 'arr', typeName: 'numpy.ndarray' }]
        }
      },
      {
        run: run('run-2', 'consume-array', 'snapshot = arr.copy()', 2),
        facts: {
          state: 'available',
          definedNames: ['snapshot'],
          usedNames: ['arr'],
          mutatedNames: []
        }
      },
      {
        run: {
          ...run(
            'run-3',
            'failed-view-update',
            'view = arr.reshape(-1)\nview.sort()\nraise RuntimeError()',
            3
          ),
          status: 'failed'
        },
        facts: {
          state: 'available',
          definedNames: ['view'],
          usedNames: ['arr', 'view'],
          mutatedNames: [],
          receiverCalls: [
            {
              receiver: 'arr',
              member: 'reshape',
              argumentNames: [],
              resultNames: ['view'],
              keywordArguments: []
            },
            {
              receiver: 'view',
              member: 'sort',
              kind: 'mutating',
              argumentNames: [],
              resultNames: [],
              keywordArguments: []
            }
          ]
        }
      }
    ])

    expect(projection.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
    expect(projection.stalenessByRunId['run-3']).toBeUndefined()
  })

  it('keeps known read-only receiver calls clear when a later statement fails', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'prepare-data', 'df = DataFrame()', 1),
        facts: {
          state: 'available',
          definedNames: ['df'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [
            {
              name: 'DataFrame',
              kind: 'python-class',
              complete: true,
              fields: [],
              methods: [{ name: 'head', effect: 'read' }]
            }
          ],
          typeBindings: [{ target: 'df', typeName: 'DataFrame' }]
        }
      },
      {
        run: run('run-2', 'consume-data', 'snapshot = df', 2),
        facts: {
          state: 'available',
          definedNames: ['snapshot'],
          usedNames: ['df'],
          mutatedNames: []
        }
      },
      {
        run: {
          ...run('run-3', 'failed-read', 'df.head()\nraise RuntimeError()', 3),
          status: 'failed'
        },
        facts: {
          state: 'available',
          definedNames: [],
          usedNames: ['df'],
          mutatedNames: [],
          receiverCalls: [
            {
              receiver: 'df',
              member: 'head',
              argumentNames: [],
              resultNames: [],
              keywordArguments: []
            }
          ]
        }
      }
    ])

    expect(projection.stalenessByRunId['run-2']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-3']).toBeUndefined()
  })

  it('keeps class behavior uncertain after an incomplete monkey patch', () => {
    const modelSummary = {
      name: 'Model',
      kind: 'python-class' as const,
      complete: true,
      fields: [],
      methods: [{ name: 'inspect', effect: 'read' as const }]
    }
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'prepare-models', 'a = Model()\nb = Model()', 1),
        facts: {
          state: 'available',
          definedNames: ['Model', 'a', 'b'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [modelSummary],
          typeBindings: [
            { target: 'a', typeName: 'Model' },
            { target: 'b', typeName: 'Model' }
          ]
        }
      },
      {
        run: run('run-2', 'inspect-model', 'result = a.inspect()', 2),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['a'],
          mutatedNames: [],
          receiverCalls: [
            {
              receiver: 'a',
              member: 'inspect',
              argumentNames: [],
              resultNames: ['result'],
              keywordArguments: []
            }
          ]
        }
      },
      {
        run: {
          ...run('run-3', 'failed-patch', 'Model.inspect = replacement\nraise RuntimeError()', 3),
          status: 'failed'
        },
        facts: {
          state: 'available',
          definedNames: [],
          usedNames: ['Model', 'replacement'],
          mutatedNames: [],
          memberWrites: [{ receiver: 'Model', member: 'inspect', scope: 'type' }]
        }
      },
      {
        run: run('run-4', 'inspect-new-model', 'c = Model()\nnext_result = c.inspect()', 4),
        facts: {
          state: 'available',
          definedNames: ['c', 'next_result'],
          usedNames: ['Model', 'c'],
          mutatedNames: [],
          typeBindings: [{ target: 'c', typeName: 'Model' }],
          receiverCalls: [
            {
              receiver: 'c',
              member: 'inspect',
              argumentNames: [],
              resultNames: ['next_result'],
              keywordArguments: []
            }
          ]
        }
      }
    ])

    expect(projection.stalenessByRunId['run-2']?.state).toBe('unknown')
    expect(projection.stalenessByRunId['run-3']).toBeUndefined()
    expect(projection.stalenessByRunId['run-4']?.state).toBe('unknown')
  })

  it('keeps R6 behavior uncertain after an incomplete method replacement', () => {
    const rRun = (
      runId: string,
      cellId: string,
      script: string,
      executionCount: number
    ): NotebookRunRecord => ({
      ...run(runId, cellId, script, executionCount),
      kernelKind: 'r' as const,
      environment: 'default-r'
    })
    const projection = projectNotebookDependencies([
      {
        run: rRun('run-1', 'prepare-counter', 'counter <- Counter$new()', 1),
        facts: {
          state: 'available',
          definedNames: ['Counter', 'counter'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [
            {
              name: 'Counter',
              kind: 'r-r6',
              complete: true,
              fields: [],
              methods: [{ name: 'get', effect: 'read' }]
            }
          ],
          typeBindings: [{ target: 'counter', typeName: 'Counter' }]
        }
      },
      {
        run: rRun('run-2', 'read-counter', 'result <- counter$get()', 2),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['counter'],
          mutatedNames: [],
          receiverCalls: [
            {
              receiver: 'counter',
              member: 'get',
              argumentNames: [],
              resultNames: ['result'],
              keywordArguments: []
            }
          ]
        }
      },
      {
        run: {
          ...rRun(
            'run-3',
            'failed-replacement',
            'Counter$set("public", "get", replacement)\nstop("failed")',
            3
          ),
          status: 'failed'
        },
        facts: {
          state: 'available',
          definedNames: [],
          usedNames: ['Counter', 'replacement'],
          mutatedNames: [],
          receiverCalls: [
            {
              receiver: 'Counter',
              member: 'set',
              argumentNames: ['replacement'],
              resultNames: [],
              keywordArguments: []
            }
          ]
        }
      },
      {
        run: rRun(
          'run-4',
          'read-new-counter',
          'next_counter <- Counter$new()\nnext_result <- next_counter$get()',
          4
        ),
        facts: {
          state: 'available',
          definedNames: ['next_counter', 'next_result'],
          usedNames: ['Counter', 'next_counter'],
          mutatedNames: [],
          typeBindings: [{ target: 'next_counter', typeName: 'Counter' }],
          receiverCalls: [
            {
              receiver: 'next_counter',
              member: 'get',
              argumentNames: [],
              resultNames: ['next_result'],
              keywordArguments: []
            }
          ]
        }
      }
    ])

    expect(projection.stalenessByRunId['run-2']?.state).toBe('unknown')
    expect(projection.stalenessByRunId['run-3']).toBeUndefined()
    expect(projection.stalenessByRunId['run-4']?.state).toBe('unknown')
  })

  it.each(['analysis-unavailable', 'opaque-call'])(
    'keeps the namespace unknown after %s hides possible bindings',
    (reason) => {
      const projection = projectNotebookDependencies([
        {
          run: run('run-1', 'hidden-binding', 'hidden_side_effect()', 1),
          facts: { state: 'unknown', reasons: [reason] }
        },
        {
          run: run('run-2', 'read-hidden', 'result = hidden', 2),
          facts: {
            state: 'available',
            definedNames: ['result'],
            usedNames: ['hidden'],
            mutatedNames: []
          }
        }
      ])

      expect(projection.stalenessByRunId['run-2']).toEqual({
        state: 'unknown',
        reasons: [reason]
      })
    }
  )

  it('does not retroactively mark unrelated history unknown after an opaque call', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-a', 'a = 1', 1),
        facts: { state: 'available', definedNames: ['a'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-2', 'define-b', 'b = 2', 2),
        facts: { state: 'available', definedNames: ['b'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-3', 'opaque', 'hidden_side_effect()', 3),
        facts: { state: 'unknown', reasons: ['opaque-call'] }
      },
      {
        run: run('run-4', 'read-hidden', 'result = hidden', 4),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['hidden'],
          mutatedNames: []
        }
      }
    ])

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-2']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['opaque-call']
    })
    expect(projection.stalenessByRunId['run-4']).toEqual({
      state: 'unknown',
      reasons: ['opaque-call']
    })
  })

  it('limits opaque mutation uncertainty to the receiver dependency chain', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'unrelated-source', 'x = 1', 1),
        facts: { state: 'available', definedNames: ['x'], usedNames: [], mutatedNames: [] }
      },
      {
        run: run('run-2', 'unrelated-result', 'y = x + 1', 2),
        facts: { state: 'available', definedNames: ['y'], usedNames: ['x'], mutatedNames: [] }
      },
      {
        run: run('run-3', 'model', 'model = make_model()', 3),
        facts: {
          state: 'available',
          definedNames: ['model'],
          usedNames: ['make_model'],
          mutatedNames: []
        }
      },
      {
        run: run('run-4', 'model-result', 'result = model', 4),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['model'],
          mutatedNames: []
        }
      },
      {
        run: run('run-5', 'fit', 'model.fit(data)', 5),
        facts: {
          state: 'unknown',
          reasons: ['opaque-mutation'],
          usedNames: ['model', 'data'],
          possiblyMutatedNames: ['model']
        }
      }
    ])

    expect(projection.stalenessByRunId['run-2']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
    expect(projection.invalidatedByRunId['run-5']).toEqual([
      {
        runId: 'run-4',
        cellId: 'model-result',
        names: ['model'],
        state: 'unknown',
        reasons: ['opaque-mutation']
      }
    ])
  })

  it('preserves UTF-8 history when extending a sidecar and when its clone source changes', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-dependencies-'))
    temporaryRoots.push(storageRoot)
    const runs = Array.from({ length: 20 }, (_, i) =>
      run(
        'run-' + i,
        'cell-' + i,
        'from pathlib import Path\n路径 = Path("结果.csv").read_bytes().split()\nPath("报告").write_text(str(路径))',
        i
      )
    )
    const request = { projectId: 'p', sessionId: 's' }
    const path = join(storageRoot, 'notebooks', 'p', 's', 'cache', 'dependency-analysis.json')
    let clones = 0
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: async () => runs },
      cloneFileExclusive: async (source, destination) => {
        if (++clones === 2) {
          const contents = await readFile(source, 'utf8')
          await rename(source, source + '.old')
          await writeFile(source, contents.replace('run-0', 'bad-0'))
        }
        await copyFile(source, destination)
      }
    })
    await analyzer.project(request)
    const original = JSON.parse(await readFile(path, 'utf8'))
    for (const i of [20, 21]) {
      const info = await stat(path, { bigint: true })
      const before = clones
      expect(info.size).toBeGreaterThan(128n * 1024n)
      runs.push(run('run-' + i, 'cell-' + i, '大小 = len(路径)', i))
      await analyzer.project(request)
      if (process.platform !== 'win32' && info.ino && info.ctimeNs % 1_000_000n)
        expect(clones).toBe(before + 1)
      const saved = JSON.parse(await readFile(path, 'utf8'))
      expect(Object.keys(saved.runs)).toEqual(runs.map((r) => r.runId))
      expect(saved.runs['run-0']).toEqual(original.runs['run-0'])
    }
  })

  it('persists facts and accepts a v1 sidecar without projection snapshots', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-dependencies-'))
    temporaryRoots.push(storageRoot)
    const runs = [
      run('run-1', 'prepare-data', 'x = 1', 1),
      run('run-2', 'make-result', 'y = x', 2),
      run('run-3', 'new-call', 'x = 2', 3)
    ]
    const analyze = vi.fn(async (_interpreter, _language, sources: readonly string[]) =>
      sources.map((source) =>
        source.startsWith('y')
          ? {
              state: 'available' as const,
              definedNames: ['y'],
              usedNames: ['x'],
              mutatedNames: [],
              aliases: [{ target: 'y', source: 'x', kind: 'reference' as const }]
            }
          : {
              state: 'available' as const,
              definedNames: ['x'],
              usedNames: [],
              mutatedNames: []
            }
      )
    )
    const repository = { readSessionRuns: vi.fn(async () => runs) }
    const analyzer = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })

    const first = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun: runs[2],
      interpreter: { command: 'python' }
    })
    expect(first.stalenessByRunId['run-2']?.state).toBe('stale')
    const sidecarPath = join(
      storageRoot,
      'notebooks',
      'default-project',
      'session-1',
      'cache',
      'dependency-analysis.json'
    )
    const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as Record<string, unknown>
    expect(sidecar).toMatchObject({
      version: 1,
      analyzerVersion: 1,
      analyzerRevision: expect.any(String)
    })
    delete sidecar.analyzerRevision
    delete sidecar.projectionSnapshots
    await writeFile(sidecarPath, JSON.stringify(sidecar))

    const restored = new NotebookDependencyAnalyzer({
      storageRoot,
      repository,
      analyze: vi.fn(async () => {
        throw new Error('cached analysis should be reused')
      })
    })
    await expect(
      restored.project({ projectId: 'default-project', sessionId: 'session-1' })
    ).resolves.toEqual(first)
  })

  it('invalidates cached facts when helper identity metadata changes', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-helper-checksum-'))
    temporaryRoots.push(storageRoot)
    const helper = {
      helperId: 'csv-helper',
      skillIdentity: 'skill://csv-helper',
      packageOrigin: 'test',
      interfaceRevision: '1',
      registeredGeneration: 'generation-1',
      exports: ['read_inputs'],
      source: 'def read_inputs():\n    return open("input.csv")',
      sourceDigest: 'digest-csv-helper'
    }
    const runs = [
      {
        ...run('run-1', 'helper', 'data = read_inputs()', 1),
        helperModules: [helper],
        helperEvidenceStatus: { state: 'complete' as const }
      }
    ]
    const repository = { readSessionRuns: vi.fn(async () => runs) }
    const facts = {
      state: 'available' as const,
      definedNames: ['data'],
      usedNames: ['read_inputs'],
      mutatedNames: []
    }
    const firstAnalyze = vi.fn(async () => [facts])
    await new NotebookDependencyAnalyzer({
      storageRoot,
      repository,
      analyze: firstAnalyze
    }).project({ projectId: 'default-project', sessionId: 'session-1' })
    expect(firstAnalyze).toHaveBeenCalledOnce()

    runs[0] = {
      ...runs[0],
      helperModules: [{ ...helper, registeredGeneration: 'generation-2' }]
    }
    const secondAnalyze = vi.fn(async () => [facts])
    await new NotebookDependencyAnalyzer({
      storageRoot,
      repository,
      analyze: secondAnalyze
    }).project({ projectId: 'default-project', sessionId: 'session-1' })
    expect(secondAnalyze).toHaveBeenCalledOnce()
  })

  it('does not let a blocked session delay dependency projection for another session', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-projection-queue-'))
    temporaryRoots.push(storageRoot)
    let releaseFirstSession!: () => void
    const firstSessionGate = new Promise<void>((resolve) => {
      releaseFirstSession = resolve
    })
    let markFirstSessionStarted!: () => void
    const firstSessionStarted = new Promise<void>((resolve) => {
      markFirstSessionStarted = resolve
    })
    let firstSessionReleased = false
    let secondSessionStartedWhileFirstWasBlocked = false
    const repository = {
      readSessionRuns: vi.fn(async (_projectId: string, sessionId: string) => {
        if (sessionId === 'session-1') {
          markFirstSessionStarted()
          await firstSessionGate
        } else {
          secondSessionStartedWhileFirstWasBlocked = !firstSessionReleased
        }
        return []
      })
    }
    const analyzer = new NotebookDependencyAnalyzer({ storageRoot, repository })

    const first = analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    await firstSessionStarted
    const second = analyzer.project({ projectId: 'default-project', sessionId: 'session-2' })
    await Promise.resolve()
    await Promise.resolve()
    firstSessionReleased = true
    releaseFirstSession()
    await Promise.all([first, second])

    expect(secondSessionStartedWhileFirstWasBlocked).toBe(true)
  })

  it('keeps dependency operations for the same session serialized', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-single-session-queue-'))
    temporaryRoots.push(storageRoot)
    let releaseFirstOperation!: () => void
    const firstOperationGate = new Promise<void>((resolve) => {
      releaseFirstOperation = resolve
    })
    let markFirstOperationStarted!: () => void
    const firstOperationStarted = new Promise<void>((resolve) => {
      markFirstOperationStarted = resolve
    })
    let callCount = 0
    let secondOperationStartedWhileFirstWasBlocked = false
    const repository = {
      readSessionRuns: vi.fn(async () => {
        callCount += 1
        if (callCount === 1) {
          markFirstOperationStarted()
          await firstOperationGate
        } else {
          secondOperationStartedWhileFirstWasBlocked = true
        }
        return []
      })
    }
    const analyzer = new NotebookDependencyAnalyzer({ storageRoot, repository })

    const first = analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    await firstOperationStarted
    const second = analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    await Promise.resolve()
    await Promise.resolve()
    expect(secondOperationStartedWhileFirstWasBlocked).toBe(false)
    releaseFirstOperation()
    await Promise.all([first, second])

    expect(callCount).toBe(2)
  })

  it('only appends a newly completed run to an unchanged session projection', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-incremental-projection-'))
    temporaryRoots.push(storageRoot)
    const runs = [run('run-1', 'prepare-data', 'x = 1', 1)]
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const append = vi.spyOn(NotebookDependencyProjector.prototype, 'append')

    try {
      await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
      runs.push(run('run-2', 'make-result', 'y = x + 1', 2))
      await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })

      expect(append).toHaveBeenCalledTimes(2)
    } finally {
      append.mockRestore()
    }
  })

  it('rebuilds obsolete Run facts while retaining a finalized epoch on upgrade', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-analysis-upgrade-'))
    temporaryRoots.push(storageRoot)
    const runs = [run('r1', 'c1', 'x = 1', 1)]
    const options = { storageRoot, repository: { readSessionRuns: async () => runs } }
    const request = { projectId: 'project', sessionId: 'session' }
    const old = new NotebookDependencyAnalyzer(options)
    const expected = await old.project(request)
    await old.finalizeEpochs({ ...request, kernelEpochIds: ['epoch-1'] })
    const path = join(storageRoot, 'notebooks/project/session/cache/dependency-analysis.json')
    const cache = JSON.parse(await readFile(path, 'utf8'))
    const groups = Object.keys(cache.projectionSnapshots)
    expect(groups).toHaveLength(1)
    cache.analyzerRevision = 'previous-revision'
    cache.runs.r1 = { checksum: 'obsolete', facts: { state: 'obsolete' } }
    cache.projectionSnapshots[groups[0]!].checksum = 'obsolete'
    await writeFile(path, JSON.stringify(cache))
    await expect(new NotebookDependencyAnalyzer(options).project(request)).resolves.toEqual(
      expected
    )
    const updated = JSON.parse(await readFile(path, 'utf8'))
    expect(updated.analyzerRevision).not.toBe(cache.analyzerRevision)
    expect(Object.keys(updated.projectionSnapshots)).toEqual(groups)
    expect(updated.projectionSnapshots[groups[0]!].checksum).not.toBe('obsolete')
  })

  it('keeps a long epoch incremental and restores its finalized snapshot without replay', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-long-epoch-projection-'))
    temporaryRoots.push(storageRoot)
    const runs = Array.from({ length: 256 }, (_, index) =>
      run(`run-${index + 1}`, `cell-${index + 1}`, `value_${index + 1} = ${index + 1}`, index + 1)
    )
    const analyze = vi.fn<AnalyzeNotebookScripts>(async (...args) =>
      args[2].map(() => ({
        state: 'available' as const,
        definedNames: [],
        usedNames: [],
        mutatedNames: []
      }))
    )
    const repository = { readSessionRuns: vi.fn(async () => runs) }
    const analyzer = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
    const append = vi.spyOn(NotebookDependencyProjector.prototype, 'append')

    try {
      await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
      runs.push(run('run-257', 'cell-257', 'value_257 = 257', 257))
      await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
      await analyzer.finalizeEpochs({
        projectId: 'default-project',
        sessionId: 'session-1',
        kernelEpochIds: ['epoch-1']
      })
      await new NotebookDependencyAnalyzer({ storageRoot, repository, analyze }).project({
        projectId: 'default-project',
        sessionId: 'session-1'
      })

      expect(analyze.mock.calls.map(([, , sources]) => sources.length)).toEqual([256, 1])
      expect(append).toHaveBeenCalledTimes(257)
    } finally {
      append.mockRestore()
    }
  })

  it('rebuilds only the affected kernel epoch when a historical run changes', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-epoch-projection-'))
    temporaryRoots.push(storageRoot)
    const runs = [
      run('run-1', 'prepare-data', 'x = 1', 1),
      run('run-2', 'make-result', 'y = x + 1', 2)
    ]
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const append = vi.spyOn(NotebookDependencyProjector.prototype, 'append')

    try {
      await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
      runs.push({
        ...run('run-3', 'new-epoch', 'z = 1', 3),
        kernelEpochId: 'epoch-2'
      })
      await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
      runs[0] = run('run-1', 'prepare-data', 'q = 2', 1)
      await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })

      expect(append).toHaveBeenCalledTimes(5)
    } finally {
      append.mockRestore()
    }
  })

  it('persists an explicitly retired kernel epoch projection for restart reuse', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-epoch-snapshot-'))
    temporaryRoots.push(storageRoot)
    const runs = [
      run('run-1', 'prepare-data', 'x = 1', 1),
      run('run-2', 'make-result', 'y = x + 1', 2)
    ]
    const repository = { readSessionRuns: vi.fn(async () => runs) }
    const analyzer = new NotebookDependencyAnalyzer({ storageRoot, repository })
    await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1'
    })
    const sidecarPath = join(
      storageRoot,
      'notebooks',
      'default-project',
      'session-1',
      'cache',
      'dependency-analysis.json'
    )
    const initialSidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      version: number
      projectionSnapshots: Record<string, unknown>
    }
    expect(Object.keys(initialSidecar.projectionSnapshots)).toHaveLength(0)

    await analyzer.finalizeEpochs({
      projectId: 'default-project',
      sessionId: 'session-1',
      kernelEpochIds: ['epoch-1']
    })
    const finalizedSidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      version: number
      projectionSnapshots: Record<string, unknown>
    }
    expect(finalizedSidecar.version).toBe(1)
    expect(Object.keys(finalizedSidecar.projectionSnapshots)).toHaveLength(1)

    const append = vi.spyOn(NotebookDependencyProjector.prototype, 'append')
    try {
      await new NotebookDependencyAnalyzer({ storageRoot, repository }).project({
        projectId: 'default-project',
        sessionId: 'session-1'
      })
      expect(append).not.toHaveBeenCalled()
      const restoredSidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
        projectionSnapshots: Record<string, unknown>
      }
      expect(Object.keys(restoredSidecar.projectionSnapshots)).toHaveLength(1)
    } finally {
      append.mockRestore()
    }
  })

  it.each([
    ['Python', 'python' as const, 'default-python', "output_path = 'figures/python.png'"],
    ['R', 'r' as const, 'default-r', "output_path <- 'figures/r.png'"]
  ])(
    'projects a persisted static path from a prior %s run',
    async (_name, language, environment, script) => {
      const storageRoot = await mkdtemp(join(tmpdir(), `open-science-${language}-file-context-`))
      temporaryRoots.push(storageRoot)
      const analyzedRun = {
        ...run('run-1', 'define-output', script, 1),
        kernelKind: language,
        environment
      }
      const runs: NotebookRunRecord[] = [analyzedRun]
      const analyzer = new NotebookDependencyAnalyzer({
        storageRoot,
        repository: { readSessionRuns: vi.fn(async () => runs) }
      })

      await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun: analyzedRun,
        interpreter: language === 'r' ? unusedR : unusedPython
      })
      runs.push({
        ...run('current-run', 'save-output', '', 2),
        kernelKind: language,
        environment,
        status: 'running'
      })

      await expect(
        analyzer.sourceFileAccessContext({
          projectId: 'default-project',
          sessionId: 'session-1',
          currentRunId: 'current-run',
          language,
          environment,
          kernelEpochId: 'epoch-1'
        })
      ).resolves.toMatchObject({
        staticStrings: [
          {
            name: 'output_path',
            value: language === 'r' ? 'figures/r.png' : 'figures/python.png'
          }
        ]
      })
    }
  )

  it('projects non-file kernel bindings transiently without persisting them in file context', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-kernel-binding-context-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run(
      'run-1',
      'prepare-values',
      'import numpy as np\nx = np.linspace(0, 1, 10)',
      1
    )
    const runs: NotebookRunRecord[] = [analyzedRun]
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    runs.push({ ...run('current-run', 'plot-values', '', 2), status: 'running' })

    await expect(
      analyzer.sourceFileAccessContext({
        projectId: 'default-project',
        sessionId: 'session-1',
        currentRunId: 'current-run',
        language: 'python',
        environment: 'default-python',
        kernelEpochId: 'epoch-1'
      })
    ).resolves.toMatchObject({ resolvedKernelNames: expect.arrayContaining(['np', 'x']) })
    await expect(
      readFile(
        join(
          storageRoot,
          'notebooks',
          'default-project',
          'session-1',
          'cache',
          'dependency-analysis.json'
        ),
        'utf8'
      )
    ).resolves.not.toContain('resolvedKernelNames')
  })

  it.each([
    [
      'Python',
      'python' as const,
      'default-python',
      "names = ['sin', 'cos']",
      [
        'import matplotlib.pyplot as plt',
        'for name in names:',
        "    plt.savefig(f'figures/{name}.png')"
      ].join('\n')
    ],
    [
      'R',
      'r' as const,
      'default-r',
      "names <- c('sin', 'cos')",
      [
        "paths <- glue::glue('figures/{names}.png')",
        'for (path in paths) ggplot2::ggsave(filename = path)'
      ].join('\n')
    ]
  ])(
    'uses a prior static collection when analyzing a later %s run',
    async (_name, language, environment, defineScript, useScript) => {
      const storageRoot = await mkdtemp(
        join(tmpdir(), `open-science-${language}-collection-chain-`)
      )
      temporaryRoots.push(storageRoot)
      const runs: NotebookRunRecord[] = [
        {
          ...run('run-1', 'define-collection', defineScript, 1),
          kernelKind: language,
          environment
        },
        {
          ...run('run-2', 'use-collection', useScript, 2),
          kernelKind: language,
          environment
        }
      ]
      await new NotebookDependencyAnalyzer({
        storageRoot,
        repository: { readSessionRuns: vi.fn(async () => runs) }
      }).project({ projectId: 'default-project', sessionId: 'session-1' })

      const sidecar = JSON.parse(
        await readFile(
          join(
            storageRoot,
            'notebooks',
            'default-project',
            'session-1',
            'cache',
            'dependency-analysis.json'
          ),
          'utf8'
        )
      ) as { runs: Record<string, { facts: { state: string; usedNames: string[] } }> }
      expect(sidecar.runs['run-2']?.facts).toMatchObject({
        state: 'available',
        usedNames: expect.arrayContaining(['names'])
      })
    }
  )

  it.each([
    [
      'Python sequence',
      'python' as const,
      'default-python',
      "names = ['sin', 'cos']",
      unusedPython,
      { name: 'names', values: ['sin', 'cos'] }
    ],
    [
      'R sequence',
      'r' as const,
      'default-r',
      "names <- c('sin', 'cos')",
      unusedR,
      { name: 'names', values: ['sin', 'cos'] }
    ],
    [
      'Python mapping',
      'python' as const,
      'default-python',
      "outputs = {'sin': 'figures/sin.png', 'cos': 'figures/cos.png'}",
      unusedPython,
      {
        name: 'outputs',
        values: ['figures/sin.png', 'figures/cos.png'],
        entries: [
          { key: 'sin', value: 'figures/sin.png' },
          { key: 'cos', value: 'figures/cos.png' }
        ]
      }
    ],
    [
      'R named collection',
      'r' as const,
      'default-r',
      "outputs <- list(sin = 'figures/sin.png', cos = 'figures/cos.png')",
      unusedR,
      {
        name: 'outputs',
        values: ['figures/sin.png', 'figures/cos.png'],
        entries: [
          { key: 'sin', value: 'figures/sin.png' },
          { key: 'cos', value: 'figures/cos.png' }
        ]
      }
    ]
  ])(
    'projects a persisted static collection from a prior %s run',
    async (_name, language, environment, script, interpreter, expectedCollection) => {
      const storageRoot = await mkdtemp(join(tmpdir(), `open-science-${language}-collection-`))
      temporaryRoots.push(storageRoot)
      const analyzedRun = {
        ...run('run-1', 'define-collection', script, 1),
        kernelKind: language,
        environment
      }
      const runs: NotebookRunRecord[] = [analyzedRun]
      const analyzer = new NotebookDependencyAnalyzer({
        storageRoot,
        repository: { readSessionRuns: vi.fn(async () => runs) }
      })

      await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun: analyzedRun,
        interpreter
      })
      runs.push({
        ...run('current-run', 'use-collection', '', 2),
        kernelKind: language,
        environment,
        status: 'running'
      })

      await expect(
        analyzer.sourceFileAccessContext({
          projectId: 'default-project',
          sessionId: 'session-1',
          currentRunId: 'current-run',
          language,
          environment,
          kernelEpochId: 'epoch-1'
        })
      ).resolves.toMatchObject({
        staticStrings: [],
        staticCollections: [expectedCollection],
        localFileWrappers: []
      })
    }
  )

  it('persists a scalar record path and immutable rows without persisting the selected row', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-record-path-context-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run(
      'run-1',
      'select-record-path',
      [
        "records = (('outputs/target-0.25.txt', '0.25'), ('outputs/target-0.50.txt', '0.50'))",
        'target_path = records[-1][0]',
        'row = records[0]'
      ].join('\n'),
      1
    )
    const runs: NotebookRunRecord[] = [analyzedRun]
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    runs.push({ ...run('current-run', 'consume-path', '', 2), status: 'running' })

    await expect(
      analyzer.sourceFileAccessContext({
        projectId: 'default-project',
        sessionId: 'session-1',
        currentRunId: 'current-run',
        language: 'python',
        environment: 'default-python',
        kernelEpochId: 'epoch-1'
      })
    ).resolves.toMatchObject({
      staticStrings: [{ name: 'target_path', value: 'outputs/target-0.50.txt' }],
      staticCollections: [
        {
          name: 'records',
          values: ['outputs/target-0.25.txt', '0.25', 'outputs/target-0.50.txt', '0.50'],
          tupleRows: [
            ['outputs/target-0.25.txt', '0.25'],
            ['outputs/target-0.50.txt', '0.50']
          ]
        }
      ]
    })
  })

  it.each([
    [
      'Python',
      'python' as const,
      'default-python',
      "output_dir = 'figures'",
      "output_path = os.path.join(output_dir, 'chart.png')",
      unusedPython
    ],
    [
      'R',
      'r' as const,
      'default-r',
      "output_dir <- 'figures'",
      "output_path <- file.path(output_dir, 'chart.png')",
      unusedR
    ]
  ])(
    'restores a persisted %s path binding when a later run derives another path',
    async (_name, language, environment, rootScript, derivedScript, interpreter) => {
      const storageRoot = await mkdtemp(join(tmpdir(), `open-science-${language}-path-chain-`))
      temporaryRoots.push(storageRoot)
      const rootRun = {
        ...run('run-1', 'define-output-root', rootScript, 1),
        kernelKind: language,
        environment
      }
      const runs: NotebookRunRecord[] = [rootRun]
      const repository = { readSessionRuns: vi.fn(async () => runs) }
      await new NotebookDependencyAnalyzer({ storageRoot, repository }).project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun: rootRun,
        interpreter
      })

      const derivedRun = {
        ...run('run-2', 'derive-output-path', derivedScript, 2),
        kernelKind: language,
        environment
      }
      runs.push(derivedRun)
      const restored = new NotebookDependencyAnalyzer({ storageRoot, repository })
      await restored.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun: derivedRun,
        interpreter
      })
      runs.push({
        ...run('current-run', 'save-output', '', 3),
        kernelKind: language,
        environment,
        status: 'running'
      })

      const expectedPath =
        language === 'python' ? analyzedPythonPath('figures/chart.png') : 'figures/chart.png'
      await expect(
        restored.sourceFileAccessContext({
          projectId: 'default-project',
          sessionId: 'session-1',
          currentRunId: 'current-run',
          language,
          environment,
          kernelEpochId: 'epoch-1'
        })
      ).resolves.toMatchObject({
        staticStrings: expect.arrayContaining([{ name: 'output_path', value: expectedPath }])
      })

      await expect(
        readFile(
          join(
            storageRoot,
            'notebooks',
            'default-project',
            'session-1',
            'cache',
            'dependency-analysis.json'
          ),
          'utf8'
        ).then((contents) => JSON.parse(contents) as unknown)
      ).resolves.toMatchObject({
        runs: {
          'run-2': {
            fileContext: {
              staticStrings: [{ name: 'output_path', value: expectedPath }]
            }
          }
        }
      })
    }
  )

  it('derives a multi-run path chain while rebuilding a missing sidecar', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-path-chain-rebuild-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = [
      run('run-1', 'define-output-root', "output_dir = 'figures'", 1),
      run('run-2', 'derive-output-path', "output_path = os.path.join(output_dir, 'chart.png')", 2)
    ]
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })

    await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    runs.push({ ...run('current-run', 'save-output', '', 3), status: 'running' })

    await expect(
      analyzer.sourceFileAccessContext({
        projectId: 'default-project',
        sessionId: 'session-1',
        currentRunId: 'current-run',
        language: 'python',
        environment: 'default-python',
        kernelEpochId: 'epoch-1'
      })
    ).resolves.toMatchObject({
      staticStrings: expect.arrayContaining([
        { name: 'output_path', value: analyzedPythonPath('figures/chart.png') }
      ])
    })
  })

  it('refreshes stale prior analysis before resolving context for a new run', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-stale-path-context-'))
    temporaryRoots.push(storageRoot)
    const rootRun = run('run-1', 'define-output', "output_path = 'figures/chart.png'", 1)
    const runs: NotebookRunRecord[] = [rootRun]
    const repository = { readSessionRuns: vi.fn(async () => runs) }
    await new NotebookDependencyAnalyzer({ storageRoot, repository }).project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun: rootRun,
      interpreter: unusedPython
    })
    const sidecarPath = join(
      storageRoot,
      'notebooks',
      'default-project',
      'session-1',
      'cache',
      'dependency-analysis.json'
    )
    const staleSidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      runs: Record<string, { checksum: string }>
    }
    staleSidecar.runs['run-1']!.checksum = 'stale-revision-checksum'
    await writeFile(sidecarPath, JSON.stringify(staleSidecar))
    runs.push({
      ...run('current-run', 'save-output', 'plt.savefig(output_path)', 2),
      status: 'running'
    })
    repository.readSessionRuns.mockClear()

    await expect(
      new NotebookDependencyAnalyzer({ storageRoot, repository }).sourceFileAccessContext({
        projectId: 'default-project',
        sessionId: 'session-1',
        currentRunId: 'current-run',
        language: 'python',
        environment: 'default-python',
        kernelEpochId: 'epoch-1'
      })
    ).resolves.toMatchObject({
      staticStrings: [{ name: 'output_path', value: 'figures/chart.png' }]
    })

    const refreshedSidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      runs: Record<string, { checksum: string }>
    }
    expect(repository.readSessionRuns).toHaveBeenCalledTimes(2)
    expect(repository.readSessionRuns).toHaveBeenNthCalledWith(1, 'default-project', 'session-1')
    expect(repository.readSessionRuns).toHaveBeenNthCalledWith(2, 'default-project', 'session-1', {
      includeEnvironmentManifests: true,
      deferEnvironmentManifest: expect.any(Function)
    })
    expect(refreshedSidecar.runs['run-1']?.checksum).not.toBe('stale-revision-checksum')
    expect(refreshedSidecar.runs['current-run']).toBeUndefined()
  })

  it('keeps lazy environment manifests cache-stable', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-lazy-manifest-cache-'))
    temporaryRoots.push(storageRoot)
    const rootRun = {
      ...run('run-1', 'define-output', "output_path = 'figures/chart.png'", 1),
      environmentCapture: { state: 'available' as const, manifestChecksum: 'a'.repeat(64) }
    }
    const runs: NotebookRunRecord[] = [rootRun]
    const repository = { readSessionRuns: vi.fn(async () => runs) }
    await new NotebookDependencyAnalyzer({ storageRoot, repository }).project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun: rootRun,
      interpreter: unusedPython
    })
    runs.push({
      ...run('current-run', 'save-output', 'plt.savefig(output_path)', 2),
      status: 'running'
    })
    repository.readSessionRuns.mockClear()

    await new NotebookDependencyAnalyzer({ storageRoot, repository }).sourceFileAccessContext({
      projectId: 'default-project',
      sessionId: 'session-1',
      currentRunId: 'current-run',
      language: 'python',
      environment: 'default-python',
      kernelEpochId: 'epoch-1'
    })

    expect(repository.readSessionRuns).toHaveBeenCalledTimes(1)
    expect(repository.readSessionRuns).toHaveBeenCalledWith('default-project', 'session-1')
  })

  it('projects a persisted strict wrapper and invalidates it after its dependency is rebound', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-wrapper-context-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const wrapperRun = run(
      'run-1',
      'define-wrapper',
      ['import matplotlib.pyplot as plt', 'def save_plot(path):', '    plt.savefig(path)'].join(
        '\n'
      ),
      1
    )
    runs.push(wrapperRun)
    await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun: wrapperRun,
      interpreter: unusedPython
    })

    await expect(
      analyzer.sourceFileAccessContext({
        projectId: 'default-project',
        sessionId: 'session-1',
        currentRunId: 'current-run',
        language: 'python',
        environment: 'default-python',
        kernelEpochId: 'epoch-1'
      })
    ).resolves.toMatchObject({
      localFileWrappers: [
        expect.objectContaining({
          name: 'save_plot',
          kind: 'write',
          dependencyNames: ['plt']
        })
      ]
    })

    const rebindRun = run('run-2', 'rebind-wrapper-dependency', 'plt = object()', 2)
    runs.push(rebindRun)
    await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun: rebindRun,
      interpreter: unusedPython
    })

    await expect(
      analyzer.sourceFileAccessContext({
        projectId: 'default-project',
        sessionId: 'session-1',
        currentRunId: 'current-run',
        language: 'python',
        environment: 'default-python',
        kernelEpochId: 'epoch-1'
      })
    ).resolves.toMatchObject({ localFileWrappers: [] })
  })

  it('does not project context across a kernel epoch boundary', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-file-context-epoch-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'define-output', "output_path = 'result.png'", 1)
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    })
    await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun: analyzedRun,
      interpreter: unusedPython
    })

    await expect(
      analyzer.sourceFileAccessContext({
        projectId: 'default-project',
        sessionId: 'session-1',
        currentRunId: 'current-run',
        language: 'python',
        environment: 'default-python',
        kernelEpochId: 'epoch-2'
      })
    ).resolves.toEqual({ staticStrings: [], staticCollections: [], localFileWrappers: [] })
  })

  it('reads a legacy v1 file context without static collections', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-legacy-file-context-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'define-output', "output_path = 'result.png'", 1)
    const runs: NotebookRunRecord[] = [analyzedRun]
    const repository = { readSessionRuns: vi.fn(async () => runs) }
    const analyzer = new NotebookDependencyAnalyzer({ storageRoot, repository })
    await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    const sidecarPath = join(
      storageRoot,
      'notebooks',
      'default-project',
      'session-1',
      'cache',
      'dependency-analysis.json'
    )
    const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      runs: Record<string, { fileContext: { staticCollections?: unknown } }>
    }
    delete sidecar.runs['run-1']!.fileContext.staticCollections
    await writeFile(sidecarPath, JSON.stringify(sidecar))
    runs.push({ ...run('current-run', 'use-output', '', 2), status: 'running' })

    await expect(
      new NotebookDependencyAnalyzer({ storageRoot, repository }).sourceFileAccessContext({
        projectId: 'default-project',
        sessionId: 'session-1',
        currentRunId: 'current-run',
        language: 'python',
        environment: 'default-python',
        kernelEpochId: 'epoch-1'
      })
    ).resolves.toEqual({
      staticStrings: [{ name: 'output_path', value: 'result.png' }],
      staticCollections: [],
      localFileWrappers: [],
      pythonBindings: [{ kind: 'object', name: 'output_path', qualifiedName: 'python.string' }]
    })
  })

  it('rebuilds persisted file context when the cache is malformed', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-corrupt-file-context-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'define-output', "output_path = 'result.png'", 1)
    const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    const analyzer = new NotebookDependencyAnalyzer({ storageRoot, repository })
    await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun: analyzedRun,
      interpreter: unusedPython
    })
    const sidecarPath = join(
      storageRoot,
      'notebooks',
      'default-project',
      'session-1',
      'cache',
      'dependency-analysis.json'
    )
    const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      runs: Record<string, { fileContext: { staticStrings: Array<{ value: unknown }> } }>
    }
    sidecar.runs['run-1']!.fileContext.staticStrings[0]!.value = 42
    await writeFile(sidecarPath, JSON.stringify(sidecar))

    await expect(
      new NotebookDependencyAnalyzer({ storageRoot, repository }).sourceFileAccessContext({
        projectId: 'default-project',
        sessionId: 'session-1',
        currentRunId: 'current-run',
        language: 'python',
        environment: 'default-python',
        kernelEpochId: 'epoch-1'
      })
    ).resolves.toEqual({
      staticStrings: [{ name: 'output_path', value: 'result.png' }],
      staticCollections: [],
      localFileWrappers: [],
      pythonBindings: [{ kind: 'object', name: 'output_path', qualifiedName: 'python.string' }]
    })
  })

  it('rebuilds a persisted static collection when the cache is malformed', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-corrupt-collection-context-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'define-names', "names = ['sin', 'cos']", 1)
    const runs: NotebookRunRecord[] = [analyzedRun]
    const repository = { readSessionRuns: vi.fn(async () => runs) }
    const analyzer = new NotebookDependencyAnalyzer({ storageRoot, repository })
    await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    const sidecarPath = join(
      storageRoot,
      'notebooks',
      'default-project',
      'session-1',
      'cache',
      'dependency-analysis.json'
    )
    const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      runs: Record<string, { fileContext: { staticCollections: Array<{ values: unknown[] }> } }>
    }
    sidecar.runs['run-1']!.fileContext.staticCollections[0]!.values[0] = 42
    await writeFile(sidecarPath, JSON.stringify(sidecar))
    runs.push({ ...run('current-run', 'use-names', '', 2), status: 'running' })

    await expect(
      new NotebookDependencyAnalyzer({ storageRoot, repository }).sourceFileAccessContext({
        projectId: 'default-project',
        sessionId: 'session-1',
        currentRunId: 'current-run',
        language: 'python',
        environment: 'default-python',
        kernelEpochId: 'epoch-1'
      })
    ).resolves.toMatchObject({
      staticCollections: [{ name: 'names', values: ['sin', 'cos'] }]
    })
  })

  it('retries a cached transient analyzer failure on the next projection', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-retry-dependencies-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'prepare-data', 'x = 1', 1)
    const analyze = vi
      .fn()
      .mockResolvedValueOnce([{ state: 'unknown' as const, reasons: ['parser-failed'] }])
      .mockResolvedValueOnce([
        { state: 'available' as const, definedNames: ['x'], usedNames: [], mutatedNames: [] }
      ])
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [analyzedRun]) },
      analyze
    })
    const request = {
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun: analyzedRun,
      interpreter: { command: 'python' }
    }

    await expect(analyzer.project(request)).resolves.toMatchObject({
      stalenessByRunId: { 'run-1': { state: 'unknown', reasons: ['parser-failed'] } }
    })
    await expect(
      analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    ).resolves.toMatchObject({
      stalenessByRunId: { 'run-1': { state: 'clear' } }
    })
    expect(analyze).toHaveBeenCalledTimes(2)
  })

  it('uses the persisted external runtime identity when rebuilding facts', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-external-rebuild-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = {
      ...run('run-1', 'prepare-data', 'x = 1', 1),
      runtimeId: '/external/python'
    }
    const analyze = vi.fn(async () => [
      { state: 'available' as const, definedNames: ['x'], usedNames: [], mutatedNames: [] }
    ])
    const resolveInterpreter = vi.fn(async () => ({ command: '/external/python' }))
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [analyzedRun]) },
      analyze,
      resolveInterpreter
    })

    await expect(
      analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    ).resolves.toMatchObject({ stalenessByRunId: { 'run-1': { state: 'clear' } } })
    expect(resolveInterpreter).toHaveBeenCalledWith(analyzedRun)
    expect(analyze).toHaveBeenCalledWith({ command: '/external/python' }, 'python', ['x = 1'])
  })

  it('preserves external R conda activation metadata when rebuilding facts', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-external-r-rebuild-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = {
      ...run('run-1', 'prepare-data', 'x <- 1', 1),
      kernelKind: 'r' as const,
      environment: 'default-r',
      runtimeId: 'external-r'
    }
    const analyze = vi.fn(async () => [
      { state: 'available' as const, definedNames: ['x'], usedNames: [], mutatedNames: [] }
    ])
    const interpreter = {
      command: 'C:\\miniforge\\envs\\analysis\\Lib\\R\\bin\\Rscript.exe',
      condaPrefix: 'C:\\miniforge\\envs\\analysis'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [analyzedRun]) },
      analyze,
      resolveInterpreter: vi.fn(async () => interpreter)
    })

    await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })

    expect(analyze).toHaveBeenCalledWith(interpreter, 'r', ['x <- 1'])
  })

  it('does not rebuild external-runtime facts with a managed interpreter', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-missing-runtime-rebuild-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = {
      ...run('run-1', 'prepare-data', 'x = 1', 1),
      runtimeId: '/missing/python'
    }
    const analyze = vi.fn()
    const resolveInterpreter = vi.fn(async () => undefined)
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [analyzedRun]) },
      analyze,
      resolveInterpreter
    })

    await expect(
      analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    ).resolves.toMatchObject({
      stalenessByRunId: { 'run-1': { state: 'unknown', reasons: ['parser-unavailable'] } }
    })
    expect(resolveInterpreter).toHaveBeenCalledWith(analyzedRun)
    expect(analyze).not.toHaveBeenCalled()
  })

  it('analyzes historical in-process facts when an external runtime is gone', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-missing-runtime-in-process-'))
    temporaryRoots.push(storageRoot)
    const runs = [
      { ...run('run-1', 'prepare-data', 'x = 1', 1), runtimeId: '/missing/python' },
      { ...run('run-2', 'make-result', 'y = x', 2), runtimeId: '/missing/python' },
      { ...run('run-3', 'new-call', 'x = 2', 3), runtimeId: '/missing/python' }
    ]
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) },
      resolveInterpreter: vi.fn(async () => undefined)
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1'
    })
    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-2']).toEqual({
      state: 'stale',
      causedByRunId: 'run-3',
      names: ['x'],
      path: ['run-1', 'run-2']
    })
    expect(projection.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
  })

  it('resolves each external runtime once while rebuilding a history', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-external-runtime-cache-'))
    temporaryRoots.push(storageRoot)
    const sharedRuntime = 'external-python'
    const otherRuntime = 'other-python'
    const runs = [
      { ...run('run-1', 'prepare-shared', 'x = 1', 1), runtimeId: sharedRuntime },
      { ...run('run-2', 'use-shared', 'y = x + 1', 2), runtimeId: sharedRuntime },
      { ...run('run-3', 'prepare-other', 'z = 1', 3), runtimeId: otherRuntime }
    ]
    const resolveInterpreter = vi.fn(
      async (candidate: import('./run-contract').NotebookAnalysisRun) =>
        candidate.runtimeId === sharedRuntime
          ? { command: sharedRuntime }
          : { command: otherRuntime }
    )
    const analyze = vi.fn(async (_interpreter, _language, sources: readonly string[]) =>
      sources.map(() => ({
        state: 'available' as const,
        definedNames: ['x'],
        usedNames: [],
        mutatedNames: []
      }))
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) },
      analyze,
      resolveInterpreter
    })

    await analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })

    expect(resolveInterpreter).toHaveBeenCalledTimes(2)
    expect(resolveInterpreter.mock.calls.map(([candidate]) => candidate.runtimeId).sort()).toEqual([
      sharedRuntime,
      otherRuntime
    ])
  })

  it('caches an unavailable external runtime for the rest of a projection', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-missing-runtime-cache-'))
    temporaryRoots.push(storageRoot)
    const runtimeId = 'missing-python'
    const runs = [
      { ...run('run-1', 'prepare-data', 'x = 1', 1), runtimeId },
      { ...run('run-2', 'use-data', 'y = x + 1', 2), runtimeId }
    ]
    const resolveInterpreter = vi.fn(async () => undefined)
    const analyze = vi.fn()
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) },
      analyze,
      resolveInterpreter
    })

    await expect(
      analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    ).resolves.toMatchObject({
      stalenessByRunId: {
        'run-1': { state: 'unknown', reasons: ['parser-unavailable'] },
        'run-2': { state: 'unknown', reasons: ['parser-unavailable'] }
      }
    })
    expect(resolveInterpreter).toHaveBeenCalledTimes(1)
    expect(analyze).not.toHaveBeenCalled()
  })

  it('withholds custom analysis when the caller cannot resolve a managed interpreter', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-unsafe-env-rebuild-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = {
      ...run('run-1', 'prepare-data', 'x = 1', 1),
      environment: 'unavailable-environment'
    }
    const analyze = vi.fn()
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [analyzedRun]) },
      managedInterpreter: () => undefined,
      analyze
    })

    await expect(
      analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    ).resolves.toMatchObject({
      stalenessByRunId: { 'run-1': { state: 'unknown', reasons: ['parser-unavailable'] } }
    })
    expect(analyze).not.toHaveBeenCalled()
  })

  it('reuses a cached non-transient unknown analysis after restart', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-unknown-dependencies-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'opaque-call', 'hidden_side_effect()', 1)
    const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    const initial = new NotebookDependencyAnalyzer({
      storageRoot,
      repository,
      analyze: vi.fn(async () => [{ state: 'unknown' as const, reasons: ['opaque-call'] }])
    })
    await initial.project({ projectId: 'default-project', sessionId: 'session-1' })

    const analyze = vi.fn(async () => {
      throw new Error('non-transient analysis should be reused')
    })
    const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })

    await expect(
      restored.project({ projectId: 'default-project', sessionId: 'session-1' })
    ).resolves.toMatchObject({
      stalenessByRunId: { 'run-1': { state: 'unknown', reasons: ['opaque-call'] } }
    })
    expect(analyze).not.toHaveBeenCalled()
  })

  it('discards a corrupt sidecar and rebuilds it', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-corrupt-dependencies-'))
    temporaryRoots.push(storageRoot)
    const cacheRoot = join(storageRoot, 'notebooks', 'default-project', 'session-1', 'cache')
    const analyzedRun = run('run-1', 'prepare', 'x = 1', 1)
    const analyze = vi.fn(async () => [
      { state: 'available' as const, definedNames: ['x'], usedNames: [], mutatedNames: [] }
    ])
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [analyzedRun]) },
      analyze
    })

    const request = { projectId: 'default-project', sessionId: 'session-1' }
    await analyzer.project(request)
    const path = join(cacheRoot, 'dependency-analysis.json')
    const bytes = await readFile(path)
    const corrupt = JSON.stringify({
      version: 1,
      analyzerVersion: 1,
      runs: { 'run-1': { checksum: 'corrupt', facts: 'not-an-object' } }
    })
    await writeFile(path, corrupt.padEnd(bytes.length))
    await analyzer.project(request)

    expect(analyze).toHaveBeenCalledTimes(2)
    expect(JSON.parse(await readFile(path, 'utf8')).runs['run-1']).toBeDefined()
  })

  it.each(['aliases', 'possiblyMutatedNames', 'safeCallNames', 'safeCallArgumentNames'])(
    'rejects oversized live %s facts instead of silently discarding them',
    async (field) => {
      const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-oversized-facts-'))
      temporaryRoots.push(storageRoot)
      const analyzedRun = run('run-1', 'prepare', 'result = 1', 1)
      const analyzer = new NotebookDependencyAnalyzer({
        storageRoot,
        repository: { readSessionRuns: async () => [analyzedRun] },
        analyze: async () => [
          {
            state: 'available',
            definedNames: ['result'],
            usedNames: [],
            mutatedNames: [],
            [field]: Array.from({ length: 513 }, (_, index) =>
              field === 'aliases'
                ? { target: `target-${index}`, source: 'source', kind: 'reference' }
                : `name-${index}`
            )
          }
        ]
      })
      const projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1'
      })
      expect(projection.stalenessByRunId['run-1']).toEqual({
        state: 'unknown',
        reasons: ['invalid-parser-result']
      })
    }
  )

  it('rebuilds a matching current sidecar when available aliases are malformed', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-corrupt-aliases-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'alias', 'b = a', 1)
    const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    const facts = {
      state: 'available' as const,
      definedNames: ['b'],
      usedNames: ['a'],
      mutatedNames: [],
      aliases: [{ target: 'b', source: 'a', kind: 'reference' as const }]
    }
    const sidecarPath = join(
      storageRoot,
      'notebooks',
      'default-project',
      'session-1',
      'cache',
      'dependency-analysis.json'
    )
    const initial = new NotebookDependencyAnalyzer({
      storageRoot,
      repository,
      analyze: vi.fn(async () => [facts])
    })
    await initial.project({ projectId: 'default-project', sessionId: 'session-1' })
    const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      runs: Record<string, { facts: { aliases: unknown } }>
    }
    sidecar.runs['run-1']!.facts.aliases = [{ target: 'b', source: 42, kind: 'reference' }]
    await writeFile(sidecarPath, JSON.stringify(sidecar))

    const analyze = vi.fn(async () => [facts])
    const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
    await restored.project({ projectId: 'default-project', sessionId: 'session-1' })

    expect(analyze).toHaveBeenCalledOnce()
  })

  it('rebuilds a matching current sidecar when built-in container metadata is malformed', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-corrupt-containers-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'container', 'a = {}', 1)
    const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    const facts = {
      state: 'available' as const,
      definedNames: ['a'],
      usedNames: [],
      mutatedNames: [],
      builtinContainerNames: ['a']
    }
    const sidecarPath = join(
      storageRoot,
      'notebooks',
      'default-project',
      'session-1',
      'cache',
      'dependency-analysis.json'
    )
    const initial = new NotebookDependencyAnalyzer({
      storageRoot,
      repository,
      analyze: vi.fn(async () => [facts])
    })
    await initial.project({ projectId: 'default-project', sessionId: 'session-1' })
    const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      runs: Record<string, { facts: { builtinContainerNames: unknown } }>
    }
    sidecar.runs['run-1']!.facts.builtinContainerNames = [42]
    await writeFile(sidecarPath, JSON.stringify(sidecar))

    const analyze = vi.fn(async () => [facts])
    const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
    await restored.project({ projectId: 'default-project', sessionId: 'session-1' })

    expect(analyze).toHaveBeenCalledOnce()
  })

  it.each([
    'priorUsedNames',
    'possiblyUsedNames',
    'copyOnModifyNames',
    'copyOnModifyBindings',
    'copyOnModifyInvalidatedNames'
  ] as const)(
    'rebuilds a matching current sidecar when %s metadata is missing',
    async (missingField) => {
      const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-missing-copy-on-modify-'))
      temporaryRoots.push(storageRoot)
      const analyzedRun = {
        ...run('run-1', 'r-list', 'a <- list(1)', 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
      const facts = {
        state: 'available' as const,
        definedNames: ['a'],
        usedNames: ['list'],
        mutatedNames: [],
        copyOnModifyNames: ['x'],
        copyOnModifyBindings: [{ target: 'a', sourceNames: ['x'] }]
      }
      const sidecarPath = join(
        storageRoot,
        'notebooks',
        'default-project',
        'session-1',
        'cache',
        'dependency-analysis.json'
      )
      const initial = new NotebookDependencyAnalyzer({
        storageRoot,
        repository,
        analyze: vi.fn(async () => [facts])
      })
      await initial.project({ projectId: 'default-project', sessionId: 'session-1' })
      const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
        runs: Record<string, { facts: Record<string, unknown> }>
      }
      delete sidecar.runs['run-1']!.facts[missingField]
      await writeFile(sidecarPath, JSON.stringify(sidecar))

      const analyze = vi.fn(async () => [facts])
      const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
      await restored.project({ projectId: 'default-project', sessionId: 'session-1' })

      expect(analyze).toHaveBeenCalledOnce()
    }
  )

  it('restores callable receiver facts from a current v1 sidecar without reanalysis', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-callable-sidecar-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'call', 'from numpy import sin\ny = sin(x)', 1)
    const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    const facts = {
      state: 'available' as const,
      definedNames: ['sin', 'y'],
      usedNames: ['x'],
      mutatedNames: [],
      typeSummaries: [
        {
          name: 'python-callable:numpy.sin',
          kind: 'python-class' as const,
          fields: [],
          methods: [{ name: '__call__', effect: 'read' as const }]
        }
      ],
      receiverCalls: [
        {
          receiver: 'python-callable:numpy.sin',
          member: '__call__',
          kind: 'callable' as const,
          argumentNames: ['x'],
          resultNames: ['y'],
          keywordArguments: []
        }
      ]
    }
    const initial = new NotebookDependencyAnalyzer({
      storageRoot,
      repository,
      analyze: vi.fn(async () => [facts])
    })
    await initial.project({ projectId: 'default-project', sessionId: 'session-1' })

    const analyze = vi.fn(async () => [facts])
    const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
    await restored.project({ projectId: 'default-project', sessionId: 'session-1' })

    expect(analyze).not.toHaveBeenCalled()
  })

  it('restores unpacked keyword effects from a current v1 sidecar without reanalysis', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-unpacked-keyword-sidecar-'))
    temporaryRoots.push(storageRoot)
    const runs = [
      run('run-1', 'features', 'features = [[1.0], [2.0]]', 1),
      run('run-2', 'snapshot', 'snapshot = len(features)', 2),
      run('run-3', 'import', 'import sklearn.preprocessing as preprocessing', 3),
      run('run-4', 'construct', 'model = preprocessing.StandardScaler()', 4),
      run('run-5', 'configure', 'model.set_params(**params)', 5),
      run('run-6', 'transform', 'model.transform(features)', 6)
    ]
    const typeSummaries = [
      {
        name: 'sklearn.preprocessing',
        kind: 'python-module' as const,
        fields: [],
        methods: [
          {
            name: 'StandardScaler',
            effect: 'read' as const,
            returnType: 'sklearn.preprocessing.StandardScaler'
          }
        ]
      },
      {
        name: 'sklearn.preprocessing.StandardScaler',
        kind: 'python-class' as const,
        fields: [],
        methods: [
          {
            name: 'set_params',
            effect: 'mutate' as const,
            returnType: 'sklearn.preprocessing.StandardScaler'
          },
          { name: 'transform', effect: 'read' as const, returnType: 'numpy.ndarray' }
        ]
      },
      {
        name: 'sklearn.preprocessing.StandardScaler.copy-uncertain',
        kind: 'python-class' as const,
        fields: [],
        methods: [
          {
            name: 'set_params',
            effect: 'mutate' as const,
            returnType: 'sklearn.preprocessing.StandardScaler.copy-uncertain'
          },
          { name: 'transform', effect: 'read' as const, returnType: 'numpy.ndarray' }
        ]
      }
    ]
    const facts = [
      { state: 'available' as const, definedNames: ['features'], usedNames: [], mutatedNames: [] },
      {
        state: 'available' as const,
        definedNames: ['snapshot'],
        usedNames: ['features'],
        mutatedNames: []
      },
      {
        state: 'available' as const,
        definedNames: ['preprocessing'],
        usedNames: [],
        mutatedNames: [],
        typeSummaries,
        typeBindings: [
          { target: 'preprocessing', typeName: 'sklearn.preprocessing', argumentNames: [] }
        ]
      },
      {
        state: 'available' as const,
        definedNames: ['model'],
        usedNames: ['preprocessing'],
        mutatedNames: [],
        receiverCalls: [
          {
            receiver: 'preprocessing',
            member: 'StandardScaler',
            argumentNames: [],
            resultNames: ['model'],
            keywordArguments: []
          }
        ]
      },
      {
        state: 'available' as const,
        definedNames: [],
        usedNames: ['model', 'params'],
        mutatedNames: [],
        receiverCalls: [
          {
            receiver: 'model',
            member: 'set_params',
            argumentNames: ['params'],
            resultNames: [],
            keywordArguments: [
              {
                name: '**',
                argumentNames: ['params'],
                possibleArgumentNames: [],
                staticBoolean: null,
                callableReferences: []
              }
            ]
          }
        ]
      },
      {
        state: 'available' as const,
        definedNames: [],
        usedNames: ['model', 'features'],
        mutatedNames: [],
        receiverCalls: [
          {
            receiver: 'model',
            member: 'transform',
            argumentNames: ['features'],
            positionalArgumentNames: [['features']],
            positionalStaticBooleans: [null],
            resultNames: [],
            keywordArguments: []
          }
        ]
      }
    ]
    const repository = { readSessionRuns: vi.fn(async () => runs) }
    const initial = new NotebookDependencyAnalyzer({
      storageRoot,
      repository,
      analyze: vi.fn(async () => facts)
    })
    const first = await initial.project({ projectId: 'default-project', sessionId: 'session-1' })
    expect(first.stalenessByRunId['run-2']).toMatchObject({ state: 'unknown' })

    const analyze = vi.fn(async () => facts)
    const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
    const second = await restored.project({
      projectId: 'default-project',
      sessionId: 'session-1'
    })

    expect(analyze).not.toHaveBeenCalled()
    expect(second.stalenessByRunId['run-2']).toMatchObject({ state: 'unknown' })
  })

  it('rebuilds a matching current sidecar when type summaries are malformed', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-corrupt-type-summary-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'class', 'class Counter: pass', 1)
    const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    const facts = {
      state: 'available' as const,
      definedNames: ['Counter'],
      usedNames: [],
      mutatedNames: [],
      typeSummaries: [
        {
          name: 'Counter',
          kind: 'python-class' as const,
          fields: [{ name: 'value', relationship: 'value' as const }],
          methods: []
        }
      ]
    }
    const sidecarPath = join(
      storageRoot,
      'notebooks',
      'default-project',
      'session-1',
      'cache',
      'dependency-analysis.json'
    )
    const initial = new NotebookDependencyAnalyzer({
      storageRoot,
      repository,
      analyze: vi.fn(async () => [facts])
    })
    await initial.project({ projectId: 'default-project', sessionId: 'session-1' })
    const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      runs: Record<string, { facts: { typeSummaries: unknown } }>
    }
    sidecar.runs['run-1']!.facts.typeSummaries = [
      {
        name: 'Counter',
        kind: 'python-class',
        fields: [{ name: 'value', relationship: 'sometimes' }],
        methods: []
      }
    ]
    await writeFile(sidecarPath, JSON.stringify(sidecar))

    const analyze = vi.fn(async () => [facts])
    const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
    await restored.project({ projectId: 'default-project', sessionId: 'session-1' })

    expect(analyze).toHaveBeenCalledOnce()
  })

  it.each([
    'returnType',
    'receiverChain',
    'receiverChainFirstArgumentNames',
    'receiverChainPositionalArgumentNames',
    'receiverChainPositionalStaticBooleans',
    'receiverChainKeywordArguments',
    'receiverChainMetadataLength',
    'receiverValueNames',
    'positionalArgumentNames',
    'positionalStaticBooleans',
    'positionalMetadataLength',
    'resultNames',
    'keywordArguments',
    'keywordArgumentCertainty',
    'keywordStaticBoolean',
    'keywordCallableReferences'
  ] as const)(
    'rebuilds a matching current sidecar when scientific effect %s metadata is missing',
    async (field) => {
      const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-corrupt-library-effect-'))
      temporaryRoots.push(storageRoot)
      const analyzedRun = run('run-1', 'numpy', 'result = np.cos(x, out=x)', 1)
      const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
      const facts = {
        state: 'available' as const,
        definedNames: ['result'],
        usedNames: ['np', 'x'],
        mutatedNames: ['x'],
        typeSummaries: [
          {
            name: 'numpy',
            kind: 'python-module' as const,
            fields: [],
            methods: [
              {
                name: 'cos',
                effect: 'read' as const,
                returnType: 'numpy.ndarray',
                mutatesKeyword: 'out'
              }
            ]
          }
        ],
        receiverCalls: [
          {
            receiver: 'np',
            member: 'cos',
            argumentNames: ['x'],
            receiverChain: [],
            receiverChainFirstArgumentNames: [],
            receiverChainPositionalArgumentNames: [],
            receiverChainPositionalStaticBooleans: [],
            receiverChainKeywordArguments: [],
            receiverValueNames: ['np'],
            positionalArgumentNames: [],
            positionalStaticBooleans: [],
            resultNames: ['result'],
            keywordArguments: [{ name: 'out', argumentNames: ['x'] }]
          }
        ]
      }
      const sidecarPath = join(
        storageRoot,
        'notebooks',
        'default-project',
        'session-1',
        'cache',
        'dependency-analysis.json'
      )
      const initial = new NotebookDependencyAnalyzer({
        storageRoot,
        repository,
        analyze: vi.fn(async () => [facts])
      })
      await initial.project({ projectId: 'default-project', sessionId: 'session-1' })
      const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
        runs: Record<
          string,
          {
            facts: {
              typeSummaries: Array<{ methods: Array<Record<string, unknown>> }>
              receiverCalls: Array<Record<string, unknown>>
            }
          }
        >
      }
      if (field === 'returnType') {
        delete sidecar.runs['run-1']!.facts.typeSummaries[0]!.methods[0]!.returnType
      } else if (field === 'receiverChain') {
        delete sidecar.runs['run-1']!.facts.receiverCalls[0]!.receiverChain
      } else if (field === 'receiverChainFirstArgumentNames') {
        delete sidecar.runs['run-1']!.facts.receiverCalls[0]!.receiverChainFirstArgumentNames
      } else if (field === 'receiverChainPositionalArgumentNames') {
        delete sidecar.runs['run-1']!.facts.receiverCalls[0]!.receiverChainPositionalArgumentNames
      } else if (field === 'receiverChainPositionalStaticBooleans') {
        delete sidecar.runs['run-1']!.facts.receiverCalls[0]!.receiverChainPositionalStaticBooleans
      } else if (field === 'receiverChainKeywordArguments') {
        delete sidecar.runs['run-1']!.facts.receiverCalls[0]!.receiverChainKeywordArguments
      } else if (field === 'receiverChainMetadataLength') {
        sidecar.runs['run-1']!.facts.receiverCalls[0]!.receiverChain = ['asarray']
      } else if (field === 'receiverValueNames') {
        delete sidecar.runs['run-1']!.facts.receiverCalls[0]!.receiverValueNames
      } else if (field === 'positionalArgumentNames') {
        delete sidecar.runs['run-1']!.facts.receiverCalls[0]!.positionalArgumentNames
      } else if (field === 'positionalStaticBooleans') {
        delete sidecar.runs['run-1']!.facts.receiverCalls[0]!.positionalStaticBooleans
      } else if (field === 'positionalMetadataLength') {
        sidecar.runs['run-1']!.facts.receiverCalls[0]!.positionalStaticBooleans = [true]
      } else if (field === 'resultNames') {
        delete sidecar.runs['run-1']!.facts.receiverCalls[0]!.resultNames
      } else if (field === 'keywordArguments') {
        delete sidecar.runs['run-1']!.facts.receiverCalls[0]!.keywordArguments
      } else if (field === 'keywordArgumentCertainty') {
        const keywordArguments = sidecar.runs['run-1']!.facts.receiverCalls[0]!
          .keywordArguments as Array<Record<string, unknown>>
        delete keywordArguments[0]!.possibleArgumentNames
      } else {
        const keywordArguments = sidecar.runs['run-1']!.facts.receiverCalls[0]!
          .keywordArguments as Array<Record<string, unknown>>
        delete keywordArguments[0]![
          field === 'keywordStaticBoolean' ? 'staticBoolean' : 'callableReferences'
        ]
      }
      await writeFile(sidecarPath, JSON.stringify(sidecar))

      const analyze = vi.fn(async () => [facts])
      const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
      await restored.project({ projectId: 'default-project', sessionId: 'session-1' })

      expect(analyze).toHaveBeenCalledOnce()
    }
  )

  it.each([
    'scientific-effects-1',
    'scientific-effects-copy-on-modify-3',
    'scientific-effects-copy-on-modify-4',
    'scientific-effects-scoped-python-calls-5',
    'scientific-effects-scoped-r-calls-6',
    'scientific-effects-r-ggplot2-7',
    'scientific-effects-static-loops-8',
    'scientific-corpus-imported-functions-9',
    'scientific-corpus-broader-workflows-10',
    'scientific-corpus-seaborn-tidyverse-11',
    'scientific-model-and-io',
    'scientific-reference-tables-and-bioconductor',
    'scientific-reference-tables-and-bioconductor-2',
    'scientific-reference-tables-and-bioconductor-3',
    'scientific-reference-tables-and-bioconductor-4',
    'scientific-reference-tables-and-bioconductor-5',
    'scientific-reference-tables-and-bioconductor-6',
    'scientific-reference-tables-and-bioconductor-7',
    'scientific-reference-tables-and-bioconductor-8',
    'scientific-python-stdlib-plotting-9',
    'scientific-file-readers-10',
    'scientific-file-readers-11',
    'scientific-file-reader-handles',
    'tree-sitter-in-process-137-scientific-filter-callbacks',
    'tree-sitter-in-process-138-opaque-helper-captures',
    'tree-sitter-in-process-139-r-cat-file-writes'
  ])('reanalyzes a valid v1 sidecar from analyzer revision %s', async (legacyRevision) => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-legacy-v1-checksum-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'numpy', 'x = np.linspace(0, 1, 10)', 1)
    const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    const facts = {
      state: 'available' as const,
      definedNames: ['x'],
      usedNames: ['np'],
      mutatedNames: []
    }
    const sidecarPath = join(
      storageRoot,
      'notebooks',
      'default-project',
      'session-1',
      'cache',
      'dependency-analysis.json'
    )
    const initial = new NotebookDependencyAnalyzer({
      storageRoot,
      repository,
      analyze: vi.fn(async () => [facts])
    })
    await initial.project({ projectId: 'default-project', sessionId: 'session-1' })
    const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      runs: Record<string, { checksum: string }>
    }
    const legacyChecksum = createHash('sha256')
      .update(
        JSON.stringify([
          1,
          legacyRevision,
          analyzedRun.kernelKind,
          analyzedRun.environment,
          analyzedRun.kernelEpochId,
          analyzedRun.script
        ])
      )
      .digest('hex')
    sidecar.runs['run-1']!.checksum = legacyChecksum
    await writeFile(sidecarPath, JSON.stringify(sidecar))

    const analyze = vi.fn(async () => [facts])
    const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
    await restored.project({ projectId: 'default-project', sessionId: 'session-1' })

    expect(analyze).toHaveBeenCalledOnce()
    await expect(readFile(sidecarPath, 'utf8')).resolves.not.toContain(legacyChecksum)
  })

  it('rebuilds a matching current sidecar when receiver calls are missing', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-missing-receiver-calls-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'call', 'result = model.inspect()', 1)
    const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    const facts = {
      state: 'available' as const,
      definedNames: ['result'],
      usedNames: ['model'],
      mutatedNames: [],
      receiverCalls: [{ receiver: 'model', member: 'inspect' }]
    }
    const sidecarPath = join(
      storageRoot,
      'notebooks',
      'default-project',
      'session-1',
      'cache',
      'dependency-analysis.json'
    )
    const initial = new NotebookDependencyAnalyzer({
      storageRoot,
      repository,
      analyze: vi.fn(async () => [facts])
    })
    await initial.project({ projectId: 'default-project', sessionId: 'session-1' })
    const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
      runs: Record<string, { facts: { receiverCalls?: unknown } }>
    }
    delete sidecar.runs['run-1']!.facts.receiverCalls
    await writeFile(sidecarPath, JSON.stringify(sidecar))

    const analyze = vi.fn(async () => [facts])
    const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
    await restored.project({ projectId: 'default-project', sessionId: 'session-1' })

    expect(analyze).toHaveBeenCalledOnce()
  })

  it.each(['usedNames', 'unknownScope', 'safeCallNames'] as const)(
    'rebuilds a matching current sidecar when method %s metadata is missing',
    async (missingField) => {
      const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-missing-method-metadata-'))
      temporaryRoots.push(storageRoot)
      const analyzedRun = run('run-1', 'class', 'class Counter: pass', 1)
      const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
      const facts = {
        state: 'available' as const,
        definedNames: ['Counter'],
        usedNames: [],
        mutatedNames: [],
        typeSummaries: [
          {
            name: 'Counter',
            kind: 'python-class' as const,
            fields: [],
            methods: [
              {
                name: 'get',
                effect: 'read' as const,
                usedNames: ['threshold'],
                safeCallNames: ['len'],
                unknownScope: 'receiver' as const
              }
            ]
          }
        ]
      }
      const sidecarPath = join(
        storageRoot,
        'notebooks',
        'default-project',
        'session-1',
        'cache',
        'dependency-analysis.json'
      )
      const initial = new NotebookDependencyAnalyzer({
        storageRoot,
        repository,
        analyze: vi.fn(async () => [facts])
      })
      await initial.project({ projectId: 'default-project', sessionId: 'session-1' })
      const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
        runs: Record<
          string,
          {
            facts: {
              typeSummaries: Array<{
                methods: Array<Record<string, unknown>>
              }>
            }
          }
        >
      }
      delete sidecar.runs['run-1']!.facts.typeSummaries[0]!.methods[0]![missingField]
      await writeFile(sidecarPath, JSON.stringify(sidecar))

      const analyze = vi.fn(async () => [facts])
      const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
      await restored.project({ projectId: 'default-project', sessionId: 'session-1' })

      expect(analyze).toHaveBeenCalledOnce()
    }
  )

  it.each(['typeBindings', 'receiverCalls'] as const)(
    'rebuilds a matching current sidecar when %s argument names are missing',
    async (collection) => {
      const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-missing-call-arguments-'))
      temporaryRoots.push(storageRoot)
      const analyzedRun = run('run-1', 'call', 'model = Model(data)\nmodel.fit(data)', 1)
      const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
      const facts = {
        state: 'available' as const,
        definedNames: ['model'],
        usedNames: ['Model', 'data'],
        mutatedNames: [],
        typeBindings: [{ target: 'model', typeName: 'Model', argumentNames: ['data'] }],
        receiverCalls: [{ receiver: 'model', member: 'fit', argumentNames: ['data'] }]
      }
      const sidecarPath = join(
        storageRoot,
        'notebooks',
        'default-project',
        'session-1',
        'cache',
        'dependency-analysis.json'
      )
      const initial = new NotebookDependencyAnalyzer({
        storageRoot,
        repository,
        analyze: vi.fn(async () => [facts])
      })
      await initial.project({ projectId: 'default-project', sessionId: 'session-1' })
      const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
        runs: Record<
          string,
          {
            facts: Record<string, Array<Record<string, unknown>>>
          }
        >
      }
      delete sidecar.runs['run-1']!.facts[collection]![0]!.argumentNames
      await writeFile(sidecarPath, JSON.stringify(sidecar))

      const analyze = vi.fn(async () => [facts])
      const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
      await restored.project({ projectId: 'default-project', sessionId: 'session-1' })

      expect(analyze).toHaveBeenCalledOnce()
    }
  )

  it.each([
    ['typeSummaries', 'complete'],
    ['receiverCalls', 'kind'],
    ['memberWrites', 'scope']
  ] as const)(
    'rebuilds a matching current sidecar when %s.%s metadata is missing',
    async (collection, missingField) => {
      const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-missing-type-metadata-'))
      temporaryRoots.push(storageRoot)
      const analyzedRun = run('run-1', 'type', 'class Model: pass', 1)
      const repository = { readSessionRuns: vi.fn(async () => [analyzedRun]) }
      const facts = {
        state: 'available' as const,
        definedNames: ['Model'],
        usedNames: [],
        mutatedNames: [],
        typeSummaries: [
          { name: 'Model', kind: 'python-class' as const, complete: true, fields: [], methods: [] }
        ],
        receiverCalls: [
          { receiver: 'model', member: 'inspect', kind: 'receiver' as const, argumentNames: [] }
        ],
        memberWrites: [{ receiver: 'model', member: 'inspect', scope: 'instance' as const }]
      }
      const sidecarPath = join(
        storageRoot,
        'notebooks',
        'default-project',
        'session-1',
        'cache',
        'dependency-analysis.json'
      )
      const initial = new NotebookDependencyAnalyzer({
        storageRoot,
        repository,
        analyze: vi.fn(async () => [facts])
      })
      await initial.project({ projectId: 'default-project', sessionId: 'session-1' })
      const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as {
        runs: Record<
          string,
          {
            facts: Record<string, Array<Record<string, unknown>>>
          }
        >
      }
      delete sidecar.runs['run-1']!.facts[collection]![0]![missingField]
      await writeFile(sidecarPath, JSON.stringify(sidecar))

      const analyze = vi.fn(async () => [facts])
      const restored = new NotebookDependencyAnalyzer({ storageRoot, repository, analyze })
      await restored.project({ projectId: 'default-project', sessionId: 'session-1' })

      expect(analyze).toHaveBeenCalledOnce()
    }
  )

  it('returns the in-memory projection when the sidecar cannot be written', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-unwritable-dependencies-'))
    temporaryRoots.push(storageRoot)
    await writeFile(join(storageRoot, 'notebooks'), 'blocks the cache directory')
    const analyzedRun = run('run-1', 'prepare', 'x = 1', 1)
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [analyzedRun]) },
      analyze: vi.fn(async () => [
        { state: 'available' as const, definedNames: ['x'], usedNames: [], mutatedNames: [] }
      ])
    })

    await expect(
      analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    ).resolves.toMatchObject({ stalenessByRunId: { 'run-1': { state: 'clear' } } })
  })

  it('analyzes Python in-process without spawning an interpreter', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-in-process-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = run('run-1', 'prepare', 'x = 1', 1)
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    })

    await expect(
      analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun: analyzedRun,
        interpreter: { command: 'unused-python' }
      })
    ).resolves.toMatchObject({ stalenessByRunId: { 'run-1': { state: 'clear' } } })
  })

  it('analyzes R in-process without spawning an interpreter', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-in-process-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = {
      ...run('run-1', 'prepare', 'x <- 1', 1),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    })

    await expect(
      analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun: analyzedRun,
        interpreter: { command: 'unused-rscript', condaPrefix: join(storageRoot, 'conda-env') }
      })
    ).resolves.toMatchObject({ stalenessByRunId: { 'run-1': { state: 'clear' } } })
  })

  it('uses Python ast to detect dependencies when Python is available', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-dependencies-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['x = 1', 'y = x + 1', 'x = 2']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']?.state).toBe('stale')
  })

  it('detects Python subscript mutation when Python is available', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-mutation-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['items = [0]', 'total = sum(items)', 'items[0] = 1']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']?.state).toBe('stale')
  })

  it('marks results unknown after an opaque Python receiver call', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-opaque-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['model = {}', 'result = model', 'model.fit(data)']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({ state: 'unknown' })
  })

  it('marks results unknown after an opaque Python function mutates an argument', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-function-mutation-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['items = [0]', 'total = sum(items)', 'shuffle(items)']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: ['opaque-call', 'opaque-mutation']
    })
  })

  it('extracts definite aliases from simple Python assignments', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['a = []', 'b = a', 'result = len(a)', 'b.append(1)']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-4',
      names: ['a']
    })
  })

  it('keeps alias invalidation definite after inspecting object identities', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-identity-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'a = []',
      'b = a',
      'result = len(a)\nprint(result)',
      'b.append(1)',
      'print("a =", a)\nprint("b =", b)\nprint("a is b:", a is b)\nprint("id(a) =", id(a))\nprint("id(b) =", id(b))'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-4',
      names: ['a']
    })
    expect(projection?.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
  })

  it('tracks a subscript alias mutation within one run without marking the run unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-subscript-alias-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'cell-1',
      'record = {"child": []}\nresult = len(record["child"])\nprint(result)\nchild = record["child"]\nchild.append(1)\nprint(record)',
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('marks opaque Python loaders without rooted arguments as unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-hidden-state-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run('run-1', 'load-data', 'data = load_data()', 1)
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({
      state: 'unknown',
      reasons: ['opaque-call']
    })
  })

  it('does not trust a safe Python call name after the notebook shadows it', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-shadowed-safe-call-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['len = custom_loader', 'data = len()']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: ['opaque-call']
    })
  })

  it('drops an obsolete Python alias after a later assignment in the same run', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-alias-order-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['a = []', 'b = a\nb = []', 'result = len(b)', 'a.append(1)']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
  })

  it('marks the namespace unknown when a Python alias source is rebound in the same run', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-source-rebind-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['a = []', 'b = a\na = []', 'snapshot = len(b)', 'a.append(1)']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']?.state).toBe('unknown')
  })

  it('marks Python conditional-expression bindings unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-control-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['a = []', 'b = a if flag else []', 'snapshot = len(a)', 'b.append(1)']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
      if (index === 1) {
        expect(projection.stalenessByRunId['run-2']).toMatchObject({
          state: 'unknown',
          reasons: expect.arrayContaining(['conditional-expression'])
        })
      }
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
  })

  it('marks Python loop-target bindings unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-loop-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['a = []', 'for b in [a]:\n    pass']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['control-flow'])
    })
  })

  it('analyzes Python comprehension-local bindings without marking the run unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-comprehension-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'format-labels',
      'values = [1, 2, 3]\nlabels = [str(value) for value in values]',
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('does not confuse a comprehension-local mutation with a same-named global', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-comprehension-shadow-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'item = []',
      'seen = len(item)',
      'groups = [[]]\n[item.append(1) for item in groups]'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toEqual({ state: 'clear' })
    expect(projection?.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
  })

  it('maps a comprehension-local mutation back to its iterable root', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-comprehension-root-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'groups = [set()]',
      'seen = sum(len(item) for item in groups)',
      '[item.add(1) for item in groups]'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'unknown',
      reasons: ['opaque-mutation']
    })
    expect(projection?.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
  })

  it('keeps a comprehension-local NumPy out target as a possible root mutation', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-comprehension-out-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'import numpy as np',
      'groups = [[0.0, 1.0]]',
      'seen = sum(len(item) for item in groups)',
      '[np.sin(item, out=item) for item in groups]'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'unknown',
      reasons: ['opaque-mutation']
    })
    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('classifies ordinary NumPy array creation and read methods without marking the run unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-numpy-effects-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'numpy-values',
      [
        'import numpy as np',
        'x = np.linspace(-2 * np.pi, 2 * np.pi, 1000)',
        'y = np.cos(x)',
        'print(x.min(), x.max(), y.min(), y.max())'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('classifies an ordinary NumPy and Matplotlib plotting run without marking it unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-plot-effects-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'plot-cosine',
      [
        'import numpy as np',
        'import matplotlib',
        'matplotlib.use("Agg")',
        'import matplotlib.pyplot as plt',
        'x = np.linspace(-2 * np.pi, 2 * np.pi, 1000)',
        'y = np.cos(x)',
        'fig, ax = plt.subplots(figsize=(10, 5))',
        "ax.plot(x, y, color='#d62728', linewidth=2, label='cos(x)')",
        "ax.axhline(y=0, color='gray', linewidth=0.5, linestyle='-')",
        "ax.axvline(x=0, color='gray', linewidth=0.5, linestyle='-')",
        "ax.set_title('Cosine Function: cos(x)')",
        "ax.set_xlabel('x (radians)')",
        "ax.set_ylabel('cos(x)')",
        "ax.grid(True, linestyle='--', alpha=0.6)",
        'xticks = np.arange(-2 * np.pi, 2 * np.pi + 0.1, np.pi / 2)',
        'ax.set_xticks(xticks)',
        "ax.set_xticklabels([f'{int(value / np.pi)}π' if value != 0 else '0' for value in xticks])",
        'ax.set_ylim(-1.2, 1.2)',
        "ax.legend(loc='upper right')",
        'plt.tight_layout()',
        "plt.savefig('cosine_wave.png', dpi=120, bbox_inches='tight')",
        'plt.show()',
        'print(x.min(), x.max(), y.min(), y.max())'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('classifies a Matplotlib sine plot with a deterministic marker loop without marking it unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-plot-loop-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'plot-sine',
      [
        'import numpy as np',
        'import matplotlib.pyplot as plt',
        'x = np.linspace(-2 * np.pi, 2 * np.pi, 400)',
        'y = np.sin(x)',
        'fig, ax = plt.subplots(figsize=(8, 4.5))',
        'ax.plot(x, y, color="#2b6cb0", linewidth=2, label=r"$\\sin(x)$")',
        'for k in range(-2, 3):',
        '    ax.axvline(k * np.pi, color="gray", linestyle=":", alpha=0.4)',
        'ax.set_xlabel("x")',
        'ax.set_ylabel("sin(x)")',
        'ax.set_title("Sine function")',
        'ax.axhline(0, color="black", linewidth=0.8)',
        'ax.set_xticks([-2*np.pi, -np.pi, 0, np.pi, 2*np.pi])',
        'ax.set_xticklabels([r"$-2\\pi$", r"$-\\pi$", r"$0$", r"$\\pi$", r"$2\\pi$"])',
        'ax.set_ylim(-1.2, 1.2)',
        'ax.grid(True, linestyle="--", alpha=0.5)',
        'ax.legend()',
        'plt.tight_layout()',
        'plt.savefig("sin_plot.png", dpi=120)',
        'print("Saved: sin_plot.png")'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it.each([
    ['range', 'for value in range(3):\n    print(value)'],
    ['constant tuple', 'for label in ("control", "treated"):\n    print(label)'],
    ['enumerated constants', 'for index, value in enumerate((10, 20)):\n    print(index, value)'],
    ['zipped constants', 'for left, right in zip((1, 2), (3, 4)):\n    print(left, right)']
  ])(
    'classifies a deterministic Python %s loop without marking it unknown',
    async (_name, script) => {
      const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-static-loop-'))
      temporaryRoots.push(storageRoot)
      const completedRun = run('run-1', 'static-loop', script, 1)
      const analyzer = new NotebookDependencyAnalyzer({
        storageRoot,
        repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
      })

      const projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })

      expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    }
  )

  it('classifies Python loop-body assignments over a static non-empty range', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-static-loop-write-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'static-loop-write',
      'for value in range(3):\n    result = value',
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('keeps conditionally defined Python loop values conservative', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-static-loop-if-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'static-loop-if',
      'for value in range(3):\n    if enabled:\n        result = value\nprint(result)',
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['control-flow'])
    })
  })

  it('keeps short-circuited Python loop effects conservative', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-static-loop-branch-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'static-loop-branch',
      'for value in range(3):\n    enabled and print(value)',
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['control-flow'])
    })
  })

  it('classifies an ordinary pandas value-count pie chart without marking it unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-pandas-pie-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'pandas-pie',
      [
        'import pandas as pd',
        'import matplotlib.pyplot as plt',
        "src = '/tmp/group.csv'",
        'df = pd.read_csv(src)',
        "counts = df['group'].value_counts()",
        'print(counts.to_dict())',
        'plt.figure(figsize=(6, 6))',
        'plt.pie(',
        '    counts.values,',
        '    labels=counts.index,',
        "    autopct='%1.1f%%',",
        "    colors=['#1f77b4', '#d62728'],",
        '    startangle=90,',
        "    wedgeprops={'edgecolor': 'white', 'linewidth': 1.5},",
        "    textprops={'fontsize': 12}",
        ')',
        "plt.title('Sample Group Distribution')",
        'plt.tight_layout()',
        "plt.savefig('group_pie.png', dpi=120)",
        'plt.show()'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('classifies styling of Matplotlib pie labels without marking it unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-pie-labels-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'pie-label-styling',
      [
        'import matplotlib.pyplot as plt',
        'fig, ax = plt.subplots()',
        'wedges, texts, autotexts = ax.pie([1], autopct="%1.1f%%")',
        'for text in autotexts:',
        '    text.set_color("white")',
        '    text.set_fontweight("bold")',
        'plt.savefig("group_pie.png")'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('classifies an in-memory CSV aggregation loop without marking it unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-stringio-loop-'))
    temporaryRoots.push(storageRoot)
    const failedRun = {
      ...run(
        'run-0',
        'missing-pandas',
        "import pandas as pd\nframe = pd.read_csv('missing.csv')",
        1
      ),
      status: 'failed' as const
    }
    const completedRun = run(
      'run-1',
      'in-memory-csv',
      [
        'import csv',
        'from io import StringIO',
        "csv_data = 'group\\nCtrl\\nIRI'",
        'reader = csv.DictReader(StringIO(csv_data))',
        "groups = [row['group'] for row in reader]",
        'labels = []',
        'counts = []',
        "for group in ['Ctrl', 'IRI']:",
        '    count = groups.count(group)',
        '    if count > 0:',
        '        labels.append(group)',
        '        counts.append(count)',
        'result = list(zip(labels, counts))'
      ].join('\n'),
      2
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [failedRun, completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('classifies a standalone CSV chart after an import-only failure', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-csv-chart-'))
    temporaryRoots.push(storageRoot)
    const failedRun = {
      ...run(
        'run-0',
        'missing-pandas',
        [
          'import pandas as pd',
          'import matplotlib.pyplot as plt',
          "df = pd.read_csv('inputs/groups.csv')"
        ].join('\n'),
        1
      ),
      status: 'failed' as const
    }
    const completedRun = run(
      'run-1',
      'stdlib-chart',
      [
        'import csv',
        'import matplotlib.pyplot as plt',
        'from collections import Counter',
        'groups = []',
        "with open('inputs/groups.csv', 'r') as f:",
        '    reader = csv.DictReader(f)',
        '    for row in reader:',
        "        groups.append(row['group'])",
        'counts = Counter(groups)',
        'labels = list(counts.keys())',
        'values = list(counts.values())',
        'total = sum(values)',
        'for label, count in counts.items():',
        '    pct = count / total * 100',
        '    print(label, count, pct)',
        'fig, ax = plt.subplots(figsize=(8, 8))',
        "colors = ['#4A90E2', '#E94B3C']",
        'explode = (0.02, 0.02)',
        'def autopct_func(pct):',
        "    return f'{pct:.1f}%'",
        'wedges, texts, autotexts = ax.pie(',
        '    values,',
        '    labels=labels,',
        '    colors=colors,',
        '    explode=explode,',
        '    autopct=autopct_func,',
        '    startangle=90,',
        '    pctdistance=0.7,',
        "    textprops={'fontsize': 14, 'fontweight': 'bold'}",
        ')',
        'for autotext in autotexts:',
        "    autotext.set_color('white')",
        '    autotext.set_fontsize(16)',
        "    autotext.set_fontweight('bold')",
        "ax.set_title('Sample Distribution by Group (SYNTHETIC_GROUPS)')",
        "legend_labels = [f'{label}: {count} samples' for label, count in zip(labels, values)]",
        "ax.legend(wedges, legend_labels, loc='center left')",
        'plt.tight_layout()',
        "plt.savefig('group_pie_chart.png', dpi=150, bbox_inches='tight')",
        'plt.show()'
      ].join('\n'),
      2
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [failedRun, completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('keeps local CSV aggregation independent after a failed run', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-local-aggregation-'))
    temporaryRoots.push(storageRoot)
    const unrelatedRun = run('run-0', 'unrelated-chart', 'prior_plot = [1, 2, 3]', 1)
    const failedRun = {
      ...run(
        'run-1',
        'missing-pandas',
        [
          'import pandas as pd',
          'import matplotlib.pyplot as plt',
          'csv_path = "inputs/groups.csv"',
          'df = pd.read_csv(csv_path)',
          'counts = df["group"].value_counts()',
          'fig, ax = plt.subplots()',
          'wedges, texts, autotexts = ax.pie(counts.values)',
          'for t in texts:',
          '    t.set_fontsize(12)',
          'fig.savefig("group_pie.png")'
        ].join('\n'),
        2
      ),
      status: 'failed' as const
    }
    const completedRun = run(
      'run-2',
      'stdlib-chart',
      [
        'import csv',
        'import collections',
        'import matplotlib.pyplot as plt',
        'csv_path = "inputs/groups.csv"',
        'counts = collections.Counter()',
        'total = 0',
        'with open(csv_path, newline="") as f:',
        '    reader = csv.DictReader(f)',
        '    for row in reader:',
        '        counts[row["group"]] += 1',
        '        total += 1',
        'labels = list(counts.keys())',
        'values = [counts[key] for key in labels]',
        'fig, ax = plt.subplots()',
        'wedges, texts, autotexts = ax.pie(values, labels=labels)',
        'for t in texts:',
        '    t.set_fontsize(12)',
        'for t in autotexts:',
        '    t.set_color("white")',
        '    t.set_fontweight("bold")',
        'ax.set_title(f"Group composition (n={total})")',
        'fig.savefig("group_pie.png")'
      ].join('\n'),
      3
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [unrelatedRun, failedRun, completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-2']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-2']).toEqual([])
  })

  it('classifies a local scalar aggregation written with a regular assignment', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-local-scalar-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'local-scalar',
      [
        'import csv',
        'import matplotlib.pyplot as plt',
        'total = 0',
        'with open("inputs/groups.csv", newline="") as handle:',
        '    rows = csv.DictReader(handle)',
        '    for row in rows:',
        '        total = total + 1',
        'fig, ax = plt.subplots()',
        'ax.bar(["rows"], [total])',
        'fig.savefig("row_count.png")'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('classifies a local indexed aggregation written with a regular assignment', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-local-indexed-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'local-indexed',
      [
        'import csv',
        'import matplotlib.pyplot as plt',
        'counts = [0]',
        'with open("inputs/groups.csv", newline="") as handle:',
        '    rows = csv.DictReader(handle)',
        '    for row in rows:',
        '        counts[0] = counts[0] + 1',
        'fig, ax = plt.subplots()',
        'ax.bar(["rows"], counts)',
        'fig.savefig("row_count.png")'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('classifies a conditional local indexed aggregation', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-conditional-aggregate-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'conditional-aggregate',
      [
        'import csv',
        'import matplotlib.pyplot as plt',
        'counts = {"Ctrl": 0, "IRI": 0}',
        'with open("inputs/groups.csv", newline="") as handle:',
        '    rows = csv.DictReader(handle)',
        '    for row in rows:',
        '        if row["group"] in counts:',
        '            counts[row["group"]] += 1',
        'fig, ax = plt.subplots()',
        'ax.pie(list(counts.values()), labels=list(counts.keys()))',
        'fig.savefig("groups.png")'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('keeps a conditional loop mutation through an alias conservative', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-conditional-alias-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'conditional-alias',
      [
        'rows = source_rows',
        'counts = shared_counts',
        'for row in rows:',
        '    if row["group"] in counts:',
        '        counts[row["group"]] += 1',
        'print(counts)'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['control-flow'])
    })
  })

  it('classifies pure inline Python map and filter callbacks', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-pure-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'pure-callback',
      [
        'import matplotlib.pyplot as plt',
        'values = [-2, -1, 0, 1, 2]',
        'positive = list(filter(lambda value: value > 0, values))',
        'scaled = list(map(lambda value: value * 2, positive))',
        'fig, ax = plt.subplots()',
        'ax.plot(scaled)',
        'fig.savefig("scaled.png")'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('classifies pure Python key and pandas keyword callbacks', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-key-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'key-callback',
      [
        'import pandas as pd',
        'pairs = [("a", 2), ("b", 1)]',
        'ordered = sorted(pairs, key=lambda item: item[1])',
        'frame = pd.DataFrame({"value": [2, 1]})',
        'assigned = frame.assign(scaled=lambda current: current["value"] * 2)',
        'ranked = assigned.sort_values("scaled", key=lambda series: series)',
        'print(ordered, ranked.head())'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('classifies pure positional pandas apply and map callbacks', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-pandas-positional-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'pandas-positional-callback',
      [
        'import pandas as pd',
        'frame = pd.DataFrame({"left": [1, 2], "right": [3, 4]})',
        'row_totals = frame.apply(lambda row: row["left"] + row["right"], axis=1)',
        'series = pd.Series([1, 2])',
        'scaled = series.apply(lambda value: value * 2)',
        'labels = scaled.map(lambda value: value + 1)',
        'print(row_totals, labels)'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('uses only the statically selected Python branch', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-static-branch-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'static-branch',
      [
        'values = [1, 2, 3]',
        'if True:',
        '    selected = values',
        'else:',
        '    selected = unavailable_branch_value',
        'label = "ready" if False else "done"',
        'print(selected, label)'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('resolves a pandas callback with a captured value', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-pandas-captured-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'pandas-captured-callback',
      [
        'import pandas as pd',
        'series = pd.Series([1, 2])',
        'factor = 2',
        'scaled = series.apply(lambda value: value * factor)'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('keeps a mutating inline Python callback conservative', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-mutating-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'mutating-callback',
      'values = [1, 2]\nitems = []\nlist(map(lambda value: items.append(value), values))',
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['lambda-scope'])
    })
  })

  it('keeps a Python callback with a captured value conservative', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-captured-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'captured-callback',
      'values = [1, 2]\nfactor = 3\nscaled = list(map(lambda value: value * factor, values))',
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['lambda-scope'])
    })
  })

  it('classifies nested deterministic plotting loops', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-nested-loop-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'nested-loop',
      [
        'import matplotlib.pyplot as plt',
        'fig, axes = plt.subplots(2, 2)',
        'for row_index in range(2):',
        '    for column_index in range(2):',
        '        axes[row_index][column_index].grid(True)',
        'fig.savefig("panels.png")'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('keeps an unknown-length loop conservative when a conditional value escapes the loop', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-loop-escape-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'loop-escape',
      [
        'from collections import Counter',
        'counts = Counter()',
        'for label, count in counts.items():',
        '    pct = count * 100',
        'print(pct)'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['control-flow'])
    })
  })

  it('does not treat a lambda parameter as an escaping loop binding', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-loop-lambda-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'loop-lambda',
      [
        'from collections import Counter',
        'counts = Counter()',
        'for label, count in counts.items():',
        '    pct = count * 100',
        '    print(label, pct)',
        "format_pct = lambda pct: f'{pct:.1f}%'",
        'print(format_pct(50))'
      ].join('\n'),
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('keeps a conditionally assigned loop value uncertain for a later run', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-loop-later-use-'))
    temporaryRoots.push(storageRoot)
    const loopRun = run(
      'run-1',
      'loop-local',
      [
        'from collections import Counter',
        'counts = Counter()',
        'for label, count in counts.items():',
        '    pct = count * 100',
        '    print(label, pct)'
      ].join('\n'),
      1
    )
    const consumerRun = run('run-2', 'later-consumer', 'print(pct)', 2)
    const runs = [loopRun, consumerRun]
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun: consumerRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-2']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['control-flow'])
    })
  })

  it('keeps a mutating lambda conservative', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-mutating-lambda-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run(
      'run-1',
      'mutating-lambda',
      'items = []\nappend_item = lambda value: items.append(value)\nappend_item(1)',
      1
    )
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['lambda-scope'])
    })
  })

  it('propagates pandas return types so read-only Series calls do not invalidate consumers', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-pandas-types-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'import pandas as pd',
      "df = pd.read_csv('/tmp/group.csv')",
      'counts = df.value_counts()',
      'snapshot = len(counts)',
      'plain = counts.to_dict()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
      expect(projection.stalenessByRunId, `after pandas run ${index + 1}`).toEqual(
        Object.fromEntries(runs.map(({ runId }) => [runId, { state: 'clear' }]))
      )
    }

    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
    expect(projection?.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
  })

  it('does not let a scoped file-inspection run poison a later pandas chart', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-file-then-pandas-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      [
        'import os',
        "src = '/tmp/group.csv'",
        'print(os.path.exists(src), os.path.getsize(src) if os.path.exists(src) else None)',
        'with open(src) as file:',
        '    head = [next(file) for _ in range(5)]',
        "print(''.join(head))"
      ].join('\n'),
      [
        'import pandas as pd',
        'import matplotlib.pyplot as plt',
        "src = '/tmp/group.csv'",
        'df = pd.read_csv(src)',
        "counts = df['group'].value_counts()",
        'plt.figure(figsize=(6, 6))',
        'plt.pie(counts.values, labels=counts.index)',
        "plt.savefig('group_pie.png')"
      ].join('\n')
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId).toEqual({
      'run-1': { state: 'clear' },
      'run-2': { state: 'clear' }
    })
  })

  it('tracks a NumPy out parameter as a definite array mutation across runs', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-numpy-out-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'import numpy as np',
      'x = np.linspace(0, 1, 10)',
      'total = sum(x)',
      'np.cos(x, out=x)'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'stale',
      names: ['x']
    })
    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('keeps a monkey-patched library method unknown across import aliases', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-library-patch-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'import numpy as np',
      'target = []',
      'result = len(target)',
      'np.sin = list.append',
      'import numpy as other\nother.sin(target, 1)'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-mutation'])
    })
    expect(projection?.stalenessByRunId['run-5']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('marks Python writes without a root object unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-rootless-write-'))
    temporaryRoots.push(storageRoot)
    const completedRun = run('run-1', 'rootless-write', 'get_obj().field = 1', 1)
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedPython
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-assignment'])
    })
  })

  it('taints later Python safe calls after the builtins namespace is modified', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-builtins-mutation-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['import builtins', 'builtins.len = custom_loader', 'data = len()']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['dynamic-namespace']
    })
  })

  it('taints later Python safe calls after the builtins dictionary is mutated', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-builtins-dict-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'import builtins',
      "builtins.__dict__.update({'len': custom_loader})",
      'data = len()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('propagates Python dynamic namespace identity through aliases', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-builtins-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['import builtins', 'b = builtins', 'b.len = custom_loader', 'data = len()']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-4']).toEqual({
      state: 'unknown',
      reasons: ['dynamic-namespace']
    })
  })

  it('preserves Python builtins import aliases across runs', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-builtins-import-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['import builtins as bi', 'bi.len = custom_loader', 'data = len()']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['dynamic-namespace']
    })
  })

  it('treats Python subscript callables as opaque calls', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-complex-callable-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['handlers = []', 'handlers[0](data)', 'result = hidden']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-call'])
    })
  })

  it('tracks Python built-in container subscript aliases as definite across runs', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-field-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      "a = {'outer': {'child': []}}",
      "result = len(a['outer']['child'])",
      "b = a['outer']['child']",
      'b.append(1)'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-4',
      names: ['a']
    })
    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('tracks split Python subscript chains back to their root container', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-split-subscript-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      "a = {'outer': {'child': []}}",
      "result = len(a['outer']['child'])",
      "b = a['outer']",
      "c = b['child']",
      'c.append(1)'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-5',
      names: ['a']
    })
    expect(projection?.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
  })

  it('keeps Python instance attribute extraction as a possible root alias', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-instance', 'model = existing_model', 1),
        facts: {
          state: 'available',
          definedNames: ['model'],
          usedNames: ['existing_model'],
          mutatedNames: []
        }
      },
      {
        run: run('run-2', 'consume-field', 'result = model.child.value', 2),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['model'],
          mutatedNames: []
        }
      },
      {
        run: run('run-3', 'extract-field', 'child = model.child', 3),
        facts: {
          state: 'available',
          definedNames: ['child'],
          usedNames: ['model'],
          mutatedNames: [],
          aliases: [
            {
              target: 'child',
              source: 'model',
              kind: 'possible-reference',
              access: 'attribute'
            }
          ]
        }
      },
      {
        run: run('run-4', 'mutate-field', 'child.append(1)', 4),
        facts: {
          state: 'available',
          definedNames: [],
          usedNames: ['child'],
          mutatedNames: ['child']
        }
      },
      {
        run: run('run-5', 'consume-after-mutation', 'later = model.child.value', 5),
        facts: {
          state: 'available',
          definedNames: ['later'],
          usedNames: ['model'],
          mutatedNames: []
        }
      }
    ])

    expect(projection.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
    expect(projection.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-5']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
  })

  it('uses a local Python class summary to distinguish read-only and mutating methods', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-class', 'class Counter: ...', 1),
        facts: {
          state: 'available',
          definedNames: ['Counter'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [
            {
              name: 'Counter',
              kind: 'python-class',
              fields: [{ name: 'value', relationship: 'reference' }],
              methods: [
                { name: 'get', effect: 'read' },
                { name: 'increment', effect: 'mutate' }
              ]
            }
          ]
        }
      },
      {
        run: run('run-2', 'construct', 'counter = Counter()', 2),
        facts: {
          state: 'available',
          definedNames: ['counter'],
          usedNames: ['Counter'],
          mutatedNames: [],
          typeBindings: [{ target: 'counter', typeName: 'Counter' }]
        }
      },
      {
        run: run('run-3', 'read-method', 'result = counter.get()', 3),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['counter'],
          mutatedNames: [],
          receiverCalls: [{ receiver: 'counter', member: 'get' }]
        }
      },
      {
        run: run('run-4', 'mutate-method', 'counter.increment()', 4),
        facts: {
          state: 'available',
          definedNames: [],
          usedNames: ['counter'],
          mutatedNames: [],
          receiverCalls: [{ receiver: 'counter', member: 'increment' }]
        }
      }
    ])

    expect(projection.stalenessByRunId['run-3']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-4',
      names: ['counter']
    })
    expect(projection.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('tracks conditional class writes without mutating the persistent method summary', () => {
    const summary = {
      name: 'Reader',
      kind: 'python-class' as const,
      fields: [],
      methods: [{ name: 'inspect', effect: 'read' as const }]
    }

    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-reader', 'class Reader: ...\nreader = Reader()', 1),
        facts: {
          state: 'available',
          definedNames: ['Reader', 'reader'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [summary],
          typeBindings: [{ target: 'reader', typeName: 'Reader' }]
        }
      },
      {
        run: run('run-2', 'read', 'result = reader.inspect()', 2),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['reader'],
          mutatedNames: [],
          receiverCalls: [{ receiver: 'reader', member: 'inspect' }]
        }
      },
      {
        run: run('run-3', 'maybe-patch', 'if enabled:\n    Reader.inspect = replacement', 3),
        facts: {
          state: 'unknown',
          definedNames: [],
          usedNames: ['Reader', 'enabled', 'replacement'],
          mutatedNames: [],
          conditionallyDefinedNames: [],
          memberWrites: [
            { receiver: 'Reader', member: 'inspect', scope: 'type' as const, conditional: true }
          ],
          reasons: ['control-flow']
        }
      }
    ])

    expect(projection.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: ['opaque-mutation']
    })
    expect(summary.methods[0]?.effect).toBe('read')
  })

  it('keeps existing instances bound to the class summary used at construction', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-old-class', 'class Counter: ...', 1),
        facts: {
          state: 'available',
          definedNames: ['Counter'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [
            {
              name: 'Counter',
              kind: 'python-class',
              fields: [],
              methods: [{ name: 'inspect', effect: 'read' }]
            }
          ]
        }
      },
      {
        run: run('run-2', 'construct-old-instance', 'counter = Counter()', 2),
        facts: {
          state: 'available',
          definedNames: ['counter'],
          usedNames: [],
          mutatedNames: [],
          typeBindings: [{ target: 'counter', typeName: 'Counter' }]
        }
      },
      {
        run: run('run-3', 'redefine-class', 'class Counter: ...', 3),
        facts: {
          state: 'available',
          definedNames: ['Counter'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [
            {
              name: 'Counter',
              kind: 'python-class',
              fields: [],
              methods: [{ name: 'inspect', effect: 'mutate' }]
            }
          ]
        }
      },
      {
        run: run('run-4', 'inspect-old-instance', 'result = counter.inspect()', 4),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['counter'],
          mutatedNames: [],
          receiverCalls: [{ receiver: 'counter', member: 'inspect' }]
        }
      }
    ])

    expect(projection.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('uses summarized Python fields as definite root references', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-class', 'class Model: ...', 1),
        facts: {
          state: 'available',
          definedNames: ['Model'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [
            {
              name: 'Model',
              kind: 'python-class',
              fields: [{ name: 'child', relationship: 'reference' }],
              methods: []
            }
          ]
        }
      },
      {
        run: run('run-2', 'construct', 'model = Model()', 2),
        facts: {
          state: 'available',
          definedNames: ['model'],
          usedNames: ['Model'],
          mutatedNames: [],
          typeBindings: [{ target: 'model', typeName: 'Model' }]
        }
      },
      {
        run: run('run-3', 'consume', 'result = len(model.child)', 3),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['model'],
          mutatedNames: []
        }
      },
      {
        run: run('run-4', 'extract', 'child = model.child', 4),
        facts: {
          state: 'available',
          definedNames: ['child'],
          usedNames: ['model'],
          mutatedNames: [],
          aliases: [
            {
              target: 'child',
              source: 'model',
              kind: 'possible-reference',
              access: 'attribute',
              member: 'child'
            }
          ]
        }
      },
      {
        run: run('run-5', 'mutate', 'child.append(1)', 5),
        facts: {
          state: 'available',
          definedNames: [],
          usedNames: ['child'],
          mutatedNames: ['child']
        }
      }
    ])

    expect(projection.stalenessByRunId['run-3']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-5',
      names: ['model']
    })
    expect(projection.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
  })

  it('keeps unknown local class methods receiver-scoped', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-class', 'class Model: ...', 1),
        facts: {
          state: 'available',
          definedNames: ['Model'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [
            {
              name: 'Model',
              kind: 'python-class',
              fields: [],
              methods: [{ name: 'fit', effect: 'unknown' }]
            }
          ]
        }
      },
      {
        run: run('run-2', 'construct', 'model = Model()', 2),
        facts: {
          state: 'available',
          definedNames: ['model'],
          usedNames: ['Model'],
          mutatedNames: [],
          typeBindings: [{ target: 'model', typeName: 'Model' }]
        }
      },
      {
        run: run('run-3', 'consume', 'result = model.value', 3),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['model'],
          mutatedNames: []
        }
      },
      {
        run: run('run-4', 'unknown-method', 'model.fit(data)', 4),
        facts: {
          state: 'available',
          definedNames: [],
          usedNames: ['model', 'data'],
          mutatedNames: [],
          receiverCalls: [{ receiver: 'model', member: 'fit' }]
        }
      }
    ])

    expect(projection.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['opaque-mutation']
    })
  })

  it('classifies simple local Python class methods across runs', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-class-summary-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      [
        'class Counter:',
        '    def __init__(this):',
        '        this.value = 0',
        '    def get(this):',
        '        return this.value',
        '    def update(this):',
        '        return this.value',
        '    def increment(this):',
        '        this.value += 1'
      ].join('\n'),
      'counter = Counter()',
      'result = counter.get()',
      'counter.increment()',
      'updated = counter.update()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-4',
      names: ['counter']
    })
    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
    expect(projection?.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
  })

  it('binds instances of lowercase local Python classes', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-lowercase-class-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      ['class counter:', '    def get(self):', '        return 1'].join('\n'),
      'item = counter()',
      'result = item.get()',
      'counter = print',
      'other = counter()'
    ]
    const projections: Array<Awaited<ReturnType<NotebookDependencyAnalyzer['project']>>> = []
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projections.push(
        await analyzer.project({
          projectId: 'default-project',
          sessionId: 'session-1',
          completedRun,
          interpreter: unusedPython
        })
      )
    }

    expect(projections[2]?.stalenessByRunId['run-2']).toEqual({ state: 'clear' })
    expect(projections[2]?.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
    expect(projections[4]?.stalenessByRunId['run-5']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-call'])
    })
  })

  it('tracks free variables read by local Python methods', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-method-free-name-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'threshold = 1',
      [
        'class Meter:',
        '    def __init__(self):',
        '        self.value = 2',
        '    def above_threshold(self):',
        '        return self.value > threshold'
      ].join('\n'),
      'meter = Meter()',
      'result = meter.above_threshold()',
      'threshold = 3'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-4']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-5',
      names: ['threshold']
    })
  })

  it('keeps later Python reads unknown after a summarized method writes global state', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-method-global-write-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'hidden = 0',
      'snapshot = hidden',
      [
        'class Mutator:',
        '    def change(self):',
        '        global hidden',
        '        hidden = 1'
      ].join('\n'),
      'mutator = Mutator()',
      'mutator.change()',
      'result = hidden'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
    expect(projection?.stalenessByRunId['run-6']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('does not trust a safe call used by a local Python method after shadowing', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-method-safe-call-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      ['class Sized:', '    def measure(self):', '        return len([])'].join('\n'),
      'sized = Sized()',
      'len = custom_len',
      'result = sized.measure()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-4']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-call', 'dynamic-namespace'])
    })
  })

  it('marks a Python method parameter that shadows a safe call as dynamic', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-local-safe-shadow-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'items = []',
      'snapshot = len(items)',
      ['class Runner:', '    def run(self, len):', '        return len(self)'].join('\n'),
      'runner = Runner()',
      'runner.run(items)'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
    expect(projection?.stalenessByRunId['run-5']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-call', 'dynamic-namespace'])
    })
  })

  it('marks an earlier Python method safe-call result when the name is first shadowed', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-late-safe-shadow-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      ['class Sized:', '    def measure(self):', '        return len([])'].join('\n'),
      'sized = Sized()',
      'result = sized.measure()',
      'len = custom_len'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['opaque-call']
    })
    expect(projection?.invalidatedByRunId['run-4']).toContainEqual({
      runId: 'run-3',
      cellId: 'cell-3',
      names: ['len'],
      state: 'unknown',
      reasons: ['opaque-call']
    })
  })

  it('stops trusting a local Python method after an instance monkey patch', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-monkey-patch-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      ['class Model:', '    def inspect(self):', '        return 1'].join('\n'),
      'model = Model()',
      'first = model.inspect()',
      'replacement = print',
      'model.inspect = replacement',
      'second = model.inspect()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-6']).toEqual({
      state: 'unknown',
      reasons: ['opaque-mutation', 'opaque-call', 'dynamic-namespace']
    })
  })

  it('invalidates method summaries after a Python __dict__ monkey patch', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-dict-monkey-patch-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'hidden = 0',
      ['class Model:', '    def inspect(self):', '        return 1'].join('\n'),
      'model = Model()',
      "member = 'inspect'",
      'model.__dict__[member] = replacement',
      'model.inspect()',
      'after = hidden'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-6']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
    expect(projection?.stalenessByRunId['run-7']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('invalidates all known instances after a Python class monkey patch', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-type-monkey-patch-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      ['class Model:', '    def inspect(self):', '        return 1'].join('\n'),
      'a = Model()',
      'b = Model()',
      'before_a = a.inspect()',
      'before = b.inspect()',
      'a.__class__.inspect = replacement'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-4']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-mutation'])
    })
    expect(projection?.stalenessByRunId['run-5']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-mutation'])
    })
  })

  it('does not trust a Python class method patched through a class alias', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-class-alias-patch-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      ['class Model:', '    def inspect(self):', '        return 1'].join('\n'),
      'Alias = Model',
      'Alias.inspect = replacement',
      'model = Model()',
      'model.inspect()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-5']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('does not trust a same-run Python method call after patching through an alias', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-alias-monkey-patch-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      ['class Model:', '    def inspect(self):', '        return 1'].join('\n'),
      'model = Model()',
      'alias = model\nalias.inspect = replacement\nmodel.inspect()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('tracks plain fields from a simple local Python class as root references', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-class-field-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      ['class Model:', '    def __init__(self):', '        self.child = []'].join('\n'),
      'model = Model()',
      'result = len(model.child)',
      'child = model.child',
      'child.append(1)'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-5',
      names: ['model']
    })
    expect(projection?.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
  })

  it('does not link extracted scalar fields back to a simple Python instance', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-value-field-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      ['class Counter:', '    def __init__(self):', '        self.value = 0'].join('\n'),
      'counter = Counter()',
      'snapshot = counter.value',
      'value = counter.value',
      'value += 1'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
    expect(projection?.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
  })

  it('marks only prior receiver dependents unknown for conditional Python methods', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-conditional-method-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      [
        'class MaybeCounter:',
        '    def __init__(self):',
        '        self.value = 0',
        '    def change(self, enabled):',
        '        if enabled:',
        '            self.value = 1'
      ].join('\n'),
      'counter = MaybeCounter()',
      'result = counter.value',
      'counter.change(False)'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['opaque-mutation']
    })
    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('closes possible root aliases across definite Python aliases', () => {
    const projection = projectNotebookDependencies([
      {
        run: run('run-1', 'define-instance', 'a = existing_model', 1),
        facts: {
          state: 'available',
          definedNames: ['a'],
          usedNames: ['existing_model'],
          mutatedNames: []
        }
      },
      {
        run: run('run-2', 'alias-instance', 'b = a', 2),
        facts: {
          state: 'available',
          definedNames: ['b'],
          usedNames: ['a'],
          mutatedNames: [],
          aliases: [{ target: 'b', source: 'a', kind: 'reference' }]
        }
      },
      {
        run: run('run-3', 'extract-field', 'child = b.child', 3),
        facts: {
          state: 'available',
          definedNames: ['child'],
          usedNames: ['b'],
          mutatedNames: [],
          aliases: [
            {
              target: 'child',
              source: 'b',
              kind: 'possible-reference',
              access: 'attribute'
            }
          ]
        }
      },
      {
        run: run('run-4', 'consume-root', 'result = a.child.value', 4),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['a'],
          mutatedNames: []
        }
      },
      {
        run: run('run-5', 'mutate-field', 'child.append(1)', 5),
        facts: {
          state: 'available',
          definedNames: [],
          usedNames: ['child'],
          mutatedNames: ['child']
        }
      },
      {
        run: run('run-6', 'consume-after-mutation', 'later = a.child.value', 6),
        facts: {
          state: 'available',
          definedNames: ['later'],
          usedNames: ['a'],
          mutatedNames: []
        }
      }
    ])

    expect(projection.stalenessByRunId['run-4']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
    expect(projection.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-6']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
  })

  it('keeps Python class-body and opaque-call hidden bindings unknown for the epoch', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-python-hidden-bindings-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'class C:\n    global hidden\n    hidden = []',
      'mutate_globals(dummy)',
      'result = hidden'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1)
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedPython
      })
    }

    expect(projection?.stalenessByRunId['run-3']?.state).toBe('unknown')
  })

  it('retains R optimize capture invalidation through four cells and cache reload', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-optimize-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const repository = { readSessionRuns: async () => runs }
    const scripts = [
      'CAPTURE <- 0.3',
      'objective <- function(rate) (rate - CAPTURE)^2',
      'fit <- stats::optimize(f = objective, interval = c(0, 1))',
      'CAPTURE <- 0.7'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      // Reconstruct the public analyzer each time to exercise its derived cache.
      projection = await new NotebookDependencyAnalyzer({ storageRoot, repository }).project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }
    expect(projection?.stalenessByRunId['run-3']?.state).toBe('unknown')
    expect(projection?.dependenciesByRunId?.['run-3']).toBeUndefined()
    expect(projection?.invalidatedByRunId['run-4']).toContainEqual(
      expect.objectContaining({
        runId: 'run-3',
        cellId: 'cell-3',
        names: ['CAPTURE'],
        state: 'unknown'
      })
    )
    expect(projection?.unresolvedFileReadRunIds).toContain('run-3')
  })

  it('uses R parse data to detect dependencies when R is available', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-dependencies-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['x <- 1', 'y <- x + 1', 'x <- 2']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']?.state).toBe('stale')
  })

  it('classifies an ordinary base R pie chart without marking it unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-base-pie-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-pie',
        [
          'angles <- seq(0, 2*pi, length.out = 9)[1:8]',
          'slices <- abs(c(sin(angles), cos(angles)))',
          'labels <- c(paste0("sin θ=", round(angles, 2)),',
          '            paste0("cos θ=", round(angles, 2)))',
          'png("sin_cos_pie.png", width = 800, height = 800, res = 120)',
          'pie(slices,',
          '    labels = labels,',
          '    main = "Pie chart of |sin θ| and |cos θ| values (R)",',
          '    col = rainbow(length(slices)),',
          '    cex = 0.8)',
          'dev.off()',
          'cat("Saved:", file.exists("sin_cos_pie.png"))'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it.each([
    ['data.table', 'data.table::fwrite(value, "result.csv")'],
    ['openxlsx', 'openxlsx::write.xlsx(value, "result.xlsx")'],
    ['openxlsx workbook', 'openxlsx::saveWorkbook(value, "result.xlsx")'],
    ['openxlsx2', 'openxlsx2::write_xlsx(value, "result.xlsx")'],
    ['writexl', 'writexl::write_xlsx(value, "result.xlsx")'],
    ['rio', 'rio::export(value, "result.csv")'],
    ['fst', 'fst::write_fst(value, "result.fst")'],
    ['qs', 'qs::qsave(value, "result.qs")'],
    ['Arrow file', 'arrow::write_parquet(value, "result.parquet")'],
    ['Arrow dataset', 'arrow::write_dataset(value, "result")'],
    ['base workspace', 'save(value, file = "result.RData")']
  ])('classifies an R %s output call without marking it opaque', async (_name, outputCall) => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-output-call-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run('run-1', 'r-output', `value <- data.frame(x = 1)\n${outputCall}`, 1),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('keeps save.image conservative because it serializes the dynamic R workspace', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-save-image-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run('run-1', 'r-save-image', 'value <- 1\nsave.image("result.RData")', 1),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('keeps save(list = ...) conservative because the serialized names are dynamic', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-save-list-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-save-list',
        'value <- 1\nnames <- "value"\nsave(list = names, file = "result.RData")',
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('classifies a base R plot with a deterministic marker loop without marking it unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-plot-loop-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-sine-plot',
        [
          'x <- seq(-2*pi, 2*pi, length.out = 400)',
          'y <- sin(x)',
          'png("sin_plot.png", width = 800, height = 450)',
          'plot(x, y, type = "l", main = "Sine function")',
          'for (k in -2:2) abline(v = k*pi, col = "gray", lty = 3)',
          'abline(h = 0)',
          'dev.off()',
          'cat("Saved: sin_plot.png")'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it.each([
    ['colon sequence', 'for (value in 1:3) print(value)'],
    ['constant vector', 'for (label in c("control", "treated")) print(label)']
  ])('classifies a deterministic R %s loop without marking it unknown', async (_name, script) => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-static-loop-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run('run-1', 'r-static-loop', script, 1),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('classifies R loop-body assignments over a static nonempty sequence as clear', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-static-loop-write-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run('run-1', 'r-static-loop-write', 'for (value in 1:3) result <- value', 1),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('keeps an isolated R reporting loop from making an independent plot unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-reporting-loop-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-reporting-loop',
        [
          'counts <- read.csv("inputs/groups.csv")',
          'for (column in counts) {',
          '  pct <- length(column)',
          '  print(pct)',
          '}',
          'png("summary.png")',
          'plot(1:3)',
          'dev.off()'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('classifies an R local scalar aggregation over input rows', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-local-scalar-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-local-scalar',
        [
          'rows <- read.csv("inputs/groups.csv")',
          'total <- 0',
          'for (group in rows$group) {',
          '  total <- total + 1',
          '}',
          'png("row_count.png")',
          'barplot(total)',
          'dev.off()'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('classifies an R local indexed aggregation over input rows', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-local-indexed-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-local-indexed',
        [
          'rows <- read.csv("inputs/groups.csv")',
          'counts <- c(Ctrl = 0, IRI = 0)',
          'for (group in rows$group) {',
          '  counts[[group]] <- counts[[group]] + 1',
          '}',
          'png("groups.png")',
          'pie(counts)',
          'dev.off()'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('classifies an R conditional local indexed aggregation over input rows', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-conditional-aggregate-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-conditional-aggregate',
        [
          'rows <- read.csv("inputs/groups.csv")',
          'counts <- c(Ctrl = 0, IRI = 0)',
          'for (group in rows$group) {',
          '  if (group %in% names(counts)) {',
          '    counts[[group]] <- counts[[group]] + 1',
          '  }',
          '}',
          'png("groups.png")',
          'pie(counts)',
          'dev.off()'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('keeps an R conditional loop mutation through an alias conservative', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-conditional-alias-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-conditional-alias',
        [
          'rows <- source_rows',
          'counts <- shared_counts',
          'for (group in rows$group) {',
          '  if (group %in% names(counts)) {',
          '    counts[[group]] <- counts[[group]] + 1',
          '  }',
          '}',
          'print(counts)'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['control-flow'])
    })
  })

  it('classifies pure inline R apply callbacks', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-pure-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-pure-callback',
        [
          'values <- c(1, 2, 3)',
          'listed <- lapply(values, function(value) value * 2)',
          'simplified <- sapply(values, function(value) value + 1)',
          'scaled <- vapply(values, function(value) value * 3, numeric(1))',
          'png("scaled.png")',
          'plot(scaled)',
          'dev.off()'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('classifies a named R apply callback that reads a member', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-member-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-member-callback',
        [
          'rows <- list(list(value = 1), list(value = 2))',
          'scaled <- lapply(X = rows, FUN = function(row) row$value * 2)',
          'png("rows.png")',
          'plot(c(1, 2))',
          'dev.off()'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('classifies pure inline base R functional callbacks', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-functional-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-functional-callback',
        [
          'values <- c(1, 2, 3)',
          'mapped <- Map(f = function(value) value * 2, values)',
          'filtered <- Filter(f = function(value) value > 1, x = values)',
          'reduced <- Reduce(function(left, right) left + right, values)',
          'combined <- mapply(function(left, right) left + right, values, values)',
          'png("functional.png")',
          'plot(combined)',
          'dev.off()'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('classifies pure purrr map callbacks and formula shorthand', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-purrr-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'purrr-callback',
        [
          'values <- c(1, 2, 3)',
          'library(purrr)',
          'labels <- map_chr(values, ~ as.character(.x))',
          'mapped <- purrr::map_dbl(values, ~ .x * 2)',
          'paired <- purrr::map2_dbl(values, values, ~ .x + .y)',
          'listed <- purrr::pmap(list(values, values), ~ ..1 + ..2)',
          'png("purrr.png")',
          'plot(paired)',
          'dev.off()'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('resolves a purrr formula that captures an outer value', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-purrr-captured-formula-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'purrr-captured-formula',
        'values <- c(1, 2, 3)\nfactor <- 2\nscaled <- purrr::map_dbl(values, ~ .x * factor)',
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('uses only the statically selected R branch', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-static-branch-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-static-branch',
        [
          'values <- c(1, 2, 3)',
          'if (TRUE) {',
          '  selected <- values',
          '} else {',
          '  selected <- unavailable_branch_value',
          '}',
          'print(selected)'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('keeps a mutating inline R apply callback conservative', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-mutating-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-mutating-callback',
        [
          'values <- c(1, 2, 3)',
          'items <- list()',
          'lapply(values, function(value) { items[[length(items) + 1]] <<- value })'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['function-scope'])
    })
  })

  it('resolves an R apply callback with a captured value', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-captured-callback-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-captured-callback',
        'values <- c(1, 2, 3)\nfactor <- 3\nscaled <- lapply(values, function(value) value * factor)',
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('retains default cached opaque R captures without certification', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-cached-opaque-captures-'))
    temporaryRoots.push(storageRoot)
    const captures = ['TARGET_PATH', 'PHASE', 'ozone_values', 'BANDWIDTH', 'TRACE_PATH']
    const producer = [
      'TARGET_PATH <- "outputs/target-0.25.txt"',
      'PHASE <- "baseline"',
      'TRACE_PATH <- "outputs/trace.csv"',
      'BANDWIDTH <- 10',
      'ozone_values <- c(1, 2, 3)',
      'cat("header\\n", file=TRACE_PATH, append=FALSE)',
      'score_callback <- function(threshold) {',
      '  target <- as.numeric(readLines(TARGET_PATH, n=1L, warn=FALSE))',
      '  score <- mean(1 / (1 + exp((threshold - ozone_values) / BANDWIDTH))) - target',
      '  call_id <- length(readLines(TRACE_PATH, warn=FALSE))',
      '  row <- paste(call_id, PHASE, formatC(score), TARGET_PATH, sep=",")',
      '  cat(row, "\\n", file=TRACE_PATH, append=TRUE, sep="")',
      '  score',
      '}',
      'cb_alias <- score_callback',
      'cb_env <- environment(score_callback)',
      'stopifnot(identical(cb_alias, score_callback))',
      'stopifnot(identical(cb_env, environment(score_callback)))'
    ].join('\n')
    const rRun = (id: string, script: string, count: number): NotebookRunRecord => ({
      ...run(id, id, script, count),
      kernelKind: 'r',
      environment: 'default-r'
    })
    const runs = [rRun('producer', producer, 1)]
    const repository = { readSessionRuns: vi.fn(async () => runs) }
    const request = { projectId: 'p', sessionId: 's' }
    const cachePath = join(storageRoot, 'notebooks', 'p', 's', 'cache', 'dependency-analysis.json')
    const readSidecar = async (): Promise<NotebookDependencyAnalysisSidecar> =>
      JSON.parse(await readFile(cachePath, 'utf8'))
    await new NotebookDependencyAnalyzer({ storageRoot, repository }).project(request)
    const producerFacts = (await readSidecar()).runs.producer!.facts
    const callbackType = producerFacts.typeBindings?.find(
      (binding) => binding.target === 'score_callback'
    )?.typeName
    const method = producerFacts.typeSummaries?.find((summary) => summary.name === callbackType)
      ?.methods[0]
    expect(method).toMatchObject({
      effect: 'unknown',
      unknownScope: 'namespace',
      usedNames: expect.arrayContaining(captures),
      safeCallNames: [],
      returnType: null
    })

    runs.push(rRun('consumer', 'fit <- stats::uniroot(f=score_callback, interval=c(-1, 1))', 2))
    const restored = new NotebookDependencyAnalyzer({ storageRoot, repository })
    const input = await restored.sourceFileAccessContext({
      ...request,
      currentRunId: 'consumer',
      language: 'r',
      environment: 'default-r',
      kernelEpochId: 'epoch-1'
    })
    const inputCallback = input?.rFunctions?.find((item) => item.name === 'score_callback')
    expect(inputCallback?.summary.methods[0]).toMatchObject({
      effect: 'unknown',
      unknownScope: 'namespace',
      usedNames: expect.arrayContaining(captures),
      safeCallNames: [],
      returnType: null
    })
    const projection = await restored.project(request)
    const consumer = (await readSidecar()).runs.consumer!
    expect(consumer.facts).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-call', 'dynamic-namespace'])
    })
    expect(consumer.fileAccess).toMatchObject({
      readState: 'partial',
      writeState: 'partial',
      externalState: 'partial'
    })
    expect(consumer.facts.safeCallNames ?? []).not.toContain('stats::uniroot')
    expect(consumer.facts.copyOnModifyNames ?? []).not.toContain('fit')
    expect(consumer.facts.aliases ?? []).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ target: 'fit', kind: 'reference' })])
    )
    expect(projection.stalenessByRunId.consumer).toMatchObject({ state: 'unknown' })
    expect(projection.dependenciesByRunId?.consumer).toBeUndefined()
    expect(projection.fileDependenciesByRunId ?? {}).toEqual({})
    expect(consumer.facts.usedNames).toEqual(expect.arrayContaining(captures))
    expect(consumer.facts.priorUsedNames).toEqual(expect.arrayContaining(captures))

    const changeSource = 'PHASE <- "changed"\nTARGET_PATH <- "outputs/target-0.50.txt"'
    runs.push(rRun('change', changeSource, 3))
    const changed = await restored.project(request)
    const named = changed.invalidatedByRunId.change?.filter((item) => item.runId === 'consumer')
    expect(named).toEqual([
      expect.objectContaining({ runId: 'consumer', names: ['PHASE', 'TARGET_PATH'] })
    ])
    expect(changed.stalenessByRunId.consumer).toMatchObject({ state: 'unknown' })

    const persisted = await readFile(cachePath, 'utf8')
    const cachedAgain = new NotebookDependencyAnalyzer({ storageRoot, repository })
    expect(await cachedAgain.project(request)).toEqual(changed)
    expect(await readFile(cachePath, 'utf8')).toBe(persisted)
  })

  it('retains default cached partial R integral captures and named invalidation', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-cached-integral-captures-'))
    temporaryRoots.push(storageRoot)
    const captures = [
      'BANDWIDTH_PATH',
      'PHASE',
      'waiting_values',
      'TRACE_PATH',
      'read_next_batch_id'
    ]
    // Reduced from a real vector KDE integration workflow: control flow and file
    // operations make the callback opaque without erasing its direct free reads.
    const producer = [
      'BANDWIDTH_PATH <- "outputs/bandwidth-4.txt"',
      'TRACE_PATH <- "outputs/trace.csv"',
      'PHASE <- "baseline"',
      'waiting_values <- c(43, 58, 80)',
      'read_next_batch_id <- function(path) {',
      '  lines <- readLines(path, warn=FALSE)',
      '  if (length(lines) <= 1L) return(1L)',
      '  length(lines)',
      '}',
      'kde_callback <- function(x) {',
      '  if (!file.exists(BANDWIDTH_PATH)) stop("missing bandwidth", BANDWIDTH_PATH)',
      '  bandwidth <- as.numeric(readLines(BANDWIDTH_PATH, warn=FALSE)[1])',
      '  batch <- read_next_batch_id(TRACE_PATH)',
      '  y <- numeric(length(x))',
      '  for (index in seq_len(length(x))) {',
      '    diffs <- (x[index] - waiting_values) / bandwidth',
      '    y[index] <- sum(exp(-0.5 * diffs * diffs))',
      '  }',
      '  con <- file(TRACE_PATH, open="ab")',
      '  for (index in seq_len(length(x))) {',
      '    line <- sprintf("%d,%s,%.17g", batch, PHASE, y[index])',
      '    writeLines(line, con=con, useBytes=TRUE)',
      '  }',
      '  close(con)',
      '  y',
      '}',
      'callback_alias <- kde_callback'
    ].join('\n')
    const rRun = (id: string, script: string, count: number): NotebookRunRecord => ({
      ...run(id, id, script, count),
      kernelKind: 'r',
      environment: 'default-r'
    })
    const runs = [rRun('producer', producer, 1)]
    const repository = { readSessionRuns: vi.fn(async () => runs) }
    const request = { projectId: 'p', sessionId: 's' }
    const cachePath = join(storageRoot, 'notebooks', 'p', 's', 'cache', 'dependency-analysis.json')
    const readSidecar = async (): Promise<NotebookDependencyAnalysisSidecar> =>
      JSON.parse(await readFile(cachePath, 'utf8'))
    await new NotebookDependencyAnalyzer({ storageRoot, repository }).project(request)
    const producerFacts = (await readSidecar()).runs.producer!.facts
    const callbackType = producerFacts.typeBindings?.find(
      (binding) => binding.target === 'kde_callback'
    )?.typeName
    const method = producerFacts.typeSummaries?.find((summary) => summary.name === callbackType)
      ?.methods[0]
    expect(method).toMatchObject({
      effect: 'unknown',
      unknownScope: 'namespace',
      usedNames: expect.arrayContaining(captures),
      safeCallNames: [],
      returnType: null
    })
    for (const local of ['x', 'index', 'bandwidth', 'diffs', 'con', 'line']) {
      expect(method?.usedNames).not.toContain(local)
    }

    runs.push(rRun('consumer', 'fit <- stats::integrate(f=callback_alias, lower=60, upper=70)', 2))
    const restored = new NotebookDependencyAnalyzer({ storageRoot, repository })
    const input = await restored.sourceFileAccessContext({
      ...request,
      currentRunId: 'consumer',
      language: 'r',
      environment: 'default-r',
      kernelEpochId: 'epoch-1'
    })
    expect(
      input?.rFunctions?.find((item) => item.name === 'callback_alias')?.summary.methods[0]
    ).toMatchObject({ effect: 'unknown', usedNames: expect.arrayContaining(captures) })
    const projection = await restored.project(request)
    const consumer = (await readSidecar()).runs.consumer!
    expect(consumer.facts).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-call', 'dynamic-namespace']),
      usedNames: expect.arrayContaining(captures),
      priorUsedNames: expect.arrayContaining(captures)
    })
    expect(consumer.fileAccess).toMatchObject({
      readState: 'partial',
      writeState: 'partial',
      externalState: 'partial'
    })
    expect(consumer.facts.safeCallNames ?? []).not.toContain('stats::integrate')
    expect(consumer.facts.copyOnModifyNames ?? []).not.toContain('fit')
    expect(consumer.facts.aliases ?? []).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ target: 'fit', kind: 'reference' })])
    )
    expect(projection.stalenessByRunId.consumer).toMatchObject({ state: 'unknown' })
    expect(projection.dependenciesByRunId?.consumer).toBeUndefined()
    expect(projection.fileDependenciesByRunId ?? {}).toEqual({})
    runs.push(rRun('change', 'PHASE <- "changed"\nBANDWIDTH_PATH <- "outputs/bandwidth-12.txt"', 3))
    const changed = await restored.project(request)
    expect(changed.invalidatedByRunId.change?.filter((item) => item.runId === 'consumer')).toEqual([
      expect.objectContaining({ runId: 'consumer', names: ['BANDWIDTH_PATH', 'PHASE'] })
    ])
    expect(changed.stalenessByRunId.consumer).toMatchObject({ state: 'unknown' })
    const persisted = await readFile(cachePath, 'utf8')
    expect(
      await new NotebookDependencyAnalyzer({ storageRoot, repository }).project(request)
    ).toEqual(changed)
    expect(await readFile(cachePath, 'utf8')).toBe(persisted)
  })

  it('classifies nested deterministic R plotting loops', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-nested-loop-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-nested-loop',
        [
          'png("panels.png")',
          'par(mfrow = c(2, 2))',
          'for (row_index in seq_len(2)) {',
          '  for (column_index in seq_len(2)) {',
          '    plot(1:3)',
          '  }',
          '}',
          'dev.off()'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('classifies an R seq_along loop over a known nonempty collection', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-seq-along-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-seq-along',
        [
          'values <- c(1, 2, 3)',
          'for (index in seq_along(values)) {',
          '  print(values[[index]])',
          '}',
          'png("values.png")',
          'plot(values)',
          'dev.off()'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('keeps a possibly empty R seq_len definition conservative', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-empty-seq-len-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-empty-seq-len',
        ['for (index in seq_len(0)) result <- index', 'print(result)'].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['control-flow'])
    })
  })

  it('keeps repeated R reporting loop targets local to each loop', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-repeated-loop-target-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-repeated-loop-target',
        [
          'labels <- c("Ctrl", "IRI")',
          'values <- c(33, 33)',
          'for (item in labels) print(item)',
          'for (item in values) print(item)',
          'png("groups.png")',
          'pie(values, labels = labels)',
          'dev.off()'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('keeps an independent R chart clear after an import-only failure', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-failed-import-'))
    temporaryRoots.push(storageRoot)
    const failedRun = {
      ...run(
        'run-0',
        'missing-package',
        [
          'library(packageThatDoesNotExist)',
          'rows <- read.csv("inputs/groups.csv")',
          'total <- nrow(rows)'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r',
      status: 'failed' as const
    }
    const completedRun = {
      ...run(
        'run-1',
        'base-r-chart',
        [
          'values <- c(33, 33)',
          'labels <- c("Ctrl", "IRI")',
          'png("groups.png")',
          'pie(values, labels = labels)',
          'dev.off()'
        ].join('\n'),
        2
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [failedRun, completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.dependenciesByRunId?.['run-1']).toEqual([])
  })

  it('keeps an R loop binding uncertain when a later run reads it', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-loop-later-use-'))
    temporaryRoots.push(storageRoot)
    const loopRun = {
      ...run(
        'run-1',
        'r-loop-local',
        'counts <- read.csv("inputs/groups.csv")\nfor (column in counts) pct <- length(column)',
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const consumerRun = {
      ...run('run-2', 'r-later-consumer', 'print(pct)', 2),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const runs = [loopRun, consumerRun]
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun: consumerRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection.stalenessByRunId['run-2']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['control-flow'])
    })
  })

  it('does not treat base R math and graphics calls as mutations of their arguments', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-base-pie-effects-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'angles <- seq(0, 2*pi, length.out = 9)[1:8]',
      'snapshot <- sum(angles)',
      'slices <- abs(c(sin(angles), cos(angles)))',
      'labels <- c(paste0("sin θ=", round(angles, 2)), paste0("cos θ=", round(angles, 2)))',
      [
        'png("sin_cos_pie.png")',
        'pie(slices, labels = labels, col = rainbow(length(slices)))',
        'dev.off()',
        'cat(file.exists("sin_cos_pie.png"))'
      ].join('\n')
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId).toEqual(
      Object.fromEntries(runs.map(({ runId }) => [runId, { state: 'clear' }]))
    )
  })

  it('retains unproven cumulative column dispatch in an ordinary ggplot2 pie chart', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-ggplot2-pie-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run(
        'run-1',
        'r-ggplot2-pie',
        [
          'library(ggplot2)',
          'set.seed(1)',
          'angles <- seq(0, 2*pi, length.out = 9)[1:8]',
          'df <- data.frame(',
          '  label = c(paste0("sin θ=", round(angles, 2)),',
          '            paste0("cos θ=", round(angles, 2))),',
          '  value = abs(c(sin(angles), cos(angles)))',
          ')',
          'df$frac <- df$value / sum(df$value)',
          'df$label_pos <- cumsum(df$frac) - df$frac/2',
          'p <- ggplot(df, aes(x = "", y = value, fill = label)) +',
          '  geom_bar(stat = "identity", width = 1, color = "white") +',
          '  coord_polar(theta = "y") +',
          '  geom_text(aes(x = 1.2, y = label_pos, label = paste0(round(frac*100, 1), "%")),',
          '            color = "black", size = 3.5) +',
          '  labs(title = "Pie chart of |sin θ| and |cos θ| values (R / ggplot2)",',
          '       fill = "Slice") +',
          '  theme_void() +',
          '  theme(plot.title = element_text(hjust = 0.5, size = 13, face = "bold"))',
          'ggsave("sin_cos_pie_ggplot.png", p, width = 8, height = 8, dpi = 150)',
          'cat("Saved:", file.exists("sin_cos_pie_ggplot.png"), "\\n")'
        ].join('\n'),
        1
      ),
      kernelKind: 'r' as const
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    // Column-level primitive evidence is required to rule out Math dispatch.
    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-call'])
    })
  })

  it('separates ggplot2 data-mask columns from explicit environment dependencies', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-ggplot2-data-mask-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'value <- 99',
      'threshold <- 1',
      'library(ggplot2)',
      'df <- data.frame(value = 1)',
      'p <- ggplot(df, aes(y = .data$value, alpha = .env[["threshold"]]))',
      'value <- 100',
      'threshold <- 2'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
      if (index === 5) {
        expect(projection.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
      }
    }

    expect(projection?.stalenessByRunId['run-5']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-7',
      names: ['threshold']
    })
  })

  it('keeps field replacement on an ordinary copied R list clear', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'a <- list(value = 1)',
      'b <- a',
      'result <- a$value',
      'b$value <- 2',
      'later <- a$value'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
    expect(projection?.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
    expect(projection?.invalidatedByRunId['run-4']).toBeUndefined()
  })

  it('keeps ordinary R list copy-on-modify assignments clear', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-list-copy-on-modify-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'a <- list(1, 2, 3)',
      'b <- a',
      'result <- length(a)\nprint(result)',
      'b[[1]] <- 99'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId).toMatchObject({
      'run-1': { state: 'clear' },
      'run-2': { state: 'clear' },
      'run-3': { state: 'clear' },
      'run-4': { state: 'clear' }
    })
    expect(projection?.invalidatedByRunId['run-4']).toBeUndefined()
  })

  it('propagates R copy-on-modify metadata through a cross-run list constructor', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-cross-run-value-list-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['x <- 1', 'a <- list(x)', 'b <- a', 'result <- a[[1]]', 'b[[1]] <- 99']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
    expect(projection?.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
    expect(projection?.invalidatedByRunId['run-5']).toBeUndefined()
  })

  it('drops R copy-on-modify metadata when a name is rebound to an environment', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-value-reference-rebind-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['a <- list(1)\na <- new.env()', 'b <- a', 'result <- a$value', 'b$value <- 2']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('drops R copy-on-modify metadata after writing a reference member', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-reference-member-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'x <- list(1)',
      'e <- new.env()\nx[[1]] <- e\na <- list(x)',
      'b <- a',
      'result <- a[[1]]$value',
      'b[[1]]$value <- 2'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-4']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
    expect(projection?.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
  })

  it('keeps an R list copyable after writing a previously known value member', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-value-member-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'x <- list(1)\ny <- 2',
      'x[[1]] <- y',
      'a <- x',
      'result <- x[[1]]',
      'a[[1]] <- 3'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
    expect(projection?.stalenessByRunId['run-5']).toEqual({ state: 'clear' })
  })

  it('tracks an R callable name read after a local value assignment', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-callable-dependency-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['f <- sum', 'x <- 1\nresult <- f(x)', 'f <- length']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-3',
      names: ['f']
    })
  })

  it('tracks the receiver of a standalone R6 member call', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-member-call-receiver-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'Counter <- R6::R6Class("Counter", public = list(value = 0, get = function() self$value, inc = function() self$value <- self$value + 1))\ncounter <- Counter$new()',
      'counter$get()',
      'counter$inc()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-3',
      names: ['counter']
    })
  })

  it('keeps an R value snapshot copy after its source is rebound later in the same run', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-value-snapshot-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'x <- 1\na <- list(x)\nx <- new.env()',
      'b <- a',
      'result <- a[[1]]',
      'b[[1]] <- 2'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('does not treat an R reference snapshot as a value after its source is rebound', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-reference-snapshot-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'x <- new.env()\na <- list(x)\nx <- 1',
      'b <- a',
      'result <- a[[1]]$value',
      'b[[1]]$value <- 2'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('keeps R environment assignments as possible reference aliases', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-environment-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['a <- new.env()', 'b <- a', 'result <- a$value', 'b$value <- 2']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection?.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('keeps an environment nested in an R list as a possible reference', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-nested-environment-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'a <- list(new.env())',
      'b <- a',
      'result <- a[[1]]$value',
      'b[[1]]$value <- 2'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
    expect(projection?.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['possible-alias']
    })
  })

  it('treats an S4 object with only value slots as copy-on-modify', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-s4-copy-on-modify-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'setClass("State", slots = c(value = "numeric"))',
      'a <- new("State", value = 1)',
      'b <- a',
      'result <- a@value',
      'b@value <- 2'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
    expect(projection?.invalidatedByRunId['run-5']).toBeUndefined()
  })

  it('does not tag a completed R external read as a variable-tracking failure', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-hidden-state-'))
    temporaryRoots.push(storageRoot)
    const completedRun = {
      ...run('run-1', 'load-data', "data <- read.csv('data.csv')", 1),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [completedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toEqual({ state: 'clear' })
  })

  it('does not trust a safe R call name after the notebook shadows it', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-shadowed-safe-call-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['mean <- custom_loader', 'data <- mean()']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: ['opaque-call']
    })
  })

  it('drops an obsolete R alias after a later assignment in the same run', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-alias-order-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['a <- list()', 'b <- a\nb <- list()', 'result <- length(b)', 'a$value <- 1']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
  })

  it('marks the namespace unknown when an R alias source is rebound in the same run', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-source-rebind-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['a <- list()', 'b <- a\na <- list()', 'snapshot <- length(b)', 'a$value <- 1']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-3']?.state).toBe('unknown')
  })

  it('marks R conditional-expression bindings unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-control-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['a <- list()', 'b <- if (flag) a else list()']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['control-flow'])
    })
  })

  it('marks R loop-target bindings unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-loop-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['a <- list()', 'for (b in list(a)) NULL']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['control-flow'])
    })
  })

  it('taints later R safe calls after search-path changes', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-search-path-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['library(custompkg)', 'data <- sum(c(1,2,3))']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('taints later R safe calls after the global environment is modified', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-global-environment-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['.GlobalEnv$mean <- custom_loader', 'data <- sum(c(1,2,3))']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('propagates the R global environment identity through aliases', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-global-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['e <- .GlobalEnv', 'e$hidden <- value', 'result <- hidden']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toEqual({
      state: 'unknown',
      reasons: ['dynamic-namespace']
    })
  })

  it('tracks R field and slot extraction as possible aliases of the root', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-field-alias-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'a <- list(child = list())',
      'result <- length(a$child)',
      'b <- a$child',
      'b$value <- 1'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']?.state).toBe('unknown')
  })

  it('uses a local R6 summary to distinguish read-only and mutating methods', () => {
    const rRun = (
      runId: string,
      cellId: string,
      script: string,
      count: number
    ): NotebookRunRecord => ({
      ...run(runId, cellId, script, count),
      kernelKind: 'r' as const,
      environment: 'default-r'
    })
    const projection = projectNotebookDependencies([
      {
        run: rRun('run-1', 'define-r6', 'Counter <- R6Class(...)', 1),
        facts: {
          state: 'available',
          definedNames: ['Counter'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [
            {
              name: 'Counter',
              kind: 'r-r6',
              fields: [{ name: 'value', relationship: 'value' }],
              methods: [
                { name: 'get', effect: 'read' },
                { name: 'increment', effect: 'mutate' }
              ]
            }
          ]
        }
      },
      {
        run: rRun('run-2', 'construct-r6', 'counter <- Counter$new()', 2),
        facts: {
          state: 'available',
          definedNames: ['counter'],
          usedNames: ['Counter'],
          mutatedNames: [],
          typeBindings: [{ target: 'counter', typeName: 'Counter' }]
        }
      },
      {
        run: rRun('run-3', 'read-r6', 'result <- counter$get()', 3),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['counter'],
          mutatedNames: [],
          receiverCalls: [{ receiver: 'counter', member: 'get' }]
        }
      },
      {
        run: rRun('run-4', 'mutate-r6', 'counter$increment()', 4),
        facts: {
          state: 'available',
          definedNames: [],
          usedNames: ['counter'],
          mutatedNames: [],
          receiverCalls: [{ receiver: 'counter', member: 'increment' }]
        }
      }
    ])

    expect(projection.stalenessByRunId['run-3']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-4',
      names: ['counter']
    })
    expect(projection.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('uses known S4 slot value/reference semantics when projecting extracted aliases', () => {
    const rRun = (
      runId: string,
      cellId: string,
      script: string,
      count: number
    ): NotebookRunRecord => ({
      ...run(runId, cellId, script, count),
      kernelKind: 'r' as const,
      environment: 'default-r'
    })
    const projection = projectNotebookDependencies([
      {
        run: rRun('run-1', 'define-s4', 'setClass("State", ...)', 1),
        facts: {
          state: 'available',
          definedNames: ['State'],
          usedNames: [],
          mutatedNames: [],
          typeSummaries: [
            {
              name: 'State',
              kind: 'r-s4',
              fields: [
                { name: 'values', relationship: 'value' },
                { name: 'environment', relationship: 'reference' }
              ],
              methods: []
            }
          ]
        }
      },
      {
        run: rRun('run-2', 'construct-s4', 'state <- new("State")', 2),
        facts: {
          state: 'available',
          definedNames: ['state'],
          usedNames: ['State'],
          mutatedNames: [],
          typeBindings: [{ target: 'state', typeName: 'State' }]
        }
      },
      {
        run: rRun('run-3', 'consume-s4', 'result <- state@values', 3),
        facts: {
          state: 'available',
          definedNames: ['result'],
          usedNames: ['state'],
          mutatedNames: []
        }
      },
      {
        run: rRun('run-4', 'extract-value', 'values <- state@values', 4),
        facts: {
          state: 'available',
          definedNames: ['values'],
          usedNames: ['state'],
          mutatedNames: [],
          aliases: [
            {
              target: 'values',
              source: 'state',
              kind: 'possible-reference',
              access: 'attribute',
              member: 'values'
            }
          ]
        }
      },
      {
        run: rRun('run-5', 'mutate-value', 'values[[1]] <- 2', 5),
        facts: {
          state: 'available',
          definedNames: [],
          usedNames: ['values'],
          mutatedNames: ['values']
        }
      }
    ])

    expect(projection.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
  })

  it('classifies simple local R6 methods across runs', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-r6-summary-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'Counter <- R6::R6Class("Counter", public = list(value = 0, get = function() self$value, increment = function() { self$value <- self$value + 1 }))',
      'counter <- Counter$new()',
      'result <- counter$get()',
      'counter$increment()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-4',
      names: ['counter']
    })
    expect(projection?.stalenessByRunId['run-4']).toEqual({ state: 'clear' })
  })

  it('tracks free variables read by local R6 methods', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-r6-free-name-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'scale <- 2',
      'Meter <- R6::R6Class("Meter", public = list(value = 1, scaled = function() self$value * scale))',
      'meter <- Meter$new()',
      'result <- meter$scaled()',
      'scale <- 3'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-4']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-5',
      names: ['scale']
    })
  })

  it('keeps prior and later R reads unknown after an R6 method writes global state', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-r6-global-write-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'hidden <- 0',
      'snapshot <- hidden',
      'Mutator <- R6::R6Class("Mutator", public = list(change = function() hidden <<- 1))',
      'mutator <- Mutator$new()',
      'mutator$change()',
      'result <- hidden'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
    expect(projection?.stalenessByRunId['run-6']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('does not trust a safe call used by an R6 method after shadowing', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-r6-safe-call-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'Sized <- R6::R6Class("Sized", public = list(measure = function() mean(c(1, 2))))',
      'sized <- Sized$new()',
      'mean <- custom_mean',
      'result <- sized$measure()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-4']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-call', 'dynamic-namespace'])
    })
  })

  it('marks an R6 method parameter that shadows a safe call as dynamic', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-r6-local-safe-shadow-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'items <- list()',
      'snapshot <- length(items)',
      'Runner <- R6::R6Class("Runner", public = list(run = function(mean) mean(self)))',
      'runner <- Runner$new()',
      'runner$run(items)'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
    expect(projection?.stalenessByRunId['run-5']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-call', 'dynamic-namespace'])
    })
  })

  it('invalidates R6 method summaries after a dynamic subscript patch', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-r6-subscript-patch-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'hidden <- 0',
      'Model <- R6::R6Class("Model", public = list(inspect = function() 1))',
      'model <- Model$new()',
      'member <- "inspect"',
      'model[[member]] <- replacement',
      'model$inspect()',
      'after <- hidden'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-6']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
    expect(projection?.stalenessByRunId['run-7']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('does not trust a same-run R6 method call after patching through an alias', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-r6-alias-patch-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'Model <- R6::R6Class("Model", public = list(inspect = function() 1))',
      'model <- Model$new()',
      'alias <- model\nalias$inspect <- replacement\nmodel$inspect()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('does not trust an R6 method patched through a possible alias across runs', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-r6-cross-run-patch-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'Model <- R6::R6Class("Model", public = list(inspect = function() 1))',
      'model <- Model$new()',
      'alias <- model',
      'alias$inspect <- replacement',
      'model$inspect()'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-5']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['dynamic-namespace'])
    })
  })

  it('marks existing R6 instance results after a class method is replaced', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-r6-class-set-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'Counter <- R6::R6Class("Counter", public = list(get = function() 1))',
      'counter <- Counter$new()',
      'result <- counter$get()',
      'Counter$set("public", "get", function() 2, overwrite = TRUE)'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-3']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-mutation'])
    })
  })

  it('keeps R6 active bindings outside static type summaries', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-r6-active-binding-'))
    temporaryRoots.push(storageRoot)
    const analyzedRun = {
      ...run(
        'run-1',
        'active-r6',
        'Dynamic <- R6::R6Class("Dynamic", active = list(value = function() external_value))',
        1
      ),
      kernelKind: 'r' as const,
      environment: 'default-r'
    }
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => [analyzedRun]) }
    })

    const projection = await analyzer.project({
      projectId: 'default-project',
      sessionId: 'session-1',
      completedRun: analyzedRun,
      interpreter: unusedR
    })

    expect(projection.stalenessByRunId['run-1']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-call'])
    })
  })

  it('uses local S4 slot declarations to distinguish value and reference fields', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-s4-summary-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'setClass("State", slots = c(values = "numeric", environment = "environment"))',
      'state <- new("State")',
      'value_result <- state@values',
      'values <- state@values',
      'values[1] <- 2',
      'environment_result <- state@environment',
      'shared <- state@environment',
      'shared$value <- 1'
    ]
    const projections: Array<Awaited<ReturnType<NotebookDependencyAnalyzer['project']>>> = []
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projections.push(
        await analyzer.project({
          projectId: 'default-project',
          sessionId: 'session-1',
          completedRun,
          interpreter: unusedR
        })
      )
    }

    expect(projections[4]?.stalenessByRunId['run-3']).toEqual({ state: 'clear' })
    expect(projections[7]?.stalenessByRunId['run-6']).toMatchObject({
      state: 'stale',
      causedByRunId: 'run-8',
      names: ['state']
    })
  })

  it('classifies simple local S4 methods across runs', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-s4-method-summary-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'setClass("State", slots = c(value = "numeric"))',
      'state <- new("State")',
      'setMethod("valueOf", "State", function(object) object@value)',
      'setMethod("increment", "State", function(object) { object@value <- object@value + 1 })',
      'result <- valueOf(state)',
      'increment(state)',
      'unrelated <- 1'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-5']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-mutation'])
    })
    expect(projection?.stalenessByRunId['run-6']).toEqual({ state: 'clear' })
    expect(projection?.invalidatedByRunId['run-6']).toContainEqual({
      runId: 'run-5',
      cellId: 'cell-5',
      names: ['state'],
      state: 'unknown',
      reasons: ['opaque-mutation']
    })
    expect(projection?.stalenessByRunId['run-7']).toEqual({ state: 'clear' })
  })

  it('marks existing S4 instance results when a method summary is replaced', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-s4-method-replace-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'setClass("State", slots = c(value = "numeric"))',
      'state <- new("State")',
      'setMethod("valueOf", "State", function(object) object@value)',
      'result <- valueOf(state)',
      'setMethod("valueOf", "State", function(object) object@value + 1)'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-4']).toMatchObject({
      state: 'unknown',
      reasons: expect.arrayContaining(['opaque-mutation'])
    })
  })

  it('treats S4 slot writes as definite mutations of the root object', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-s4-slot-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['obj <- list(value = 1)', 'result <- obj@value', 'obj@value <- 2']
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toEqual({
      state: 'stale',
      causedByRunId: 'run-3',
      names: ['obj'],
      path: ['run-1', 'run-2']
    })
  })

  it('treats S4 slot replacement functions as definite root-object mutations', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-s4-slot-replacement-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'obj <- list(value = 1)',
      'result <- slot(obj, "value")',
      'slot(obj, "value") <- 2'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']?.state).toBe('stale')
  })

  it('limits an opaque R6 method mutation to the receiver dependency chain', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-r6-method-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = [
      'unrelated <- 1',
      'unrelated_result <- unrelated + 1',
      'counter <- list(value = 1)',
      'counter_result <- counter$value',
      'counter$increment(1)'
    ]
    let projection
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projection = await analyzer.project({
        projectId: 'default-project',
        sessionId: 'session-1',
        completedRun,
        interpreter: unusedR
      })
    }

    expect(projection?.stalenessByRunId['run-2']).toEqual({ state: 'clear' })
    expect(projection?.stalenessByRunId['run-4']).toEqual({
      state: 'unknown',
      reasons: ['opaque-mutation']
    })
    expect(projection?.invalidatedByRunId['run-5']).toEqual([
      {
        runId: 'run-4',
        cellId: 'cell-4',
        names: ['counter'],
        state: 'unknown',
        reasons: ['opaque-mutation']
      }
    ])
  })

  it('recognizes right assignment and keeps nonlocal and assign writes unknown', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-r-assignment-forms-'))
    temporaryRoots.push(storageRoot)
    const runs: NotebookRunRecord[] = []
    const analyzer = new NotebookDependencyAnalyzer({
      storageRoot,
      repository: { readSessionRuns: vi.fn(async () => runs) }
    })
    const scripts = ['1 -> x', 'result <- x + 1', '2 ->> x', 'assign("x", 3)']
    const projections: Array<Awaited<ReturnType<NotebookDependencyAnalyzer['project']>>> = []
    for (const [index, script] of scripts.entries()) {
      const completedRun = {
        ...run(`run-${index + 1}`, `cell-${index + 1}`, script, index + 1),
        kernelKind: 'r' as const,
        environment: 'default-r'
      }
      runs.push(completedRun)
      projections.push(
        await analyzer.project({
          projectId: 'default-project',
          sessionId: 'session-1',
          completedRun,
          interpreter: unusedR
        })
      )
    }

    expect(projections[1]?.stalenessByRunId['run-2']).toEqual({ state: 'clear' })
    expect(projections[2]?.stalenessByRunId['run-2']).toEqual({
      state: 'unknown',
      reasons: ['nonlocal-assignment']
    })
    expect(projections[3]?.stalenessByRunId['run-1']).toEqual({
      state: 'unknown',
      reasons: ['dynamic-assignment']
    })
  })
})

it.each([
  { version: 2, analyzerVersion: 1 },
  { version: 1, analyzerVersion: 2 }
])('does not overwrite a future analysis cache: %j', async (versions) => {
  const storageRoot = await mkdtemp(join(tmpdir(), 'analysis-future-cache-'))
  temporaryRoots.push(storageRoot)
  const cacheRoot = join(storageRoot, 'notebooks', 'p', 's', 'cache')
  await mkdir(cacheRoot, { recursive: true })
  const path = join(cacheRoot, 'dependency-analysis.json')
  const original = JSON.stringify({ ...versions, futureEvidence: { preserve: true } })
  await writeFile(path, original)
  const runs = [run('run-1', 'cell', 'x=1', 1)]
  const before = JSON.stringify(runs)
  const analyzer = new NotebookDependencyAnalyzer({
    storageRoot,
    repository: { readSessionRuns: async () => runs }
  })
  expect(
    (await analyzer.project({ projectId: 'p', sessionId: 's' })).stalenessByRunId['run-1']
  ).toEqual({ state: 'clear' })
  expect(await readFile(path, 'utf8')).toBe(original)
  expect(JSON.stringify(runs)).toBe(before)
})

describe('named Python callback container derived cache', () => {
  const source = 'def callback(t, y):\n    return y[0]\nevent_callbacks = [callback]'
  const expected = [{ name: 'event_callbacks', callbackNames: ['callback'] }]
  const prepare = async (
    unknown = false
  ): Promise<{
    storageRoot: string
    repository: { readSessionRuns: () => Promise<ReturnType<typeof run>[]> }
    analyze: AnalyzeNotebookScripts
    request: { projectId: string; sessionId: string }
    cachePath: string
  }> => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'named-callback-cache-'))
    temporaryRoots.push(storageRoot)
    const history = [run('run-1', 'callbacks', source, 1)]
    const repository = { readSessionRuns: async () => history }
    const analyze: AnalyzeNotebookScripts = async (_interpreter, _language, scripts) => {
      const facts = await analyzePythonSources(scripts)
      return unknown
        ? facts.map((item) => ({ ...item, state: 'unknown' as const, reasons: ['opaque-call'] }))
        : facts
    }
    const request = { projectId: 'p', sessionId: 's' }
    await new NotebookDependencyAnalyzer({ storageRoot, repository, analyze }).project(request)
    const cachePath = join(storageRoot, 'notebooks', 'p', 's', 'cache', 'dependency-analysis.json')
    return { storageRoot, repository, analyze, request, cachePath }
  }

  it.each([false, true])(
    'retains bounded candidate names in cached unknown=%s facts',
    async (unknown) => {
      const fixture = await prepare(unknown)
      const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
      expect(cached.runs['run-1'].facts.pythonCallbackContainerSummaries).toEqual(expected)
      const analyze = vi.fn(async () => {
        throw new Error('current bounded cache must be reused')
      })
      await new NotebookDependencyAnalyzer({
        storageRoot: fixture.storageRoot,
        repository: fixture.repository,
        analyze
      }).project(fixture.request)
      expect(analyze).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['non-array metadata', null],
    ['empty callback list', [{ name: 'event_callbacks', callbackNames: [] }]],
    ['duplicate callbacks', [{ name: 'event_callbacks', callbackNames: ['callback', 'callback'] }]],
    [
      'duplicate containers',
      [
        { name: 'event_callbacks', callbackNames: ['callback'] },
        { name: 'event_callbacks', callbackNames: ['callback'] }
      ]
    ],
    [
      'oversized callback list',
      [
        {
          name: 'event_callbacks',
          callbackNames: Array.from({ length: 129 }, (_, index) => 'cb' + index)
        }
      ]
    ],
    ['oversized callback name', [{ name: 'event_callbacks', callbackNames: ['x'.repeat(4097)] }]],
    [
      'too many containers',
      Array.from({ length: 513 }, (_, index) => ({
        name: 'events' + index,
        callbackNames: ['callback']
      }))
    ],
    [
      'too many total callbacks',
      Array.from({ length: 9 }, (_, index) => ({
        name: 'events' + index,
        callbackNames: Array.from({ length: 128 }, (_, member) => 'cb' + member)
      }))
    ]
  ])('recomputes malformed or oversized candidate metadata: %s', async (_label, bad) => {
    const fixture = await prepare()
    const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    cached.runs['run-1'].facts.pythonCallbackContainerSummaries = bad
    await writeFile(fixture.cachePath, JSON.stringify(cached))
    const analyze = vi.fn(fixture.analyze)
    await new NotebookDependencyAnalyzer({
      storageRoot: fixture.storageRoot,
      repository: fixture.repository,
      analyze
    }).project(fixture.request)
    expect(analyze).toHaveBeenCalled()
    const rebuilt = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    expect(rebuilt.runs['run-1'].facts.pythonCallbackContainerSummaries).toEqual(expected)
  })

  it('treats an absent optional current descriptor as no extra knowledge', async () => {
    const fixture = await prepare()
    const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    delete cached.runs['run-1'].facts.pythonCallbackContainerSummaries
    await writeFile(fixture.cachePath, JSON.stringify(cached))
    const analyze = vi.fn(async () => {
      throw new Error('absent optional metadata is valid')
    })
    await new NotebookDependencyAnalyzer({
      storageRoot: fixture.storageRoot,
      repository: fixture.repository,
      analyze
    }).project(fixture.request)
    expect(analyze).not.toHaveBeenCalled()
  })

  it('recomputes historical derived caches without migrating raw runs', async () => {
    const fixture = await prepare()
    const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    cached.analyzerRevision = 'historical-no-callback-container-candidates'
    const historicalRun = (await fixture.repository.readSessionRuns())[0]
    cached.runs['run-1'].checksum = createHash('sha256')
      .update(
        JSON.stringify([
          cached.analyzerVersion,
          cached.analyzerRevision,
          historicalRun.kernelKind,
          historicalRun.environment,
          historicalRun.kernelEpochId,
          historicalRun.runtimeId,
          historicalRun.replPersistentBindings,
          historicalRun.cwdBefore,
          historicalRun.cwdAfter,
          historicalRun.script,
          historicalRun.fileEvidence?.checksum,
          historicalRun.helperEvidenceStatus,
          undefined
        ])
      )
      .digest('hex')
    delete cached.runs['run-1'].facts.pythonCallbackContainerSummaries
    await writeFile(fixture.cachePath, JSON.stringify(cached))
    const before = JSON.stringify(await fixture.repository.readSessionRuns())
    const analyze = vi.fn(fixture.analyze)
    await new NotebookDependencyAnalyzer({
      storageRoot: fixture.storageRoot,
      repository: fixture.repository,
      analyze
    }).project(fixture.request)
    expect(analyze).toHaveBeenCalled()
    expect(JSON.stringify(await fixture.repository.readSessionRuns())).toBe(before)
  })
})

describe('Python call-time binding denial cache contract', () => {
  const denied = ['decode']
  const prepare = async (
    unknown = false
  ): Promise<{
    storageRoot: string
    history: NotebookRunRecord[]
    repository: { readSessionRuns: () => Promise<NotebookRunRecord[]> }
    analyze: AnalyzeNotebookScripts
    request: { projectId: string; sessionId: string }
    cachePath: string
  }> => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'python-call-time-denial-cache-'))
    temporaryRoots.push(storageRoot)
    const history = [run('run-1', 'call-order', 'probe()\ndef decode(value): return value', 1)]
    const repository = { readSessionRuns: async () => history }
    // Supply denial metadata at the cache boundary independently of the source producer.
    const analyze: AnalyzeNotebookScripts = async (_interpreter, _language, scripts) =>
      (await analyzePythonSources(scripts)).map((facts) => {
        const receiverCalls = facts.receiverCalls?.map((call) => ({
          ...call,
          unavailablePythonFunctionNames: denied
        }))
        return unknown
          ? { ...facts, state: 'unknown' as const, reasons: ['opaque-call'], receiverCalls }
          : {
              ...facts,
              state: 'available' as const,
              definedNames: facts.definedNames ?? [],
              usedNames: facts.usedNames ?? [],
              mutatedNames: facts.mutatedNames ?? [],
              receiverCalls
            }
      })
    const request = { projectId: 'p', sessionId: 's' }
    await new NotebookDependencyAnalyzer({ storageRoot, repository, analyze }).project(request)
    const cachePath = join(storageRoot, 'notebooks', 'p', 's', 'cache', 'dependency-analysis.json')
    return { storageRoot, history, repository, analyze, request, cachePath }
  }

  it.each([false, true])(
    'roundtrips call-time denial names in unknown=%s facts without reparsing',
    async (unknown) => {
      const fixture = await prepare(unknown)
      const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
      expect(cached.runs['run-1'].facts.state).toBe(unknown ? 'unknown' : 'available')
      expect(cached.runs['run-1'].facts.receiverCalls[0].unavailablePythonFunctionNames).toEqual(
        denied
      )
      delete cached.projectionSnapshots
      await writeFile(fixture.cachePath, JSON.stringify(cached))
      const analyze = vi.fn(async () => {
        throw new Error('bounded call-time denial metadata must be reused')
      })
      await new NotebookDependencyAnalyzer({
        storageRoot: fixture.storageRoot,
        repository: fixture.repository,
        analyze
      }).project(fixture.request)
      expect(analyze).not.toHaveBeenCalled()
      const restored = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
      expect(restored.runs['run-1'].facts.receiverCalls[0].unavailablePythonFunctionNames).toEqual(
        denied
      )
    }
  )

  it.each([
    ['null list', null],
    ['nonstring name', [17]],
    ['too many names', Array.from({ length: 513 }, (_, index) => 'helper' + index)],
    ['oversized name', ['x'.repeat(4097)]]
  ])('recomputes malformed call-time denial metadata: %s', async (_label, bad) => {
    const fixture = await prepare(true)
    const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    cached.runs['run-1'].facts.receiverCalls[0].unavailablePythonFunctionNames = bad
    delete cached.projectionSnapshots
    await writeFile(fixture.cachePath, JSON.stringify(cached))
    const analyze = vi.fn(fixture.analyze)
    await new NotebookDependencyAnalyzer({
      storageRoot: fixture.storageRoot,
      repository: fixture.repository,
      analyze
    }).project(fixture.request)
    expect(analyze).toHaveBeenCalledOnce()
    const rebuilt = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    expect(rebuilt.runs['run-1'].facts.receiverCalls[0].unavailablePythonFunctionNames).toEqual(
      denied
    )
  })

  it('accepts an absent optional current denial field without adding authority', async () => {
    const fixture = await prepare()
    const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    delete cached.runs['run-1'].facts.receiverCalls[0].unavailablePythonFunctionNames
    delete cached.projectionSnapshots
    await writeFile(fixture.cachePath, JSON.stringify(cached))
    const analyze = vi.fn(async () => {
      throw new Error('absent optional metadata remains valid')
    })
    await new NotebookDependencyAnalyzer({
      storageRoot: fixture.storageRoot,
      repository: fixture.repository,
      analyze
    }).project(fixture.request)
    expect(analyze).not.toHaveBeenCalled()
  })

  it('recomputes revision165 call bindings without rewriting raw execution history', async () => {
    const fixture = await prepare()
    const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    cached.analyzerRevision = 'tree-sitter-in-process-165-named-converter-dictionaries'
    const historicalRun = fixture.history[0]
    cached.runs['run-1'].checksum = createHash('sha256')
      .update(
        JSON.stringify([
          cached.analyzerVersion,
          cached.analyzerRevision,
          historicalRun.kernelKind,
          historicalRun.environment,
          historicalRun.kernelEpochId,
          historicalRun.runtimeId,
          historicalRun.replPersistentBindings,
          historicalRun.cwdBefore,
          historicalRun.cwdAfter,
          historicalRun.script,
          historicalRun.fileEvidence?.checksum,
          historicalRun.helperEvidenceStatus,
          undefined
        ])
      )
      .digest('hex')
    delete cached.runs['run-1'].facts.receiverCalls[0].unavailablePythonFunctionNames
    delete cached.projectionSnapshots
    await writeFile(fixture.cachePath, JSON.stringify(cached))
    const rawBefore = JSON.stringify(fixture.history)
    const analyze = vi.fn(fixture.analyze)
    await new NotebookDependencyAnalyzer({
      storageRoot: fixture.storageRoot,
      repository: fixture.repository,
      analyze
    }).project(fixture.request)
    expect(analyze).toHaveBeenCalledOnce()
    const rebuilt = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    expect(rebuilt.analyzerRevision).not.toBe(cached.analyzerRevision)
    expect(rebuilt.version).toBe(cached.version)
    expect(rebuilt.analyzerVersion).toBe(cached.analyzerVersion)
    expect(rebuilt.runs['run-1'].facts.receiverCalls[0].unavailablePythonFunctionNames).toEqual(
      denied
    )
    expect(JSON.stringify(fixture.history)).toBe(rawBefore)
  })
})

describe('Python callback dictionary cache contract', () => {
  const dictionary = [
    { name: 'converters', callbackNames: ['callback'], container: 'dict' as const }
  ]
  const legacyList = [{ name: 'event_callbacks', callbackNames: ['callback'] }]
  const prepare = async (
    unknown = false,
    list = false
  ): Promise<{
    storageRoot: string
    history: NotebookRunRecord[]
    repository: { readSessionRuns: () => Promise<NotebookRunRecord[]> }
    analyze: AnalyzeNotebookScripts
    request: { projectId: string; sessionId: string }
    cachePath: string
  }> => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'python-callback-dictionary-cache-'))
    temporaryRoots.push(storageRoot)
    const source = [
      'def callback(value):',
      '    return value',
      list ? 'event_callbacks = [callback]' : 'converters = {4: callback}'
    ].join('\n')
    const history = [run('run-1', 'callbacks', source, 1)]
    const repository = { readSessionRuns: async () => history }
    // Supply the approved descriptor at the existing analysis boundary so these
    // cache tests do not depend on the independently tested source producer.
    const analyze: AnalyzeNotebookScripts = async (_interpreter, _language, scripts) => {
      const facts = (await analyzePythonSources(scripts)).map((item) => ({
        ...item,
        pythonCallbackContainerSummaries: list ? legacyList : dictionary
      }))
      return unknown
        ? facts.map((item) => ({ ...item, state: 'unknown' as const, reasons: ['opaque-call'] }))
        : facts
    }
    const request = { projectId: 'p', sessionId: 's' }
    await new NotebookDependencyAnalyzer({ storageRoot, repository, analyze }).project(request)
    const cachePath = join(storageRoot, 'notebooks', 'p', 's', 'cache', 'dependency-analysis.json')
    return { storageRoot, history, repository, analyze, request, cachePath }
  }

  it.each([false, true])(
    'roundtrips dict tags in unknown=%s facts after restart',
    async (unknown) => {
      const fixture = await prepare(unknown)
      const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
      expect(cached.runs['run-1'].facts.state).toBe(unknown ? 'unknown' : 'available')
      expect(cached.runs['run-1'].facts.pythonCallbackContainerSummaries).toEqual(dictionary)
      const analyze = vi.fn(async () => {
        throw new Error('valid tagged callback cache must be reused')
      })
      await new NotebookDependencyAnalyzer({
        storageRoot: fixture.storageRoot,
        repository: fixture.repository,
        analyze
      }).project(fixture.request)
      expect(analyze).not.toHaveBeenCalled()
      const restored = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
      expect(restored.runs['run-1'].facts.pythonCallbackContainerSummaries).toEqual(dictionary)
    }
  )

  it.each([
    { label: 'null', container: null },
    { label: 'unsupported explicit list', container: 'list' },
    { label: 'malformed object', container: { kind: 'dict' } }
  ])('recomputes a cached $label container tag', async ({ container }) => {
    const fixture = await prepare()
    const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    cached.runs['run-1'].facts.pythonCallbackContainerSummaries = [
      { name: 'converters', callbackNames: ['callback'], container }
    ]
    await writeFile(fixture.cachePath, JSON.stringify(cached))
    const analyze = vi.fn(fixture.analyze)
    await new NotebookDependencyAnalyzer({
      storageRoot: fixture.storageRoot,
      repository: fixture.repository,
      analyze
    }).project(fixture.request)
    expect(analyze).toHaveBeenCalled()
    const rebuilt = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    expect(rebuilt.runs['run-1'].facts.pythonCallbackContainerSummaries).toEqual(dictionary)
  })

  it('reuses historical list candidates with no container tag', async () => {
    const fixture = await prepare(false, true)
    const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    expect(cached.runs['run-1'].facts.pythonCallbackContainerSummaries).toEqual(legacyList)
    const analyze = vi.fn(async () => {
      throw new Error('an absent tag retains list/tuple compatibility')
    })
    await new NotebookDependencyAnalyzer({
      storageRoot: fixture.storageRoot,
      repository: fixture.repository,
      analyze
    }).project(fixture.request)
    expect(analyze).not.toHaveBeenCalled()
    const restored = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    expect(restored.runs['run-1'].facts.pythonCallbackContainerSummaries).toEqual(legacyList)
  })

  it('rebuilds revision164 dictionary facts without changing raw runs or cache format', async () => {
    const fixture = await prepare()
    const cached = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    cached.analyzerRevision = 'tree-sitter-in-process-164-lambda-creation-file-access'
    const historicalRun = fixture.history[0]
    cached.runs['run-1'].checksum = createHash('sha256')
      .update(
        JSON.stringify([
          cached.analyzerVersion,
          cached.analyzerRevision,
          historicalRun.kernelKind,
          historicalRun.environment,
          historicalRun.kernelEpochId,
          historicalRun.runtimeId,
          historicalRun.replPersistentBindings,
          historicalRun.cwdBefore,
          historicalRun.cwdAfter,
          historicalRun.script,
          historicalRun.fileEvidence?.checksum,
          historicalRun.helperEvidenceStatus,
          undefined
        ])
      )
      .digest('hex')
    delete cached.runs['run-1'].facts.pythonCallbackContainerSummaries
    await writeFile(fixture.cachePath, JSON.stringify(cached))
    const rawBefore = JSON.stringify(fixture.history)
    const analyze = vi.fn(fixture.analyze)
    await new NotebookDependencyAnalyzer({
      storageRoot: fixture.storageRoot,
      repository: fixture.repository,
      analyze
    }).project(fixture.request)
    expect(analyze).toHaveBeenCalled()
    const rebuilt = JSON.parse(await readFile(fixture.cachePath, 'utf8'))
    expect(rebuilt.analyzerRevision).not.toBe(cached.analyzerRevision)
    expect(rebuilt.version).toBe(cached.version)
    expect(rebuilt.analyzerVersion).toBe(cached.analyzerVersion)
    expect(rebuilt.runs['run-1'].facts.pythonCallbackContainerSummaries).toEqual(dictionary)
    expect(JSON.stringify(fixture.history)).toBe(rawBefore)
  })
})
