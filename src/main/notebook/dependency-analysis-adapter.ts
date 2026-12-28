import { join } from 'node:path'
import { NotebookDependencyAnalyzer } from '@aipoch/notebook-analysis'
import { cloneFileExclusive } from '../bounded-file-io'
import { readNotebookFileGenerations } from './analysis-file-evidence'
import { getNotebookSessionRoot, getRuntimeRoot, type NotebookRunRepository } from './repository'
import { envPrefix, pythonBin, resolveEnvName, rScriptBin } from '@aipoch/environment'

type Options = ConstructorParameters<typeof NotebookDependencyAnalyzer>[0]

/** Bind host-authorized resources to the package's single analysis owner. */
export const createNotebookDependencyAnalyzer = (
  options: Omit<
    Options,
    | 'cachePath'
    | 'cloneFileExclusive'
    | 'managedInterpreter'
    | 'readFileGenerations'
    | 'executionRelativeRoot'
  > & {
    repository: Options['repository'] & Partial<Pick<NotebookRunRepository, 'readAnalysisRuns'>>
    storageRoot: string
  }
): NotebookDependencyAnalyzer =>
  new NotebookDependencyAnalyzer({
    ...options,
    repository: options.repository.readAnalysisRuns
      ? { readSessionRuns: options.repository.readAnalysisRuns.bind(options.repository) }
      : options.repository,
    executionRelativeRoot: 'data',
    cloneFileExclusive,
    cachePath: (projectId, sessionId) =>
      join(
        getNotebookSessionRoot(options.storageRoot, projectId, sessionId),
        'cache',
        'dependency-analysis.json'
      ),
    readFileGenerations: (run, budget) =>
      readNotebookFileGenerations(options.storageRoot, run, budget),
    managedInterpreter: (run) => {
      const language = run.kernelKind === 'r' ? 'r' : 'python'
      let environment: string
      try {
        environment = resolveEnvName(language, run.environment)
      } catch {
        return undefined
      }
      const prefix = envPrefix(getRuntimeRoot(options.storageRoot), environment)
      return { command: language === 'r' ? rScriptBin(prefix) : pythonBin(prefix) }
    }
  })
