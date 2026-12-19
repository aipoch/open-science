import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'

import {
  MAX_NOTEBOOK_INPUT_FILENAME_BYTES,
  NOTEBOOK_INPUTS_DIR,
  type NotebookPromptInput,
  type NotebookRunInputFile
} from '../../shared/notebook'
import {
  legacyUploadFilename,
  toSafeUploadFilename,
  withUploadFilenameSuffix
} from '../uploads/storage-helpers'
import { publishNoReplace } from '../uploads/atomic-no-replace-publisher'
import { getNotebookDataRoot, getNotebookSessionRoot } from './repository'

const sha256File = async (path: string): Promise<string> => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

const isFileExistsError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as NodeJS.ErrnoException).code === 'EEXIST'

const isMissingFileError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as NodeJS.ErrnoException).code === 'ENOENT'

const inputFilename = (
  filename: string,
  checksum: string,
  fullChecksum = false,
  versionId?: string
): string => {
  if (versionId) {
    const digest = createHash('sha256')
      .update(versionId)
      .update('\0')
      .update(checksum)
      .digest('hex')
    const suffix = `-${fullChecksum ? digest : digest.slice(0, 24)}`
    return withUploadFilenameSuffix(filename, suffix, MAX_NOTEBOOK_INPUT_FILENAME_BYTES, 32)
  }
  const suffix = `-${checksum.slice(0, fullChecksum ? checksum.length : 12)}`
  return withUploadFilenameSuffix(filename, suffix, MAX_NOTEBOOK_INPUT_FILENAME_BYTES)
}

const notebookPromptInputPath = (
  filename: string,
  checksum: string,
  fullChecksum = false
): string =>
  posix.join(
    NOTEBOOK_INPUTS_DIR,
    inputFilename(toSafeUploadFilename(filename), checksum, fullChecksum)
  )

// Reproduce the exact pre-Unicode recipe path, including its original stem budget.
// Only for checking sealed evidence. New inputs use the bounded Unicode path above.
const legacyRecipeInputPath = (filename: string, checksum: string): string => {
  const name = legacyUploadFilename(filename)
  const extension = posix.extname(name)
  const suffix = '-' + checksum.slice(0, 12)
  const stem = posix
    .basename(name, extension)
    .slice(0, MAX_NOTEBOOK_INPUT_FILENAME_BYTES - extension.length - suffix.length)
  return posix.join(NOTEBOOK_INPUTS_DIR, stem + suffix + extension)
}

const inputVersionKey = (
  input: Pick<NotebookRunInputFile, 'sourceKind' | 'inputFileVersionId'>
): string => `${input.sourceKind}\0${input.inputFileVersionId}`

const notebookPromptInputPaths = (
  input: Pick<NotebookRunInputFile, 'filename' | 'checksum' | 'sourceKind' | 'inputFileVersionId'>
): string[] => {
  const paths = new Set<string>()
  // Previously recorded runs may still reference the ASCII-only working copy.
  for (const name of new Set([
    toSafeUploadFilename(input.filename),
    legacyUploadFilename(input.filename)
  ])) {
    const add = (full: boolean, versionId?: string): void => {
      paths.add(
        posix.join(NOTEBOOK_INPUTS_DIR, inputFilename(name, input.checksum, full, versionId))
      )
    }
    add(false)
    if (input.sourceKind === 'upload-version') {
      add(false, input.inputFileVersionId)
      add(true, input.inputFileVersionId)
    }
    add(true)
  }
  return [...paths]
}

const resolveTrustedDirectory = async (
  storageRoot: string,
  target: string,
  create: boolean
): Promise<string | undefined> => {
  const relativeTarget = relative(resolve(storageRoot), resolve(target))
  if (
    !relativeTarget ||
    relativeTarget === '..' ||
    relativeTarget.startsWith(`..${sep}`) ||
    isAbsolute(relativeTarget)
  ) {
    throw new Error('Notebook input path is outside trusted Notebook storage.')
  }

  let current: string
  try {
    current = await realpath(storageRoot)
  } catch (error) {
    if (!create && isMissingFileError(error)) return undefined
    throw error
  }
  for (const segment of relativeTarget.split(sep)) {
    const candidate = join(current, segment)
    if (create) {
      try {
        await mkdir(candidate, { mode: 0o700 })
      } catch (error) {
        if (!isFileExistsError(error)) throw error
      }
    }
    let state
    try {
      state = await lstat(candidate)
    } catch (error) {
      if (!create && isMissingFileError(error)) return undefined
      throw error
    }
    if (!state.isDirectory() || state.isSymbolicLink()) {
      if (!create) return undefined
      throw new Error('Notebook input path is not trusted Notebook storage.')
    }
    const resolvedCandidate = await realpath(candidate)
    if (relative(current, resolvedCandidate) !== segment) {
      if (!create) return undefined
      throw new Error('Notebook input path is outside trusted Notebook storage.')
    }
    current = resolvedCandidate
  }
  return current
}

const ensureInputDirectory = async (
  storageRoot: string,
  projectId: string,
  appSessionId: string
): Promise<string> => {
  const inputRoot = await resolveTrustedDirectory(
    storageRoot,
    join(getNotebookDataRoot(storageRoot, projectId, appSessionId), NOTEBOOK_INPUTS_DIR),
    true
  )
  if (!inputRoot) throw new Error('Notebook input path is not trusted Notebook storage.')
  return inputRoot
}

const deleteNotebookPromptInputDirectory = async (
  storageRoot: string,
  sessionRoot: string
): Promise<void> => {
  const inputRoot = await resolveTrustedDirectory(
    storageRoot,
    join(sessionRoot, 'data', NOTEBOOK_INPUTS_DIR),
    false
  )
  if (inputRoot) await rm(inputRoot, { recursive: true, force: true })
}

const deleteNotebookSessionPromptInputs = (
  storageRoot: string,
  projectId: string,
  appSessionId: string
): Promise<void> =>
  deleteNotebookPromptInputDirectory(
    storageRoot,
    getNotebookSessionRoot(storageRoot, projectId, appSessionId)
  )

const deleteNotebookProjectPromptInputs = async (
  storageRoot: string,
  projectId: string
): Promise<void> => {
  const projectPath = dirname(getNotebookSessionRoot(storageRoot, projectId, 'session'))
  const projectRoot = await resolveTrustedDirectory(storageRoot, projectPath, false)
  if (!projectRoot) return
  const sessions = await readdir(projectRoot, { withFileTypes: true })
  await Promise.all(
    sessions
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) =>
        deleteNotebookPromptInputDirectory(storageRoot, join(projectPath, entry.name))
      )
  )
}

const matchesInput = async (path: string, input: NotebookRunInputFile): Promise<boolean> => {
  const state = await lstat(path)
  return (
    state.isFile() &&
    !state.isSymbolicLink() &&
    state.size === input.sizeBytes &&
    (await sha256File(path)) === input.checksum
  )
}

type MaterializeNotebookPromptInputRequest = {
  storageRoot: string
  projectId: string
  appSessionId: string
  input: NotebookRunInputFile
  versionDistinctUploadPaths?: boolean
  copyContent: (destination: string) => Promise<void>
}

// `created` is true only when this call published the working copy. A reused file may belong to
// another turn, so only a creating caller may later discard it.
type MaterializedNotebookPromptInput = {
  promptInput: NotebookPromptInput
  created: boolean
  inputsRoot: string
}

const materializeNotebookPromptInputFile = async (
  request: MaterializeNotebookPromptInputRequest
): Promise<MaterializedNotebookPromptInput> => {
  const inputsRoot = await ensureInputDirectory(
    request.storageRoot,
    request.projectId,
    request.appSessionId
  )
  const materialized = (candidate: string, created: boolean): MaterializedNotebookPromptInput => ({
    promptInput: {
      sourceKind: request.input.sourceKind,
      inputFileVersionId: request.input.inputFileVersionId,
      filename: request.input.filename,
      notebookPath: posix.join(NOTEBOOK_INPUTS_DIR, candidate)
    },
    created,
    inputsRoot
  })
  const versionId =
    request.versionDistinctUploadPaths && request.input.sourceKind === 'upload-version'
      ? request.input.inputFileVersionId
      : undefined
  const name = toSafeUploadFilename(request.input.filename)
  const candidates = [
    inputFilename(name, request.input.checksum, false, versionId),
    inputFilename(name, request.input.checksum, true, versionId)
  ]

  for (const candidate of candidates) {
    const verifiedInputsRoot = await ensureInputDirectory(
      request.storageRoot,
      request.projectId,
      request.appSessionId
    )
    if (verifiedInputsRoot !== inputsRoot) {
      throw new Error('Notebook input path changed outside trusted Notebook storage.')
    }
    const destination = join(inputsRoot, candidate)
    if (
      await matchesInput(destination, request.input).catch((error) => {
        if (isMissingFileError(error)) return false
        throw error
      })
    ) {
      await chmod(destination, 0o444)
      return materialized(candidate, false)
    }
    const temporaryName = `.input-${randomUUID()}`
    const temporaryPath = join(inputsRoot, temporaryName)
    try {
      await request.copyContent(temporaryPath)
      if (!(await matchesInput(temporaryPath, request.input))) {
        throw new Error('Notebook input copy does not match its immutable Version.')
      }
      await chmod(temporaryPath, 0o444)
      if (
        (await ensureInputDirectory(
          request.storageRoot,
          request.projectId,
          request.appSessionId
        )) !== inputsRoot
      ) {
        throw new Error('Notebook input path changed outside trusted Notebook storage.')
      }
      publishNoReplace(await realpath(request.storageRoot), inputsRoot, temporaryName, candidate)
      return materialized(candidate, true)
    } catch (error) {
      if (!isFileExistsError(error)) throw error
      if (await matchesInput(destination, request.input)) {
        await chmod(destination, 0o444)
        return materialized(candidate, false)
      }
    } finally {
      await rm(temporaryPath, { force: true })
    }
  }

  throw new Error(`Notebook input path conflicts with another file: ${request.input.filename}`)
}

const materializeNotebookPromptInput = async (
  request: MaterializeNotebookPromptInputRequest
): Promise<NotebookPromptInput> => (await materializeNotebookPromptInputFile(request)).promptInput

const PROMPT_INPUT_NAME = /^[^/\\]+$/

// Removes a working copy published by a discarded preparation. It re-resolves the trusted inputs
// directory and deletes only the exact expected file whose bytes still match the immutable Version.
// Returns false and leaves the file in place when any identity check fails.
const removeNotebookPromptInput = async (request: {
  storageRoot: string
  projectId: string
  appSessionId: string
  notebookPath: string
  expectedInputsRoot: string
  input: Pick<NotebookRunInputFile, 'sizeBytes' | 'checksum'>
}): Promise<boolean> => {
  const name = request.notebookPath.startsWith(`${NOTEBOOK_INPUTS_DIR}/`)
    ? request.notebookPath.slice(NOTEBOOK_INPUTS_DIR.length + 1)
    : undefined
  if (!name || name === '.' || name === '..' || !PROMPT_INPUT_NAME.test(name)) return false
  const inputsRoot = await resolveTrustedDirectory(
    request.storageRoot,
    join(
      getNotebookDataRoot(request.storageRoot, request.projectId, request.appSessionId),
      NOTEBOOK_INPUTS_DIR
    ),
    false
  )
  if (!inputsRoot || inputsRoot !== request.expectedInputsRoot) return false
  const path = join(inputsRoot, name)
  if (dirname(path) !== inputsRoot) return false
  const state = await lstat(path).catch((error) => {
    if (isMissingFileError(error)) return undefined
    throw error
  })
  if (!state || !state.isFile() || state.isSymbolicLink()) return false
  if (state.size !== request.input.sizeBytes) return false
  if ((await sha256File(path)) !== request.input.checksum) return false
  await rm(path, { force: true })
  return true
}

export {
  deleteNotebookProjectPromptInputs,
  deleteNotebookSessionPromptInputs,
  inputVersionKey,
  legacyRecipeInputPath,
  materializeNotebookPromptInput,
  materializeNotebookPromptInputFile,
  notebookPromptInputPath,
  notebookPromptInputPaths,
  removeNotebookPromptInput
}
export type { MaterializedNotebookPromptInput }
