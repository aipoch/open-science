import { withSessionEnvironment, type ResolveSessionEnvironment } from './session-environment'
import { z } from 'zod'

import {
  NOTEBOOK_STATE_HISTORY_PAGE_LIMIT,
  notebookLanguageSchema,
  type AbortNotebookCodeCellRequest,
  type AppendNotebookCodeCellRequest,
  type BeginNotebookCodeCellRequest,
  type ExecuteNotebookCodeRequest,
  type ExecuteNotebookControlRequest,
  type ExecuteShellRequest,
  type FinishNotebookCodeCellRequest,
  type NotebookBackgroundRunLookupRequest,
  type NotebookRestartRequest,
  type NotebookSessionRequest,
  type NotebookSessionStateRequest,
  type RequestNotebookNetworkAccessRequest,
  type RunNotebookCellRequest
} from '../../shared/notebook'
import type {
  InstallRequest,
  InstallResult,
  ManageEnvironmentsRequest,
  ManageEnvironmentsResult
} from '../../shared/notebook-env'
import type { NotebookLanguage } from '../../shared/notebook-language-contract'
import { shellRuntimeBindingSchema } from './shell-runtime'
import type {
  NotebookExecutionIntent,
  NotebookExecutionOriginScope,
  NotebookExecutionIntentScope
} from './execution-intent'

const provenanceContextSchema = z
  .object({
    rootFrameId: z.string(),
    agentFrameId: z.string(),
    messageBranchId: z.string(),
    runtimeSegmentId: z.string(),
    promptMessageId: z.string(),
    originMessageId: z.string().optional()
  })
  .strict()

const registeredInputFileSchema = z
  .object({
    inputFileVersionId: z.string(),
    sourceKind: z.enum(['upload-version', 'artifact-version']),
    sourceFileId: z.string(),
    sourceVersionNumber: z.number().optional(),
    sourceCreatedAt: z.string().optional(),
    sourceProjectId: z.string(),
    sourceSessionId: z.string(),
    filename: z.string(),
    contentType: z.string().optional(),
    sizeBytes: z.number(),
    checksum: z.string(),
    storageKey: z.string(),
    association: z.enum(['turn-attached', 'resolver-accessed']),
    accessEvidence: z.enum(['resolver', 'file-evidence']).optional()
  })
  .strict()

const notebookSessionRequestSchema = z
  .object({
    projectId: z.string().optional(),
    sessionId: z.string(),
    workspaceCwd: z.string(),
    provenanceContext: provenanceContextSchema.optional(),
    executionInvocationId: z.string().optional(),
    rootExecutionId: z.string().optional(),
    registeredInputFiles: z.array(registeredInputFileSchema).optional(),
    historicalInputCandidates: z.array(registeredInputFileSchema).optional(),
    registeredHelperSkillIds: z.array(z.string()).optional(),
    inputRunLeaseId: z.string().optional(),
    delegatedWorkAttemptId: z.string().optional()
  })
  .strict()

const positiveTimeoutSchema = z.number().int().positive()
const runSourceSchema = z.enum(['agent', 'user'])
const runInputKindSchema = z.enum(['cell', 'terminal'])
const paginationSchema = {
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional()
}

const notebookLocalRpcRequestSchemas = {
  beginCodeCell: notebookSessionRequestSchema.extend({
    cellId: z.string().optional(),
    source: runSourceSchema.optional(),
    language: notebookLanguageSchema.optional(),
    environment: z.string().optional()
  }),
  appendCodeCell: notebookSessionRequestSchema.extend({
    writeId: z.string(),
    cellId: z.string(),
    delta: z.string()
  }),
  abortCodeCell: notebookSessionRequestSchema.extend({
    writeId: z.string(),
    cellId: z.string()
  }),
  finishCodeCell: notebookSessionRequestSchema.extend({
    writeId: z.string(),
    cellId: z.string()
  }),
  runCell: notebookSessionRequestSchema.extend({
    cellId: z.string(),
    timeoutMs: positiveTimeoutSchema.optional(),
    source: runSourceSchema.optional(),
    inputKind: runInputKindSchema.optional(),
    environment: z.string().optional()
  }),
  execute: notebookSessionRequestSchema.extend({
    code: z.string(),
    background: z.boolean().optional(),
    kernelSkillIds: z.array(z.string().min(1).max(128)).optional(),
    artifactVersionInputs: z.array(z.string().min(1).max(256)).max(64).optional(),
    timeoutMs: positiveTimeoutSchema.optional(),
    cellId: z.string().optional(),
    source: runSourceSchema.optional(),
    inputKind: runInputKindSchema.optional(),
    language: notebookLanguageSchema.optional(),
    environment: z.string().optional()
  }),
  getBackgroundRun: notebookSessionRequestSchema.extend({
    runId: z.string().min(1).optional(),
    submissionIdentity: z.string().min(1).optional(),
    agentFrameId: z.string().min(1).optional(),
    action: z.enum(['query', 'cancel']).optional()
  }),
  cancelBackgroundRun: notebookSessionRequestSchema.extend({
    runId: z.string().min(1).optional(),
    submissionIdentity: z.string().min(1).optional(),
    agentFrameId: z.string().min(1).optional(),
    action: z.enum(['query', 'cancel']).optional()
  }),
  executeControl: notebookSessionRequestSchema.extend({
    code: z.string(),
    background: z.boolean().optional(),
    timeoutMs: positiveTimeoutSchema.optional()
  }),
  executeShell: notebookSessionRequestSchema.extend({
    command: z.string(),
    background: z.boolean().optional(),
    timeoutMs: positiveTimeoutSchema.optional(),
    shellRuntime: shellRuntimeBindingSchema.optional()
  }),
  requestNetworkAccess: notebookSessionRequestSchema
    .extend({
      recordId: z.string().min(1).max(256),
      reason: z.string().trim().min(1).max(1_000)
    })
    .transform((request) => ({ ...request, hostname: '' })),
  state: notebookSessionRequestSchema.extend({
    runIds: z.array(z.string().min(1).max(256)).length(1).optional(),
    historyLimit: z.number().int().min(1).max(NOTEBOOK_STATE_HISTORY_PAGE_LIMIT).optional()
  }),
  restart: z.union([
    notebookSessionRequestSchema,
    notebookSessionRequestSchema.extend({ kernel: z.literal('repl') }),
    notebookSessionRequestSchema.extend({
      language: notebookLanguageSchema,
      environment: z.string().min(1)
    })
  ]),
  shutdown: notebookSessionRequestSchema,
  inspectPackages: notebookSessionRequestSchema.extend({
    language: notebookLanguageSchema,
    packages: z.array(z.string().min(1)).min(1)
  }),
  managePackages: notebookSessionRequestSchema.extend({
    expectedRuntimeId: z.string().min(1).optional(),
    language: notebookLanguageSchema,
    packages: z.array(z.string().min(1)).min(1),
    usePip: z.boolean().optional(),
    installer: z.enum(['biocmanager', 'github']).optional(),
    channels: z.array(z.string().min(1)).optional(),
    environment: z.string().optional(),
    operation: z.enum(['install', 'uninstall']).optional()
  }),
  manageEnvironments: z.discriminatedUnion('action', [
    notebookSessionRequestSchema.extend({
      action: z.literal('create'),
      language: notebookLanguageSchema,
      name: z.string(),
      packages: z.array(z.string().min(1)).optional(),
      ...paginationSchema
    }),
    notebookSessionRequestSchema.extend({ action: z.literal('list'), ...paginationSchema }),
    notebookSessionRequestSchema.extend({
      action: z.literal('remove'),
      name: z.string(),
      ...paginationSchema
    })
  ]),
  listRuntimes: notebookSessionRequestSchema.extend(paginationSchema),
  bindRuntime: notebookSessionRequestSchema.extend({
    language: notebookLanguageSchema,
    runtimeId: z.string().min(1)
  }),
  switchRuntime: notebookSessionRequestSchema.extend({
    language: notebookLanguageSchema,
    runtimeId: z.string().min(1)
  })
} as const

type NotebookLocalRpcRequestSchemas = typeof notebookLocalRpcRequestSchemas

const parseNotebookLocalRpcRequest = <Method extends keyof NotebookLocalRpcRequestSchemas>(
  method: Method,
  request: Record<string, unknown>
): z.output<NotebookLocalRpcRequestSchemas[Method]> => {
  const parsed = notebookLocalRpcRequestSchemas[method].safeParse(request)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue?.path.join('.') || 'params'
    throw new Error(
      `Invalid notebook RPC params for ${method}: ${path}: ${issue?.message ?? 'invalid value'}`
    )
  }
  if (method === 'requestNetworkAccess')
    return parsed.data as z.output<NotebookLocalRpcRequestSchemas[Method]>
  // The remaining schemas validate without coercion or defaults. Keep the established request identity so
  // runtime consumers and tests observe the same object the authenticated bridge enriched.
  return request as z.output<NotebookLocalRpcRequestSchemas[Method]>
}

type InspectPackagesRequest = NotebookSessionRequest & {
  language: NotebookLanguage
  packages: string[]
}

type NotebookRuntimeBindingRequest = NotebookSessionRequest & {
  language: NotebookLanguage
  runtimeId: string
}

type NotebookLocalRpcCapability = {
  createExecutionIntent?(scope: NotebookExecutionIntentScope): NotebookExecutionIntent
  currentExecutionIntent?(scope: NotebookExecutionIntentScope): NotebookExecutionIntent | undefined
  bindExecutionIntent?(scope: NotebookExecutionIntentScope, intent: NotebookExecutionIntent): void
  adoptExecutionIntentScope?(scope: NotebookExecutionIntentScope, sessionId: string): void
  rememberExecutionIntent?(
    scope: NotebookExecutionOriginScope,
    promptId: string,
    intent: NotebookExecutionIntent
  ): void
  resolveExecutionIntent?(
    scope: NotebookExecutionIntentScope,
    promptId: string
  ): NotebookExecutionIntent | undefined
  manualKernelTerminations?: (
    projectId: string,
    sessionId: string
  ) => import('../../shared/notebook-process-monitor').ManualKernelTermination[]
  beginCodeCell(request: BeginNotebookCodeCellRequest, signal?: AbortSignal): Promise<unknown>
  appendCodeCell(request: AppendNotebookCodeCellRequest): Promise<unknown>
  abortCodeCell(request: AbortNotebookCodeCellRequest): Promise<unknown>
  finishCodeCell(request: FinishNotebookCodeCellRequest): Promise<unknown>
  runCell(request: RunNotebookCellRequest, signal?: AbortSignal): Promise<unknown>
  execute(request: ExecuteNotebookCodeRequest, signal?: AbortSignal): Promise<unknown>
  executeBackground(request: ExecuteNotebookCodeRequest, signal?: AbortSignal): Promise<unknown>
  getBackgroundRun(
    request: NotebookBackgroundRunLookupRequest,
    observation?: Readonly<{ consumer: 'agent' }>
  ): Promise<unknown>
  cancelBackgroundRun(
    request: NotebookBackgroundRunLookupRequest,
    observation?: Readonly<{ consumer: 'agent' }>
  ): Promise<unknown>
  waitForBackgroundRun(runId: string): Promise<void>
  executeControlBackground(
    request: ExecuteNotebookControlRequest,
    signal?: AbortSignal
  ): Promise<unknown>
  executeControl(
    request: ExecuteNotebookControlRequest,
    signal?: AbortSignal,
    onExecutionSettled?: (error?: unknown) => void
  ): Promise<unknown>
  executeShell(
    request: ExecuteShellRequest,
    signal?: AbortSignal,
    onStopFailure?: (error: unknown) => void
  ): Promise<unknown>
  executeShellBackground(request: ExecuteShellRequest, signal?: AbortSignal): Promise<unknown>
  requestNetworkAccess(
    request: RequestNotebookNetworkAccessRequest,
    signal?: AbortSignal
  ): Promise<unknown>
  state(request: NotebookSessionStateRequest): Promise<unknown>
  restart(request: NotebookRestartRequest): Promise<unknown>
  shutdown(request: NotebookSessionRequest): Promise<unknown>
  inspectPackages(request: InspectPackagesRequest): Promise<unknown>
  managePackages(request: InstallRequest, signal?: AbortSignal): Promise<InstallResult>
  manageEnvironments(
    request: ManageEnvironmentsRequest,
    signal?: AbortSignal
  ): Promise<ManageEnvironmentsResult>
  listRuntimes(request: NotebookSessionRequest): Promise<unknown>
  bindRuntime(
    request: NotebookRuntimeBindingRequest,
    signal?: AbortSignal,
    admission?: Readonly<{ requireHostDecision: true }>
  ): Promise<unknown>
  switchRuntime(request: NotebookRuntimeBindingRequest, signal?: AbortSignal): Promise<unknown>
}

// Only the authenticated main-process bridge can mark a binding handoff. JSON fields cannot
// acquire this capability, and it remains distinct from Notebook execution authorization.
const runtimeBindingHostAdmissions = new WeakSet<object>()
const markRuntimeBindingHostAdmission = (request: Record<string, unknown>): void => {
  runtimeBindingHostAdmissions.add(request)
}

const NOTEBOOK_LOCAL_RPC_METHODS = [
  'beginCodeCell',
  'appendCodeCell',
  'abortCodeCell',
  'finishCodeCell',
  'runCell',
  'execute',
  'getBackgroundRun',
  'cancelBackgroundRun',
  'executeControl',
  'executeShell',
  'requestNetworkAccess',
  'state',
  'restart',
  'shutdown',
  'inspectPackages',
  'managePackages',
  'manageEnvironments',
  'listRuntimes',
  'bindRuntime',
  'switchRuntime'
] as const

type NotebookLocalRpcMethod = (typeof NOTEBOOK_LOCAL_RPC_METHODS)[number]
type NotebookLocalRpcHandler = (
  request: Record<string, unknown>,
  signal?: AbortSignal,
  onExecutionSettled?: (error?: unknown) => void
) => Promise<unknown>

const NOTEBOOK_LOCAL_RPC_METHOD_SET = new Set<string>(NOTEBOOK_LOCAL_RPC_METHODS)
const NOTEBOOK_INPUT_RUN_METHODS = new Set<NotebookLocalRpcMethod>([
  'runCell',
  'execute',
  'executeControl',
  'executeShell'
])

const isNotebookLocalRpcMethod = (method: unknown): method is NotebookLocalRpcMethod =>
  typeof method === 'string' && NOTEBOOK_LOCAL_RPC_METHOD_SET.has(method)

const opensNotebookInputRun = (method: unknown): method is NotebookLocalRpcMethod =>
  isNotebookLocalRpcMethod(method) && NOTEBOOK_INPUT_RUN_METHODS.has(method)

const assertSessionParams = (params: Record<string, unknown>): void => {
  if (typeof params.sessionId !== 'string' || typeof params.workspaceCwd !== 'string') {
    throw new Error('Notebook RPC params must include sessionId and workspaceCwd.')
  }
}

const toExecuteNotebookCodeRequest = (
  request: z.output<NotebookLocalRpcRequestSchemas['execute']>
): ExecuteNotebookCodeRequest => {
  const { kernelSkillIds, ...runtimeRequest } = request
  return {
    ...runtimeRequest,
    ...(kernelSkillIds ? { helperModules: kernelSkillIds } : {})
  }
}

const resolveNotebookLocalRpcHandler = (
  capability: NotebookLocalRpcCapability,
  method: string,
  params: Record<string, unknown>,
  resolveSessionEnv?: ResolveSessionEnvironment
): NotebookLocalRpcHandler => {
  assertSessionParams(params)

  if (!isNotebookLocalRpcMethod(method)) {
    throw new Error(`Unknown notebook RPC method: ${method}`)
  }
  parseNotebookLocalRpcRequest(method, params)

  switch (method) {
    case 'beginCodeCell':
      return (request, signal) =>
        capability.beginCodeCell(parseNotebookLocalRpcRequest('beginCodeCell', request), signal)
    case 'appendCodeCell':
      return (request) =>
        capability.appendCodeCell(parseNotebookLocalRpcRequest('appendCodeCell', request))
    case 'abortCodeCell':
      return (request) =>
        capability.abortCodeCell(parseNotebookLocalRpcRequest('abortCodeCell', request))
    case 'finishCodeCell':
      return (request) =>
        capability.finishCodeCell(parseNotebookLocalRpcRequest('finishCodeCell', request))
    case 'runCell':
      return (request, signal) =>
        capability.runCell(parseNotebookLocalRpcRequest('runCell', request), signal)
    case 'execute':
      return (request, signal) => {
        const parsed = parseNotebookLocalRpcRequest('execute', request)
        const runtimeRequest = toExecuteNotebookCodeRequest(parsed)
        return runtimeRequest.background
          ? capability.executeBackground(runtimeRequest, signal)
          : capability.execute(withSessionEnvironment(runtimeRequest, resolveSessionEnv), signal)
      }
    case 'executeControl':
      return (request, signal, onExecutionSettled) => {
        const parsed = parseNotebookLocalRpcRequest('executeControl', request)
        return parsed.background
          ? capability.executeControlBackground(parsed, signal)
          : capability.executeControl(
              withSessionEnvironment(parsed, resolveSessionEnv),
              signal,
              onExecutionSettled
            )
      }
    case 'getBackgroundRun':
      return (request) =>
        capability.getBackgroundRun(parseNotebookLocalRpcRequest('getBackgroundRun', request), {
          consumer: 'agent'
        })
    case 'cancelBackgroundRun':
      return (request) =>
        capability.cancelBackgroundRun(
          parseNotebookLocalRpcRequest('cancelBackgroundRun', request),
          { consumer: 'agent' }
        )
    case 'executeShell':
      return (request, signal, onStopFailure) => {
        const parsed = parseNotebookLocalRpcRequest('executeShell', request)
        return parsed.background
          ? capability.executeShellBackground(parsed, signal)
          : capability.executeShell(
              withSessionEnvironment(parsed, resolveSessionEnv),
              signal,
              onStopFailure
            )
      }
    case 'requestNetworkAccess':
      return (request, signal) =>
        capability.requestNetworkAccess(
          parseNotebookLocalRpcRequest('requestNetworkAccess', request),
          signal
        )
    case 'state':
      return (request) => capability.state(parseNotebookLocalRpcRequest('state', request))
    case 'restart':
      return (request) => capability.restart(parseNotebookLocalRpcRequest('restart', request))
    case 'shutdown':
      return (request) => capability.shutdown(parseNotebookLocalRpcRequest('shutdown', request))
    case 'inspectPackages':
      return (request) =>
        capability.inspectPackages(parseNotebookLocalRpcRequest('inspectPackages', request))
    case 'managePackages':
      return (request, signal) =>
        capability.managePackages(parseNotebookLocalRpcRequest('managePackages', request), signal)
    case 'manageEnvironments':
      return (request, signal) =>
        capability.manageEnvironments(
          parseNotebookLocalRpcRequest('manageEnvironments', request),
          signal
        )
    case 'listRuntimes':
      return (request) =>
        capability.listRuntimes(parseNotebookLocalRpcRequest('listRuntimes', request))
    case 'bindRuntime':
      return (request, signal) =>
        capability.bindRuntime(
          parseNotebookLocalRpcRequest('bindRuntime', request),
          signal,
          ...(runtimeBindingHostAdmissions.has(request)
            ? [{ requireHostDecision: true } as const]
            : [])
        )
    case 'switchRuntime':
      return (request, signal) =>
        capability.switchRuntime(parseNotebookLocalRpcRequest('switchRuntime', request), signal)
  }
}

export {
  isNotebookLocalRpcMethod,
  markRuntimeBindingHostAdmission,
  NOTEBOOK_LOCAL_RPC_METHODS,
  opensNotebookInputRun,
  resolveNotebookLocalRpcHandler
}
export type { NotebookLocalRpcCapability, NotebookLocalRpcHandler, NotebookLocalRpcMethod }
