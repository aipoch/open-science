import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { NotebookRunRecord } from '../../shared/notebook'
import type { NotebookRunRepository } from './repository'
import { createNotebookDependencyAnalyzer } from './dependency-analysis-adapter'

it('does not derive a managed interpreter from an unsafe persisted environment', async () => {
  const storageRoot = await mkdtemp(join(tmpdir(), 'analysis-adapter-'))
  try {
    const analyze = vi.fn()
    const analyzer = createNotebookDependencyAnalyzer({
      storageRoot,
      repository: {
        readSessionRuns: async () => [
          {
            runId: 'run-1',
            cellId: 'cell-1',
            kernelKind: 'python',
            status: 'completed',
            kernelEpochId: 'epoch-1',
            script: 'x = 1',
            environment: '../../project-controlled',
            workingFiles: []
          }
        ]
      },
      analyze
    })
    await expect(
      analyzer.project({ projectId: 'default-project', sessionId: 'session-1' })
    ).resolves.toMatchObject({
      stalenessByRunId: { 'run-1': { state: 'unknown', reasons: ['parser-unavailable'] } }
    })
    expect(analyze).not.toHaveBeenCalled()
  } finally {
    await rm(storageRoot, { recursive: true, force: true })
  }
})

configureTestRuntimeMetadata()

it('loads only required manifests after cold and cached analysis', async () => {
  const storageRoot = await mkdtemp(join(tmpdir(), 'analysis-adapter-'))
  try {
    const runs: NotebookRunRecord[] = [
      'x = 1',
      'import random\nx = random.gauss(0, 1)',
      'y <- 2'
    ].map((script, i) => ({
      runId: String(i),
      source: 'agent',
      startedAt: i,
      text: { stdout: '', stderr: '', traceback: '', plain: [] },
      outputs: [],
      cellId: String(i),
      kernelKind: i === 2 ? 'r' : 'python',
      kernelEpochId: 'epoch',
      status: 'completed',
      script,
      workingFiles: [],
      environmentManifestChecksum: 'a'.repeat(64)
    }))
    const loaded: string[] = []
    const repository = {
      readAnalysisRuns: vi.fn<NotebookRunRepository['readAnalysisRuns']>(
        async (_project, _session, options) => {
          for (const run of runs) {
            options?.deferEnvironmentManifest?.(run, async () => {
              loaded.push(run.runId)
              return run
            })
          }
          return runs
        }
      ),
      readSessionRuns: vi.fn()
    }
    const request = { projectId: 'p', sessionId: 's' }
    const analyzer = createNotebookDependencyAnalyzer({ storageRoot, repository })
    await analyzer.project(request)
    expect(loaded.splice(0)).toEqual(['1', '2'])
    await analyzer.project({ ...request, throughRunId: '1' })
    expect(loaded).toEqual(['1'])
    expect(repository.readSessionRuns).not.toHaveBeenCalled()
  } finally {
    await rm(storageRoot, { recursive: true, force: true })
  }
})
