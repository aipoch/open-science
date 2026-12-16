import type { SubmitFindingsInput } from './tool-input-contract'
import {
  createSubmitFindingsInputSchema,
  createSubmitFindingsObjectSchema,
  reviewerArtifactReadInputSchema,
  REVIEW_SUBMISSION_TOOL_DESCRIPTION
} from './tool-input-contract'
export {
  reviewerArtifactReadInputSchema,
  submitFindingsBridgeInputSchema,
  submitFindingsInputSchema,
  type SubmitFindingsInput
} from './tool-input-contract'
// In-process MCP server that exposes scope-bounded evidence reads and `submit_findings` to the
// reviewer ACP session. It is the reviewer's only approved capability. Streamable HTTP remains the
// protocol. A Windows named pipe is used directly or through the stdio proxy, depending on the agent.
// The server is created per review run and shut down after the reviewer session disposes.
//
// v2 (issue 12): submit_findings now accepts a single `checks[]` array with status pass|warn|fail.
// The old `findings[]` + `summary` + `checks[]` split is gone. `summary` is rejected.
// A pass check without a locator is accepted; a warn/fail check requires a locator.

import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'

import { McpServer as ModelContextProtocolServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { installToolErrorRecovery } from '../../shared/tool-error-recovery'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { type CallToolRequest, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

import type { McpServer } from '@agentclientprotocol/sdk'

import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import {
  REVIEWER_MCP_SERVER_NAME,
  REVIEWER_MCP_TOOLS,
  type NewCheck,
  type TurnScope
} from '../../shared/reviewer'
import { toErrorMessage } from '../error-message'
import { listenForLocalRpc, localRpcServerLogFields } from '../local-rpc-transport'
import {
  LOCAL_RESOURCE_BUDGETS,
  ResourceBudgetExceededError,
  readBoundedJsonBody
} from '../resource-budget'
import { type ArtifactReadTargets } from './bounded-artifact-content'
import {
  toLimitedMediaArtifactMetadata,
  toMediaArtifactMetadata,
  type MediaArtifactMetadata,
  type ReviewLimitation,
  type ReviewerArtifactReadOptions,
  type ReviewerArtifactReadResult,
  type ReviewerHostServer
} from './host-sdk'
import { createReviewerMcpStdioProxyConfig } from './mcp-stdio-proxy'

const log = createLogger('reviewer:mcp')

type ReviewerEvidenceAccess = Pick<
  ReviewerHostServer,
  'readTurn' | 'queryExecutionLog' | 'fileRole'
> & {
  readArtifact: (
    id: string,
    options?: ReviewerArtifactReadOptions,
    signal?: AbortSignal
  ) => Promise<ReviewerArtifactReadResult>
}

export type ReviewerEvidenceAccessLedger = {
  turnRead: boolean
  allExecutionLogsRead: boolean
  executionLogActivityIds: ReadonlySet<string>
  artifactVersionIds?: ReadonlySet<string>
  artifactReads?: ReadonlyMap<string, ReviewerArtifactEvidenceCoverage>
}

export type ReviewerArtifactEvidenceCoverage = {
  role: 'work_product' | 'source_document'
  traceRead: boolean
  contentRead: boolean
  mediaRead: boolean
  partial: boolean
  requestedTargets: readonly ReviewerArtifactReadTarget[]
  actualTargets: readonly ArtifactReadTargets[]
  limitations: readonly ReviewLimitation[]
}

export type ReviewerArtifactReadTarget = ArtifactReadTargets & {
  offset?: number
  maxBytes?: number
  includePreview?: boolean
}

export type PersistedReviewerEvidenceCoverage = {
  turnRead: boolean
  allExecutionLogsRead: boolean
  executionLogActivityIds: string[]
  artifactReads: Array<
    ReviewerArtifactEvidenceCoverage & {
      versionId: string
    }
  >
  truncation?: {
    kind: 'coverage-truncated'
    omittedArtifactReads: number
    omittedExecutionLogActivityIds: number
    omittedRequestedTargets: number
    omittedActualTargets: number
    omittedLimitations: number
  }
}

export const serializeReviewerEvidenceCoverage = (
  coverage: ReviewerEvidenceAccessLedger
): PersistedReviewerEvidenceCoverage => ({
  turnRead: coverage.turnRead,
  allExecutionLogsRead: coverage.allExecutionLogsRead,
  executionLogActivityIds: [...coverage.executionLogActivityIds],
  artifactReads: [
    ...(coverage.artifactReads ?? new Map<string, ReviewerArtifactEvidenceCoverage>())
  ].map(([versionId, read]) => ({
    versionId,
    ...read,
    requestedTargets: read.requestedTargets.map((target) => ({ ...target })),
    actualTargets: read.actualTargets.map((target) => ({ ...target })),
    limitations: read.limitations.map((limitation) => ({ ...limitation }))
  }))
})

const normalizeRequestedTarget = (
  input: Omit<ReviewerArtifactReadOptions, 'view'>
): ReviewerArtifactReadTarget | undefined => {
  const target: ReviewerArtifactReadTarget = {
    ...(input.offset === undefined ? {} : { offset: input.offset }),
    ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
    ...(input.pages === undefined ? {} : { pages: [...new Set(input.pages)] }),
    ...(input.sheet === undefined ? {} : { sheet: input.sheet }),
    ...(input.rowStart === undefined ? {} : { rowStart: input.rowStart }),
    ...(input.rowEnd === undefined ? {} : { rowEnd: input.rowEnd }),
    ...(input.columns === undefined
      ? {}
      : { columns: [...new Set(input.columns.map((column) => column.toUpperCase()))] }),
    ...(input.includePreview === undefined ? {} : { includePreview: input.includePreview })
  }
  return Object.keys(target).length > 0 ? target : undefined
}

const limitationForReadError = (error: unknown, id: string): ReviewLimitation => {
  const detail = toErrorMessage(error)
  const normalized = detail.toLowerCase()
  return {
    kind:
      error instanceof ResourceBudgetExceededError
        ? 'budget-exhausted'
        : normalized.includes('checksum mismatch')
          ? 'checksum-mismatch'
          : normalized.includes('corrupt') || normalized.includes('could not be parsed')
            ? 'corrupt-content'
            : normalized.includes('unsupported')
              ? 'unsupported-format'
              : 'content-missing',
    subjectId: id,
    detail
  }
}

class SubmissionValidationError extends Error {
  constructor(
    message: string,
    readonly feedback: string
  ) {
    super(message)
  }
}

const requireCheckBlock = (
  scope: TurnScope,
  blockIndex: number,
  checkIndex: number
): TurnScope['blocks'][number] => {
  const block = scope.blocks.find((entry) => entry.blockIndex === blockIndex)
  if (block) return block

  throw new SubmissionValidationError(
    `Block ${blockIndex} is not in the turn scope.`,
    `checks[${checkIndex}].locator points outside the audited turn. Use read_turn to find the block and copy its blockIndex and contentHash.`
  )
}

export const validateReviewerEvidenceAccess = (
  checks: SubmitFindingsInput['checks'],
  scope: TurnScope,
  access: ReviewerEvidenceAccessLedger
): void => {
  if (!access.turnRead) {
    throw new SubmissionValidationError(
      'Reviewer must read the frozen turn before submitting checks.',
      'You must read the frozen turn with read_turn before submitting checks.'
    )
  }

  for (const [index, check] of checks.entries()) {
    if (check.locator) {
      const block = requireCheckBlock(scope, check.locator.blockRef.blockIndex, index)
      if (
        block.kind === 'activity' &&
        !access.allExecutionLogsRead &&
        !access.executionLogActivityIds.has(block.sourceId)
      ) {
        throw new SubmissionValidationError(
          `Execution log for activity ${block.sourceId} was not read before submitting its check.`,
          `checks[${index}] cites activity ${block.sourceId}. Use query_execution_log to read that activity, then submit the corrected checks.`
        )
      }
    }

    const versionId = check.artifactVersionId
    if (!versionId) continue
    const field = `checks[${index}].artifactVersionId`
    const isSourceDocument = scope.sourceDocumentVersionIds?.includes(versionId)
    if (!isSourceDocument && !scope.artifactVersionIds.includes(versionId)) {
      throw new SubmissionValidationError(
        `Artifact Version ${versionId} is outside the review scope.`,
        `${field} is outside the audited turn. Use read_turn and read_artifact to find the exact version ID of a work product, or omit the field.`
      )
    }
    const wasRead =
      access.artifactVersionIds?.has(versionId) || access.artifactReads?.has(versionId)
    if (isSourceDocument || access.artifactReads?.get(versionId)?.role === 'source_document') {
      const readInstruction = wasRead
        ? ''
        : `Use read_artifact with ${versionId} to read it first. `
      throw new SubmissionValidationError(
        `Source Document Version ${versionId} must be cited in evidence, not persisted as artifactVersionId.`,
        `${field} refers to Source Document Version ${versionId}. ${readInstruction}Cite it in checks[${index}].evidence and omit artifactVersionId for that source document.`
      )
    }
    if (!wasRead) {
      throw new SubmissionValidationError(
        `Artifact Version ${versionId} was not read before submitting its check.`,
        `${field} refers to unread version ${versionId}. Use read_artifact with that version ID before submitting the check.`
      )
    }
  }
}

const schemaValidationFeedback = (error: z.ZodError): string =>
  error.issues
    .slice(0, 3)
    .map((issue) => {
      const field =
        issue.path
          .map((part) => (typeof part === 'number' ? `[${part}]` : `.${String(part)}`))
          .join('')
          .replace(/^\./, '') || 'submission'
      if (issue.code === 'unrecognized_keys') return 'Submit only the checks field.'
      if (issue.code === 'invalid_union') {
        return `${field} must use status pass, warn, or fail and the fields required by that status.`
      }
      if (issue.code === 'too_big' || issue.code === 'too_small' || issue.code === 'custom') {
        return `${field}: ${issue.message}`
      }
      return `${field} is missing or invalid. Use the definition of submit_findings to correct it.`
    })
    .join(' ')

// The reviewer-supplied report (v3: no reasoning — captured from action stream instead).
export type SubmitFindingsReport = Record<string, never>

type ReviewerMcpServerOptions = {
  command?: string
  entryPath?: string
  transport?: 'tcp' | 'pipe'
  requestBytes?: number
  supportsImageInput?: boolean | (() => boolean)
  reviewId?: string
  canAcceptSubmission?: () => boolean
}

// Maps model-submitted checks onto the turn scope, enforcing the single-sourcing contract
// (design.md:114): for checks that carry a locator, the model supplies only blockIndex as the
// pointer; the block is resolved from scope.blocks, out-of-scope indices are rejected, its identity
// is reconstructed from the frozen scope, and the supplied contentHash must match that frozen block.
// Pass checks without a locator are accepted as-is.
export const mapChecksToScope = (
  checks: SubmitFindingsInput['checks'],
  scope: TurnScope
): NewCheck[] =>
  checks.map((c, i) => {
    if (!c.locator) {
      // Pass check without a locator — accept as-is.
      return {
        status: c.status,
        claim: c.claim,
        evidence: c.evidence,
        sourceFindingId: c.sourceFindingId,
        locator: undefined,
        artifactVersionId: c.artifactVersionId,
        sortIndex: i
      }
    }

    const { blockIndex } = c.locator.blockRef
    const block = requireCheckBlock(scope, blockIndex, i)
    if (c.locator.contentHash !== block.contentHash) {
      throw new SubmissionValidationError(
        `Locator content hash does not match frozen block ${blockIndex}: ${c.locator.contentHash}`,
        `checks[${i}].locator does not match frozen block ${blockIndex}. Copy blockIndex and contentHash from that same read_turn block.`
      )
    }

    // Reconstruct the blockRef id from the block itself so a hallucinated/stale id can't be stored.
    const blockRef =
      block.kind === 'message'
        ? { messageId: block.sourceId, blockIndex }
        : { activityId: block.sourceId, blockIndex }

    return {
      status: c.status,
      claim: c.claim,
      evidence: c.evidence,
      sourceFindingId: c.sourceFindingId,
      locator: { blockRef, contentHash: block.contentHash },
      artifactVersionId: c.artifactVersionId,
      sortIndex: i
    }
  })

/**
 * @deprecated Use mapChecksToScope
 */
export const mapFindingsToScope = mapChecksToScope

// Called by the MCP server when the reviewer calls submit_findings.
export type SubmitFindingsHandler = (
  checks: NewCheck[],
  scope: TurnScope,
  report: SubmitFindingsReport
) => Promise<void>

// The per-run reviewer MCP server: exposes submit_findings and starts/stops with the review.
export class ReviewerMcpServer {
  private readonly httpServer: ReturnType<typeof createServer>
  private readonly connections = new Set<Socket>()
  private readonly token: string
  private _endpoint: string | undefined
  private _socketPath: string | undefined
  private readonly transports = new Map<string, StreamableHTTPServerTransport>()
  private readonly trackedFindingIds: ReadonlySet<string>
  private readonly evidenceAccess = {
    turnRead: false,
    allExecutionLogsRead: false,
    executionLogActivityIds: new Set<string>(),
    artifactReads: new Map<string, ReviewerArtifactEvidenceCoverage>()
  }
  private readonly toolDiscovery = Promise.withResolvers<void>()
  private readonly submissionClosed = Promise.withResolvers<void>()
  private submissionsClosed = false
  private submissionInFlight?: Promise<CallToolResult>
  private resolvedChecks?: NewCheck[]
  private lastSubmissionFeedback?: string

  constructor(
    private readonly scope: TurnScope,
    private readonly onSubmitFindings: SubmitFindingsHandler,
    private readonly evidence: ReviewerEvidenceAccess | undefined,
    private readonly mode: 'initial' | 'tracked',
    trackedFindingIds: readonly string[] = [],
    private readonly options: ReviewerMcpServerOptions = {}
  ) {
    this.trackedFindingIds = new Set(trackedFindingIds)
    this.token = randomUUID()
    this.httpServer = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((error) => {
        log.error('reviewer MCP request failed', { error })
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Internal reviewer request failure.' }))
        } else {
          res.destroy(error instanceof Error ? error : undefined)
        }
      })
    })
    this.httpServer.on('connection', (socket) => {
      this.connections.add(socket)
      socket.once('close', () => this.connections.delete(socket))
    })
  }

  // Starts the MCP server on loopback TCP or a Windows named pipe.
  async start(): Promise<{ endpoint: string; token: string }> {
    const connection = await listenForLocalRpc(this.httpServer, {
      name: 'reviewer-mcp',
      transport:
        this.options.transport ??
        (this.options.command && this.options.entryPath ? undefined : 'tcp')
    })
    this._endpoint = `${connection.endpoint}/mcp`
    this._socketPath = connection.socketPath

    log.info('reviewer MCP server started', localRpcServerLogFields(this.httpServer))

    return { endpoint: this._endpoint, token: this.token }
  }

  // Stops the HTTP server; called after the reviewer session is disposed.
  async stop(): Promise<void> {
    this.closeSubmissions()
    const connection = localRpcServerLogFields(this.httpServer)
    log.info('reviewer MCP server stopping', connection)
    for (const transport of this.transports.values()) {
      await transport.close().catch(() => undefined)
    }
    this.transports.clear()

    await new Promise<void>((resolve) => {
      this.httpServer.close(() => resolve())
      // An HTTP client can preconnect after closing its SSE stream. Node can wait for the
      // peer's idle timeout on these sockets. Let any request that sent bytes drain normally.
      for (const socket of this.connections) {
        if (socket.bytesRead === 0) socket.destroy()
      }
    })

    log.info('reviewer MCP server stopped', {
      ...connection,
      listening: this.httpServer.listening
    })
  }

  get pendingSubmission(): Promise<CallToolResult> | undefined {
    return this.submissionInFlight
  }

  get acceptedChecks(): NewCheck[] | undefined {
    return this.resolvedChecks
  }

  get toolsListed(): Promise<void> {
    return this.toolDiscovery.promise
  }

  get submissionFeedback(): string | undefined {
    return this.lastSubmissionFeedback
  }

  closeSubmissions(): void {
    this.submissionsClosed = true
    this.submissionClosed.resolve()
  }

  get evidenceCoverage(): ReviewerEvidenceAccessLedger {
    return {
      turnRead: this.evidenceAccess.turnRead,
      allExecutionLogsRead: this.evidenceAccess.allExecutionLogsRead,
      executionLogActivityIds: new Set(this.evidenceAccess.executionLogActivityIds),
      artifactReads: new Map(
        [...this.evidenceAccess.artifactReads].map(([id, coverage]) => [
          id,
          {
            ...coverage,
            requestedTargets: coverage.requestedTargets.map((target) => ({
              ...target,
              ...(target.pages ? { pages: [...target.pages] } : {}),
              ...(target.columns ? { columns: [...target.columns] } : {})
            })),
            actualTargets: coverage.actualTargets.map((target) => ({
              ...target,
              ...(target.pages ? { pages: [...target.pages] } : {}),
              ...(target.columns ? { columns: [...target.columns] } : {})
            })),
            limitations: coverage.limitations.map((limitation) => ({ ...limitation }))
          }
        ])
      )
    }
  }

  // Describes the listener to the Reviewer session owner, which adapts it to the selected backend.
  toAcpMcpServerConfig(): McpServer {
    if (!this._endpoint) throw new Error('ReviewerMcpServer not started')

    if (this._socketPath) {
      if (!this.options.command || !this.options.entryPath) {
        throw new Error('Reviewer MCP stdio proxy launch is not configured.')
      }
      return createReviewerMcpStdioProxyConfig({
        command: this.options.command,
        entryPath: this.options.entryPath,
        socketPath: this._socketPath,
        token: this.token
      })
    }

    return {
      type: 'http' as const,
      name: REVIEWER_MCP_SERVER_NAME,
      url: this._endpoint,
      headers: [{ name: 'authorization', value: `Bearer ${this.token}` }]
    }
  }

  private buildMcpServer(): ModelContextProtocolServer {
    const server = installToolErrorRecovery(
      new ModelContextProtocolServer({ name: REVIEWER_MCP_SERVER_NAME, version: '1.0.0' })
    )

    const trackedCheckAllowance = this.trackedFindingIds.size
    const submitFindingsObjectSchema = createSubmitFindingsObjectSchema(
      this.mode,
      trackedCheckAllowance
    )
    const submitFindingsInputSchema = createSubmitFindingsInputSchema(
      this.mode,
      trackedCheckAllowance
    )

    // Own submit validation before the SDK strips unknown fields or returns generic retry guidance.
    // Register the same schema for tools/list and leave all other calls to the SDK.
    const invokeSubmit = (input: unknown): CallToolResult | Promise<CallToolResult> =>
      this.submitFindings(input, submitFindingsInputSchema)
    const setRequestHandler = server.server.setRequestHandler.bind(server.server)
    server.server.setRequestHandler = (schema, handler) =>
      setRequestHandler(schema, (request, extra) => {
        const call = request as Partial<CallToolRequest>
        if (call.method === 'tools/call' && call.params) {
          const { name, arguments: input } = call.params
          if (name === REVIEWER_MCP_TOOLS.submitFindings) return invokeSubmit(input)
        }
        return handler(request, extra)
      })

    const evidence = this.evidence
    if (evidence) {
      server.registerTool(
        REVIEWER_MCP_TOOLS.readTurn,
        {
          title: 'Read audited turn',
          description:
            'Return the ordered message and tool-activity blocks in the audited turn. The server ' +
            'enforces the turn scope; no other conversation data is available.',
          inputSchema: {}
        },
        async () => {
          const turn = evidence.readTurn()
          this.evidenceAccess.turnRead = true
          return { content: [{ type: 'text', text: JSON.stringify(turn) }] }
        }
      )

      server.registerTool(
        REVIEWER_MCP_TOOLS.queryExecutionLog,
        {
          title: 'Read audited execution log',
          description:
            'Return tool input, output, terminal output, and exit codes for activities in the ' +
            'audited turn. An out-of-scope activity id is rejected.',
          inputSchema: {
            activityId: z.string().optional().describe('Optional in-scope activity id')
          }
        },
        async ({ activityId }) => {
          try {
            const executionLog = evidence.queryExecutionLog(activityId)
            if (activityId) this.evidenceAccess.executionLogActivityIds.add(activityId)
            else this.evidenceAccess.allExecutionLogsRead = true
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(executionLog)
                }
              ]
            }
          } catch (error) {
            return this.toolError(error)
          }
        }
      )

      server.registerTool(
        REVIEWER_MCP_TOOLS.readArtifact,
        {
          title: 'Read audited file Version',
          description:
            'Read one Work Product or trusted Source Document Version admitted by host provenance ' +
            '(never by filename, contents, or Agent prose). Every result identifies its trusted role. ' +
            'Use view=trace for execution, ' +
            'generation, saving, method, producer, input, and existence claims; trace never returns ' +
            'final file bytes. A Source Document trace reports immutable version origin and scope ' +
            'reason without requiring producer code. Use view=content only for an existing content, presentation, visual, ' +
            'or concrete value claim, never merely to prove that a binary file exists. When view is ' +
            'omitted it remains content for compatibility. Complete CSV/TSV data is returned by ' +
            'column; paged CSV/TSV is returned as raw UTF-8 byte windows so record and quoting ' +
            'semantics are not corrupted. XLSX accepts exact sheet, 1-based row, and column-letter ' +
            'targets; PDF/DOCX pages and PPTX slides use exact 1-based pages. DOCX pages come from ' +
            'the rendered preview rather than manual page breaks. Set includePreview for bounded ' +
            'page/slide image blocks when text alone cannot verify a visual claim. For source ' +
            'attributions, request only the cited or current-Turn-used fields, rows, pages, or slides. ' +
            'Structured responses ' +
            'record the actual targets returned. partial=true means the response omits the rest of ' +
            'the file and is sufficient when those targets fully cover the claim; do not create a ' +
            'warning for that. Limitations distinguish target truncation, corrupt content, unsupported ' +
            'formats, and budget exhaustion. PNG/JPEG/GIF/WebP content is returned as bounded MCP ' +
            'image content, never base64 JSON text. If this Reviewer cannot accept images, the read ' +
            'returns an unsupported-model-capability limitation; that limits Coverage and is not a ' +
            'finding. For byte windows, continue from nextOffset while ' +
            'the review budget remains. An out-of-scope ' +
            'file Version id is rejected.',
          inputSchema: reviewerArtifactReadInputSchema
        },
        async (
          { id, view, offset, maxBytes, pages, sheet, rowStart, rowEnd, columns, includePreview },
          extra
        ) => {
          let trustedRole: ReviewerArtifactEvidenceCoverage['role']
          try {
            trustedRole = evidence.fileRole(id)
          } catch (error) {
            return this.toolError(error)
          }
          const prior = this.evidenceAccess.artifactReads.get(id) ?? {
            role: trustedRole,
            traceRead: false,
            contentRead: false,
            mediaRead: false,
            partial: false,
            requestedTargets: [],
            actualTargets: [],
            limitations: []
          }
          const requestedTarget = normalizeRequestedTarget({
            offset,
            maxBytes,
            pages,
            sheet,
            rowStart,
            rowEnd,
            columns,
            includePreview
          })
          const attempted = {
            ...prior,
            role: trustedRole,
            traceRead: prior.traceRead || view === 'trace',
            contentRead: prior.contentRead || view !== 'trace',
            requestedTargets: requestedTarget
              ? [...prior.requestedTargets, requestedTarget]
              : prior.requestedTargets
          }
          this.evidenceAccess.artifactReads.set(id, attempted)
          try {
            const artifact = await evidence.readArtifact(
              id,
              {
                view,
                offset,
                maxBytes,
                pages,
                sheet,
                rowStart,
                rowEnd,
                columns,
                includePreview
              },
              extra.signal
            )
            if ('role' in artifact && artifact.role !== trustedRole) {
              throw new Error(
                `Trusted file role mismatch for Version ${id}: expected ${trustedRole}, got ${artifact.role}.`
              )
            }
            let limitations =
              'limitations' in artifact
                ? artifact.limitations.map((limitation) => ({ ...limitation }))
                : []
            const isMedia = 'kind' in artifact && artifact.kind === 'media'
            const media = 'media' in artifact ? artifact.media : undefined
            const supportsImageInput =
              typeof this.options.supportsImageInput === 'function'
                ? this.options.supportsImageInput()
                : this.options.supportsImageInput === true
            const mediaDelivered =
              isMedia && artifact.delivery === 'delivered' && supportsImageInput
            const hasImageContent = isMedia || (media?.length ?? 0) > 0
            if (
              hasImageContent &&
              !supportsImageInput &&
              !limitations.some(({ kind }) => kind === 'unsupported-model-capability')
            ) {
              limitations = [
                ...limitations,
                {
                  kind: 'unsupported-model-capability' as const,
                  subjectId: id,
                  detail: 'The active Reviewer model does not accept image content.'
                }
              ]
            }
            const partial =
              ('partial' in artifact && artifact.partial === true) ||
              ('truncated' in artifact && artifact.truncated === true) ||
              limitations.some(
                (limitation) =>
                  limitation.kind === 'truncated' ||
                  limitation.kind === 'budget-exhausted' ||
                  limitation.kind === 'unsupported-model-capability'
              )
            this.evidenceAccess.artifactReads.set(id, {
              role: trustedRole,
              traceRead: attempted.traceRead,
              contentRead: attempted.contentRead,
              mediaRead:
                attempted.mediaRead ||
                mediaDelivered ||
                (supportsImageInput && (media?.length ?? 0) > 0),
              partial: attempted.partial || partial,
              requestedTargets: attempted.requestedTargets,
              actualTargets:
                'targets' in artifact
                  ? [...attempted.actualTargets, { ...(artifact.targets as ArtifactReadTargets) }]
                  : attempted.actualTargets,
              limitations: [...attempted.limitations, ...limitations]
            })
            if (isMedia) {
              // Explicitly sever bytes before constructing JSON text. Base64 is allowed only in
              // the MCP image block, never in the metadata response or an error path.
              const { data: detachedData, ...withoutData } = artifact as MediaArtifactMetadata & {
                data?: Buffer
              }
              const mediaData = artifact.delivery === 'delivered' ? detachedData : undefined
              const byteFreeMedia = withoutData as MediaArtifactMetadata
              const metadata = mediaDelivered
                ? toMediaArtifactMetadata(byteFreeMedia)
                : toLimitedMediaArtifactMetadata(byteFreeMedia, limitations)
              return {
                content: [
                  { type: 'text' as const, text: JSON.stringify(metadata) },
                  ...(mediaDelivered
                    ? [
                        {
                          type: 'image' as const,
                          data: mediaData!.toString('base64'),
                          mimeType: artifact.mimeType
                        }
                      ]
                    : [])
                ]
              }
            }
            const textArtifact = media
              ? {
                  ...artifact,
                  media: media.map(({ pageNumber, mimeType }) => ({ pageNumber, mimeType })),
                  limitations
                }
              : 'limitations' in artifact
                ? { ...artifact, limitations }
                : artifact
            return {
              content: [
                { type: 'text' as const, text: JSON.stringify(textArtifact) },
                ...(supportsImageInput ? (media ?? []) : []).map(({ data, mimeType }) => ({
                  type: 'image' as const,
                  data,
                  mimeType
                }))
              ]
            }
          } catch (error) {
            const failed = this.evidenceAccess.artifactReads.get(id) ?? attempted
            this.evidenceAccess.artifactReads.set(id, {
              ...failed,
              partial: true,
              limitations: [...failed.limitations, limitationForReadError(error, id)]
            })
            return this.toolError(error)
          }
        }
      )
    }

    server.registerTool(
      REVIEWER_MCP_TOOLS.submitFindings,
      {
        title: 'Submit review checks',
        description:
          REVIEW_SUBMISSION_TOOL_DESCRIPTION +
          (this.mode === 'initial'
            ? 'For an initial review, submit an empty checks array only when the frozen turn ' +
              'contains no checkable claims. '
            : 'Disposition every tracked check; an empty checks array is invalid. ') +
          'Each check has status (pass/warn/fail), claim, and evidence.',
        inputSchema: submitFindingsObjectSchema
      },
      invokeSubmit
    )

    return server
  }

  private submitFindings(
    input: unknown,
    schema: z.ZodType<SubmitFindingsInput>
  ): CallToolResult | Promise<CallToolResult> {
    if (this.resolvedChecks) {
      return this.toolError('A review submission was already accepted.')
    }
    if (this.submissionInFlight) {
      return this.toolError('A review submission is still being processed.')
    }
    if (!this.canAcceptSubmission()) {
      return this.toolError('This review is no longer accepting submissions.')
    }

    const parsed = schema.safeParse(input)
    if (!parsed.success) {
      return this.submissionValidationError(parsed.error, schemaValidationFeedback(parsed.error))
    }

    // Initial reviews never create tracked dispositions. Ignore an extra sourceFindingId there
    // and keep the re-review allowlist strict.
    const checks =
      this.mode === 'initial'
        ? parsed.data.checks.map((check) => {
            const sanitized = { ...check }
            delete sanitized.sourceFindingId
            return sanitized
          })
        : parsed.data.checks

    let newChecks: NewCheck[]
    try {
      this.validateTrackedDispositions(checks)
      validateReviewerEvidenceAccess(checks, this.scope, this.evidenceAccess)
      newChecks = mapChecksToScope(checks, this.scope)
    } catch (error) {
      if (error instanceof SubmissionValidationError) {
        return this.submissionValidationError(error, error.feedback)
      }
      log.error('submit_findings failed unexpectedly', {
        reviewId: this.options.reviewId,
        ...errorLogFields(error)
      })
      return this.toolError('Review submission could not be processed.')
    }

    // Claim the in-flight slot before the async handler can run. Only a completed, authorized
    // handler transitions to accepted, and the slot is released on failure.
    const handling = Promise.resolve().then(() => this.onSubmitFindings(newChecks, this.scope, {}))
    this.submissionInFlight = Promise.race([handling, this.submissionClosed.promise])
      .then(() => {
        if (!this.canAcceptSubmission()) {
          return this.toolError('This review is no longer accepting submissions.')
        }
        this.resolvedChecks = newChecks
        this.lastSubmissionFeedback = undefined
        log.info('submit_findings accepted', {
          reviewId: this.options.reviewId,
          count: newChecks.length
        })
        return { content: [{ type: 'text' as const, text: 'Review checks accepted.' }] }
      })
      .catch((error) => {
        log.error('submit_findings handler failed', {
          reviewId: this.options.reviewId,
          ...errorLogFields(error)
        })
        return this.toolError('Review submission could not be processed.')
      })
      .finally(() => {
        this.submissionInFlight = undefined
      })

    return this.submissionInFlight
  }

  private canAcceptSubmission(): boolean {
    return !this.submissionsClosed && (this.options.canAcceptSubmission?.() ?? true)
  }

  // A fix-loop re-review must disposition every original finding by stable database id exactly once.
  private validateTrackedDispositions(checks: SubmitFindingsInput['checks']): void {
    const supplied = new Set<string>()

    for (const [index, check] of checks.entries()) {
      const id = check.sourceFindingId
      if (!id) continue
      if (!this.trackedFindingIds.has(id)) {
        throw new SubmissionValidationError(
          `Unknown sourceFindingId ${JSON.stringify(id)}.`,
          `Unknown sourceFindingId at checks[${index}].sourceFindingId. Copy an ID from the review request or omit the field for a new finding.`
        )
      }
      if (supplied.has(id)) {
        throw new SubmissionValidationError(
          `Duplicate disposition for sourceFindingId ${JSON.stringify(id)}.`,
          `Duplicate disposition at checks[${index}].sourceFindingId. Submit one check for ${id}.`
        )
      }
      supplied.add(id)
    }

    const missing = [...this.trackedFindingIds].filter((id) => !supplied.has(id))
    if (missing.length > 0) {
      const shown = missing.slice(0, 5).join(', ')
      throw new SubmissionValidationError(
        `Missing disposition for tracked Review Check id(s): ${missing.join(', ')}.`,
        `Missing disposition for tracked Review Check ID(s): ${shown}${missing.length > 5 ? ', and others listed in the review request' : ''}. Submit one check for each tracked ID.`
      )
    }
  }

  private toolError(error: unknown): {
    content: Array<{ type: 'text'; text: string }>
    isError: true
  } {
    const message = toErrorMessage(error)
    return { content: [{ type: 'text', text: message }], isError: true }
  }

  private submissionValidationError(error: unknown, feedback: string): CallToolResult {
    this.lastSubmissionFeedback = feedback
    log.warn('submit_findings validation failed', {
      reviewId: this.options.reviewId,
      feedback,
      ...errorLogFields(error)
    })
    return this.toolError(
      `Validation error: ${feedback}\nCorrect the indicated fields and call submit_findings again.`
    )
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Verify bearer token.
    const authHeader = req.headers['authorization'] ?? ''
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''

    if (bearer !== this.token) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }

    let parsedBody: unknown
    if (req.method === 'POST') {
      try {
        parsedBody = await readBoundedJsonBody(
          req,
          this.options.requestBytes ?? LOCAL_RESOURCE_BUDGETS.requestBytes,
          { emptyValue: undefined }
        )
      } catch (error) {
        const exceeded = error instanceof ResourceBudgetExceededError
        if (exceeded) {
          res.shouldKeepAlive = false
          res.setHeader('connection', 'close')
          res.once('finish', () => req.destroy())
        }
        res.writeHead(exceeded ? 413 : 400, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: exceeded ? 'Request body exceeds the size limit.' : 'Invalid JSON body'
          })
        )
        return
      }
    }

    const sessionId = req.headers['mcp-session-id'] as string | undefined

    let transport: StreamableHTTPServerTransport

    const existingTransport = sessionId ? this.transports.get(sessionId) : undefined
    if (existingTransport) {
      // Established session: every follow-up request (POST messages, GET SSE stream, DELETE) carries
      // the mcp-session-id, so reuse its transport. Crucially the GET that opens the SSE stream lands
      // here — connecting a second transport to the shared McpServer would throw "Already connected".
      transport = existingTransport
    } else if (!sessionId && req.method === 'POST') {
      // The initialize request is the only one without a session id: create the transport, register it
      // as soon as the session id is assigned, and connect the McpServer to it exactly once.
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          this.transports.set(id, transport)
        }
      })
      transport.onclose = () => {
        if (transport.sessionId) this.transports.delete(transport.sessionId)
      }
      // A JSON-RPC error can also return HTTP 200. Only a sent catalog containing
      // this review's submission tool can unblock the first prompt.
      const send = transport.send.bind(transport)
      transport.send = async (message, options) => {
        await send(message, options)
        if (
          'result' in message &&
          Array.isArray(message.result.tools) &&
          message.result.tools.some((tool) => tool.name === REVIEWER_MCP_TOOLS.submitFindings)
        ) {
          this.toolDiscovery.resolve()
        }
      }
      await this.buildMcpServer().connect(transport)
    } else {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Bad Request: missing or unknown mcp-session-id' }))
      return
    }

    await transport.handleRequest(req, res, parsedBody)
  }
}
