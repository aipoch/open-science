import type {
  TaskNotebookOutputReference,
  TaskNotebookRunDetail,
  TaskNotebookRunListItem,
  TaskNotebookRunPage
} from '../../shared/task-api'
import type { NotebookRunRecord } from '../../shared/notebook'
import type { ReplayRunIndex } from '../../shared/replay'

export const NOTEBOOK_AGENT_RUN_PAGE_DEFAULT = 20
export const NOTEBOOK_AGENT_RUN_PAGE_MAX = 100
export const NOTEBOOK_AGENT_SCRIPT_LIMIT = 16 * 1024
export const NOTEBOOK_AGENT_TEXT_LIMIT = 32 * 1024

type Cursor = { branchId: string; startedAt: number; runId: string }

const encodeCursor = (cursor: Cursor): string =>
  Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')

const decodeCursor = (value: string, branchId: string): Cursor => {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      (parsed as { branchId?: unknown }).branchId !== branchId ||
      !Number.isFinite((parsed as { startedAt?: unknown }).startedAt) ||
      typeof (parsed as { runId?: unknown }).runId !== 'string' ||
      !(parsed as { runId: string }).runId
    )
      throw new Error('invalid cursor')
    return parsed as Cursor
  } catch {
    throw Object.assign(new Error('Notebook run cursor is invalid or expired.'), {
      code: 'notebook_run_cursor_stale'
    })
  }
}

const compareNewest = (
  left: Pick<ReplayRunIndex, 'startedAt' | 'runId'>,
  right: Pick<ReplayRunIndex, 'startedAt' | 'runId'>
): number => right.startedAt - left.startedAt || right.runId.localeCompare(left.runId)

const isBeforeCursor = (run: ReplayRunIndex, cursor: Cursor): boolean =>
  run.startedAt < cursor.startedAt ||
  (run.startedAt === cursor.startedAt && run.runId.localeCompare(cursor.runId) < 0)

export const projectNotebookRunIndex = (run: ReplayRunIndex): TaskNotebookRunListItem => ({
  runId: run.runId,
  cellId: run.cellId,
  source: run.source,
  kernelKind: run.kernelKind,
  status: run.status,
  startedAt: run.startedAt,
  ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
  ...(run.rootFrameId === undefined ? {} : { rootFrameId: run.rootFrameId }),
  ...(run.agentFrameId === undefined ? {} : { agentFrameId: run.agentFrameId }),
  ...(run.messageBranchId === undefined ? {} : { messageBranchId: run.messageBranchId }),
  ...(run.runtimeSegmentId === undefined ? {} : { runtimeSegmentId: run.runtimeSegmentId }),
  ...(run.promptMessageId === undefined ? {} : { promptMessageId: run.promptMessageId }),
  ...(run.truncated === undefined ? {} : { truncated: run.truncated }),
  ...(run.scriptCharacters === undefined ? {} : { scriptCharacters: run.scriptCharacters }),
  ...(run.detailBytes === undefined ? {} : { detailBytes: run.detailBytes }),
  ...(run.environmentUnavailable === undefined
    ? {}
    : { environmentUnavailable: run.environmentUnavailable }),
  ...(run.hasOutput === undefined ? {} : { hasOutput: run.hasOutput })
})

export const listNotebookRuns = (
  projectId: string,
  sessionId: string,
  branchId: string,
  runs: readonly ReplayRunIndex[],
  input: { cursor?: string; limit?: number } = {}
): TaskNotebookRunPage => {
  const limit = input.limit ?? NOTEBOOK_AGENT_RUN_PAGE_DEFAULT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > NOTEBOOK_AGENT_RUN_PAGE_MAX)
    throw Object.assign(new Error(`Notebook run limit must be 1-${NOTEBOOK_AGENT_RUN_PAGE_MAX}.`), {
      code: 'invalid_request'
    })
  const cursor = input.cursor ? decodeCursor(input.cursor, branchId) : undefined
  const filtered = runs
    .filter((run) => run.messageBranchId === undefined || run.messageBranchId === branchId)
    .sort(compareNewest)
  const visible = cursor ? filtered.filter((run) => isBeforeCursor(run, cursor)) : filtered
  const page = visible.slice(0, limit)
  const last = page.at(-1)
  return {
    projectId,
    sessionId,
    branchId,
    items: page.map(projectNotebookRunIndex),
    ...(last && visible.length > page.length
      ? { nextCursor: encodeCursor({ branchId, startedAt: last.startedAt, runId: last.runId }) }
      : {})
  }
}

const bounded = (value: string, limit: number): { value: string; truncated: boolean } => ({
  value: value.slice(0, limit),
  truncated: value.length > limit
})

export const projectNotebookRunDetail = (
  projectId: string,
  sessionId: string,
  branchId: string,
  run: Pick<
    NotebookRunRecord,
    | 'runId'
    | 'cellId'
    | 'source'
    | 'kernelKind'
    | 'status'
    | 'startedAt'
    | 'endedAt'
    | 'messageBranchId'
    | 'script'
    | 'text'
    | 'outputs'
    | 'truncated'
  >
): TaskNotebookRunDetail | undefined => {
  if (run.messageBranchId !== undefined && run.messageBranchId !== branchId) return undefined
  const script = bounded(run.script, NOTEBOOK_AGENT_SCRIPT_LIMIT)
  const stdout = bounded(run.text.stdout, NOTEBOOK_AGENT_TEXT_LIMIT)
  const stderr = bounded(run.text.stderr, NOTEBOOK_AGENT_TEXT_LIMIT)
  const traceback = bounded(run.text.traceback, NOTEBOOK_AGENT_TEXT_LIMIT)
  const outputReferences: TaskNotebookOutputReference[] = []
  let outputTruncated = false
  for (const [index, output] of run.outputs.entries()) {
    if (output.type === 'display') {
      const mimeTypes = Object.keys(output.data).filter((mime) => !mime.startsWith('image/'))
      const deferredImageTypes = Object.keys(output.data).filter((mime) =>
        mime.startsWith('image/')
      )
      outputReferences.push({
        index,
        type: output.type,
        ...(mimeTypes.length ? { mimeTypes } : {}),
        ...(deferredImageTypes.length ? { deferredImageTypes } : {})
      })
      continue
    }
    const truncated =
      ('text' in output && output.text.length > NOTEBOOK_AGENT_TEXT_LIMIT) ||
      JSON.stringify(output).length > NOTEBOOK_AGENT_TEXT_LIMIT
    outputReferences.push({
      index,
      type: output.type,
      ...(truncated ? { truncated: true } : {})
    })
    outputTruncated ||= truncated
  }
  return {
    projectId,
    sessionId,
    branchId,
    runId: run.runId,
    cellId: run.cellId,
    source: run.source,
    kernelKind: run.kernelKind,
    status: run.status,
    startedAt: run.startedAt,
    ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
    script: script.value,
    scriptTruncated: script.truncated,
    stdout: stdout.value,
    stderr: stderr.value,
    traceback: traceback.value,
    outputReferences,
    textTruncated: stdout.truncated || stderr.truncated || traceback.truncated,
    outputTruncated,
    ...(run.truncated === undefined ? {} : { truncated: run.truncated })
  }
}
