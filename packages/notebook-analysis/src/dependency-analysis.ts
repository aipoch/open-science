import { createHash, randomUUID } from 'node:crypto'
import type { PythonArgumentShape } from './python-library-effects'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type {
  NotebookInvalidatedRun,
  NotebookRunRecord,
  NotebookRunStaleness
} from './run-contract'
import type {
  AnalyzeNotebookScripts,
  AnalyzeNotebookSource,
  AnalyzedNotebookRun,
  NotebookDependencyAlias,
  NotebookDependencyAnalysisSidecar,
  NotebookDependencyCopyBinding,
  NotebookDependencyInterpreter,
  NotebookDependencyMemberWrite,
  NotebookDependencyProjection,
  NotebookDependencyReceiverCall,
  NotebookDependencyTypeBinding,
  NotebookDependencyTypeSummary,
  NotebookFileDependency,
  NotebookSourceFileAccessContext,
  NotebookSourceFileAccessAnalysis,
  NotebookSourceFileAccessContextRequest,
  NotebookSourceFileWriteScope,
  NotebookRunDependencyFacts,
  ProjectNotebookDependenciesRequest
} from './dependency-analysis-types'
import {
  analyzePythonFileAccesses,
  analyzePythonNotebookSource
} from './dependency-analysis-python'
import { managedEnvironmentIsReadOnly } from './managed-path-context'
import { analyzeReplNotebookSource } from './dependency-analysis-repl'
import { analyzeRFileAccesses, analyzeRNotebookSource } from './dependency-analysis-r'
import { createNotebookFileContextProjection } from './dependency-file-context'
import { normalizeNotebookSourceFileAccess } from './source-file-access-analysis'
import {
  serializedFileContext,
  serializedFileContextBeforeRun,
  serializedValueDescriptors,
  type ReadFileGenerations
} from './serialized-file-provenance'
import {
  NotebookDependencyProjector,
  projectNotebookFileDependencies,
  projectNotebookDependencies,
  unavailableNotebookDependencyProjection
} from './dependency-projection'

import {
  NOTEBOOK_ANALYZER_VERSION as ANALYZER_VERSION,
  NOTEBOOK_ANALYZER_REVISION as ANALYZER_REVISION
} from './analysis-version'
const MAX_NAMES_PER_RUN = 512
const MAX_STATIC_STRING_LENGTH = 4_096
const boundedPythonFilePath = (kind: unknown, qualifiedName: unknown, filePath: unknown): boolean =>
  kind === 'object' &&
  (qualifiedName === 'pandas.ExcelFile' ||
    qualifiedName === 'sqlite3.Connection' ||
    qualifiedName === 'sqlite3.Cursor') &&
  typeof filePath === 'string' &&
  filePath.length > 0 &&
  filePath.length <= MAX_STATIC_STRING_LENGTH &&
  (qualifiedName === 'pandas.ExcelFile' ||
    (!filePath.includes('\0') &&
      !filePath.includes('\\') &&
      !filePath.startsWith('//') &&
      !/^[a-z][a-z\d+.-]*:/iu.test(filePath)))
const helperReplayWithinBudget = (
  modules: readonly { source: string; exports: readonly string[] }[]
): boolean =>
  modules.length <= 32 &&
  modules.reduce((bytes, module) => bytes + Buffer.byteLength(module.source, 'utf8'), 0) <=
    512 * 1024 &&
  modules.every(
    (module) =>
      module.exports.length <= MAX_NAMES_PER_RUN &&
      module.exports.every((name) => name.length <= MAX_STATIC_STRING_LENGTH)
  )
const MAX_STATIC_COLLECTION_VALUES = 128
const MAX_STATIC_COLLECTION_VALUES_PER_CONTEXT = 1_024
const MAX_INCREMENTAL_PROJECTIONS = 32
// A full 256-run Notebook window can produce over 3 MiB of analysis facts.
// Bound the last publication across all sessions, not one copy per session.
const MAX_RECENT_SIDECAR_BYTES = 4 * 1024 * 1024
// Amortize the clone, open and identity checks over a substantial shared prefix.
const MIN_CLONE_PREFIX_BYTES = 128 * 1024
const RETRYABLE_ANALYSIS_FAILURES = new Set([
  'analysis-unavailable',
  'invalid-parser-result',
  'parser-failed',
  'parser-output-limit',
  'parser-timeout',
  'parser-unavailable'
])
const unknownFacts = (reason: string): NotebookRunDependencyFacts => ({
  state: 'unknown',
  reasons: [reason],
  priorUsedNames: [],
  possiblyUsedNames: [],
  copyOnModifyNames: [],
  copyOnModifyBindings: [],
  copyOnModifyInvalidatedNames: [],
  typeSummaries: [],
  typeBindings: [],
  receiverCalls: [],
  memberWrites: []
})

const unavailableFileAccess = (): NotebookSourceFileAccessAnalysis => ({
  readState: 'unavailable',
  writeState: 'unavailable',
  externalState: 'unavailable',
  reads: [],
  writes: [],
  reasonCodes: ['source-analysis-unsupported-call']
})

const stringArray = (value: unknown): string[] | undefined =>
  Array.isArray(value) &&
  value.length <= MAX_NAMES_PER_RUN &&
  value.every((item) => typeof item === 'string')
    ? [...new Set(value)].sort()
    : undefined

// Tuple slots and call chains are ordered and may repeat names/types.
const orderedStringArray = (value: unknown): string[] | undefined =>
  Array.isArray(value) &&
  value.length <= MAX_NAMES_PER_RUN &&
  value.every((item) => typeof item === 'string')
    ? [...value]
    : undefined

const projectionStringArray = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? [...(value as string[])]
    : undefined

const sourceFileAccessValue = (value: unknown): NotebookSourceFileAccessAnalysis | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const reads = stringArray(record.reads)
  const writes = stringArray(record.writes)
  const reasonCodes = projectionStringArray(record.reasonCodes)
  const writeScopes =
    record.writeScopes === undefined
      ? undefined
      : Array.isArray(record.writeScopes)
        ? record.writeScopes.flatMap((candidate) => {
            if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return []
            const scope = candidate as Record<string, unknown>
            if (
              (scope.kind !== 'directory' &&
                scope.kind !== 'shapefile' &&
                scope.kind !== 'geotiff' &&
                scope.kind !== 'timestamped-log') ||
              typeof scope.path !== 'string'
            )
              return []
            return [{ kind: scope.kind, path: scope.path }]
          })
        : undefined
  if (
    (record.readState !== 'complete' &&
      record.readState !== 'partial' &&
      record.readState !== 'unavailable') ||
    (record.writeState !== 'complete' &&
      record.writeState !== 'partial' &&
      record.writeState !== 'unavailable') ||
    (record.externalState !== 'complete' &&
      record.externalState !== 'partial' &&
      record.externalState !== 'unavailable') ||
    !reads ||
    !writes ||
    !reasonCodes ||
    (record.writeScopes !== undefined &&
      (!Array.isArray(record.writeScopes) ||
        writeScopes === undefined ||
        writeScopes.length !== record.writeScopes.length)) ||
    reasonCodes.some(
      (reason) =>
        reason !== 'dynamic-path-unresolved' && reason !== 'source-analysis-unsupported-call'
    )
  ) {
    return undefined
  }
  return {
    readState: record.readState,
    writeState: record.writeState,
    externalState: record.externalState,
    reads,
    writes,
    ...(writeScopes?.length ? { writeScopes: writeScopes as NotebookSourceFileWriteScope[] } : {}),
    ...(reasonCodes.length
      ? { reasonCodes: reasonCodes as NotebookSourceFileAccessAnalysis['reasonCodes'] }
      : { reasonCodes: [] })
  }
}

const projectionValue = (value: unknown): NotebookDependencyProjection | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (
    !record.stalenessByRunId ||
    typeof record.stalenessByRunId !== 'object' ||
    Array.isArray(record.stalenessByRunId) ||
    !record.invalidatedByRunId ||
    typeof record.invalidatedByRunId !== 'object' ||
    Array.isArray(record.invalidatedByRunId) ||
    !record.dependenciesByRunId ||
    typeof record.dependenciesByRunId !== 'object' ||
    Array.isArray(record.dependenciesByRunId)
  ) {
    return undefined
  }

  const stalenessByRunId: Record<string, NotebookRunStaleness> = {}
  for (const [runId, candidate] of Object.entries(record.stalenessByRunId)) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined
    const staleness = candidate as Record<string, unknown>
    if (staleness.state === 'clear') {
      stalenessByRunId[runId] = { state: 'clear' }
      continue
    }
    if (staleness.state === 'unknown') {
      const reasons = projectionStringArray(staleness.reasons)
      if (!reasons?.length) return undefined
      stalenessByRunId[runId] = { state: 'unknown', reasons }
      continue
    }
    const names = projectionStringArray(staleness.names)
    const path = projectionStringArray(staleness.path)
    if (
      staleness.state !== 'stale' ||
      typeof staleness.causedByRunId !== 'string' ||
      !names ||
      !path
    ) {
      return undefined
    }
    stalenessByRunId[runId] = {
      state: 'stale',
      causedByRunId: staleness.causedByRunId,
      names,
      path
    }
  }

  const invalidatedByRunId: Record<string, NotebookInvalidatedRun[]> = {}
  for (const [runId, candidate] of Object.entries(record.invalidatedByRunId)) {
    if (!Array.isArray(candidate)) return undefined
    const invalidated: NotebookInvalidatedRun[] = []
    for (const item of candidate) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
      const entry = item as Record<string, unknown>
      const names = projectionStringArray(entry.names)
      if (typeof entry.runId !== 'string' || typeof entry.cellId !== 'string' || !names) {
        return undefined
      }
      if (entry.state === 'stale') {
        invalidated.push({
          state: 'stale',
          runId: entry.runId,
          cellId: entry.cellId,
          names
        })
        continue
      }
      const reasons = projectionStringArray(entry.reasons)
      if (entry.state !== 'unknown' || !reasons?.length) return undefined
      invalidated.push({
        state: 'unknown',
        runId: entry.runId,
        cellId: entry.cellId,
        names,
        reasons
      })
    }
    invalidatedByRunId[runId] = invalidated
  }

  const dependenciesByRunId: Record<string, string[]> = {}
  for (const [runId, candidate] of Object.entries(record.dependenciesByRunId)) {
    const dependencies = projectionStringArray(candidate)
    if (!dependencies) return undefined
    dependenciesByRunId[runId] = dependencies
  }
  const fileDependenciesByRunId: NonNullable<
    NotebookDependencyProjection['fileDependenciesByRunId']
  > = {}
  if (record.fileDependenciesByRunId !== undefined) {
    if (
      typeof record.fileDependenciesByRunId !== 'object' ||
      Array.isArray(record.fileDependenciesByRunId)
    )
      return undefined
    const rawFileDependencies = record.fileDependenciesByRunId as Record<string, unknown>
    for (const [runId, candidate] of Object.entries(rawFileDependencies)) {
      if (!Array.isArray(candidate) || candidate.length > MAX_NAMES_PER_RUN) return undefined
      const dependencies = candidate.flatMap((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return []
        const entry = item as Record<string, unknown>
        if (
          typeof entry.producerRunId !== 'string' ||
          typeof entry.path !== 'string' ||
          entry.path.length === 0 ||
          (entry.confidence !== 'verified' && entry.confidence !== 'advisory') ||
          (entry.generationId !== undefined && typeof entry.generationId !== 'string') ||
          (entry.checksum !== undefined &&
            (typeof entry.checksum !== 'string' || !/^[a-f0-9]{64}$/u.test(entry.checksum)))
        )
          return []
        return [
          {
            producerRunId: entry.producerRunId,
            path: entry.path,
            ...(entry.generationId ? { generationId: entry.generationId } : {}),
            ...(entry.checksum ? { checksum: entry.checksum } : {}),
            confidence: entry.confidence as NotebookFileDependency['confidence']
          }
        ]
      })
      if (dependencies.length !== candidate.length) return undefined
      fileDependenciesByRunId[runId] = dependencies
    }
  }
  return {
    stalenessByRunId,
    invalidatedByRunId,
    dependenciesByRunId,
    ...(Object.keys(fileDependenciesByRunId).length ? { fileDependenciesByRunId } : {})
  }
}

const fileContextValue = (value: unknown): NotebookSourceFileAccessContext | undefined => {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const rawStaticCollections = record.staticCollections ?? []
  if (
    !Array.isArray(record.staticStrings) ||
    !Array.isArray(rawStaticCollections) ||
    !Array.isArray(record.localFileWrappers) ||
    record.staticStrings.length > MAX_NAMES_PER_RUN ||
    rawStaticCollections.length > MAX_NAMES_PER_RUN ||
    record.localFileWrappers.length > MAX_NAMES_PER_RUN
  ) {
    return undefined
  }
  const staticStrings: NotebookSourceFileAccessContext['staticStrings'] = []
  const staticCollections: NotebookSourceFileAccessContext['staticCollections'] = []
  const localFileWrappers: NotebookSourceFileAccessContext['localFileWrappers'] = []
  const names = new Set<string>()
  for (const candidate of record.staticStrings) {
    if (!candidate || typeof candidate !== 'object') return undefined
    const binding = candidate as Record<string, unknown>
    if (
      typeof binding.name !== 'string' ||
      !binding.name ||
      typeof binding.value !== 'string' ||
      binding.value.length > MAX_STATIC_STRING_LENGTH ||
      names.has(binding.name)
    ) {
      return undefined
    }
    names.add(binding.name)
    staticStrings.push({ name: binding.name, value: binding.value })
  }
  let staticCollectionValueCount = 0
  for (const candidate of rawStaticCollections) {
    if (!candidate || typeof candidate !== 'object') return undefined
    const collection = candidate as Record<string, unknown>
    if (
      typeof collection.name !== 'string' ||
      !collection.name ||
      names.has(collection.name) ||
      (collection.rKind !== undefined &&
        collection.rKind !== 'vector' &&
        collection.rKind !== 'list') ||
      !Array.isArray(collection.values) ||
      !collection.values.length ||
      collection.values.length > MAX_STATIC_COLLECTION_VALUES ||
      collection.values.some(
        (item) => typeof item !== 'string' || item.length > MAX_STATIC_STRING_LENGTH
      )
    ) {
      return undefined
    }
    staticCollectionValueCount += collection.values.length
    if (staticCollectionValueCount > MAX_STATIC_COLLECTION_VALUES_PER_CONTEXT) return undefined
    let entries: Array<{ key: string; value: string }> | undefined
    if (collection.entries !== undefined) {
      if (
        !Array.isArray(collection.entries) ||
        collection.entries.length !== collection.values.length
      ) {
        return undefined
      }
      entries = []
      for (const [index, candidateEntry] of collection.entries.entries()) {
        if (!candidateEntry || typeof candidateEntry !== 'object') return undefined
        const entry = candidateEntry as Record<string, unknown>
        if (
          typeof entry.key !== 'string' ||
          entry.key.length > MAX_STATIC_STRING_LENGTH ||
          typeof entry.value !== 'string' ||
          entry.value !== collection.values[index]
        ) {
          return undefined
        }
        entries.push({ key: entry.key, value: entry.value })
      }
    }
    let tupleRows: string[][] | undefined
    if (collection.tupleRows !== undefined) {
      if (
        collection.entries !== undefined ||
        collection.rKind !== undefined ||
        !Array.isArray(collection.tupleRows) ||
        !collection.tupleRows.length ||
        collection.tupleRows.length > MAX_STATIC_COLLECTION_VALUES ||
        collection.tupleRows.some(
          (row) => !Array.isArray(row) || !row.length || row.length > MAX_STATIC_COLLECTION_VALUES
        )
      )
        return undefined
      const flattened = collection.tupleRows.flat()
      const values = collection.values
      if (
        flattened.length !== values.length ||
        flattened.some((value, index) => value !== values[index])
      )
        return undefined
      tupleRows = collection.tupleRows.map((row) => [...row]) as string[][]
    }
    names.add(collection.name)
    staticCollections.push({
      name: collection.name,
      values: [...(collection.values as string[])],
      ...(collection.rKind ? { rKind: collection.rKind } : {}),
      ...(entries ? { entries } : {}),
      ...(tupleRows ? { tupleRows } : {})
    })
  }
  for (const candidate of record.localFileWrappers) {
    if (!candidate || typeof candidate !== 'object') return undefined
    const wrapper = candidate as Record<string, unknown>
    const keywords = stringArray(wrapper.keywords)
    const dependencyNames = stringArray(wrapper.dependencyNames)
    if (
      typeof wrapper.name !== 'string' ||
      !wrapper.name ||
      (wrapper.kind !== 'read' && wrapper.kind !== 'write') ||
      !Number.isSafeInteger(wrapper.position) ||
      (wrapper.position as number) < 0 ||
      !keywords ||
      !dependencyNames ||
      (wrapper.inputForm !== undefined &&
        wrapper.inputForm !== 'paths' &&
        wrapper.inputForm !== 'lines') ||
      (wrapper.pythonStreamingChecksum !== undefined &&
        ((wrapper.pythonStreamingChecksum !== 'sha256' &&
          wrapper.pythonStreamingChecksum !== 'md5') ||
          wrapper.kind !== 'read' ||
          wrapper.position !== 0 ||
          keywords.length !== 1 ||
          wrapper.inputForm !== undefined ||
          dependencyNames.length !== 3 ||
          !['hashlib', 'open', 'iter'].every((name) => dependencyNames.includes(name)))) ||
      names.has(wrapper.name)
    ) {
      return undefined
    }
    names.add(wrapper.name)
    localFileWrappers.push({
      name: wrapper.name,
      kind: wrapper.kind,
      position: wrapper.position as number,
      keywords,
      ...(wrapper.inputForm ? { inputForm: wrapper.inputForm } : {}),
      ...(wrapper.pythonStreamingChecksum
        ? { pythonStreamingChecksum: wrapper.pythonStreamingChecksum as 'sha256' | 'md5' }
        : {}),
      dependencyNames
    })
  }
  const pythonInvalidatedChecksumNames =
    record.pythonInvalidatedChecksumNames === undefined
      ? []
      : stringArray(record.pythonInvalidatedChecksumNames)
  if (!pythonInvalidatedChecksumNames) return undefined
  const pythonBindings: NonNullable<NotebookSourceFileAccessContext['pythonBindings']> = []
  if (
    record.pythonMayHaveWritableMappings !== undefined &&
    record.pythonMayHaveWritableMappings !== true
  )
    return undefined
  const pythonTaintedNamespaces =
    record.pythonTaintedNamespaces === undefined ? [] : stringArray(record.pythonTaintedNamespaces)
  if (
    !pythonTaintedNamespaces ||
    pythonTaintedNamespaces.some((name) => !name || name.length > MAX_STATIC_STRING_LENGTH)
  )
    return undefined
  if (record.pythonBindings !== undefined) {
    if (!Array.isArray(record.pythonBindings) || record.pythonBindings.length > MAX_NAMES_PER_RUN)
      return undefined
    for (const candidate of record.pythonBindings) {
      if (!candidate || typeof candidate !== 'object') return undefined
      const binding = candidate as Record<string, unknown>
      if (
        typeof binding.name !== 'string' ||
        !binding.name ||
        binding.name.length > MAX_STATIC_STRING_LENGTH ||
        typeof binding.qualifiedName !== 'string' ||
        !binding.qualifiedName ||
        binding.qualifiedName.length > MAX_STATIC_STRING_LENGTH ||
        (binding.filePath !== undefined &&
          !boundedPythonFilePath(binding.kind, binding.qualifiedName, binding.filePath)) ||
        (binding.kind !== 'import' && binding.kind !== 'object') ||
        names.has(binding.name)
      )
        return undefined
      names.add(binding.name)
      pythonBindings.push({
        name: binding.name,
        qualifiedName: binding.qualifiedName,
        kind: binding.kind,
        ...(typeof binding.filePath === 'string' ? { filePath: binding.filePath } : {})
      })
    }
  }
  const pythonHelperModules =
    record.pythonHelperModules === undefined ? [] : record.pythonHelperModules
  if (
    !Array.isArray(pythonHelperModules) ||
    pythonHelperModules.length > 32 ||
    pythonHelperModules.some((module) => {
      if (!module || typeof module !== 'object') return true
      const record = module as Record<string, unknown>
      return (
        typeof record.source !== 'string' ||
        record.source.length > 512 * 1024 ||
        !Array.isArray(record.exports) ||
        record.exports.length > MAX_NAMES_PER_RUN ||
        record.exports.some(
          (name) => typeof name !== 'string' || name.length > MAX_STATIC_STRING_LENGTH
        )
      )
    })
  )
    return undefined
  return {
    ...(pythonTaintedNamespaces.length ? { pythonTaintedNamespaces } : {}),
    ...(pythonInvalidatedChecksumNames.length ? { pythonInvalidatedChecksumNames } : {}),
    ...(record.pythonMayHaveWritableMappings
      ? { pythonMayHaveWritableMappings: true as const }
      : {}),
    ...(pythonBindings.length
      ? { pythonBindings: pythonBindings.sort((a, b) => a.name.localeCompare(b.name)) }
      : {}),
    staticStrings: staticStrings.sort((left, right) => left.name.localeCompare(right.name)),
    staticCollections: staticCollections.sort((left, right) => left.name.localeCompare(right.name)),
    localFileWrappers: localFileWrappers.sort((left, right) => left.name.localeCompare(right.name)),
    ...(pythonHelperModules.length
      ? {
          pythonHelperModules: pythonHelperModules.map((module) => ({
            source: (module as { source: string }).source,
            exports: [...(module as { exports: string[] }).exports]
          }))
        }
      : {})
  }
}

const aliasArray = (value: unknown): NotebookDependencyAlias[] | undefined => {
  if (!Array.isArray(value) || value.length > MAX_NAMES_PER_RUN) return undefined
  const aliases: NotebookDependencyAlias[] = []
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object') return undefined
    const record = candidate as Record<string, unknown>
    if (
      typeof record.target !== 'string' ||
      typeof record.source !== 'string' ||
      (record.kind !== 'reference' && record.kind !== 'possible-reference') ||
      (record.access !== undefined &&
        record.access !== 'attribute' &&
        record.access !== 'subscript') ||
      (record.member !== undefined && typeof record.member !== 'string')
    ) {
      return undefined
    }
    aliases.push({
      target: record.target,
      source: record.source,
      kind: record.kind,
      ...(record.access ? { access: record.access } : {}),
      ...(record.member ? { member: record.member } : {})
    })
  }
  return aliases.filter(
    (alias, index) =>
      aliases.findIndex(
        (candidate) =>
          candidate.target === alias.target &&
          candidate.source === alias.source &&
          candidate.kind === alias.kind &&
          candidate.access === alias.access &&
          candidate.member === alias.member
      ) === index
  )
}

const copyBindingArray = (value: unknown): NotebookDependencyCopyBinding[] | undefined => {
  if (!Array.isArray(value) || value.length > MAX_NAMES_PER_RUN) return undefined
  const bindings: NotebookDependencyCopyBinding[] = []
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object') return undefined
    const record = candidate as Record<string, unknown>
    const sourceNames = stringArray(record.sourceNames)
    if (typeof record.target !== 'string' || !sourceNames?.length) return undefined
    bindings.push({ target: record.target, sourceNames })
  }
  return bindings.filter(
    (binding, index) =>
      bindings.findIndex(
        (candidate) =>
          candidate.target === binding.target &&
          candidate.sourceNames.join('\0') === binding.sourceNames.join('\0')
      ) === index
  )
}

const typeSummaryArray = (
  value: unknown,
  requirePersistedMetadata = false
): NotebookDependencyTypeSummary[] | undefined => {
  if (!Array.isArray(value) || value.length > MAX_NAMES_PER_RUN) return undefined
  const summaries: NotebookDependencyTypeSummary[] = []
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object') return undefined
    const record = candidate as Record<string, unknown>
    if (
      typeof record.name !== 'string' ||
      (record.kind !== 'python-class' &&
        record.kind !== 'python-module' &&
        record.kind !== 'r-s4' &&
        record.kind !== 'r-function' &&
        record.kind !== 'r-r6') ||
      !Array.isArray(record.fields) ||
      !Array.isArray(record.methods) ||
      (requirePersistedMetadata && record.complete === undefined) ||
      record.fields.length > MAX_NAMES_PER_RUN ||
      record.methods.length > MAX_NAMES_PER_RUN
    ) {
      return undefined
    }
    const fields: NotebookDependencyTypeSummary['fields'] = []
    for (const field of record.fields) {
      if (!field || typeof field !== 'object') return undefined
      const fieldRecord = field as Record<string, unknown>
      if (
        typeof fieldRecord.name !== 'string' ||
        (fieldRecord.relationship !== 'reference' &&
          fieldRecord.relationship !== 'value' &&
          fieldRecord.relationship !== 'unknown')
      ) {
        return undefined
      }
      fields.push({ name: fieldRecord.name, relationship: fieldRecord.relationship })
    }
    const methods: NotebookDependencyTypeSummary['methods'] = []
    for (const method of record.methods) {
      if (!method || typeof method !== 'object') return undefined
      const methodRecord = method as Record<string, unknown>
      if (
        typeof methodRecord.name !== 'string' ||
        (methodRecord.effect !== 'read' &&
          methodRecord.effect !== 'mutate' &&
          methodRecord.effect !== 'unknown')
      ) {
        return undefined
      }
      if (
        (requirePersistedMetadata && methodRecord.unknownScope === undefined) ||
        (methodRecord.unknownScope !== undefined &&
          methodRecord.unknownScope !== 'receiver' &&
          methodRecord.unknownScope !== 'namespace')
      ) {
        return undefined
      }
      const usedNames =
        methodRecord.usedNames === undefined ? [] : stringArray(methodRecord.usedNames)
      const safeCallNames =
        methodRecord.safeCallNames === undefined ? [] : stringArray(methodRecord.safeCallNames)
      const destructuredReturnTypes =
        methodRecord.destructuredReturnTypes === undefined
          ? undefined
          : orderedStringArray(methodRecord.destructuredReturnTypes)
      if (
        !usedNames ||
        !safeCallNames ||
        (methodRecord.returnCopyArguments !== undefined &&
          typeof methodRecord.returnCopyArguments !== 'boolean') ||
        (methodRecord.returnType !== undefined &&
          methodRecord.returnType !== null &&
          typeof methodRecord.returnType !== 'string') ||
        (methodRecord.destructuredReturnTypes !== undefined && !destructuredReturnTypes) ||
        (typeof methodRecord.returnType === 'string' && Boolean(destructuredReturnTypes?.length)) ||
        (methodRecord.mutatesKeyword !== undefined &&
          methodRecord.mutatesKeyword !== null &&
          typeof methodRecord.mutatesKeyword !== 'string') ||
        (requirePersistedMetadata &&
          (methodRecord.usedNames === undefined ||
            methodRecord.safeCallNames === undefined ||
            methodRecord.returnType === undefined ||
            methodRecord.destructuredReturnTypes === undefined ||
            methodRecord.mutatesKeyword === undefined))
      ) {
        return undefined
      }
      methods.push({
        name: methodRecord.name,
        effect: methodRecord.effect,
        usedNames,
        safeCallNames,
        unknownScope: methodRecord.unknownScope === 'namespace' ? 'namespace' : 'receiver',
        returnType: typeof methodRecord.returnType === 'string' ? methodRecord.returnType : null,
        ...(methodRecord.returnCopyArguments === true ? { returnCopyArguments: true } : {}),
        destructuredReturnTypes: destructuredReturnTypes ?? [],
        mutatesKeyword:
          typeof methodRecord.mutatesKeyword === 'string' ? methodRecord.mutatesKeyword : null
      })
    }
    if (record.complete !== undefined && typeof record.complete !== 'boolean') return undefined
    summaries.push({
      name: record.name,
      kind: record.kind,
      complete: record.complete !== false,
      fields,
      methods
    })
  }
  return summaries
}

const typeBindingArray = (
  value: unknown,
  requireArgumentNames = false
): NotebookDependencyTypeBinding[] | undefined => {
  if (!Array.isArray(value) || value.length > MAX_NAMES_PER_RUN) return undefined
  const bindings: NotebookDependencyTypeBinding[] = []
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object') return undefined
    const record = candidate as Record<string, unknown>
    const argumentNames =
      record.argumentNames === undefined ? [] : stringArray(record.argumentNames)
    if (
      typeof record.target !== 'string' ||
      typeof record.typeName !== 'string' ||
      (requireArgumentNames && record.argumentNames === undefined) ||
      !argumentNames
    ) {
      return undefined
    }
    bindings.push({
      target: record.target,
      typeName: record.typeName,
      argumentNames
    })
  }
  return bindings
}

const memberWriteArray = (
  value: unknown,
  requireScope = false
): NotebookDependencyMemberWrite[] | undefined => {
  if (!Array.isArray(value) || value.length > MAX_NAMES_PER_RUN) return undefined
  const writes: NotebookDependencyMemberWrite[] = []
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object') return undefined
    const record = candidate as Record<string, unknown>
    if (
      typeof record.receiver !== 'string' ||
      (record.member !== undefined && typeof record.member !== 'string') ||
      (requireScope && record.scope === undefined) ||
      (record.scope !== undefined && record.scope !== 'instance' && record.scope !== 'type') ||
      (record.conditional !== undefined && typeof record.conditional !== 'boolean')
    ) {
      return undefined
    }
    writes.push({
      receiver: record.receiver,
      ...(record.member ? { member: record.member } : {}),
      scope: record.scope === 'type' ? 'type' : 'instance',
      ...(record.conditional === true ? { conditional: true } : {})
    })
  }
  return writes
}

const isPythonArgumentShape = (value: unknown): value is PythonArgumentShape =>
  typeof value === 'string' && ['none', 'list', 'scalar', 'unknown'].includes(value)

const pythonArgumentShapes = (value: unknown): PythonArgumentShape[] | undefined =>
  Array.isArray(value) && value.length <= MAX_NAMES_PER_RUN && value.every(isPythonArgumentShape)
    ? value
    : undefined

const receiverCallKinds = new Set<unknown>([
  'receiver',
  'generic',
  'mutating',
  'callable'
] satisfies NotebookDependencyReceiverCall['kind'][])

const persistedReceiverCallFields = [
  'kind',
  'argumentNames',
  'receiverChain',
  'receiverChainFirstArgumentNames',
  'receiverChainPositionalArgumentNames',
  'receiverChainPositionalStaticBooleans',
  'receiverChainKeywordArguments',
  'receiverValueNames',
  'positionalArgumentNames',
  'positionalStaticBooleans',
  'resultNames',
  'keywordArguments'
] as const satisfies readonly (keyof NotebookDependencyReceiverCall)[]

const receiverCallArray = (
  value: unknown,
  requireArgumentNames = false
): NotebookDependencyReceiverCall[] | undefined => {
  if (!Array.isArray(value) || value.length > MAX_NAMES_PER_RUN) return undefined
  const calls: NotebookDependencyReceiverCall[] = []
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object') return undefined
    const record = candidate as Record<string, unknown>
    const argumentNames =
      record.argumentNames === undefined ? undefined : stringArray(record.argumentNames)
    const unavailablePythonFunctionNames =
      record.unavailablePythonFunctionNames === undefined
        ? undefined
        : stringArray(record.unavailablePythonFunctionNames)
    const receiverChain =
      record.receiverChain === undefined ? undefined : orderedStringArray(record.receiverChain)
    const receiverChainFirstArgumentNames = (() => {
      if (record.receiverChainFirstArgumentNames === undefined) return undefined
      if (
        !Array.isArray(record.receiverChainFirstArgumentNames) ||
        record.receiverChainFirstArgumentNames.length > MAX_NAMES_PER_RUN
      ) {
        return false
      }
      const positions = record.receiverChainFirstArgumentNames.map((position) =>
        stringArray(position)
      )
      return positions.every((position) => position !== undefined)
        ? (positions as string[][])
        : false
    })()
    const receiverChainPositionalArgumentNames = (() => {
      if (record.receiverChainPositionalArgumentNames === undefined) return undefined
      if (
        !Array.isArray(record.receiverChainPositionalArgumentNames) ||
        record.receiverChainPositionalArgumentNames.length > MAX_NAMES_PER_RUN
      ) {
        return false
      }
      const steps = record.receiverChainPositionalArgumentNames.map((step) => {
        if (!Array.isArray(step) || step.length > MAX_NAMES_PER_RUN) return undefined
        const positions = step.map((position) => stringArray(position))
        return positions.every((position) => position !== undefined)
          ? (positions as string[][])
          : undefined
      })
      return steps.every((step) => step !== undefined) ? (steps as string[][][]) : false
    })()
    const positionalStaticShapes =
      record.positionalStaticShapes === undefined
        ? undefined
        : pythonArgumentShapes(record.positionalStaticShapes)
    const receiverChainPositionalStaticShapes = (() => {
      if (
        !Array.isArray(record.receiverChainPositionalStaticShapes) ||
        record.receiverChainPositionalStaticShapes.length > MAX_NAMES_PER_RUN
      )
        return undefined
      const steps = record.receiverChainPositionalStaticShapes.map(pythonArgumentShapes)
      return steps.every((step): step is PythonArgumentShape[] => step !== undefined)
        ? steps
        : undefined
    })()
    const receiverChainPositionalStaticBooleans = (() => {
      if (record.receiverChainPositionalStaticBooleans === undefined) return undefined
      if (
        !Array.isArray(record.receiverChainPositionalStaticBooleans) ||
        record.receiverChainPositionalStaticBooleans.length > MAX_NAMES_PER_RUN
      ) {
        return false
      }
      const steps = record.receiverChainPositionalStaticBooleans.map((step) =>
        Array.isArray(step) &&
        step.length <= MAX_NAMES_PER_RUN &&
        step.every((value) => value === null || typeof value === 'boolean')
          ? (step as Array<boolean | null>)
          : undefined
      )
      return steps.every((step) => step !== undefined)
        ? (steps as Array<Array<boolean | null>>)
        : false
    })()
    const receiverChainKeywordArguments = (() => {
      if (record.receiverChainKeywordArguments === undefined) return undefined
      if (
        !Array.isArray(record.receiverChainKeywordArguments) ||
        record.receiverChainKeywordArguments.length > MAX_NAMES_PER_RUN
      ) {
        return false
      }
      const steps: Array<
        Array<{
          name: string
          argumentNames: string[]
          staticBoolean: boolean | null
          staticShape?: PythonArgumentShape
        }>
      > = []
      for (const step of record.receiverChainKeywordArguments) {
        if (!Array.isArray(step) || step.length > MAX_NAMES_PER_RUN) return false
        const parsed: Array<{
          name: string
          argumentNames: string[]
          staticBoolean: boolean | null
          staticShape?: PythonArgumentShape
        }> = []
        for (const candidate of step) {
          if (!candidate || typeof candidate !== 'object') return false
          const keyword = candidate as Record<string, unknown>
          const names = stringArray(keyword.argumentNames)
          if (
            typeof keyword.name !== 'string' ||
            !names ||
            (keyword.staticShape !== undefined && !isPythonArgumentShape(keyword.staticShape)) ||
            (keyword.staticBoolean !== null && typeof keyword.staticBoolean !== 'boolean')
          ) {
            return false
          }
          parsed.push({
            name: keyword.name,
            argumentNames: names,
            ...(isPythonArgumentShape(keyword.staticShape)
              ? { staticShape: keyword.staticShape }
              : {}),
            staticBoolean: typeof keyword.staticBoolean === 'boolean' ? keyword.staticBoolean : null
          })
        }
        steps.push(parsed)
      }
      return steps
    })()
    const receiverValueNames =
      record.receiverValueNames === undefined ? undefined : stringArray(record.receiverValueNames)
    const positionalArgumentNames = (() => {
      if (record.positionalArgumentNames === undefined) return undefined
      if (
        !Array.isArray(record.positionalArgumentNames) ||
        record.positionalArgumentNames.length > MAX_NAMES_PER_RUN
      ) {
        return false
      }
      const positions = record.positionalArgumentNames.map((position) => stringArray(position))
      return positions.every((position) => position !== undefined)
        ? (positions as string[][])
        : false
    })()
    const positionalStaticBooleans = (() => {
      if (record.positionalStaticBooleans === undefined) return undefined
      if (
        !Array.isArray(record.positionalStaticBooleans) ||
        record.positionalStaticBooleans.length > MAX_NAMES_PER_RUN ||
        record.positionalStaticBooleans.some(
          (value) => value !== null && typeof value !== 'boolean'
        )
      ) {
        return false
      }
      return record.positionalStaticBooleans as Array<boolean | null>
    })()
    // Return positions are ordered, unlike sets of dependency names.
    const resultNames =
      record.resultNames === undefined ? undefined : orderedStringArray(record.resultNames)
    const resultPaths = (() => {
      if (record.resultPaths === undefined) return undefined
      if (
        !Array.isArray(record.resultPaths) ||
        record.resultPaths.length !== resultNames?.length ||
        record.resultPaths.some(
          (path) =>
            !Array.isArray(path) ||
            path.length === 0 ||
            path.length > 64 ||
            path.some(
              (index) => !Number.isSafeInteger(index) || index < 0 || index > MAX_NAMES_PER_RUN
            )
        )
      )
        return false
      return record.resultPaths as number[][]
    })()
    const keywordArguments = (() => {
      if (record.keywordArguments === undefined) return undefined
      if (!Array.isArray(record.keywordArguments)) return false
      const parsed: Array<{
        name: string
        argumentNames: string[]
        possibleArgumentNames: string[]
        staticBoolean: boolean | null
        staticShape?: PythonArgumentShape
        callableReferences: Array<{
          root: string
          member?: string
          container?: 'list' | 'dict'
        }>
      }> = []
      for (const keyword of record.keywordArguments) {
        if (!keyword || typeof keyword !== 'object') return false
        const keywordRecord = keyword as Record<string, unknown>
        const keywordArgumentNames = stringArray(keywordRecord.argumentNames)
        const possibleArgumentNames =
          keywordRecord.possibleArgumentNames === undefined
            ? []
            : stringArray(keywordRecord.possibleArgumentNames)
        const staticBoolean =
          keywordRecord.staticBoolean === true || keywordRecord.staticBoolean === false
            ? keywordRecord.staticBoolean
            : null
        const callableReferences = (() => {
          if (keywordRecord.callableReferences === undefined) return []
          if (
            !Array.isArray(keywordRecord.callableReferences) ||
            keywordRecord.callableReferences.length > MAX_NAMES_PER_RUN
          ) {
            return undefined
          }
          const references: Array<{
            root: string
            member?: string
            container?: 'list' | 'dict'
          }> = []
          for (const candidate of keywordRecord.callableReferences) {
            if (!candidate || typeof candidate !== 'object') return undefined
            const reference = candidate as Record<string, unknown>
            if (
              typeof reference.root !== 'string' ||
              (reference.member !== undefined && typeof reference.member !== 'string') ||
              (reference.container !== undefined &&
                reference.container !== 'list' &&
                reference.container !== 'dict')
            ) {
              return undefined
            }
            references.push({
              root: reference.root,
              ...(typeof reference.member === 'string' ? { member: reference.member } : {}),
              ...(reference.container === 'list' || reference.container === 'dict'
                ? { container: reference.container }
                : {})
            })
          }
          return references
        })()
        if (
          typeof keywordRecord.name !== 'string' ||
          !keywordArgumentNames ||
          (requireArgumentNames && keywordRecord.possibleArgumentNames === undefined) ||
          !possibleArgumentNames ||
          (keywordRecord.staticShape !== undefined &&
            !isPythonArgumentShape(keywordRecord.staticShape)) ||
          (requireArgumentNames && keywordRecord.staticBoolean === undefined) ||
          (keywordRecord.staticBoolean !== undefined &&
            keywordRecord.staticBoolean !== null &&
            typeof keywordRecord.staticBoolean !== 'boolean') ||
          (requireArgumentNames && keywordRecord.callableReferences === undefined) ||
          !callableReferences
        ) {
          return false
        }
        parsed.push({
          name: keywordRecord.name,
          argumentNames: keywordArgumentNames,
          possibleArgumentNames,
          staticBoolean,
          ...(isPythonArgumentShape(keywordRecord.staticShape)
            ? { staticShape: keywordRecord.staticShape }
            : {}),
          callableReferences
        })
      }
      return parsed
    })()
    if (
      requireArgumentNames &&
      persistedReceiverCallFields.some((field) => record[field] === undefined)
    )
      return undefined
    if (record.kind !== undefined && !receiverCallKinds.has(record.kind)) return undefined
    if (
      typeof record.receiver !== 'string' ||
      typeof record.member !== 'string' ||
      (record.conditional !== undefined && typeof record.conditional !== 'boolean')
    )
      return undefined
    if (
      (record.argumentNames !== undefined && !argumentNames) ||
      (record.receiverChain !== undefined && !receiverChain)
    )
      return undefined
    if (
      record.unavailablePythonFunctionNames !== undefined &&
      (!unavailablePythonFunctionNames ||
        unavailablePythonFunctionNames.some((name) => name.length === 0 || name.length > 4096))
    )
      return undefined
    if (
      record.positionalStaticShapes !== undefined &&
      (!positionalStaticShapes ||
        !Array.isArray(positionalArgumentNames) ||
        positionalStaticShapes.length !== positionalArgumentNames.length)
    )
      return undefined
    if (
      record.receiverChainPositionalStaticShapes !== undefined &&
      (!receiverChainPositionalStaticShapes ||
        !Array.isArray(receiverChainPositionalArgumentNames) ||
        receiverChainPositionalStaticShapes.length !==
          receiverChainPositionalArgumentNames.length ||
        receiverChainPositionalStaticShapes.some(
          (step, index) => step.length !== receiverChainPositionalArgumentNames[index]?.length
        ))
    )
      return undefined
    if (
      receiverChainFirstArgumentNames === false ||
      receiverChainPositionalArgumentNames === false ||
      receiverChainPositionalStaticBooleans === false ||
      receiverChainKeywordArguments === false
    )
      return undefined
    if (
      receiverChain &&
      [
        receiverChainFirstArgumentNames,
        receiverChainPositionalArgumentNames,
        receiverChainPositionalStaticBooleans,
        receiverChainKeywordArguments
      ].some((steps) => steps !== undefined && steps.length !== receiverChain.length)
    )
      return undefined
    if (
      Array.isArray(receiverChainPositionalArgumentNames) &&
      Array.isArray(receiverChainPositionalStaticBooleans) &&
      receiverChainPositionalArgumentNames.some(
        (step, index) => step.length !== receiverChainPositionalStaticBooleans[index]?.length
      )
    )
      return undefined
    if (
      (record.receiverValueNames !== undefined && !receiverValueNames) ||
      (record.resultNames !== undefined && !resultNames)
    )
      return undefined
    if (
      positionalArgumentNames === false ||
      positionalStaticBooleans === false ||
      (Array.isArray(positionalArgumentNames) &&
        Array.isArray(positionalStaticBooleans) &&
        positionalArgumentNames.length !== positionalStaticBooleans.length)
    )
      return undefined
    if (resultPaths === false || keywordArguments === false) {
      return undefined
    }
    calls.push({
      receiver: record.receiver,
      member: record.member,
      ...(record.conditional === true ? { conditional: true } : {}),
      kind:
        record.kind === 'generic' || record.kind === 'mutating' || record.kind === 'callable'
          ? record.kind
          : 'receiver',
      argumentNames: argumentNames ?? [],
      ...(unavailablePythonFunctionNames !== undefined ? { unavailablePythonFunctionNames } : {}),
      receiverChain: receiverChain ?? [],
      receiverChainFirstArgumentNames: receiverChainFirstArgumentNames || [],
      receiverChainPositionalArgumentNames: receiverChainPositionalArgumentNames || [],
      ...(receiverChainPositionalStaticShapes ? { receiverChainPositionalStaticShapes } : {}),
      receiverChainPositionalStaticBooleans: receiverChainPositionalStaticBooleans || [],
      receiverChainKeywordArguments: receiverChainKeywordArguments || [],
      receiverValueNames: receiverValueNames ?? [],
      positionalArgumentNames: positionalArgumentNames || [],
      ...(positionalStaticShapes ? { positionalStaticShapes } : {}),
      positionalStaticBooleans: positionalStaticBooleans || [],
      resultNames: resultNames ?? [],
      ...(resultPaths ? { resultPaths } : {}),
      keywordArguments: keywordArguments || []
    })
  }
  return calls
}

const rGraphicsState = (value: unknown): NotebookRunDependencyFacts['rGraphicsState'] => {
  if (
    !value ||
    typeof value !== 'object' ||
    !('readsPrior' in value) ||
    !('resets' in value) ||
    typeof value.readsPrior !== 'boolean' ||
    typeof value.resets !== 'boolean'
  )
    return undefined
  return { readsPrior: value.readsPrior, resets: value.resets }
}

const plottingState = (value: unknown): NotebookRunDependencyFacts['pythonPlottingState'] => {
  if (
    !value ||
    typeof value !== 'object' ||
    !('reads' in value) ||
    !('writes' in value) ||
    typeof value.reads !== 'boolean' ||
    typeof value.writes !== 'boolean'
  )
    return undefined
  return { reads: value.reads, writes: value.writes }
}

const callbackContainerSummaryArray = (
  value: unknown
): NotebookRunDependencyFacts['pythonCallbackContainerSummaries'] => {
  if (!Array.isArray(value) || value.length > MAX_NAMES_PER_RUN) return undefined
  const summaries: NonNullable<NotebookRunDependencyFacts['pythonCallbackContainerSummaries']> = []
  const seen = new Set<string>()
  let totalMembers = 0
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
    const record = entry as Record<string, unknown>
    const callbackNames = orderedStringArray(record.callbackNames)
    if (
      typeof record.name !== 'string' ||
      !record.name ||
      (record.container !== undefined &&
        record.container !== 'dict' &&
        record.container !== 'constraint-records') ||
      record.name.length > MAX_STATIC_STRING_LENGTH ||
      seen.has(record.name) ||
      !callbackNames?.length ||
      callbackNames.length > MAX_STATIC_COLLECTION_VALUES ||
      new Set(callbackNames).size !== callbackNames.length ||
      callbackNames.some((name) => !name || name.length > MAX_STATIC_STRING_LENGTH) ||
      totalMembers + callbackNames.length > MAX_STATIC_COLLECTION_VALUES_PER_CONTEXT
    )
      return undefined
    seen.add(record.name)
    totalMembers += callbackNames.length
    summaries.push({
      name: record.name,
      callbackNames,
      ...(record.container === 'dict' || record.container === 'constraint-records'
        ? { container: record.container }
        : {})
    })
  }
  return summaries
}

// Sidecar records require the fields written by this analyzer version.
// Parser results can omit them. A malformed persisted contract rejects the
// sidecar, while an analysis failure remains an unknown run inside it.
const decodeDependencyFacts = (
  value: unknown,
  persisted: boolean
): NotebookRunDependencyFacts | undefined => {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const state = record.state
  if (state !== 'available' && state !== 'unknown') return undefined

  const requiredList = (value: unknown): unknown => (persisted ? value : (value ?? []))
  const optionalList = (value: unknown): unknown =>
    value === undefined || (!persisted && value === null) ? [] : value

  const typeSummaries = typeSummaryArray(requiredList(record.typeSummaries), persisted)
  const typeBindings = typeBindingArray(requiredList(record.typeBindings), persisted)
  const receiverCalls = receiverCallArray(requiredList(record.receiverCalls), persisted)
  const memberWrites = memberWriteArray(requiredList(record.memberWrites), persisted)
  const copyOnModifyNames = stringArray(requiredList(record.copyOnModifyNames))
  const copyOnModifyBindings = copyBindingArray(requiredList(record.copyOnModifyBindings))
  const copyOnModifyInvalidatedNames = stringArray(
    requiredList(record.copyOnModifyInvalidatedNames)
  )
  const usedNames = stringArray(record.usedNames)
  const priorUsedNames =
    !persisted && record.priorUsedNames == null
      ? state === 'unknown' && record.usedNames == null
        ? []
        : usedNames?.slice()
      : stringArray(record.priorUsedNames)
  const possiblyUsedNames = stringArray(requiredList(record.possiblyUsedNames))
  const definedNames = stringArray(record.definedNames)
  const mutatedNames = stringArray(record.mutatedNames)
  const reasons = state === 'unknown' ? stringArray(record.reasons) : undefined

  // Unknown results retain only the optional name lists actually supplied.
  const namesInput = state === 'unknown' ? (value: unknown) => value : optionalList
  const conditionallyDefinedNames = stringArray(namesInput(record.conditionallyDefinedNames))
  const possiblyMutatedNames = stringArray(namesInput(record.possiblyMutatedNames))
  const aliases = aliasArray(namesInput(record.aliases))
  const builtinContainerNames = stringArray(namesInput(record.builtinContainerNames))
  const safeCallNames = stringArray(namesInput(record.safeCallNames))
  const safeCallArgumentNames = stringArray(namesInput(record.safeCallArgumentNames))

  const plotting = plottingState(record.pythonPlottingState)
  const theme = plottingState(record.rThemeState)
  const graphics = rGraphicsState(record.rGraphicsState)
  const optionWrites = stringArray(optionalList(record.rOptionWrites))
  const rAtomicValueNames = stringArray(optionalList(record.rAtomicValueNames))
  const rAtomicTableNames = stringArray(optionalList(record.rAtomicTableNames))
  const rPackageLoads = stringArray(optionalList(record.rPackageLoads))
  const rPackageReads = stringArray(optionalList(record.rPackageReads))
  const invalidState =
    (record.pythonRandomStateReads !== undefined &&
      typeof record.pythonRandomStateReads !== 'boolean') ||
    (record.pythonPlottingState !== undefined && !plotting) ||
    (record.rThemeState !== undefined && !theme) ||
    (record.rGraphicsState !== undefined && !graphics) ||
    !optionWrites

  if (persisted) {
    if (invalidState) return undefined
    if (state === 'unknown' && !reasons?.length) return undefined
    if (state === 'available' && (!definedNames || !usedNames || !mutatedNames)) return undefined
    // Known values in an unknown record are optional, but when present
    // must still satisfy the persisted contract.
    const optionalFields = {
      definedNames,
      usedNames,
      mutatedNames,
      conditionallyDefinedNames,
      possiblyMutatedNames,
      aliases,
      builtinContainerNames,
      safeCallNames,
      safeCallArgumentNames
    }
    if (
      Object.entries(optionalFields).some(
        ([name, parsed]) => record[name] !== undefined && parsed === undefined
      )
    )
      return undefined
  }
  const callbackContainers = callbackContainerSummaryArray(
    record.pythonCallbackContainerSummaries === undefined
      ? []
      : record.pythonCallbackContainerSummaries
  )
  // The sidecar schema validates the fields below before applying per-run
  // recovery for callback and serialized-value metadata.
  const invalidAnalysis = state === 'unknown' ? 'analysis-unknown' : 'invalid-parser-result'
  const invalidFields = (): NotebookRunDependencyFacts | undefined =>
    persisted
      ? undefined
      : unknownFacts(
          invalidState || !callbackContainers ? 'invalid-parser-result' : invalidAnalysis
        )
  if (!typeSummaries || !typeBindings || !receiverCalls || !memberWrites) return invalidFields()
  if (!copyOnModifyNames || !copyOnModifyBindings || !copyOnModifyInvalidatedNames)
    return invalidFields()
  if (!priorUsedNames || !possiblyUsedNames) return invalidFields()
  if (!rAtomicValueNames || !rAtomicTableNames || !rPackageLoads || !rPackageReads)
    return invalidFields()
  if (invalidState || !optionWrites || !callbackContainers)
    return unknownFacts('invalid-parser-result')
  const serializedValueWrites = serializedValueDescriptors(record.serializedValueWrites ?? [])
  const serializedValueReads = stringArray(record.serializedValueReads ?? [])
  if (!serializedValueWrites || !serializedValueReads) return unknownFacts(invalidAnalysis)
  const common = {
    ...(callbackContainers.length ? { pythonCallbackContainerSummaries: callbackContainers } : {}),
    priorUsedNames,
    possiblyUsedNames,
    copyOnModifyNames,
    copyOnModifyBindings,
    copyOnModifyInvalidatedNames,
    typeSummaries,
    typeBindings,
    receiverCalls,
    memberWrites,
    ...(rAtomicValueNames.length ? { rAtomicValueNames } : {}),
    ...(rAtomicTableNames.length ? { rAtomicTableNames } : {}),
    ...(serializedValueWrites.length ? { serializedValueWrites } : {}),
    ...(serializedValueReads.length ? { serializedValueReads } : {}),
    ...(rPackageLoads.length ? { rPackageLoads } : {}),
    ...(rPackageReads.length ? { rPackageReads } : {}),
    ...(graphics ? { rGraphicsState: graphics } : {}),
    ...(theme ? { rThemeState: theme } : {}),
    ...(optionWrites.length ? { rOptionWrites: optionWrites } : {}),
    ...(plotting ? { pythonPlottingState: plotting } : {}),
    ...(record.pythonRandomStateReads === true ? { pythonRandomStateReads: true as const } : {})
  }
  if (state === 'unknown') {
    if (!reasons?.length) return unknownFacts('analysis-unknown')
    return {
      ...common,
      state,
      reasons,
      ...(definedNames ? { definedNames } : {}),
      ...(usedNames ? { usedNames } : {}),
      ...(mutatedNames ? { mutatedNames } : {}),
      ...(conditionallyDefinedNames ? { conditionallyDefinedNames } : {}),
      ...(possiblyMutatedNames ? { possiblyMutatedNames } : {}),
      ...(aliases ? { aliases } : {}),
      ...(builtinContainerNames ? { builtinContainerNames } : {}),
      ...(safeCallNames ? { safeCallNames } : {}),
      ...(safeCallArgumentNames ? { safeCallArgumentNames } : {})
    }
  }
  if (!definedNames || !usedNames || !mutatedNames) return undefined
  if (!conditionallyDefinedNames || !possiblyMutatedNames || !aliases) return undefined
  if (!builtinContainerNames || !safeCallNames || !safeCallArgumentNames) return undefined
  return {
    ...common,
    state,
    definedNames,
    usedNames,
    mutatedNames,
    ...(conditionallyDefinedNames.length ? { conditionallyDefinedNames } : {}),
    ...(possiblyMutatedNames.length ? { possiblyMutatedNames } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(builtinContainerNames.length ? { builtinContainerNames } : {}),
    ...(safeCallNames.length ? { safeCallNames } : {}),
    ...(safeCallArgumentNames.length ? { safeCallArgumentNames } : {})
  }
}

const boundedFileContext = (
  context: NotebookSourceFileAccessContext,
  facts: NotebookRunDependencyFacts
): NotebookSourceFileAccessContext => {
  const definedNames = new Set(facts.definedNames ?? [])
  const conditionalNames = new Set(facts.conditionallyDefinedNames ?? [])
  const staticStrings = context.staticStrings.filter(
    ({ name, value }) =>
      definedNames.has(name) &&
      !conditionalNames.has(name) &&
      value.length <= MAX_STATIC_STRING_LENGTH
  )
  const localFileWrappers = context.localFileWrappers.filter(
    ({ name }) => definedNames.has(name) && !conditionalNames.has(name)
  )
  const staticCollections: NotebookSourceFileAccessContext['staticCollections'] = []
  let staticCollectionValueCount = 0
  for (const collection of context.staticCollections) {
    if (
      !definedNames.has(collection.name) ||
      conditionalNames.has(collection.name) ||
      !collection.values.length ||
      collection.values.length > MAX_STATIC_COLLECTION_VALUES ||
      collection.values.some((value) => value.length > MAX_STATIC_STRING_LENGTH) ||
      (collection.tupleRows &&
        (collection.entries !== undefined ||
          collection.rKind !== undefined ||
          !collection.tupleRows.length ||
          collection.tupleRows.some((row) => !row.length) ||
          collection.tupleRows.flat().length !== collection.values.length ||
          collection.tupleRows
            .flat()
            .some((value, index) => value !== collection.values[index]))) ||
      (collection.entries &&
        (collection.entries.length !== collection.values.length ||
          collection.entries.some(
            (entry, index) =>
              entry.key.length > MAX_STATIC_STRING_LENGTH ||
              entry.value !== collection.values[index]
          ))) ||
      staticCollectionValueCount + collection.values.length >
        MAX_STATIC_COLLECTION_VALUES_PER_CONTEXT
    ) {
      continue
    }
    staticCollectionValueCount += collection.values.length
    staticCollections.push(collection)
  }
  const staticNames = new Set(staticStrings.map(({ name }) => name))
  const collectionNames = new Set(staticCollections.map(({ name }) => name))
  const wrapperNames = new Set(localFileWrappers.map(({ name }) => name))
  const pythonBindings = (context.pythonBindings ?? [])
    .filter(
      ({ name, kind, qualifiedName, filePath }) =>
        (definedNames.has(name) || boundedPythonFilePath(kind, qualifiedName, filePath)) &&
        !conditionalNames.has(name) &&
        !staticNames.has(name) &&
        !collectionNames.has(name) &&
        !wrapperNames.has(name) &&
        name.length <= MAX_STATIC_STRING_LENGTH &&
        qualifiedName.length <= MAX_STATIC_STRING_LENGTH &&
        (filePath === undefined || boundedPythonFilePath(kind, qualifiedName, filePath))
    )
    .slice(0, MAX_NAMES_PER_RUN)
  const checksumRevocations = context.pythonInvalidatedChecksumNames ?? []
  const namespaces =
    checksumRevocations.length > MAX_NAMES_PER_RUN ||
    checksumRevocations.some((name) => name.length > MAX_STATIC_STRING_LENGTH)
      ? ['*']
      : (context.pythonTaintedNamespaces ?? [])
  const pythonTaintedNamespaces =
    namespaces.length > MAX_NAMES_PER_RUN ||
    namespaces.some((name) => name.length > MAX_STATIC_STRING_LENGTH)
      ? ['*']
      : namespaces
  const pythonInvalidatedChecksumNames = (context.pythonInvalidatedChecksumNames ?? [])
    .filter((name) => name.length <= MAX_STATIC_STRING_LENGTH)
    .slice(0, MAX_NAMES_PER_RUN)
  const pythonHelperModules = (context.pythonHelperModules ?? [])
    .filter(
      (module) =>
        module.source.length <= 512 * 1024 &&
        module.exports.length <= MAX_NAMES_PER_RUN &&
        module.exports.every((name) => name.length <= MAX_STATIC_STRING_LENGTH)
    )
    .slice(0, 32)
  return {
    ...(pythonTaintedNamespaces.length ? { pythonTaintedNamespaces } : {}),
    ...(pythonInvalidatedChecksumNames.length ? { pythonInvalidatedChecksumNames } : {}),
    ...(context.pythonMayHaveWritableMappings
      ? { pythonMayHaveWritableMappings: true as const }
      : {}),
    ...(pythonBindings.length ? { pythonBindings } : {}),
    staticStrings: staticStrings
      .filter(({ name }) => !wrapperNames.has(name))
      .slice(0, MAX_NAMES_PER_RUN),
    staticCollections: staticCollections
      .filter(({ name }) => !staticNames.has(name) && !wrapperNames.has(name))
      .slice(0, MAX_NAMES_PER_RUN),
    localFileWrappers: localFileWrappers
      .filter(({ name }) => !staticNames.has(name) && !collectionNames.has(name))
      .slice(0, MAX_NAMES_PER_RUN),
    ...(pythonHelperModules.length ? { pythonHelperModules } : {})
  }
}

const environmentManifestChecksumForAnalysis = (run: NotebookRunRecord): unknown =>
  run.environmentManifestChecksum ??
  (run.environmentCapture?.state === 'available' || run.environmentCapture?.state === 'partial'
    ? run.environmentCapture.manifestChecksum
    : run.environmentManifest?.executionContext)

const checksumFor = (run: NotebookRunRecord): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        ANALYZER_VERSION,
        ANALYZER_REVISION,
        run.kernelKind,
        run.environment,
        run.kernelEpochId,
        run.runtimeId,
        run.replPersistentBindings,
        run.cwdBefore,
        run.cwdAfter,
        run.script,
        run.fileEvidence?.checksum,
        environmentManifestChecksumForAnalysis(run),
        run.helperEvidenceStatus,
        run.helperModules?.map(
          ({ helperId, sourceDigest, exports, interfaceRevision, registeredGeneration }) => [
            helperId,
            sourceDigest,
            [...exports].sort(),
            interfaceRevision,
            registeredGeneration
          ]
        )
      ])
    )
    .digest('hex')

const emptySidecar = (): NotebookDependencyAnalysisSidecar => ({
  version: 1,
  analyzerVersion: ANALYZER_VERSION,
  analyzerRevision: ANALYZER_REVISION,
  runs: {},
  projectionSnapshots: {}
})

const cachedAnalysisIsReusable = (
  cached: NotebookDependencyAnalysisSidecar['runs'][string] | undefined,
  checksum: string
): boolean =>
  cached?.checksum === checksum &&
  !(
    cached.facts.state === 'unknown' &&
    cached.facts.reasons.some((reason) => RETRYABLE_ANALYSIS_FAILURES.has(reason))
  )

const needsRunAnalysis = (
  run: NotebookRunRecord,
  cached: NotebookDependencyAnalysisSidecar['runs'][string] | undefined
): boolean =>
  !cachedAnalysisIsReusable(cached, checksumFor(run)) ||
  Boolean(cached?.facts.serializedValueReads?.length) ||
  ((run.kernelKind === 'python' || run.kernelKind === 'r') && cached?.fileAccess === undefined)

const isSourceFileAccessContextRun = (
  run: NotebookRunRecord,
  request: Pick<
    NotebookSourceFileAccessContextRequest,
    'language' | 'environment' | 'kernelEpochId'
  >
): boolean =>
  run.kernelKind === request.language &&
  (run.environment ?? '') === (request.environment ?? '') &&
  run.kernelEpochId === request.kernelEpochId

const sourceFileAccessContextNeedsRefresh = (
  runs: readonly NotebookRunRecord[],
  sidecar: NotebookDependencyAnalysisSidecar,
  request: Pick<
    NotebookSourceFileAccessContextRequest,
    'currentRunId' | 'language' | 'environment' | 'kernelEpochId'
  >
): boolean => {
  for (const run of runs) {
    if (run.runId === request.currentRunId) break
    if (
      !isSourceFileAccessContextRun(run, request) &&
      // Serialized file evidence can originate in another kernel epoch.
      !(
        ['r', 'python'].includes(request.language) &&
        ['r', 'python'].includes(run.kernelKind) &&
        run.fileEvidence?.state === 'available'
      )
    )
      continue
    if (run.status !== 'completed' && run.kernelDispatched === false) continue
    if (
      !cachedAnalysisIsReusable(sidecar.runs[run.runId], checksumFor(run)) ||
      sidecar.runs[run.runId]?.facts.serializedValueReads?.length
    )
      return true
  }
  return false
}

// Host path normalization cannot prove equality for a different runtime platform.
const sqliteCwdBoundaryUnknown = (before?: string, after?: string): boolean =>
  !before ||
  !after ||
  before.length > MAX_STATIC_STRING_LENGTH ||
  after.length > MAX_STATIC_STRING_LENGTH ||
  before !== after

// A change followed by restoration is still unsafe for a relative candidate.
// Literal detection is deliberately conservative; opaque calls remain subject
// to the existing unknown-facts context reset.
const pythonSourceMayChangeWorkingDirectory = (source: string): boolean =>
  /\b(?:chdir|fchdir)\b|(?:^|\n)\s*%cd(?:\s|$)/u.test(source)

const helperContextKey = (module: { source: string; exports: readonly string[] }): string =>
  JSON.stringify([module.source, [...module.exports].sort()])
const helperEvidenceKey = (module: {
  helperId: string
  sourceDigest: string
  exports: readonly string[]
  interfaceRevision: string
  registeredGeneration: string
}): string =>
  JSON.stringify([
    module.helperId,
    module.sourceDigest,
    [...module.exports].sort(),
    module.interfaceRevision,
    module.registeredGeneration
  ])

type SourceContextScope = Pick<
  NotebookSourceFileAccessContextRequest,
  'language' | 'environment' | 'kernelEpochId'
>

type SourceFileAccessProjection = {
  append(run: NotebookRunRecord): void
  contextFor(current?: NotebookRunRecord): NotebookSourceFileAccessContext | undefined
}

const createSourceFileAccessProjection = (
  sidecar: NotebookDependencyAnalysisSidecar,
  request: SourceContextScope
): SourceFileAccessProjection => {
  const projection = createNotebookFileContextProjection(request.language)
  let previousRun: NotebookRunRecord | undefined
  const append = (run: NotebookRunRecord): void => {
    if (run.status !== 'completed' && run.kernelDispatched === false) return
    const cached = sidecar.runs[run.runId]
    const fileContext = cachedAnalysisIsReusable(cached, checksumFor(run))
      ? cached?.fileContext
      : undefined
    projection.append(
      fileContext && cached
        ? {
            // Code before an exception may already have modified a module. The
            // projection keeps only tainted identities at this unsafe boundary.
            facts:
              run.status === 'completed'
                ? cached.facts
                : {
                    ...cached.facts,
                    state: 'unknown',
                    reasons: [
                      ...(cached.facts.state === 'unknown' ? cached.facts.reasons : []),
                      'execution-incomplete'
                    ]
                  },
            fileContext,
            ...(request.language === 'python'
              ? {
                  sqliteRelativePathBarrier:
                    sqliteCwdBoundaryUnknown(run.cwdBefore, run.cwdAfter) ||
                    (previousRun !== undefined &&
                      sqliteCwdBoundaryUnknown(previousRun.cwdAfter, run.cwdBefore)) ||
                    pythonSourceMayChangeWorkingDirectory(run.script)
                }
              : {})
          }
        : undefined
    )
    previousRun = run
  }
  const contextFor = (current?: NotebookRunRecord): NotebookSourceFileAccessContext | undefined => {
    const context = projection.snapshot({
      // A live preexecution request has no current history envelope. Do not infer
      // its cwd from the preceding run or persist a new cwd origin in the cache.
      sqliteRelativePathBarrier:
        request.language === 'python' &&
        (!current ||
          !isSourceFileAccessContextRun(current, request) ||
          sqliteCwdBoundaryUnknown(previousRun?.cwdAfter, current.cwdBefore) ||
          (current !== undefined && pythonSourceMayChangeWorkingDirectory(current.script)))
    })
    return current?.cwdBefore
      ? {
          ...(context ?? { staticStrings: [], staticCollections: [], localFileWrappers: [] }),
          workingDirectory: current.cwdBefore
        }
      : context
  }

  return { append, contextFor }
}

const projectSourceFileAccessContext = (
  runs: readonly NotebookRunRecord[],
  sidecar: NotebookDependencyAnalysisSidecar,
  request: Pick<
    NotebookSourceFileAccessContextRequest,
    'currentRunId' | 'language' | 'environment' | 'kernelEpochId'
  >
): NotebookSourceFileAccessContext | undefined => {
  const projection = createSourceFileAccessProjection(sidecar, request)
  for (const run of runs) {
    if (run.runId === request.currentRunId) return projection.contextFor(run)
    if (isSourceFileAccessContextRun(run, request)) projection.append(run)
  }
  return projection.contextFor()
}

const externalInterpreterKey = (run: NotebookRunRecord): string =>
  `${run.kernelKind}\0${run.runtimeId ?? ''}`

const projectionChecksumFor = ({ run, facts, fileAccess }: AnalyzedNotebookRun): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        ANALYZER_REVISION,
        run.runId,
        run.kernelKind,
        run.environment,
        run.kernelEpochId,
        run.status,
        run.kernelDispatched,
        environmentManifestChecksumForAnalysis(run),
        facts,
        fileAccess,
        run.workingFiles.map(({ relativePath, generationId, checksum, change, createdByRunId }) => [
          relativePath,
          generationId,
          checksum,
          change,
          createdByRunId
        ])
      ])
    )
    .digest('hex')

const projectionGroupChecksum = (checksums: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(checksums)).digest('hex')

const projectionGroupKey = ({ run }: AnalyzedNotebookRun): string =>
  run.kernelEpochId &&
  (run.kernelKind === 'python' || run.kernelKind === 'r' || run.kernelKind === 'repl')
    ? JSON.stringify([run.kernelKind, run.environment ?? '', run.kernelEpochId])
    : JSON.stringify(['run', run.runId])

const projectionRuntimeKey = ({ run }: AnalyzedNotebookRun): string | undefined =>
  run.kernelEpochId &&
  (run.kernelKind === 'python' || run.kernelKind === 'r' || run.kernelKind === 'repl')
    ? JSON.stringify([run.kernelKind, run.environment ?? ''])
    : undefined

type IncrementalProjectionGroup = {
  checksums: string[]
  projection: NotebookDependencyProjection
  projector?: NotebookDependencyProjector
}

type ProjectionRuns = {
  runs: NotebookRunRecord[]
  manifests: WeakMap<NotebookRunRecord, () => Promise<NotebookRunRecord>>
}

const sameSidecarFile = (left: BigIntStats, right: BigIntStats): boolean =>
  right.isFile() &&
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs

class NotebookDependencyAnalyzer {
  // The next projection often follows a completed run immediately. Keep only the
  // last serialized sidecar so each caller still gets independently decoded facts.
  private recentSidecar?: { path: string; stats: BigIntStats; json: string }

  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly incrementalProjections = new Map<
    string,
    Map<string, IncrementalProjectionGroup>
  >()

  constructor(
    private readonly options: {
      cachePath: (projectId: string, sessionId: string) => string
      /** Host-provided exclusive copy-on-write clone. Reject if cloning is unavailable. */
      cloneFileExclusive?: (source: string, destination: string, flags: number) => Promise<void>
      repository: {
        readSessionRuns(
          projectId: string,
          sessionId: string,
          options?: {
            includeEnvironmentManifests?: boolean
            deferEnvironmentManifest?: (
              run: NotebookRunRecord,
              load: () => Promise<NotebookRunRecord>
            ) => void
          }
        ): Promise<NotebookRunRecord[]>
      }
      /** Execution directory within the generation path namespace. Defaults to its root. */
      executionRelativeRoot?: string
      readFileGenerations?: ReadFileGenerations
      managedInterpreter?: (run: NotebookRunRecord) => NotebookDependencyInterpreter | undefined
      analyze?: AnalyzeNotebookScripts
      analyzeSource?: AnalyzeNotebookSource
      resolveInterpreter?: (
        run: NotebookRunRecord
      ) => Promise<NotebookDependencyInterpreter | undefined>
    }
  ) {}

  project(request: ProjectNotebookDependenciesRequest): Promise<NotebookDependencyProjection> {
    return this.enqueueSessionOperation(request.projectId, request.sessionId, () =>
      this.projectExclusive(request)
    )
  }

  finalizeEpochs(request: {
    projectId: string
    sessionId: string
    kernelEpochIds: readonly string[]
  }): Promise<void> {
    if (request.kernelEpochIds.length === 0) return Promise.resolve()
    return this.enqueueSessionOperation(request.projectId, request.sessionId, async () => {
      await this.projectExclusive(
        { projectId: request.projectId, sessionId: request.sessionId },
        undefined,
        undefined,
        new Set(request.kernelEpochIds)
      )
    })
  }

  sourceFileAccessContext(
    request: NotebookSourceFileAccessContextRequest
  ): Promise<NotebookSourceFileAccessContext | undefined> {
    return this.enqueueSessionOperation(request.projectId, request.sessionId, () =>
      this.sourceFileAccessContextExclusive(request)
    )
  }

  private enqueueSessionOperation<T>(
    projectId: string,
    sessionId: string,
    execute: () => Promise<T>
  ): Promise<T> {
    const key = JSON.stringify([projectId, sessionId])
    const operation = (this.sessionQueues.get(key) ?? Promise.resolve()).then(execute)
    const tail = operation.then(
      () => undefined,
      () => undefined
    )
    this.sessionQueues.set(key, tail)
    void tail.then(() => {
      if (this.sessionQueues.get(key) === tail) this.sessionQueues.delete(key)
    })
    return operation
  }

  private projectIncrementally(
    projectId: string,
    sessionId: string,
    analyzedRuns: readonly AnalyzedNotebookRun[],
    sidecar: NotebookDependencyAnalysisSidecar,
    completeHistory: boolean,
    explicitlyClosedEpochIds: ReadonlySet<string>
  ): { projection: NotebookDependencyProjection; sidecarChanged: boolean } {
    const sessionKey = JSON.stringify([projectId, sessionId])
    const cachedGroups =
      this.incrementalProjections.get(sessionKey) ?? new Map<string, IncrementalProjectionGroup>()
    const groups = new Map<string, AnalyzedNotebookRun[]>()
    const latestGroupByRuntime = new Map<string, string>()
    const observedNames = new Set<string>()
    const bindingsByGroup = new Map<string, Set<string>>()
    for (const analyzedRun of analyzedRuns) {
      const groupKey = projectionGroupKey(analyzedRun)
      const group = groups.get(groupKey) ?? []
      const bindings = bindingsByGroup.get(groupKey) ?? new Set<string>()
      const { facts, run } = analyzedRun
      // Validate memory provenance before splitting projections by kernel. File
      // generations bridge kernels; a same-named variable from another one cannot.
      const missing =
        run.status === 'completed'
          ? (facts.priorUsedNames ?? facts.usedNames ?? []).filter(
              (name) =>
                observedNames.has(name) &&
                !bindings.has(name) &&
                !facts.safeCallNames?.includes(name)
            )
          : []
      group.push(
        missing.length
          ? {
              ...analyzedRun,
              facts: {
                ...facts,
                state: 'unknown',
                reasons: [
                  ...(facts.state === 'unknown' ? facts.reasons : []),
                  ...missing.map((name) => `kernel-binding-unavailable:${name}`)
                ]
              }
            }
          : analyzedRun
      )
      if (run.status === 'completed')
        for (const name of facts.definedNames ?? []) {
          if (facts.conditionallyDefinedNames?.includes(name)) continue
          bindings.add(name)
          observedNames.add(name)
        }
      bindingsByGroup.set(groupKey, bindings)
      groups.set(groupKey, group)
      const runtimeKey = projectionRuntimeKey(analyzedRun)
      if (runtimeKey) latestGroupByRuntime.set(runtimeKey, groupKey)
    }

    const projection: NotebookDependencyProjection = {
      stalenessByRunId: {},
      invalidatedByRunId: {},
      dependenciesByRunId: {}
    }
    const closedGroups = new Set<string>()
    let sidecarChanged = false
    for (const [groupKey, group] of groups) {
      const checksums = group.map(projectionChecksumFor)
      const groupChecksum = projectionGroupChecksum(checksums)
      const persisted = sidecar.projectionSnapshots[groupKey]
      const cached =
        cachedGroups.get(groupKey) ??
        (persisted?.checksum === groupChecksum
          ? { checksums, projection: persisted.projection }
          : undefined)
      const exactMatch =
        cached?.checksums.length === checksums.length &&
        cached.checksums.every((checksum, index) => checksum === checksums[index])
      const reusablePrefix =
        cached?.projector !== undefined &&
        cached.checksums.length <= checksums.length &&
        cached.checksums.every((checksum, index) => checksum === checksums[index])
      let projector = reusablePrefix ? cached.projector : undefined
      if (!exactMatch) {
        projector ??= new NotebookDependencyProjector()
        const appendFrom = reusablePrefix ? cached.checksums.length : 0
        for (const analyzedRun of group.slice(appendFrom)) projector.append(analyzedRun)
      }
      const groupProjection = exactMatch ? cached.projection : projector!.projection()
      const runtimeKey = projectionRuntimeKey(group[0]!)
      const epochId = group[0]!.run.kernelEpochId
      const closed =
        persisted !== undefined ||
        (epochId !== undefined && explicitlyClosedEpochIds.has(epochId)) ||
        (runtimeKey !== undefined && latestGroupByRuntime.get(runtimeKey) !== groupKey)
      if (closed) {
        closedGroups.add(groupKey)
        if (persisted?.checksum !== groupChecksum) {
          sidecar.projectionSnapshots[groupKey] = {
            checksum: groupChecksum,
            projection: groupProjection
          }
          sidecarChanged = true
        }
      }
      cachedGroups.set(groupKey, {
        checksums,
        projection: groupProjection,
        ...(!closed && projector ? { projector } : {})
      })
      Object.assign(projection.stalenessByRunId, groupProjection.stalenessByRunId)
      Object.assign(projection.invalidatedByRunId, groupProjection.invalidatedByRunId)
      Object.assign(projection.dependenciesByRunId!, groupProjection.dependenciesByRunId)
    }
    const { fileDependenciesByRunId, unresolvedFileReadRunIds } =
      projectNotebookFileDependencies(analyzedRuns)
    if (Object.keys(fileDependenciesByRunId).length)
      projection.fileDependenciesByRunId = fileDependenciesByRunId
    if (unresolvedFileReadRunIds.length)
      projection.unresolvedFileReadRunIds = unresolvedFileReadRunIds
    for (const groupKey of cachedGroups.keys()) {
      if (!groups.has(groupKey)) cachedGroups.delete(groupKey)
    }
    if (completeHistory) {
      for (const groupKey of Object.keys(sidecar.projectionSnapshots)) {
        if (closedGroups.has(groupKey)) continue
        delete sidecar.projectionSnapshots[groupKey]
        sidecarChanged = true
      }
    }

    this.incrementalProjections.delete(sessionKey)
    this.incrementalProjections.set(sessionKey, cachedGroups)
    if (this.incrementalProjections.size > MAX_INCREMENTAL_PROJECTIONS) {
      this.incrementalProjections.delete(this.incrementalProjections.keys().next().value!)
    }
    return { projection, sidecarChanged }
  }

  private async sourceFileAccessContextExclusive(
    request: NotebookSourceFileAccessContextRequest
  ): Promise<NotebookSourceFileAccessContext | undefined> {
    const [initialRuns, initialSidecar] = await Promise.all([
      this.options.repository.readSessionRuns(request.projectId, request.sessionId),
      this.readSidecar(this.sidecarPath(request.projectId, request.sessionId))
    ])
    let runs = initialRuns
    const sidecar = initialSidecar
    if (sourceFileAccessContextNeedsRefresh(runs, sidecar, request)) {
      const projection = await this.readProjectionRuns(request.projectId, request.sessionId)
      runs = projection.runs
      await this.projectExclusive(
        { projectId: request.projectId, sessionId: request.sessionId },
        request.currentRunId,
        { ...projection, sidecar }
      )
    }
    let context = projectSourceFileAccessContext(runs, sidecar, request)
    if (request.includeManagedEnvironment && request.language !== 'r') {
      const currentIndex = runs.findIndex((run) => run.runId === request.currentRunId)
      const preceding = (currentIndex < 0 ? runs : runs.slice(0, currentIndex)).filter(
        (run) => isSourceFileAccessContextRun(run, request) && run.kernelDispatched !== false
      )
      let managedEnvironmentSafe = true
      for (const run of preceding) {
        const facts = sidecar.runs[run.runId]?.facts
        if (
          !facts ||
          (facts.state === 'unknown' &&
            facts.reasons.some(
              (reason) => !['external-state', 'control-flow', 'function-scope'].includes(reason)
            )) ||
          !(await managedEnvironmentIsReadOnly(request.language, run.script))
        ) {
          managedEnvironmentSafe = false
          break
        }
      }
      context = {
        ...(context ?? { staticStrings: [], staticCollections: [], localFileWrappers: [] }),
        managedEnvironmentSafe
      }
    }
    return ['r', 'python'].includes(request.language)
      ? serializedFileContext(
          this.options.readFileGenerations ?? (async () => []),
          runs,
          (run) =>
            cachedAnalysisIsReusable(sidecar.runs[run.runId], checksumFor(run))
              ? sidecar.runs[run.runId]?.facts
              : undefined,
          request.currentRunId,
          context,
          this.options.executionRelativeRoot
        )
      : context
  }

  private async readProjectionRuns(projectId: string, sessionId: string): Promise<ProjectionRuns> {
    const manifests: ProjectionRuns['manifests'] = new WeakMap()
    const runs = await this.options.repository.readSessionRuns(projectId, sessionId, {
      includeEnvironmentManifests: true,
      deferEnvironmentManifest: (run, load) => {
        manifests.set(run, load)
      }
    })
    return { runs, manifests }
  }

  private async projectExclusive(
    request: ProjectNotebookDependenciesRequest,
    analyzeBeforeRunId?: string,
    prepared?: ProjectionRuns & { sidecar: NotebookDependencyAnalysisSidecar },
    explicitlyClosedEpochIds: ReadonlySet<string> = new Set()
  ): Promise<NotebookDependencyProjection> {
    const sidecarPath = this.sidecarPath(request.projectId, request.sessionId)
    const [{ runs, manifests }, sidecar] = prepared
      ? ([prepared, prepared.sidecar] as const)
      : await Promise.all([
          this.readProjectionRuns(request.projectId, request.sessionId),
          this.readSidecar(sidecarPath)
        ])
    const boundaryRunId = analyzeBeforeRunId ?? request.throughRunId
    const boundaryIndex = boundaryRunId ? runs.findIndex((run) => run.runId === boundaryRunId) : -1
    const runsToAnalyze =
      boundaryIndex >= 0 ? runs.slice(0, boundaryIndex + (analyzeBeforeRunId ? 0 : 1)) : runs
    let changed = false
    const attemptedRunIds = new Set<string>()

    const exactRun = request.completedRun
    if (
      exactRun &&
      request.interpreter &&
      (exactRun.kernelKind === 'python' || exactRun.kernelKind === 'r')
    ) {
      const analysisRuns = runsToAnalyze.some((run) => run.runId === exactRun.runId)
        ? runsToAnalyze
        : [...runsToAnalyze, exactRun]
      const exactGroup: NotebookRunRecord[] = []
      for (const run of analysisRuns) {
        if (
          run.kernelKind === exactRun.kernelKind &&
          (run.environment ?? '') === (exactRun.environment ?? '') &&
          run.kernelEpochId === exactRun.kernelEpochId &&
          (run.runtimeId ?? '') === (exactRun.runtimeId ?? '')
        ) {
          exactGroup.push(run)
        }
        if (run.runId === exactRun.runId) break
      }
      changed =
        (await this.analyzeGroup(sidecar, exactGroup, request.interpreter, analysisRuns)) || changed
      for (const run of exactGroup) attemptedRunIds.add(run.runId)
    }

    const missingByInterpreter = new Map<
      string,
      { interpreter?: NotebookDependencyInterpreter; runs: NotebookRunRecord[] }
    >()
    const resolvedExternalInterpreters = new Map<
      string,
      NotebookDependencyInterpreter | undefined
    >()
    for (const run of runsToAnalyze) {
      if (run.kernelKind !== 'python' && run.kernelKind !== 'r' && run.kernelKind !== 'repl')
        continue
      if (attemptedRunIds.has(run.runId) || !needsRunAnalysis(run, sidecar.runs[run.runId]))
        continue
      if (!this.options.analyze || run.kernelKind === 'repl') {
        const key = `in-process:${run.kernelKind}`
        const group = missingByInterpreter.get(key) ?? { runs: [] }
        group.runs.push(run)
        missingByInterpreter.set(key, group)
        continue
      }
      const interpreter = run.runtimeId
        ? await this.resolveExternalInterpreter(run, resolvedExternalInterpreters)
        : this.managedInterpreter(run)
      if (!interpreter) {
        sidecar.runs[run.runId] = {
          checksum: checksumFor(run),
          facts: unknownFacts('parser-unavailable'),
          ...(run.kernelKind === 'python' || run.kernelKind === 'r'
            ? { fileAccess: unavailableFileAccess() }
            : {})
        }
        changed = true
        continue
      }
      const key = JSON.stringify([
        run.kernelKind,
        interpreter.command,
        interpreter.args ?? [],
        interpreter.condaPrefix ?? ''
      ])
      const group = missingByInterpreter.get(key) ?? { interpreter, runs: [] }
      group.runs.push(run)
      missingByInterpreter.set(key, group)
    }
    for (const { interpreter, runs: groupRuns } of missingByInterpreter.values()) {
      changed = (await this.analyzeGroup(sidecar, groupRuns, interpreter, runs)) || changed
    }
    // Only projection consumes R package bindings and Python random state. Wait for
    // fresh facts so a cold cache does not require reading every historical manifest.
    const projectionRuns = await Promise.all(
      runsToAnalyze.map((run) => {
        if (run.kernelKind === 'r' || sidecar.runs[run.runId]?.facts.pythonRandomStateReads)
          return manifests.get(run)?.() ?? run
        return run
      })
    )
    const incremental = this.projectIncrementally(
      request.projectId,
      request.sessionId,
      projectionRuns.map((run) => ({
        run,
        facts:
          sidecar.runs[run.runId]?.facts ??
          unknownFacts(run.kernelEpochId ? 'analysis-unavailable' : 'kernel-epoch-unavailable'),
        ...(sidecar.runs[run.runId]?.fileAccess
          ? { fileAccess: sidecar.runs[run.runId]!.fileAccess }
          : {})
      })),
      sidecar,
      boundaryRunId === undefined,
      explicitlyClosedEpochIds
    )
    if (changed || incremental.sidecarChanged) {
      await this.writeSidecar(sidecarPath, sidecar).catch(() => undefined)
    }
    return incremental.projection
  }

  private async analyzeGroup(
    sidecar: NotebookDependencyAnalysisSidecar,
    runs: readonly NotebookRunRecord[],
    interpreter?: NotebookDependencyInterpreter,
    sessionRuns: readonly NotebookRunRecord[] = runs
  ): Promise<boolean> {
    const pending = runs.filter((run) => needsRunAnalysis(run, sidecar.runs[run.runId]))
    if (pending.length === 0) return false
    const language = pending[0]?.kernelKind
    if (language !== 'python' && language !== 'r' && language !== 'repl') return false
    const externalFacts =
      language !== 'repl' && this.options.analyze && interpreter
        ? await this.options.analyze(
            interpreter,
            language,
            pending.map((run) => run.script)
          )
        : undefined
    // Both exact and interpreter batches preserve session order. Consume each prior record
    // after its facts are available, keeping independent binding state for each kernel scope.
    const scopeKey = (run: NotebookRunRecord): string =>
      JSON.stringify([run.environment ?? '', run.kernelEpochId])
    const projections = new Map<string, SourceFileAccessProjection>()
    for (const run of pending) {
      if (!run.kernelEpochId) continue
      const key = scopeKey(run)
      if (!projections.has(key))
        projections.set(
          key,
          createSourceFileAccessProjection(sidecar, {
            language,
            environment: run.environment,
            kernelEpochId: run.kernelEpochId
          })
        )
    }
    const priorHelpers = new Map<string, Set<string>>()
    const serializedWriters: NotebookRunRecord[] = []
    let cursor = 0
    for (const [index, run] of pending.entries()) {
      while (cursor < sessionRuns.length && sessionRuns[cursor]!.runId !== run.runId) {
        const previous = sessionRuns[cursor++]!
        if (previous.kernelKind === language && previous.kernelEpochId)
          projections.get(scopeKey(previous))?.append(previous)
        if (
          language === 'python' &&
          previous.kernelKind === language &&
          previous.helperModules?.length &&
          (previous.status === 'completed' || previous.kernelDispatched !== false)
        ) {
          const key = scopeKey(previous)
          const seen = priorHelpers.get(key) ?? new Set<string>()
          const cached = sidecar.runs[previous.runId]
          for (const module of previous.helperModules) {
            // A failed dispatch can leave sticky metadata. Allow a retry if the analyzed
            // source proves that the same binding survived the failure.
            if (
              previous.status !== 'completed' &&
              cachedAnalysisIsReusable(cached, checksumFor(previous)) &&
              cached?.facts.state === 'available' &&
              cached.fileContext?.pythonHelperModules?.some(
                (candidate) => helperContextKey(candidate) === helperContextKey(module)
              )
            )
              continue
            seen.add(helperEvidenceKey(module))
          }
          priorHelpers.set(key, seen)
        }
        // File provenance can cross kernels. Keep only potential writers and verify their
        // checksum and file generations with the same reader used for live execution.
        if (
          previous.fileEvidence?.state === 'available' &&
          sidecar.runs[previous.runId]?.facts.serializedValueWrites?.length
        )
          serializedWriters.push(previous)
      }
      let priorContext = run.kernelEpochId
        ? projections.get(scopeKey(run))?.contextFor(run)
        : undefined
      if (serializedWriters.length && (language === 'r' || language === 'python'))
        priorContext = await serializedFileContextBeforeRun(
          this.options.readFileGenerations ?? (async () => []),
          serializedWriters,
          (previous) =>
            cachedAnalysisIsReusable(sidecar.runs[previous.runId], checksumFor(previous))
              ? sidecar.runs[previous.runId]?.facts
              : undefined,
          run,
          priorContext,
          this.options.executionRelativeRoot
        )
      let helperEvidenceIncomplete =
        run.helperEvidenceStatus?.state === 'incomplete' ||
        !helperReplayWithinBudget(run.helperModules ?? [])
      const projectedHelperModules = helperEvidenceIncomplete
        ? []
        : (priorContext?.pythonHelperModules ?? [])
      const projectedHelperKeys = new Set(projectedHelperModules.map(helperContextKey))
      const currentHelperModules =
        language === 'python' && !helperEvidenceIncomplete ? (run.helperModules ?? []) : []
      const priorHelperEvidence = priorHelpers.get(scopeKey(run))
      const helperModules = [
        ...projectedHelperModules,
        ...currentHelperModules
          .filter(
            (module) =>
              projectedHelperKeys.has(helperContextKey(module)) ||
              !priorHelperEvidence?.has(helperEvidenceKey(module))
          )
          .map(({ source, exports }) => ({ source, exports: [...exports] }))
      ].filter(
        (module, index, modules) =>
          modules.findIndex(
            (candidate) => helperContextKey(candidate) === helperContextKey(module)
          ) === index
      )
      helperEvidenceIncomplete ||= !helperReplayWithinBudget(helperModules)
      const contextWithoutHelpers = priorContext
        ? { ...priorContext }
        : { staticStrings: [], staticCollections: [], localFileWrappers: [] }
      // The marker belongs to this run, never to inherited context or historical runs.
      contextWithoutHelpers.replPersistentBindings = run.replPersistentBindings
      delete contextWithoutHelpers.pythonHelperModules
      const analysisContext =
        helperModules.length > 0 || helperEvidenceIncomplete
          ? {
              ...contextWithoutHelpers,
              ...(helperModules.length && !helperEvidenceIncomplete
                ? { pythonHelperModules: helperModules }
                : {})
            }
          : contextWithoutHelpers
      const analysis = externalFacts
        ? {
            facts: externalFacts[index] ?? unknownFacts('analysis-unavailable'),
            fileAccess: (language === 'python'
              ? await analyzePythonFileAccesses([run.script], analysisContext)
              : await analyzeRFileAccesses([run.script], analysisContext))[0]
          }
        : this.options.analyzeSource
          ? await this.options.analyzeSource(language, run.script, analysisContext)
          : await (
              language === 'repl'
                ? analyzeReplNotebookSource
                : language === 'python'
                  ? analyzePythonNotebookSource
                  : analyzeRNotebookSource
            )(run.script, analysisContext)
      const normalizedFacts =
        decodeDependencyFacts(analysis.facts, false) ?? unknownFacts('invalid-parser-result')
      const persistedFacts = helperEvidenceIncomplete
        ? {
            ...normalizedFacts,
            state: 'unknown' as const,
            reasons: [
              ...(normalizedFacts.state === 'unknown' ? normalizedFacts.reasons : []),
              'execution-incomplete'
            ]
          }
        : normalizedFacts
      const extractedFileAccess = analysis.fileAccess
      const fileAccess = normalizeNotebookSourceFileAccess(
        language,
        analysis.facts,
        extractedFileAccess,
        // The extraction context contains current-cell bindings, while normalization needs the
        // complete shadow-filtered live kernel context, including resolvedKernelNames.
        analysisContext
      )
      const invalidatedNames = new Set([
        ...(persistedFacts.definedNames ?? []),
        ...(persistedFacts.conditionallyDefinedNames ?? []),
        ...(persistedFacts.mutatedNames ?? []),
        ...(persistedFacts.possiblyMutatedNames ?? []),
        ...(persistedFacts.receiverCalls ?? [])
          .filter(({ kind }) => kind === 'mutating')
          .map(({ receiver }) => receiver),
        ...(persistedFacts.memberWrites ?? []).map(({ receiver }) => receiver)
      ])
      const persistedHelperModules =
        run.kernelKind === 'python'
          ? (analysisContext?.pythonHelperModules ?? [])
              .filter((module) => !module.exports.some((name) => invalidatedNames.has(name)))
              .filter((module) => module.source.length > 0 && module.source.length <= 512 * 1024)
              .slice(0, 32)
          : []
      const fileContext =
        extractedFileAccess?.context || persistedHelperModules.length > 0
          ? {
              ...(extractedFileAccess?.context ?? {
                staticStrings: [],
                staticCollections: [],
                localFileWrappers: []
              })
            }
          : undefined
      if (fileContext) {
        // The visitor returns its input helper context. Replace it even when filtering
        // removed every export, so later retries cannot revive those stale bindings.
        delete fileContext.pythonHelperModules
        if (persistedHelperModules.length) fileContext.pythonHelperModules = persistedHelperModules
      }
      sidecar.runs[run.runId] = {
        checksum: checksumFor(run),
        facts: persistedFacts,
        ...(fileAccess ? { fileAccess } : {}),
        ...(fileContext ? { fileContext: boundedFileContext(fileContext, persistedFacts) } : {})
      }
    }
    return true
  }

  private async resolveExternalInterpreter(
    run: NotebookRunRecord,
    resolved: Map<string, NotebookDependencyInterpreter | undefined>
  ): Promise<NotebookDependencyInterpreter | undefined> {
    const key = externalInterpreterKey(run)
    if (resolved.has(key)) return resolved.get(key)
    const interpreter = await this.options.resolveInterpreter?.(run)
    resolved.set(key, interpreter)
    return interpreter
  }

  private managedInterpreter(run: NotebookRunRecord): NotebookDependencyInterpreter | undefined {
    return this.options.managedInterpreter?.(run)
  }

  private sidecarPath(projectId: string, sessionId: string): string {
    return this.options.cachePath(projectId, sessionId)
  }

  private async readSidecarJson(path: string): Promise<string> {
    const recent = this.recentSidecar
    if (recent?.path === path) {
      const current = await lstat(path, { bigint: true }).catch(() => undefined)
      const { stats } = recent
      if (current && sameSidecarFile(stats, current) && current.ctimeNs === stats.ctimeNs)
        return recent.json
      if (this.recentSidecar === recent) this.recentSidecar = undefined
    }
    return readFile(path, 'utf8')
  }

  private async readSidecar(path: string): Promise<NotebookDependencyAnalysisSidecar> {
    try {
      const parsed: unknown = JSON.parse(await this.readSidecarJson(path))
      if (!parsed || typeof parsed !== 'object') return emptySidecar()
      const candidate = parsed as Partial<NotebookDependencyAnalysisSidecar>
      // An older app may inspect a newer cache, but must not overwrite its format.
      if (Number(candidate.version) > 1 || Number(candidate.analyzerVersion) > ANALYZER_VERSION)
        return { ...emptySidecar(), readOnly: true }
      if (
        candidate.version !== 1 ||
        candidate.analyzerVersion !== ANALYZER_VERSION ||
        !candidate.runs ||
        typeof candidate.runs !== 'object' ||
        Array.isArray(candidate.runs) ||
        (candidate.projectionSnapshots !== undefined &&
          (typeof candidate.projectionSnapshots !== 'object' ||
            Array.isArray(candidate.projectionSnapshots)))
      ) {
        return emptySidecar()
      }
      const runs: NotebookDependencyAnalysisSidecar['runs'] = {}
      // Revision is part of every Run checksum. Older facts cannot be reused;
      // keep finalized epoch snapshots, and validate revisionless v1 files as before.
      const persistedRuns =
        candidate.analyzerRevision && candidate.analyzerRevision !== ANALYZER_REVISION
          ? {}
          : candidate.runs
      for (const [runId, value] of Object.entries(persistedRuns)) {
        if (!value || typeof value !== 'object') return emptySidecar()
        const record = value as Record<string, unknown>
        if (typeof record.checksum !== 'string') return emptySidecar()
        const rawFacts = record.facts
        if (!rawFacts || typeof rawFacts !== 'object') return emptySidecar()
        const fileContext =
          record.fileContext === undefined ? undefined : fileContextValue(record.fileContext)
        if (record.fileContext !== undefined && !fileContext) return emptySidecar()
        const fileAccess =
          record.fileAccess === undefined ? undefined : sourceFileAccessValue(record.fileAccess)
        if (record.fileAccess !== undefined && !fileAccess) return emptySidecar()
        const facts = decodeDependencyFacts(rawFacts, true)
        if (!facts) return emptySidecar()
        runs[runId] = {
          checksum: record.checksum,
          facts,
          ...(fileAccess ? { fileAccess } : {}),
          ...(fileContext ? { fileContext } : {})
        }
      }
      const projectionSnapshots: NotebookDependencyAnalysisSidecar['projectionSnapshots'] = {}
      for (const [groupKey, value] of Object.entries(candidate.projectionSnapshots ?? {})) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        const record = value as Record<string, unknown>
        const projection = projectionValue(record.projection)
        if (typeof record.checksum !== 'string' || !projection) continue
        projectionSnapshots[groupKey] = { checksum: record.checksum, projection }
      }
      return {
        version: 1,
        analyzerVersion: ANALYZER_VERSION,
        analyzerRevision: ANALYZER_REVISION,
        runs,
        projectionSnapshots
      }
    } catch {
      return emptySidecar()
    }
  }

  private async stageSidecarClone(
    path: string,
    temporaryPath: string,
    json: string,
    size: number
  ): Promise<boolean> {
    const recent = this.recentSidecar
    const clone = this.options.cloneFileExclusive
    if (
      !clone ||
      recent?.path !== path ||
      recent.stats.size > size ||
      recent.stats.size < MIN_CLONE_PREFIX_BYTES
    )
      return false

    // A new run usually changes only the end of the runs map and the snapshots.
    // Use the v1 delimiter as a hint only. Verify the entire prefix, and derive the
    // byte offset from the UTF-8 suffix without encoding the history again.
    const end = recent.json.lastIndexOf('},"projectionSnapshots":')
    if (end <= 0 || !json.startsWith(recent.json.slice(0, end))) return false
    const tail = Buffer.from(json.slice(end))
    const position = size - tail.length
    if (position < MIN_CLONE_PREFIX_BYTES) return false
    try {
      await clone(path, temporaryPath, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE)
    } catch {
      return false
    }
    let staged = false
    try {
      // Check after cloning so a path replacement cannot supply an unrelated prefix.
      const current = await lstat(path, { bigint: true })
      if (!sameSidecarFile(recent.stats, current) || current.ctimeNs !== recent.stats.ctimeNs)
        return false
      const handle = await open(
        temporaryPath,
        constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      )
      try {
        const target = await handle.stat({ bigint: true })
        if (
          !target.isFile() ||
          target.nlink !== 1n ||
          target.size !== current.size ||
          target.ino === current.ino
        )
          return false
        let offset = 0
        while (offset < tail.length) {
          const { bytesWritten } = await handle.write(
            tail,
            offset,
            tail.length - offset,
            position + offset
          )
          if (!bytesWritten) return false
          offset += bytesWritten
        }
      } finally {
        await handle.close()
      }
      staged = true
      return true
    } catch {
      return false
    } finally {
      if (!staged) await rm(temporaryPath, { force: true })
    }
  }

  private async writeSidecar(
    path: string,
    sidecar: NotebookDependencyAnalysisSidecar
  ): Promise<void> {
    if (sidecar.readOnly) return
    const temporaryPath = `${path}.${randomUUID()}.tmp`
    const json = JSON.stringify(sidecar) + '\n'
    const size = Buffer.byteLength(json)
    const cloned = await this.stageSidecarClone(path, temporaryPath, json, size)
    if (!cloned) await mkdir(dirname(path), { recursive: true })
    try {
      if (!cloned) await writeFile(temporaryPath, json, { flag: 'wx' })
      const written =
        process.platform !== 'win32' && size <= MAX_RECENT_SIDECAR_BYTES
          ? await lstat(temporaryPath, { bigint: true }).catch(() => undefined)
          : undefined
      await rename(temporaryPath, path)
      this.recentSidecar = undefined
      if (written?.isFile() && written.ino !== 0n && written.size === BigInt(size)) {
        // Rename can change ctime. Confirm we still own the published inode before
        // remembering its post-rename change time, even with another writer.
        const stats = await lstat(path, { bigint: true }).catch(() => undefined)
        if (stats && sameSidecarFile(written, stats) && stats.ctimeNs % 1_000_000n !== 0n) {
          this.recentSidecar = { path, stats, json }
        }
      }
    } catch (error) {
      if (cloned || (error as NodeJS.ErrnoException).code !== 'EEXIST')
        await rm(temporaryPath, { force: true }).catch(() => undefined)
      throw error
    }
  }
}

export {
  NotebookDependencyAnalyzer,
  projectNotebookDependencies,
  unavailableNotebookDependencyProjection
}
export type {
  AnalyzedNotebookRun,
  NotebookDependencyProjection,
  NotebookDependencyInterpreter,
  AnalyzeNotebookScripts,
  AnalyzeNotebookSource,
  NotebookRunDependencyFacts
}
