import { describe, expect, it } from 'vitest'
import { AGENT_FRAMEWORK_ID_VALUES } from '../../shared/agent-framework-id'
import { RequestError } from '@agentclientprotocol/sdk'

import {
  AcpSessionResumePolicy,
  type AcpSessionResumeFailureClassification
} from './session-resume-policy'

describe('ACP Session resume policy', () => {
  it.each(AGENT_FRAMEWORK_ID_VALUES)(
    'never resumes a local branch ID on %s',
    (currentFrameworkId) => {
      const policy = new AcpSessionResumePolicy()
      const input = {
        appSessionId: 'branch-local-206ef5b4-3801-40e7-b477-fe4a8438c955',
        currentFrameworkId,
        resumeCapabilityAdvertised: true
      }
      expect(policy.decide(input)).toMatchObject({ action: 'adopt', contextReset: true })
      const providerSessionId = '1bed0aeb-be51-4e97-a43d-35abafac35f2'
      expect(policy.decide({ ...input, providerSessionId })).toMatchObject({
        action: 'resume',
        providerSessionId
      })
    }
  )

  it('recovers the pinned Pi adapter missing-session error', () => {
    expect(
      new AcpSessionResumePolicy().classifyFailure(
        RequestError.invalidParams(undefined, 'unknown session: native-missing'),
        { currentFrameworkId: 'pi', providerSessionIdPersisted: true }
      )
    ).toEqual({ disposition: 'adoptable', reason: 'session-not-found-message' })
  })

  it.each([
    { framework: 'codex' as const, detail: 'unknown session: native-missing' },
    { framework: 'pi' as const, detail: 'unknown model: native-missing' },
    { framework: 'pi' as const, detail: 'provider returned unknown session: native-missing' },
    { framework: 'pi' as const, detail: 'unknown session: native-missing; authentication failed' }
  ])('preserves unrelated invalid-params errors: $detail ($framework)', ({ framework, detail }) => {
    expect(
      new AcpSessionResumePolicy().classifyFailure(RequestError.invalidParams(undefined, detail), {
        currentFrameworkId: framework,
        providerSessionIdPersisted: true
      })
    ).toMatchObject({ disposition: 'authoritative' })
  })

  it('resumes a compatible provider Session without replacing the stable App Session identity', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.decide({
        appSessionId: 'stable-app-session',
        providerSessionId: 'provider-session-42',
        previousFrameworkId: 'opencode',
        currentFrameworkId: 'opencode',
        previousBackendId: 'opencode:provider-a',
        currentBackendId: 'opencode:provider-a',
        resumeCapabilityAdvertised: true
      })
    ).toEqual({
      action: 'resume',
      reason: 'compatible',
      appSessionId: 'stable-app-session',
      providerSessionId: 'provider-session-42',
      contextReset: false
    })
  })

  it.each([
    {
      name: 'framework',
      previousFrameworkId: 'claude-code' as const,
      currentFrameworkId: 'opencode' as const,
      previousBackendId: 'shared-backend',
      currentBackendId: 'shared-backend',
      reason: 'framework-changed'
    },
    {
      name: 'backend',
      previousFrameworkId: 'codex' as const,
      currentFrameworkId: 'codex' as const,
      previousBackendId: 'codex:shared',
      currentBackendId: 'codex:isolated',
      reason: 'backend-changed'
    }
  ])('adopts under the stable App Session ID when the $name affinity changes', (affinity) => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.decide({
        appSessionId: 'stable-app-session',
        providerSessionId: 'old-provider-session',
        ...affinity,
        resumeCapabilityAdvertised: false
      })
    ).toEqual({
      action: 'adopt',
      reason: affinity.reason,
      appSessionId: 'stable-app-session',
      providerSessionId: 'old-provider-session',
      contextReset: true
    })
  })

  it('adopts a fresh Codex Session when the provider Session ID is not a UUID', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.decide({
        appSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
        providerSessionId: 'ses_0458258b7ffeH2DeqPYBPk6fh2',
        previousFrameworkId: 'codex',
        currentFrameworkId: 'codex',
        resumeCapabilityAdvertised: true
      })
    ).toEqual({
      action: 'adopt',
      reason: 'codex-provider-session-id-incompatible',
      appSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
      providerSessionId: 'ses_0458258b7ffeH2DeqPYBPk6fh2',
      contextReset: true
    })
  })

  it.each([
    '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
    'urn:uuid:019fb8c8-6c66-7f22-9653-17b5b287dbbb'
  ])(
    'resumes the valid Codex provider Session ID %s under a stable App alias',
    (providerSessionId) => {
      const policy = new AcpSessionResumePolicy()

      expect(
        policy.decide({
          appSessionId: 'stable-app-session',
          providerSessionId,
          previousFrameworkId: 'codex',
          currentFrameworkId: 'codex',
          resumeCapabilityAdvertised: true
        })
      ).toEqual({
        action: 'resume',
        reason: 'compatible',
        appSessionId: 'stable-app-session',
        providerSessionId,
        contextReset: false
      })
    }
  )

  it('adopts instead of sending a legacy OpenCode Session ID to Claude', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.decide({
        appSessionId: 'stable-app-session',
        providerSessionId: 'ses_03fed93d1ffe1uw7XFraUNPhun',
        currentFrameworkId: 'claude-code',
        resumeCapabilityAdvertised: true
      })
    ).toEqual({
      action: 'adopt',
      reason: 'opencode-provider-session-id-incompatible-with-claude',
      appSessionId: 'stable-app-session',
      providerSessionId: 'ses_03fed93d1ffe1uw7XFraUNPhun',
      contextReset: true
    })
  })

  it.each([
    { previous: undefined, current: 'bridge-current' },
    { previous: 'bridge-old', current: 'bridge-current' },
    { previous: 'bridge-old', current: undefined }
  ])(
    'fresh-adopts Codex Bridge when hidden reasoning continuity is unavailable',
    ({ previous, current }) => {
      const policy = new AcpSessionResumePolicy()

      expect(
        policy.decide({
          appSessionId: 'stable-app-session',
          providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
          previousFrameworkId: 'codex',
          currentFrameworkId: 'codex',
          currentModelRoute: 'codex-bridge',
          previousProviderContinuityToken: previous,
          currentProviderContinuityToken: current,
          resumeCapabilityAdvertised: true
        })
      ).toMatchObject({
        action: 'adopt',
        reason: 'provider-continuity-lost',
        contextReset: true
      })
    }
  )

  it('resumes Codex Bridge while its hidden reasoning cache is continuous', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.decide({
        appSessionId: 'stable-app-session',
        providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
        previousFrameworkId: 'codex',
        currentFrameworkId: 'codex',
        currentModelRoute: 'codex-bridge',
        previousProviderContinuityToken: 'bridge-current',
        currentProviderContinuityToken: 'bridge-current',
        resumeCapabilityAdvertised: true
      })
    ).toMatchObject({ action: 'resume', reason: 'compatible', contextReset: false })
  })

  it('fresh-adopts when the Agent did not advertise resume support', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.decide({
        appSessionId: 'stable-app-session',
        currentFrameworkId: 'opencode',
        previousFrameworkId: 'opencode',
        previousBackendId: 'opencode:provider-a',
        currentBackendId: 'opencode:provider-a',
        resumeCapabilityAdvertised: false
      })
    ).toEqual({
      action: 'adopt',
      reason: 'resume-capability-not-advertised',
      appSessionId: 'stable-app-session',
      providerSessionId: 'stable-app-session',
      contextReset: true
    })
  })

  it('classifies the ACP resource-not-found response as adoptable', () => {
    const policy = new AcpSessionResumePolicy()

    expect(policy.classifyFailure({ code: -32002, message: 'Resource not found' })).toEqual({
      disposition: 'adoptable',
      reason: 'resource-not-found-code'
    })
  })

  it('classifies a legacy session-not-found message as adoptable', () => {
    const policy = new AcpSessionResumePolicy()

    expect(policy.classifyFailure({ code: -32603, message: 'Session not found' })).toEqual({
      disposition: 'adoptable',
      reason: 'session-not-found-message'
    })
  })

  it('classifies Codex missing-rollout resume failures as adoptable', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.classifyFailure({
        code: -32603,
        message: 'no rollout found for thread id 019fb8c8-6c66-7f22-9653-17b5b287dbbb'
      })
    ).toEqual({
      disposition: 'adoptable',
      reason: 'session-not-found-message'
    })
  })

  it.each(['codex-responses', 'codex-responses-compatibility'] as const)(
    'keeps a legacy %s Unknown error authoritative',
    (currentModelRoute) => {
      const policy = new AcpSessionResumePolicy()

      expect(
        policy.classifyFailure(
          { code: -32603, message: 'Unknown error' },
          {
            currentFrameworkId: 'codex',
            currentModelRoute,
            providerSessionIdPersisted: false
          }
        )
      ).toEqual({
        disposition: 'authoritative',
        reason: 'non-internal-error'
      })
    }
  )
  it.each(['opencode-anthropic', 'opencode-openai'] as const)(
    'keeps a legacy %s Unknown error authoritative',
    (currentModelRoute) => {
      const policy = new AcpSessionResumePolicy()

      expect(
        policy.classifyFailure(
          { code: -32603, message: 'Unknown error' },
          {
            currentFrameworkId: 'opencode',
            currentModelRoute,
            providerSessionIdPersisted: false
          }
        )
      ).toEqual({
        disposition: 'authoritative',
        reason: 'non-internal-error'
      })
    }
  )

  it.each([
    [
      'non-internal Codex',
      { code: -32001, message: 'Unknown error' },
      {
        currentFrameworkId: 'codex',
        currentModelRoute: 'codex-responses',
        providerSessionIdPersisted: false
      },
      'non-internal-error'
    ],
    [
      'missing-code OpenCode',
      { message: 'Unknown error' },
      {
        currentFrameworkId: 'opencode',
        currentModelRoute: 'opencode-openai',
        providerSessionIdPersisted: false
      },
      'non-internal-error'
    ],
    [
      'non-session OpenCode service',
      { code: -32603, message: 'Unknown error', data: { service: 'transport' } },
      {
        currentFrameworkId: 'opencode',
        currentModelRoute: 'opencode-anthropic',
        providerSessionIdPersisted: false
      },
      'non-session-service-failure'
    ]
  ] as const)('keeps a %s Unknown error authoritative', (_label, error, context, reason) => {
    const policy = new AcpSessionResumePolicy()

    expect(policy.classifyFailure(error, context)).toEqual({
      disposition: 'authoritative',
      reason
    })
  })

  it.each([
    ['Claude Code', 'claude-code', undefined],
    ['Codex Bridge', 'codex', 'codex-bridge']
  ] as const)(
    'keeps an Unknown error authoritative for legacy %s Sessions',
    (_label, currentFrameworkId, currentModelRoute) => {
      const policy = new AcpSessionResumePolicy()

      expect(
        policy.classifyFailure(
          { code: -32603, message: 'Unknown error' },
          { currentFrameworkId, currentModelRoute, providerSessionIdPersisted: false }
        )
      ).toEqual({
        disposition: 'authoritative',
        reason: 'non-internal-error'
      })
    }
  )

  it.each(['codex-responses', 'codex-responses-compatibility'] as const)(
    'keeps a persisted %s Unknown error authoritative',
    (currentModelRoute) => {
      const policy = new AcpSessionResumePolicy()

      expect(
        policy.classifyFailure(
          { code: -32603, message: 'Unknown error' },
          {
            currentFrameworkId: 'codex',
            currentModelRoute,
            providerSessionIdPersisted: true
          }
        )
      ).toEqual({
        disposition: 'authoritative',
        reason: 'non-internal-error'
      })
    }
  )

  it('keeps an Unknown error authoritative for a persisted OpenCode identity', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.classifyFailure(
        { code: -32603, message: 'Unknown error' },
        {
          currentFrameworkId: 'opencode',
          currentModelRoute: 'opencode-openai',
          providerSessionIdPersisted: true
        }
      )
    ).toEqual({
      disposition: 'authoritative',
      reason: 'non-internal-error'
    })
  })

  it('keeps a generic session-service failure authoritative', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.classifyFailure({
        code: -32603,
        message: 'OpenCode service failure',
        data: { service: 'session' }
      })
    ).toEqual({
      disposition: 'authoritative',
      reason: 'non-internal-error'
    })
  })

  it.each([
    'session-not-found',
    'conversation_not_found',
    'Session Missing',
    'conversation-missing',
    'session_invalid',
    'conversation invalid'
  ])('recognizes the structured unresumable error kind %s', (errorKind) => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.classifyFailure({
        code: -32603,
        message: 'Internal error',
        data: { errorKind, details: 'localized diagnostic' }
      })
    ).toEqual({
      disposition: 'adoptable',
      reason: 'unresumable-error-kind'
    })
  })

  it('keeps an unknown structured reason authoritative even when its detail looks adoptable', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.classifyFailure({
        code: -32603,
        message: 'Internal error',
        data: {
          errorKind: 'provider-error',
          details: 'Failed to restore the previous conversation'
        }
      })
    ).toEqual({
      disposition: 'authoritative',
      reason: 'unknown-error-kind'
    })
  })

  it.each(['The session identifier was not found', 'No saved session is available'])(
    'recognizes a narrow legacy unresumable detail: %s',
    (details) => {
      const policy = new AcpSessionResumePolicy()

      expect(
        policy.classifyFailure({
          code: -32603,
          message: 'Internal error',
          data: { details }
        })
      ).toEqual({
        disposition: 'adoptable',
        reason: 'legacy-unresumable-details'
      })
    }
  )

  it('only replaces the exact Codex thread confirmed archived by the provider', () => {
    const policy = new AcpSessionResumePolicy()
    const id = '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
    const other = '019fb8c8-6c66-7f22-9653-17b5b287dbbc'
    const classify = (target: string, commandId: string): AcpSessionResumeFailureClassification =>
      policy.classifyFailure(
        {
          code: -32603,
          message: 'Internal error',
          data: {
            details: `session ${target} is archived. Run \`codex unarchive ${commandId}\` to unarchive it first.`
          }
        },
        { currentFrameworkId: 'codex', providerSessionId: id, providerSessionIdPersisted: true }
      )

    expect(classify(id, id)).toEqual({ disposition: 'adoptable', reason: 'codex-session-archived' })
    expect(classify(other, other).disposition).toBe('authoritative')
    expect(classify(id, other).disposition).toBe('authoritative')
  })

  it('classifies Codex missing-rollout details as adoptable', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.classifyFailure(
        {
          code: -32603,
          message: 'Internal error',
          data: {
            details: 'no rollout found for thread id 019fb8c8-6c66-7f22-9653-17b5b287dbbb'
          }
        },
        {
          currentFrameworkId: 'codex',
          currentModelRoute: 'codex-responses-compatibility',
          providerSessionIdPersisted: false
        }
      )
    ).toEqual({
      disposition: 'adoptable',
      reason: 'codex-rollout-not-found'
    })
  })

  it.each([
    'Provider error: no rollout found for thread id 019fb8c8-6c66-7f22-9653-17b5b287dbbb',
    'no rollout found for thread id arbitrary-private-text',
    'no rollout found for thread id 019fb8c8-6c66-7f22-9653-17b5b287dbbb; credential=private',
    'Failed to resume session'
  ])('does not allow Specialist reset for a non-matching native diagnostic: %s', (details) => {
    const policy = new AcpSessionResumePolicy()
    expect(
      policy.classifyFailure(
        { code: -32603, message: 'Internal error', data: { details } },
        {
          currentFrameworkId: 'codex',
          currentModelRoute: 'codex-bridge',
          providerSessionIdPersisted: true
        }
      ).reason
    ).not.toBe('codex-rollout-not-found')
  })

  it('keeps a provider-wrapped missing-rollout diagnostic authoritative in Codex context', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.classifyFailure(
        {
          code: -32603,
          message: 'Internal error',
          data: {
            details:
              'Provider error: no rollout found for thread id 019fb8c8-6c66-7f22-9653-17b5b287dbbb'
          }
        },
        {
          currentFrameworkId: 'codex',
          currentModelRoute: 'codex-responses-compatibility',
          providerSessionIdPersisted: false
        }
      )
    ).toEqual({
      disposition: 'authoritative',
      reason: 'unrelated-internal-error'
    })
  })

  it('keeps an explicit non-session service failure authoritative', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.classifyFailure({
        code: -32603,
        message: 'Internal error',
        data: { service: 'provider' }
      })
    ).toEqual({
      disposition: 'authoritative',
      reason: 'non-session-service-failure'
    })
  })

  it('does not let diagnostic text override a structured non-session service failure', () => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.classifyFailure({
        code: -32603,
        message: 'Provider diagnostic quoted “Session not found” while loading credentials',
        data: { service: 'provider' }
      })
    ).toEqual({
      disposition: 'authoritative',
      reason: 'non-session-service-failure'
    })
  })

  it('keeps an opaque detail-free Internal error authoritative', () => {
    const policy = new AcpSessionResumePolicy()

    expect(policy.classifyFailure({ code: -32603, message: 'Internal error' })).toEqual({
      disposition: 'authoritative',
      reason: 'unrelated-internal-error'
    })
  })

  it.each([
    'Authentication failed while configuring the provider',
    'Failed to load session provider credentials',
    'Unable to load Model Context Protocol server for this session',
    'Unknown model context for this conversation',
    'No session lock available; retry after the current writer releases it.',
    'Session not found in the local cache; checking the underlying store failed.',
    'Provider error: no rollout found for thread id 019fb8c8-6c66-7f22-9653-17b5b287dbbb'
  ])('keeps an unrelated Internal error authoritative: %s', (details) => {
    const policy = new AcpSessionResumePolicy()

    expect(
      policy.classifyFailure({ code: -32603, message: 'Internal error', data: { details } })
    ).toEqual({
      disposition: 'authoritative',
      reason: 'unrelated-internal-error'
    })
  })

  it.each([
    { code: -32602, message: 'Invalid params' },
    { code: -32603, message: 'Internal error: provider blew up' },
    { code: -32603, message: 'Model resource not found', data: { service: 'session' } },
    { code: -32603, message: 'Provider quoted “Session not found” during startup' }
  ])('keeps the non-resumable provider error $code / $message authoritative', (failure) => {
    const policy = new AcpSessionResumePolicy()

    expect(policy.classifyFailure(failure)).toEqual({
      disposition: 'authoritative',
      reason: 'non-internal-error'
    })
  })

  it('classifies hostile error objects without invoking their traps beyond recovery', () => {
    const policy = new AcpSessionResumePolicy()
    const hostileMessage = Object.defineProperty({ code: -32603 }, 'message', {
      get: () => {
        throw new Error('message getter trap')
      }
    })
    const hostileError = new Proxy(
      {},
      {
        get: () => {
          throw new Error('error proxy trap')
        }
      }
    )
    const hostileData = {
      code: -32603,
      message: 'Internal error',
      data: new Proxy(
        {},
        {
          get: () => {
            throw new Error('data proxy trap')
          }
        }
      )
    }

    for (const failure of [hostileMessage, hostileError, hostileData]) {
      expect(policy.classifyFailure(failure)).toEqual({
        disposition: 'authoritative',
        reason: 'uninspectable-error'
      })
    }
  })
})

describe('Codex provider match admission', () => {
  const policy = new AcpSessionResumePolicy()
  const context = { currentFrameworkId: 'codex' as const, providerSessionIdPersisted: true }

  it.each([
    {
      code: -32603,
      message: 'Internal error',
      data: {
        details:
          'This chat uses openai, but your current provider is open-science-chatgpt-https. Switch to openai to continue.'
      }
    },
    {
      code: -32600,
      message: 'Provider mismatch',
      data: {
        type: 'modelProviderMismatch',
        modelProvider: 'openai',
        currentModelProvider: 'open-science-chatgpt-https'
      }
    },
    {
      code: -32600,
      message:
        "failed to load configuration: Cannot change this thread's model provider from `openai` to `open-science-chatgpt-https` on resume."
    }
  ])('recognizes Codex mismatch details in $code without adopting', (error) => {
    expect(policy.classifyFailure(error, context)).toEqual({
      disposition: 'authoritative',
      reason: 'codex-provider-mismatch',
      providers: { savedProvider: 'openai', currentProvider: 'open-science-chatgpt-https' }
    })
    expect(policy.classifyFailure(error, { ...context, currentFrameworkId: 'pi' }).reason).not.toBe(
      'codex-provider-mismatch'
    )
  })

  it.each([
    {
      code: -32603,
      message: 'Internal error',
      data: {
        details:
          'This chat uses openai, but your current provider is Local Proxy. Switch to openai to continue.'
      },
      savedProvider: 'openai',
      currentProvider: 'current-custom-provider'
    },
    {
      code: -32603,
      message: 'Internal error',
      data: {
        details:
          'This chat uses model provider “Local Proxy”, which is no longer configured. Restore this provider’s configuration to continue.'
      },
      savedProvider: 'saved-custom-provider',
      currentProvider: 'openai'
    },
    {
      code: -32600,
      message: 'Model provider is no longer configured',
      data: { type: 'modelProviderNotConfigured', modelProvider: 'open-science-chatgpt-https' },
      savedProvider: 'open-science-chatgpt-https',
      currentProvider: 'openai'
    }
  ])(
    'recognizes quoted or removed provider identities without exposing raw values',
    ({ code, message, data, savedProvider, currentProvider }) => {
      expect(
        policy.classifyFailure(
          { code, message, data },
          {
            ...context,
            effectiveCodexProviderId: 'openai'
          }
        )
      ).toEqual({
        disposition: 'authoritative',
        reason: 'codex-provider-mismatch',
        providers: { savedProvider, currentProvider }
      })
    }
  )
})

it.each([
  'Failed to resume session',
  'Could not restore conversation',
  'Unable to reattach session',
  'Unknown error',
  'Internal error'
])('does not discard provider context after an ordinary recovery failure: %s', (message) => {
  const policy = new AcpSessionResumePolicy()
  expect(
    policy.classifyFailure(
      { code: -32603, message: 'Internal error', data: { details: message } },
      {
        currentFrameworkId: 'codex',
        currentModelRoute: 'codex-responses',
        providerSessionIdPersisted: true
      }
    ).disposition
  ).toBe('authoritative')
})
