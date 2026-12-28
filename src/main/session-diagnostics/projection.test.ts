import { describe, expect, it } from 'vitest'

import { OPENCODE_CLASSIFICATION_FAILURE_EVENT } from '../diagnostics/opencode-classification'
import { projectDiagnosticLog, projectDiagnosticSession } from './projection'

describe('diagnostic log projection', () => {
  describe('session projection transaction failure', () => {
    const event = { scope: 'session-persistence', msg: 'projection transaction failed' }

    it('preserves false, zero and the exact Prisma code', () => {
      const data = { prismaCode: 'P2028', transactionStarted: false, admissionMs: 0 }
      expect(projectDiagnosticLog({ ...event, data }).diagnostics).toEqual(data)
    })

    it.each([
      { prismaCode: 'p2028', transactionStarted: 'false', admissionMs: '0' },
      { prismaCode: 'P20280', transactionStarted: 0, admissionMs: -1 },
      { prismaCode: 'P202', transactionStarted: null, admissionMs: NaN },
      { prismaCode: 'P２０２８', transactionStarted: {}, admissionMs: Infinity },
      { prismaCode: 'P2028\n', admissionMs: null },
      { prismaCode: 2028 }
    ])('omits malformed fields (case %#)', (data) => {
      expect(projectDiagnosticLog({ ...event, data }).diagnostics).toBeUndefined()
    })

    it.each([
      { ...event, scope: 'unrelated' },
      { ...event, msg: 'projection transaction failed again' }
    ])('omits transaction fields from unrelated events (case %#)', (otherEvent) => {
      const data = { prismaCode: 'P2028', transactionStarted: true, admissionMs: 243 }
      expect(projectDiagnosticLog({ ...otherEvent, data }).diagnostics).toBeUndefined()
    })
  })

  it('exports only checked xAI bridge failure evidence', () => {
    const data = {
      operationId: 'attempt-1',
      phase: 'response',
      status: 502,
      upstreamStatus: 200,
      requestId: 'gateway-1',
      connectionFailure: true,
      errorCode: 'UND_ERR_SOCKET'
    }
    const event = { scope: 'xai-oauth-bridge', msg: 'loopback request failed' }
    expect(
      projectDiagnosticLog({
        ...event,
        data: { ...data, body: 'private', authorization: 'private' }
      }).diagnostics
    ).toEqual(data)
    expect(
      projectDiagnosticLog({
        ...event,
        data: {
          phase: 'private',
          status: 900,
          requestId: 'invalid value',
          errorCode: 'private',
          reason: 'private'
        }
      }).diagnostics
    ).toEqual({})
  })
  it.each(['response_failed', 'missing_terminal', 'invalid_response', 'request_timeout'])(
    'retains the allowlisted xAI stream error code %s',
    (errorCode) => {
      expect(
        projectDiagnosticLog({
          scope: 'xai-oauth-bridge',
          msg: 'loopback request failed',
          data: {
            phase: 'stream',
            status: 200,
            requestId: 'stream-attempt',
            errorCode,
            reason: 'request_timeout',
            message: 'private upstream detail'
          }
        }).diagnostics
      ).toEqual({
        phase: 'stream',
        status: 200,
        requestId: 'stream-attempt',
        errorCode,
        reason: 'request_timeout'
      })
    }
  )
  it('exports only allowlisted OpenCode classification failure details', () => {
    const event = {
      scope: 'acp-connection',
      msg: OPENCODE_CLASSIFICATION_FAILURE_EVENT,
      data: {
        stage: 'chunk',
        reason: 'http-status',
        endpoint: 'message',
        attempt: 2,
        status: 503,
        elapsedMs: 910,
        messageId: 'provider-message',
        error: { message: 'metadata response body' }
      }
    }
    expect(projectDiagnosticLog(event).diagnostics).toEqual({
      stage: 'chunk',
      reason: 'http-status',
      endpoint: 'message',
      attempt: 2,
      status: 503,
      elapsedMs: 910
    })
    expect(
      projectDiagnosticLog({
        ...event,
        data: {
          stage: 'chunk',
          reason: 'part-not-found',
          endpoint: 'history',
          attempt: 4,
          messageCount: 580,
          elapsedMs: 1431,
          directory: '/private/workspace'
        }
      }).diagnostics
    ).toEqual({
      stage: 'chunk',
      reason: 'part-not-found',
      endpoint: 'history',
      attempt: 4,
      messageCount: 580,
      elapsedMs: 1431
    })
    expect(
      projectDiagnosticLog({ ...event, data: { ...event.data, reason: 'raw response' } })
        .diagnostics
    ).toBeUndefined()
  })

  it.each(['never-started', 'started-and-reaped', 'termination-unknown'])(
    'preserves the recorded Notebook process state %s',
    (processState) => {
      expect(
        projectDiagnosticLog({ scope: 'notebook:network-sandbox', data: { processState } })
      ).toEqual({ scope: 'notebook:network-sandbox', diagnostics: { processState } })
    }
  )

  it('keeps absent, invalid and unrelated Notebook lifecycle evidence out of the export', () => {
    expect(projectDiagnosticLog({ scope: 'notebook:runtime', data: {} })).toEqual({
      scope: 'notebook:runtime'
    })
    expect(
      projectDiagnosticLog({
        scope: 'notebook:network-sandbox',
        data: {
          runtime: 'PRIVATE_RUNTIME',
          stage: 'PRIVATE_STAGE',
          terminationReason: 'PRIVATE_REASON',
          cleanupState: 'PRIVATE_STATE',
          processState: 'PRIVATE_PROCESS_STATE',
          executionReference: '/private/execution',
          parentOperationId: 'private operation',
          processesTerminated: 'false',
          networkClosed: 1,
          temporaryResourcesRemoved: null,
          incompleteStageCount: 4,
          temporaryCleanupErrorCode: 'EBUSY /private/path',
          exitCode: '0'
        }
      })
    ).toEqual({ scope: 'notebook:network-sandbox' })
    expect(
      projectDiagnosticLog({
        scope: 'unrelated',
        data: {
          runtime: 'powershell',
          stage: 'execution',
          terminationReason: 'cancel',
          cleanupState: 'complete',
          processState: 'never-started',
          executionReference: 'execution-1',
          parentOperationId: 'operation-1',
          processesTerminated: true,
          networkClosed: false,
          temporaryResourcesRemoved: true,
          incompleteStageCount: 1,
          temporaryCleanupErrorCode: 'EBUSY',
          exitCode: null
        }
      })
    ).toEqual({ scope: 'unrelated' })
  })

  it.each(['specialist-resolution', 'acp-provider-session-adoption'])(
    'retains bounded Specialist checkpoints for %s without exporting configuration',
    (operation) => {
      const projected = projectDiagnosticLog({
        data: {
          operation,
          phase: 'identity',
          sessionId: 'session-1',
          specialistId: 'specialist-1',
          frameworkId: 'codex',
          modelRoute: 'codex-bridge',
          backendId: 'codex:provider-1',
          bindingSource: 'registry',
          bindingRevision: 3,
          resolver: 'identity',
          reason: 'unavailable',
          systemPrompt: 'PRIVATE',
          answers: ['PRIVATE'],
          token: 'PRIVATE',
          profile: { body: 'PRIVATE' }
        }
      })
      expect(projected).toMatchObject({
        diagnostics: {
          operation,
          phase: 'identity',
          sessionId: 'session-1',
          specialistId: 'specialist-1',
          frameworkId: 'codex',
          modelRoute: 'codex-bridge',
          backendId: 'codex:provider-1',
          bindingSource: 'registry',
          bindingRevision: 3,
          resolver: 'identity',
          reason: 'unavailable'
        }
      })
      expect(JSON.stringify(projected)).not.toContain('PRIVATE')
      expect(
        projectDiagnosticLog({
          data: {
            operation,
            frameworkId: 'PRIVATE',
            modelRoute: 'PRIVATE',
            bindingSource: 'PRIVATE',
            resolver: 'PRIVATE',
            bindingRevision: -1
          }
        })
      ).toEqual({ diagnostics: { operation } })
    }
  )
  it('redacts credential-shaped codes and retains logger loss counts', () => {
    const projected = projectDiagnosticLog({
      msg: 'log records dropped',
      data: {
        code: 'AKIAABCDEFGHIJKLMNOP',
        errorCode: 'AKIAABCDEFGHIJKLMNOP',
        error: { code: 'AKIAABCDEFGHIJKLMNOP' },
        droppedRecords: 17,
        repairedTailBytes: 23
      }
    })
    expect(JSON.stringify(projected)).not.toContain('AKIAABCDEFGHIJKLMNOP')
    expect(projected).toMatchObject({ diagnostics: { droppedRecords: 17, repairedTailBytes: 23 } })
  })
  it('retains new scopes and events while redacting text and excluding arbitrary payloads', () => {
    const projected = projectDiagnosticLog(
      {
        t: '2026-09-29T10:00:00.000Z',
        level: 'error',
        scope: 'new-component',
        msg: 'new failure at /Users/alice/private/project.ts',
        data: {
          operation: 'new-operation',
          phase: 'new-phase',
          sessionId: 'session-1',
          error: 'token=canary-secret at /Users/alice/private/error.ts',
          stack: 'Error: failed\n    at run (/Users/alice/private/error.ts:12:3)',
          payload: { research: 'do-not-export' },
          serviceName: 'do-not-export'
        }
      },
      { home: '/Users/alice' }
    )
    expect(projected).toMatchObject({
      scope: 'new-component',
      event: 'new failure at ~/private/project.ts',
      diagnostics: { operation: 'new-operation', phase: 'new-phase', sessionId: 'session-1' }
    })
    const serialized = JSON.stringify(projected)
    expect(serialized).toContain('error.ts:12:3')
    expect(serialized).not.toContain('canary-secret')
    expect(serialized).not.toContain('/Users/alice')
    expect(serialized).not.toContain('do-not-export')
  })

  it('retains JSON-RPC and system diagnostics through the logger error shape', () => {
    const projected = projectDiagnosticLog({
      msg: 'provider request failed',
      data: {
        error: 'Internal error',
        name: 'RequestError',
        code: -32603,
        errno: -2,
        syscall: 'spawn agent',
        data: { details: 'agent exited with code 1', payload: 'secret response body' },
        cause: { error: 'ENOENT', code: 'ENOENT', path: '/private/user/file' }
      }
    })
    expect(projected).toMatchObject({
      event: 'provider request failed',
      diagnostics: {
        error: {
          message: 'Internal error',
          name: 'RequestError',
          code: -32603,
          errno: -2,
          syscall: 'spawn agent',
          data: { details: 'agent exited with code 1' },
          cause: { message: 'ENOENT', code: 'ENOENT' }
        }
      }
    })
    expect(JSON.stringify(projected)).not.toContain('secret response body')
    expect(JSON.stringify(projected)).not.toContain('/private/user')
  })

  it('retains process termination context without an error object', () => {
    expect(
      projectDiagnosticLog({
        msg: 'child process gone',
        data: { reason: 'oom', exitCode: 9, wasUnresponsive: true, unresponsiveDurationMs: 123 }
      })
    ).toEqual({
      event: 'child process gone',
      diagnostics: {
        reason: 'oom',
        exitCode: 9,
        wasUnresponsive: true,
        unresponsiveDurationMs: 123
      }
    })
  })

  it('keeps known details containers and numeric code-only failures', () => {
    const blocked = projectDiagnosticLog({
      scope: 'database-startup',
      msg: 'database startup blocked',
      data: {
        details: {
          error: 'open failed at /Users/alice/private/database.db',
          code: 'SQLITE_CANTOPEN',
          stack: 'Error: open failed\n    at open (/Users/alice/private/db.ts:8:2)',
          payload: 'do-not-export'
        }
      }
    })
    expect(blocked).toMatchObject({
      scope: 'database-startup',
      diagnostics: { details: { code: 'SQLITE_CANTOPEN' } }
    })
    expect(JSON.stringify(blocked)).toContain('db.ts:8:2')
    expect(JSON.stringify(blocked)).not.toContain('do-not-export')
    expect(JSON.stringify(blocked)).not.toContain('/Users/alice')
    expect(projectDiagnosticLog({ msg: 'rpc failed', data: { code: -32603 } })).toEqual({
      event: 'rpc failed',
      diagnostics: { code: -32603, error: { code: -32603 } }
    })
  })

  it('does not emit arbitrary data from a record without diagnostic fields', () => {
    expect(projectDiagnosticLog({ data: { payload: 'secret', rawOutput: 'secret' } })).toEqual({})
  })

  it('exports MCP proxy and handshake evidence without credentials or request URLs', () => {
    const proxy = {
      proxyEnvironmentMode: 'inherit',
      hasProxyEnvironment: false,
      loopbackBypassEnabled: true
    }
    const handshake = { operation: 'skills', initializeReceived: true, httpStatus: 200 }
    expect(
      projectDiagnosticLog({
        scope: 'codex',
        msg: 'MCP proxy environment',
        data: { ...proxy, NO_PROXY: 'private.internal' }
      }).diagnostics
    ).toEqual(proxy)
    expect(
      projectDiagnosticLog({
        scope: 'mcp-http-host',
        msg: 'MCP HTTP initialize',
        data: { ...handshake, url: '?token=private' }
      }).diagnostics
    ).toEqual(handshake)
  })

  it('retains failed tool identity without exporting tool payloads', () => {
    const projected = projectDiagnosticLog({
      msg: 'tool call failed',
      data: {
        tool: 'open-science-notebook/notebook_execute',
        toolCallId: 'tool-call-1',
        sessionId: 'session-1',
        reason: 'connector call rejected: connector_unavailable',
        rawInput: { code: 'PRIVATE_NOTEBOOK_CODE' },
        rawOutput: { content: 'PRIVATE_CONNECTOR_RESPONSE' }
      }
    })

    expect(projected).toMatchObject({
      event: 'tool call failed',
      diagnostics: {
        toolCallObserved: true,
        tool: 'open-science-notebook/notebook_execute',
        toolCallId: 'tool-call-1',
        hasReportedToolName: true,
        reason: 'connector call rejected: connector_unavailable'
      }
    })
    expect(JSON.stringify(projected)).not.toContain('PRIVATE_NOTEBOOK_CODE')
    expect(JSON.stringify(projected)).not.toContain('PRIVATE_CONNECTOR_RESPONSE')
  })

  it('marks an unsafe reported tool name without exporting it', () => {
    const projected = projectDiagnosticLog({
      msg: 'tool call failed',
      data: { tool: '/Users/alice/private-tool', toolCallId: 'tool-call-2' }
    })

    expect(projected).toMatchObject({
      diagnostics: { toolCallObserved: true, hasReportedToolName: true, toolCallId: 'tool-call-2' }
    })
    expect(JSON.stringify(projected)).not.toContain('/Users/alice/private-tool')
  })
})

describe('diagnostic session projection', () => {
  it('retains failures across delegation boundaries without copying conversation payloads', () => {
    const projected = projectDiagnosticSession({
      id: 'session-1',
      runtimeContext: {
        delegatedWork: {
          records: [
            {
              agentFrameId: 'frame-1',
              attempts: [
                {
                  id: 'attempt-1',
                  error: { code: 'EIO' },
                  resolvedAgent: { displayName: 'PRIVATE' }
                }
              ]
            }
          ],
          messageCommands: [
            {
              targetAttemptId: 'attempt-1',
              text: 'PRIVATE',
              receipt: { error: { code: 'EPIPE' } }
            }
          ],
          questionRequests: [
            { questions: ['PRIVATE'], answers: ['PRIVATE'], failure: { code: 'ETIMEDOUT' } }
          ],
          recordsQuarantine: 'PRIVATE'
        }
      }
    })
    expect(projected).toHaveProperty(
      'session.runtimeContext.delegatedWork.records.0.agentFrameId',
      'frame-1'
    )
    expect(projected).toHaveProperty(
      'session.runtimeContext.delegatedWork.records.0.attempts.0.error.code',
      'EIO'
    )
    expect(projected).toHaveProperty(
      'session.runtimeContext.delegatedWork.messageCommands.0.targetAttemptId',
      'attempt-1'
    )
    expect(projected).toHaveProperty(
      'session.runtimeContext.delegatedWork.messageCommands.0.receipt.error.code',
      'EPIPE'
    )
    expect(projected).toHaveProperty(
      'session.runtimeContext.delegatedWork.questionRequests.0.failure.code',
      'ETIMEDOUT'
    )
    expect(JSON.stringify(projected)).not.toContain('PRIVATE')
  })
  it('keeps attribution and recovery links while excluding user content throughout a session', () => {
    const projected = projectDiagnosticSession({
      version: 2,
      session: {
        id: 'session-1',
        title: 'PRIVATE',
        unknownField: 'PRIVATE',
        providerContinuityToken: 'PRIVATE',
        cwd: 'PRIVATE',
        error: 'disk failed',
        resumeRecovery: { kind: 'resume-required', promptMessageId: 'msg-1' },
        messages: [
          {
            id: 'msg-1',
            content: 'PRIVATE',
            uploads: [{ path: 'PRIVATE' }],
            structuredOutputEvidence: { schema: 'PRIVATE' },
            attribution: { deliveryKey: 'delivery-1', jobIds: ['job-1'] }
          }
        ],
        activities: [
          {
            providerToolName: 'Bash',
            toolDisposition: 'cancelled',
            promptMessageId: 'msg-1',
            rawInput: 'PRIVATE',
            rawOutput: 'PRIVATE'
          }
        ],
        sessionDetailsGeneration: { status: 'failed', title: 'PRIVATE' },
        conversationGraph: {
          rootFrameId: 'frame-1',
          frames: [{ id: 'frame-1', activeBranchId: 'branch-1', agentName: 'PRIVATE' }]
        }
      }
    })
    expect(projected).toHaveProperty('session.error.message', 'disk failed')
    expect(projected).toHaveProperty('session.resumeRecovery.promptMessageId', 'msg-1')
    expect(projected).toHaveProperty('session.messages.0.attribution.deliveryKey', 'delivery-1')
    expect(projected).toHaveProperty('session.messages.0.attribution.jobIds', ['job-1'])
    expect(projected).toHaveProperty('session.activities.0.toolDisposition', 'cancelled')
    expect(projected).toHaveProperty('session.activities.0.providerToolName', 'Bash')
    expect(projected).toHaveProperty('session.activities.0.promptMessageId', 'msg-1')
    expect(projected).toHaveProperty(
      'session.conversationGraph.frames.0.activeBranchId',
      'branch-1'
    )
    expect(JSON.stringify(projected)).not.toContain('PRIVATE')
  })
})

it('retains bounded runtime failure context and omits private or unknown diagnostic values', () => {
  expect(
    projectDiagnosticLog({
      msg: 'Runtime Session authority unavailable',
      data: {
        operation: 'runtime-session-mutation',
        phase: 'load-authority',
        authorityStatus: 'unreadable',
        projectId: 'project-1',
        sessionId: 'session-1',
        cachedProjectId: 'project-2',
        metadataComplete: true,
        text: 'PRIVATE_PROMPT',
        error: { stack: 'PRIVATE_STACK' }
      }
    })
  ).toEqual({
    event: 'Runtime Session authority unavailable',
    diagnostics: {
      operation: 'runtime-session-mutation',
      phase: 'load-authority',
      authorityStatus: 'unreadable',
      projectId: 'project-1',
      sessionId: 'session-1',
      cachedProjectId: 'project-2',
      metadataComplete: true,
      error: { stack: 'PRIVATE_STACK' }
    }
  })
  expect(
    projectDiagnosticLog({
      data: {
        authorityStatus: 'PRIVATE_STATUS',
        cachedProjectId: '/PRIVATE_PATH',
        metadataComplete: 'PRIVATE_BOOL'
      }
    })
  ).toEqual({})
})

it('retains schema-safe credential inventory diagnostics in recovery evidence', () => {
  const event = {
    scope: 'desktop-runtime-recovery',
    msg: 'desktop runtime recovery failed',
    data: {
      startupStage: 'credentials',
      credentialReason: 'windows-profile-key-unavailable',
      pid: 42,
      crashesInWindow: 1,
      timedOut: false,
      error: { message: 'startup failed', cause: { code: 'EACCES' } },
      credentialDiagnostic: { code: 'dpapi-unprotect-failed', osStatus: 5 }
    }
  }
  expect(projectDiagnosticLog(event)).toMatchObject({ diagnostics: event.data })
  expect(
    projectDiagnosticLog({
      ...event,
      data: {
        ...event.data,
        credentialDiagnostic: {
          code: 'inventory-failed',
          source: 'cookies',
          stage: 'read-files',
          reason: 'operation-failed'
        }
      }
    }).diagnostics
  ).toHaveProperty('credentialDiagnostic', {
    code: 'inventory-failed',
    source: 'cookies',
    stage: 'read-files',
    reason: 'operation-failed'
  })
})

it.each([
  { scope: 'desktop-runtime-recovery', msg: 'desktop runtime recovery failed' },
  { scope: 'desktop-bootstrap', msg: 'desktop startup failed' },
  { scope: 'desktop-bootstrap', msg: 'backend recovery startup status' },
  { scope: 'node-runtime', msg: 'startup failed' }
])('projects only allowlisted credential failures for $scope $msg', (event) => {
  const reason = 'ciphertext-inventory-unavailable'
  const diagnostic = {
    code: 'inventory-failed',
    source: 'cookies',
    stage: 'read-files',
    reason: 'operation-failed',
    systemCode: 'EBUSY',
    lockedStore: 'identity-changed'
  }
  const fields = { startupFailure: { reason, diagnostic } }
  expect(projectDiagnosticLog({ ...event, data: fields }).diagnostics).toEqual({
    credentialReason: reason,
    credentialDiagnostic: diagnostic
  })
  for (const code of [
    'live-proof-failed',
    'key-verification-failed',
    'profile-verification-failed'
  ]) {
    const startupFailure = { reason: 'windows-profile-key-unavailable', diagnostic: { code } }
    expect(projectDiagnosticLog({ ...event, data: { startupFailure } }).diagnostics).toEqual({
      credentialReason: startupFailure.reason,
      credentialDiagnostic: { code }
    })
  }
  const rejected = [
    { reason, diagnostic: { ...diagnostic, lockedStore: 'synthetic-cookie' } },
    { reason: 'synthetic-api-key', diagnostic },
    { reason, diagnostic, cookie: 'synthetic-cookie' },
    { reason, diagnostic: { ...diagnostic, path: 'C:\\synthetic-user\\Cookies' } },
    { reason, diagnostic: { ...diagnostic, systemCode: 'PRIVATE' } },
    { reason, diagnostic: { code: 'dpapi-unprotect-failed', osStatus: 0x100000000 } }
  ]
  for (const startupFailure of rejected)
    expect(projectDiagnosticLog({ ...event, data: { startupFailure } })).not.toHaveProperty(
      'diagnostics'
    )
  expect(
    projectDiagnosticLog({ ...event, msg: 'unrelated event', data: fields })
  ).not.toHaveProperty('diagnostics')
})

it('preserves classified runtime credential errors and drops arbitrary reasons', () => {
  const event = { scope: 'node-runtime', msg: 'credential recovery required' }
  const diagnostic = { code: 'secret-dpapi-failed', osStatus: 5 }
  const reason = 'native-secret-operation-failed'
  expect(projectDiagnosticLog({ ...event, data: { reason, diagnostic } }).diagnostics).toEqual({
    credentialReason: reason,
    credentialDiagnostic: diagnostic
  })
  expect(
    projectDiagnosticLog({ ...event, data: { reason: 'synthetic-secret' } })
  ).not.toHaveProperty('diagnostics')
})

it('exports original initial startup status records with their launch correlation', () => {
  const reason = 'ciphertext-inventory-unavailable'
  const diagnostic = {
    code: 'inventory-failed',
    source: 'cookies',
    stage: 'read-files',
    reason: 'operation-failed',
    systemCode: 'EBUSY'
  }
  const event = {
    scope: 'desktop-bootstrap',
    msg: 'backend startup status',
    data: {
      protocolVersion: 1,
      attemptId: '9706f945-efc7-4fe8-b52e-cd1978a126a7',
      stage: 'credentials',
      kind: 'failed',
      code: 'credential-unavailable',
      reason,
      diagnostic,
      elapsedMs: 12
    }
  }
  expect(projectDiagnosticLog(event).diagnostics).toEqual({
    requestId: event.data.attemptId,
    startupStage: 'credentials',
    status: 'failed',
    errorCategory: 'credential-unavailable',
    reason,
    credentialReason: reason,
    credentialDiagnostic: diagnostic,
    elapsedMs: 12
  })
  expect(
    projectDiagnosticLog({ ...event, data: { ...event.data, reason: 'synthetic-secret' } })
  ).not.toHaveProperty('diagnostics')
})

it('preserves permission trace classifications and rejects spoofed raw identity fields', () => {
  expect(
    projectDiagnosticLog({
      scope: 'permission',
      msg: 'permission decision trace',
      data: {
        stage: 'decision',
        profile: 'ask',
        modelRoute: 'codex-bridge',
        authority: 'registry_grant',
        identitySource: 'verified_context',
        matchedScope: 'session',
        fallback: false,
        toolKind: 'execute',
        hasReportedToolName: false,
        hasRawInput: true,
        hasLocations: false,
        capabilityKind: 'skill_operation',
        capabilityKey: 'skill:invoke',
        sessionRef: '0123456789abcdef',
        toolCallRef: '/private/untrusted/tool',
        requestRef: 'raw-provider-id',
        reportedToolRef: 'raw-custom-tool',
        rawInput: 'private-input'
      }
    })
  ).toMatchObject({
    diagnostics: {
      stage: 'decision',
      profile: 'ask',
      modelRoute: 'codex-bridge',
      authority: 'registry_grant',
      identitySource: 'verified_context',
      matchedScope: 'session',
      fallback: false,
      toolKind: 'execute',
      hasReportedToolName: false,
      hasRawInput: true,
      hasLocations: false,
      capabilityKind: 'skill_operation',
      capabilityKey: 'skill:invoke',
      sessionRef: '0123456789abcdef'
    }
  })
  const invalid = projectDiagnosticLog({
    scope: 'permission',
    msg: 'permission decision trace',
    data: {
      authority: 'private-authority',
      modelRoute: 'private-route',
      stage: 'private-stage',
      toolKind: 'private-kind',
      hasRawInput: 'private-input',
      capabilityKey: 'mcp:private-secret/tool',
      toolCallRef: 'private-tool',
      rawInput: 'private-input'
    }
  })
  expect(JSON.stringify(invalid)).not.toContain('private-')
})

it.each([
  ["Unsupported parameter: 'temperature'. PRIVATE_PROMPT", "Unsupported parameter: 'temperature'"],
  ['Unknown upstream message: PRIVATE_PROMPT', undefined]
])('exports only the safe part of a confirmed provider message', (message, expected) => {
  const projected = projectDiagnosticSession({
    failure: {
      category: 'service',
      responseMessage: message,
      diagnostics: { status: 502, raw: 'Internal error: ' + message }
    }
  })
  expect(JSON.stringify(projected)).not.toContain('PRIVATE_PROMPT')
  if (expected) expect(JSON.stringify(projected)).toContain(expected)
})

it.each([
  ['Maximum call stack size exceeded', 'Maximum call stack size exceeded'],
  ['Maximum call stack size exceeded. PRIVATE_PROMPT', undefined],
  ['PRIVATE_PROMPT', undefined]
])('exports only validated built-in model error excerpts', (providerExcerpt, expected) => {
  const data = { protocol: 'responses', providerExcerpt, phase: 'response' }
  const log = projectDiagnosticLog({ scope: 'acp', msg: 'model request failed', data })
  const saved = projectDiagnosticSession({ failure: { category: 'service', diagnostics: data } })
  for (const projection of [log, saved]) {
    expect(JSON.stringify(projection)).not.toContain('PRIVATE_PROMPT')
    if (expected) expect(JSON.stringify(projection)).toContain(expected)
    else expect(JSON.stringify(projection)).not.toContain('providerExcerpt')
  }
})

it('retains classified failure evidence in session and turn diagnostics with redaction and limits', () => {
  const failure = {
    category: 'service',
    reason: 'service/unavailable',
    diagnostics: {
      status: 503,
      code: 'overloaded',
      provider: 'Example',
      model: 'example-model',
      requestId: 'request-example',
      raw: 'Authorization: Bearer secret-example\n' + 'x'.repeat(5000),
      secret: 'DO NOT EXPORT'
    }
  }
  const projection = projectDiagnosticSession({
    failure,
    messages: [{ id: 'prompt', turnOutcome: { kind: 'failed', settledAt: 1, failure } }]
  })
  expect(projection).toMatchObject({
    session: {
      failure: {
        category: 'service',
        diagnostics: { status: 503, provider: 'Example', requestId: 'request-example' }
      },
      messages: [{ turnOutcome: { failure: { category: 'service' } } }]
    }
  })
  const serialized = JSON.stringify(projection)
  expect(serialized).not.toContain('secret-example')
  expect(serialized).not.toContain('DO NOT EXPORT')
  expect(serialized).toContain('[truncated]')
})

it('retains film request evidence without exporting the generated content', () => {
  const fields = {
    invocationId: 'film-invocation',
    operationId: 'film-job',
    frameworkId: 'pi',
    providerId: 'provider-1',
    purpose: 'correction',
    workerRole: 'speech',
    lane: 1,
    exitCode: 23,
    totalMs: 54000,
    stagesMs: { readiness: 100, voice: 200 },
    requestId: 'call-1',
    attempt: 2,
    phase: 'animation',
    model: 'example-model',
    reason: 'max_turn_requests',
    outputBytes: 0,
    outputTokens: 4096,
    durationMs: 54000
  }
  expect(
    projectDiagnosticLog({
      scope: 'research-video',
      data: {
        ...fields,
        stagesMs: { ...fields.stagesMs, 'private stage': 200, build: -1 },
        text: 'private draft',
        prompt: 'private session'
      }
    })
  ).toEqual({ scope: 'research-video', diagnostics: fields })
})

it('projects bounded Film provider and animation diagnostics', () => {
  const data = {
    requestId: 'film-request-1',
    phase: 'animation',
    purpose: 'visual-repair',
    providerFailureId: 'provider-incident-1',
    providerFailureCategory: 'service',
    providerHttpStatus: 503,
    retryCount: 1,
    animationFile: 'anims/subject.js',
    animationRole: 'shared',
    syntaxContext: '<… …="…">',
    attempt: 'correction'
  }
  expect(
    projectDiagnosticLog({ scope: 'research-video', msg: 'film animation syntax rejected', data })
  ).toMatchObject({
    diagnostics: {
      syntaxContext: data.syntaxContext,
      requestId: data.requestId,
      phase: data.phase,
      providerFailureId: data.providerFailureId,
      providerFailureCategory: data.providerFailureCategory,
      providerHttpStatus: data.providerHttpStatus,
      retryCount: data.retryCount,
      animationFile: data.animationFile,
      animationRole: data.animationRole
    }
  })
  const privateData = {
    providerFailureId: '/private/provider response',
    providerFailureCategory: 'private category',
    providerHttpStatus: '503',
    retryCount: 'private count',
    animationFile: 'anims/../private.js',
    prompt: 'private script',
    syntaxContext: '<section>private content</section>'
  }
  const projected = projectDiagnosticLog({
    scope: 'research-video',
    msg: 'film animation syntax rejected',
    data: privateData
  })
  for (const key of Object.keys(privateData))
    expect(projected.diagnostics ?? {}).not.toHaveProperty(key)
})

it('keeps Film review timing while omitting paths and unknown stages', () => {
  const data = {
    operationId: 'film-operation',
    invocationId: 'film-attempt',
    requestId: 'film-review',
    attempt: 1,
    aspect: '9x16',
    phase: 'player-ready',
    mode: 'research-explanation',
    failureCode: 'render-timeout',
    outcome: 'timeout',
    retryCount: 0,
    durationMs: 30_004,
    stagesMs: { 'read-html': 4, 'load-url': 301, 'player-ready': 29_695 },
    reason: 'crashed',
    exitCode: 1
  }
  const projected = projectDiagnosticLog({
    scope: 'research-video',
    msg: 'film review timing',
    data: {
      ...data,
      htmlPath: '/private/session/player.html',
      stagesMs: { ...data.stagesMs, 'private-stage': 10, 'capture-frames': -1 }
    }
  })
  expect(projected).toEqual({
    scope: 'research-video',
    event: 'film review timing',
    diagnostics: data
  })
})

it('preserves bounded Film preflight reasons and drops provider details', () => {
  const data = {
    sessionId: 'film-session',
    requestId: 'film-probe',
    mode: 'research-explanation',
    phase: 'readiness',
    outcome: 'failed',
    frameworkId: 'claude-code',
    failureCode: 'provider-not-ready',
    providerReadinessReason: 'credential_invalid',
    durationMs: 121
  }
  expect(
    projectDiagnosticLog({
      scope: 'research-video',
      msg: 'film preflight failed',
      data: { ...data, apiKey: 'private-secret', filePath: '/private/credentials.json' }
    })
  ).toEqual({ scope: 'research-video', event: 'film preflight failed', diagnostics: data })
  expect(
    projectDiagnosticLog({
      scope: 'research-video',
      data: { failureCode: 'custom-secret', providerReadinessReason: 'private URL' }
    }).diagnostics
  ).toBeUndefined()
})

it('preserves bounded tool identities for unknown built-in Agent tool outcomes', () => {
  const invocationId = '15461bd0-fc19-4289-a51c-916fd21ab149/call_e1d2b8b1b33343ac95dd55c0'
  const projected = projectDiagnosticLog({
    scope: 'acp:harness',
    msg: 'Built-in Agent tool execution failed with an unknown outcome',
    data: {
      sessionId: '5595d005-0fc3-4ef1-9e1c-aa3f0b557eb3',
      tools: [
        { name: 'mcp__open_science_library__acquire_pdf', invocationId },
        { name: 'invalid name', invocationId: 'not valid/id' },
        ...Array.from({ length: 60 }, (_, index) => ({
          name: 'mcp__extra',
          invocationId: `id-${index}`
        }))
      ],
      error: 'api_key=secret',
      stack: 'private stack'
    }
  })
  expect(projected.diagnostics).toMatchObject({
    sessionId: '5595d005-0fc3-4ef1-9e1c-aa3f0b557eb3'
  })
  const diagnostics = projected.diagnostics as Record<string, unknown> | undefined
  const tools = diagnostics?.tools as { name: string; invocationId: string }[]
  expect(tools[0]).toEqual({ name: 'mcp__open_science_library__acquire_pdf', invocationId })
  expect(tools.length).toBeLessThanOrEqual(50)
  expect(tools.some((tool) => tool.name === 'invalid name')).toBe(false)
  expect(JSON.stringify(projected)).not.toContain('secret')
})
