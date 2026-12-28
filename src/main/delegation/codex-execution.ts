import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { terminateProcessTree } from '../process-tree'
import { codexFramework } from '../agent-framework/codex'
import type { AgentFramework, AgentSpawnInput } from '../agent-framework/types'
import type { CodexCapabilities } from './codex-capabilities'
import {
  createAcpDelegateExecution,
  type AcpDelegateExecutionCallbacks,
  type AcpDelegateRuntime,
  type DelegateExecutionCapability,
  type DelegateExecutionProvenance
} from './acp-execution'
import type { DelegateExecution, DelegateExecutionInput } from './execution-port'

type PreparedCodexDelegateExecution = Readonly<{
  executionId: string
  provenance: DelegateExecutionProvenance
  workspace: Readonly<{ cwd: string }>
  runtimeHome: string
  capability: DelegateExecutionCapability
  codexCapabilities: CodexCapabilities
  // A shared Attempt runs in a pool-owned process and has no launch of its own.
  spawn?: AgentSpawnInput
  sharedRuntimeKey?: string
  releaseResources?(): Promise<void> | void
  disposeResources?(): Promise<void> | void
}>

type CodexDelegateExecutionOptions = Readonly<{
  capacity: number
  framework?: Pick<AgentFramework, 'spawn'>
  prepare(
    input: DelegateExecutionInput
  ): Promise<PreparedCodexDelegateExecution> | PreparedCodexDelegateExecution
  createRuntime(
    scope: PreparedCodexDelegateExecution,
    callbacks: AcpDelegateExecutionCallbacks,
    agentProcess?: ChildProcessWithoutNullStreams
  ): AcpDelegateRuntime
  assertProviderAvailable?(): Promise<void> | void
}>

type CodexDelegateExecution = Readonly<{
  execution: DelegateExecution
  assertAvailable(): Promise<void>
}>

const assertCodexLaunchIsolated = (spawn: AgentSpawnInput, runtimeHome: string): void => {
  if (spawn.env.CODEX_HOME !== runtimeHome || spawn.env.HOME !== runtimeHome) {
    throw new Error('Codex delegated execution requires an isolated runtime home.')
  }
  let config: {
    agents?: { enabled?: unknown }
    features?: { multi_agent?: unknown; multi_agent_v2?: unknown }
  }
  try {
    config = JSON.parse(spawn.env.CODEX_CONFIG ?? '') as typeof config
  } catch {
    throw new Error('Codex delegated execution requires an auditable CODEX_CONFIG.')
  }
  if (
    config.agents?.enabled !== false ||
    config.features?.multi_agent !== false ||
    config.features.multi_agent_v2 !== false
  ) {
    throw new Error('Codex native multi-agent features must be disabled.')
  }
}

const createCodexDelegateExecution = (
  options: CodexDelegateExecutionOptions
): CodexDelegateExecution => {
  const prepared = new WeakMap<object, PreparedCodexDelegateExecution>()
  const issuedRuntimeHomes = new Set<string>()
  const issuedRuntimes = new WeakSet<object>()
  const execution = createAcpDelegateExecution({
    capacity: options.capacity,
    async prepare(input) {
      const scope = await options.prepare(input)
      if (issuedRuntimeHomes.has(scope.runtimeHome)) {
        throw new Error('Codex delegated execution cannot reuse a runtime home.')
      }
      issuedRuntimeHomes.add(scope.runtimeHome)
      const wrapped = Object.freeze({ ...scope, frameworkId: 'codex' })
      prepared.set(wrapped, scope)
      return wrapped
    },
    assertFrameworkNativeDelegationDisabled(scope) {
      const codexScope = prepared.get(scope)
      if (!codexScope) throw new Error('unknown Codex delegated execution scope')
      if (!codexScope.codexCapabilities) throw new Error('Missing Codex capability evidence.')
      if (codexScope.sharedRuntimeKey) return
      if (!codexScope.spawn) throw new Error('Codex delegated launch is unavailable.')
      assertCodexLaunchIsolated(codexScope.spawn, codexScope.runtimeHome)
      codexScope.codexCapabilities.assertCurrent(codexScope.spawn)
    },
    createRuntime(scope, callbacks) {
      const codexScope = prepared.get(scope)
      if (!codexScope) throw new Error('unknown Codex delegated execution scope')
      if (codexScope.sharedRuntimeKey) return options.createRuntime(codexScope, callbacks)
      if (!codexScope.spawn) throw new Error('Codex delegated launch is unavailable.')
      codexScope.codexCapabilities.assertCurrent(codexScope.spawn)
      const agentProcess = (options.framework ?? codexFramework).spawn(codexScope.spawn)
      let runtime: AcpDelegateRuntime
      try {
        runtime = options.createRuntime(codexScope, callbacks, agentProcess)
      } catch (error) {
        void terminateProcessTree(agentProcess)
        throw error
      }
      if (issuedRuntimes.has(runtime)) {
        void terminateProcessTree(agentProcess)
        throw new Error('Codex delegated execution requires an independent runtime connection.')
      }
      issuedRuntimes.add(runtime)
      return runtime
    }
  })

  return Object.freeze({
    execution,
    async assertAvailable() {
      await options.assertProviderAvailable?.()
    }
  })
}

export { assertCodexLaunchIsolated, createCodexDelegateExecution }
export type {
  CodexDelegateExecution,
  CodexDelegateExecutionOptions,
  PreparedCodexDelegateExecution
}
