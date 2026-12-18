import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { DelegatedProcessOwnership } from './process-ownership'

import type { PersistedChatSession } from '../../shared/session-persistence'
import type { AgentFrameworkId } from '../../shared/settings'
import {
  getAgentFramework,
  type AgentFramework,
  type AgentModelConfig,
  type AgentSpawnInput,
  type SessionSetup
} from '../agent-framework'
import type {
  AcpDelegateExecutionCallbacks,
  AcpDelegateRuntime,
  PreparedDelegateExecution
} from './acp-execution'
import { createAcpDelegateExecution } from './acp-execution'
import { createClaudeCodeDelegateExecution } from './claude-code-execution'
import {
  createCodexDelegateExecution,
  type PreparedCodexDelegateExecution
} from './codex-execution'
import {
  createCodeBuddyDelegateExecution,
  type PreparedCodeBuddyDelegateExecution
} from './codebuddy-execution'
import type {
  CertifyDelegateBackend,
  DelegateExecution,
  DelegateExecutionInput
} from './execution-port'
import { createPiDelegateExecution, type PreparedPiDelegateExecution } from './pi-execution'
import {
  createOpenCodeDelegateExecution,
  type PreparedOpenCodeDelegateExecution
} from './opencode-execution'

type PreparedClaudeCodeDelegateExecution = PreparedDelegateExecution &
  Readonly<{ sessionSetup: SessionSetup }>

type PreparedProductionFrameworkScope = PreparedDelegateExecution &
  Partial<
    Readonly<{
      sessionSetup: SessionSetup
      modelConfig: AgentModelConfig
      codexCapabilities: PreparedCodexDelegateExecution['codexCapabilities']
      spawn: AgentSpawnInput
      /** Set when this Attempt shares a framework process with other Attempts. */
      sharedRuntimeKey: string
    }>
  >

type ProductionFrameworkCertification = Readonly<{
  frameworkId: AgentFrameworkId
  certifyBackend?: CertifyDelegateBackend
  codexFramework?: Pick<AgentFramework, 'spawn'>
  codebuddyFramework?: Pick<AgentFramework, 'spawn'>
  piFramework?: Pick<AgentFramework, 'spawn'>
  assertProviderAvailable(): Promise<void> | void
  prepare(
    input: DelegateExecutionInput
  ): Promise<PreparedProductionFrameworkScope> | PreparedProductionFrameworkScope
  createRuntime(
    scope: PreparedProductionFrameworkScope,
    callbacks: AcpDelegateExecutionCallbacks,
    agentProcess?: ChildProcessWithoutNullStreams
  ): AcpDelegateRuntime
}>

type ProductionDelegatedFrameworksOptions = Readonly<{
  capacity: number
  certify(
    session: PersistedChatSession,
    ownership?: DelegatedProcessOwnership
  ): Promise<ProductionFrameworkCertification>
}>

type ProductionDelegatedFrameworks = Readonly<{
  forSession(
    session: PersistedChatSession,
    ownership?: DelegatedProcessOwnership
  ): Promise<{
    frameworkId: AgentFrameworkId
    execution: DelegateExecution
    certifyBackend?: CertifyDelegateBackend
    assertAvailable(): Promise<void>
  }>
}>

const createProductionDelegatedFrameworks = (
  options: ProductionDelegatedFrameworksOptions
): ProductionDelegatedFrameworks => ({
  async forSession(session, ownership) {
    const frameworkId = session.agentFrameworkId
    if (!frameworkId) throw new Error('Delegated Work Session has no framework identity.')
    const certification = await options.certify(session, ownership)
    if (certification.frameworkId !== frameworkId) {
      throw new Error('Delegated Work certification does not match the Session framework.')
    }

    if (frameworkId === 'claude-code') {
      const execution = createClaudeCodeDelegateExecution({
        capacity: options.capacity,
        prepare: (input) =>
          certification.prepare(input) as Promise<PreparedClaudeCodeDelegateExecution>,
        sessionSetup: (scope) => (scope as PreparedClaudeCodeDelegateExecution).sessionSetup,
        createRuntime: (scope, callbacks) => certification.createRuntime(scope, callbacks)
      })
      return Object.freeze({
        frameworkId,
        execution,
        async assertAvailable() {
          await certification.assertProviderAvailable()
        }
      })
    }

    if (frameworkId === 'opencode') {
      const execution = createOpenCodeDelegateExecution({
        capacity: options.capacity,
        prepare: (input) =>
          certification.prepare(input) as Promise<PreparedOpenCodeDelegateExecution>,
        createRuntime: (scope, callbacks) => certification.createRuntime(scope, callbacks)
      })
      return Object.freeze({
        frameworkId,
        execution,
        async assertAvailable() {
          await certification.assertProviderAvailable()
        }
      })
    }

    if (frameworkId === 'codex') {
      const codex = createCodexDelegateExecution({
        capacity: options.capacity,
        framework: certification.codexFramework,
        prepare: (input) => certification.prepare(input) as Promise<PreparedCodexDelegateExecution>,
        createRuntime: (scope, callbacks, agentProcess) =>
          certification.createRuntime(
            scope as PreparedProductionFrameworkScope,
            callbacks,
            agentProcess
          ),
        assertProviderAvailable: certification.assertProviderAvailable
      })
      return Object.freeze({
        frameworkId,
        execution: codex.execution,
        certifyBackend: certification.certifyBackend,
        async assertAvailable() {
          await codex.assertAvailable()
          if (!certification.certifyBackend)
            throw new Error('Codex delegation capability probe is unavailable.')
        }
      })
    }

    if (frameworkId === 'codebuddy') {
      const execution = createCodeBuddyDelegateExecution({
        capacity: options.capacity,
        framework: certification.codebuddyFramework,
        prepare: (input) =>
          certification.prepare(input) as Promise<PreparedCodeBuddyDelegateExecution>,
        createRuntime: (scope, callbacks, agentProcess) =>
          certification.createRuntime(scope, callbacks, agentProcess)
      })
      return Object.freeze({
        frameworkId,
        execution,
        async assertAvailable() {
          await certification.assertProviderAvailable()
        }
      })
    }

    if (frameworkId === 'pi') {
      const execution = createPiDelegateExecution({
        capacity: options.capacity,
        framework: certification.piFramework ?? getAgentFramework('pi'),
        prepare: (input) => certification.prepare(input) as Promise<PreparedPiDelegateExecution>,
        createRuntime: (scope, callbacks, agentProcess) =>
          certification.createRuntime(scope, callbacks, agentProcess)
      })
      return Object.freeze({
        frameworkId,
        execution,
        async assertAvailable() {
          await certification.assertProviderAvailable()
        }
      })
    }
    if (frameworkId === 'open-science-agent') {
      const execution = createAcpDelegateExecution({
        capacity: options.capacity,
        prepare: (input) => certification.prepare(input),
        assertFrameworkNativeDelegationDisabled: (scope) => {
          // The built-in ACP entry injects only host MCP tools, never package delegate_task.
          if (scope.frameworkId !== 'open-science-agent')
            throw new Error('Mismatched built-in delegation scope')
        },
        createRuntime: (scope, callbacks) => certification.createRuntime(scope, callbacks)
      })
      return Object.freeze({
        frameworkId,
        execution,
        assertAvailable: async () => {
          await certification.assertProviderAvailable()
        }
      })
    }
    const unsupported: never = frameworkId
    throw new Error(`Unsupported delegated-work framework: ${String(unsupported)}`)
  }
})

export { createProductionDelegatedFrameworks }
export type {
  PreparedClaudeCodeDelegateExecution,
  PreparedProductionFrameworkScope,
  ProductionDelegatedFrameworks,
  ProductionDelegatedFrameworksOptions,
  ProductionFrameworkCertification
}
