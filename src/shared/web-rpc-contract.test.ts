import { describe, expect, it } from 'vitest'

import { WEB_EVENT_CHANNELS, WEB_INVOKE_CHANNELS } from './web-api-map.generated'
import {
  isWebRpcChannel,
  isWebRpcEventChannel,
  WEB_EVENT_STREAM_PROTOCOL_VERSION,
  WEB_RPC_ALLOWED_CHANNELS,
  WEB_RPC_CAPABILITY_UPDATE_CLI_V1,
  WEB_RPC_PROTOCOL_VERSION,
  WEB_RPC_UNAVAILABLE_CHANNELS,
  webRpcBootstrapSchema,
  webRpcRequestSchema,
  webRpcResponseSchema
} from './web-rpc-contract'

describe('Web RPC contract', () => {
  it('accepts source diagnostics only for metadata lookup errors', () => {
    const parameters = { failures: [{ source: 'europe-pmc', reason: 'rate-limit' }] }
    const response = (code: string, details: unknown): unknown => ({
      protocolVersion: WEB_RPC_PROTOCOL_VERSION,
      ok: false,
      error: { code, message: 'Reference metadata lookup failed.', parameters: details }
    })
    for (const code of [
      'literature-metadata-lookup-failed',
      'literature-metadata-temporarily-unavailable'
    ]) {
      const payload = response(code, parameters)
      expect(webRpcResponseSchema.parse(payload)).toEqual(payload)
      expect(webRpcResponseSchema.safeParse(response(code, { macro: 'unexpected' })).success).toBe(
        false
      )
    }
    expect(webRpcResponseSchema.safeParse(response('command-failed', parameters)).success).toBe(
      false
    )
  })

  it('classifies every preload invoke channel into the positive allowlist or explicit exclusions', () => {
    const preloadChannels = [...new Set(Object.values(WEB_INVOKE_CHANNELS))].sort()
    const classifiedChannels = [
      ...new Set([...WEB_RPC_ALLOWED_CHANNELS, ...WEB_RPC_UNAVAILABLE_CHANNELS])
    ].sort()

    expect(classifiedChannels).toEqual(preloadChannels)
    expect(WEB_RPC_ALLOWED_CHANNELS).toContain('projects:list')
    expect(WEB_RPC_ALLOWED_CHANNELS).not.toContain('window:close')
    expect(WEB_RPC_UNAVAILABLE_CHANNELS.every((channel) => !isWebRpcChannel(channel))).toBe(true)
  })

  it.each([
    'sessions:inspect-diagnostics',
    'sessions:export-diagnostics',
    'sessions:cancel-diagnostics'
  ])('keeps native diagnostic command %s outside Web RPC', (channel) => {
    expect(WEB_RPC_UNAVAILABLE_CHANNELS).toContain(channel)
    expect(WEB_RPC_ALLOWED_CHANNELS).not.toContain(channel)
    expect(isWebRpcChannel(channel)).toBe(false)
  })

  it('uses the generated event interface as its positive event allowlist', () => {
    const preloadEvents = [...new Set(Object.values(WEB_EVENT_CHANNELS))].sort()
    expect(preloadEvents.every(isWebRpcEventChannel)).toBe(true)
    expect(isWebRpcEventChannel('test:internal')).toBe(false)
  })

  it('pins the local Web Specialist, Permission, and Compute surface asymmetry', () => {
    const invokePaths = Object.keys(WEB_INVOKE_CHANNELS)
    const eventPaths = Object.keys(WEB_EVENT_CHANNELS)

    expect(invokePaths.filter((path) => path.startsWith('specialist.'))).toEqual([
      'specialist.abortPackageUpload',
      'specialist.addMarketplaceSource',
      'specialist.beginPackageUpload',
      'specialist.cancelHandoff',
      'specialist.cancelMarketplaceCandidate',
      'specialist.cancelPackage',
      'specialist.create',
      'specialist.delete',
      'specialist.duplicate',
      'specialist.exportSpecialist',
      'specialist.getHandoffEvents',
      'specialist.getMarketplaceDownloadProgress',
      'specialist.getMarketplaceRelease',
      'specialist.inspectGitHubMarketplaceSource',
      'specialist.installMarketplace',
      'specialist.installPackage',
      'specialist.list',
      'specialist.listMarketplace',
      'specialist.prepareMarketplaceInstall',
      'specialist.previewDelete',
      'specialist.previewExport',
      'specialist.previewPackageUpload',
      'specialist.removeMarketplaceSource',
      'specialist.resolveSessionSpecialist',
      'specialist.retryHandoff',
      'specialist.setEnabled',
      'specialist.setSessionSpecialist',
      'specialist.update'
    ])
    expect(eventPaths.filter((path) => path.startsWith('specialist.'))).toEqual([
      'specialist.onCatalogChanged',
      'specialist.onHandoffLifecycleEvent'
    ])

    expect(invokePaths.filter((path) => path.startsWith('permissions.'))).toEqual([
      'permissions.extendUndo',
      'permissions.list',
      'permissions.restore',
      'permissions.restoreDefaults',
      'permissions.revoke'
    ])
    expect(
      [
        WEB_INVOKE_CHANNELS['acp.respondToPermission'],
        WEB_INVOKE_CHANNELS['acp.revokePermissionGrant'],
        WEB_INVOKE_CHANNELS['acp.setPermissionProfile'],
        ...invokePaths
          .filter((path) => path.startsWith('permissions.'))
          .map((path) => WEB_INVOKE_CHANNELS[path as keyof typeof WEB_INVOKE_CHANNELS])
      ].every(isWebRpcChannel)
    ).toBe(true)
    expect(WEB_EVENT_CHANNELS['acp.onPermissionRequest']).toBe('acp:permission-request')
    expect(WEB_EVENT_CHANNELS['permissions.onChanged']).toBe('permissions:changed')

    expect(invokePaths.filter((path) => path.startsWith('compute.'))).toEqual([
      'compute.accountStatus',
      'compute.bookmarksGet',
      'compute.bookmarksSet',
      'compute.cancelAccountConnection',
      'compute.changeAuthentication',
      'compute.concurrencySet',
      'compute.connectAccount',
      'compute.create',
      'compute.createHostedTarget',
      'compute.createKubernetesTarget',
      'compute.createModalTarget',
      'compute.createPassword',
      'compute.createRayTarget',
      'compute.delete',
      'compute.deletionStatus',
      'compute.detailsGet',
      'compute.detailsSave',
      'compute.disconnectAccount',
      'compute.download',
      'compute.enabledHostsGet',
      'compute.enabledHostsSet',
      'compute.executionModeSet',
      'compute.get',
      'compute.getComputePythonRuntime',
      'compute.hostEnabledSet',
      'compute.hostSelectedSet',
      'compute.jobsCancel',
      'compute.jobsList',
      'compute.jobsMarkConsumed',
      'compute.jobsPendingNotification',
      'compute.jobsRetryHarvest',
      'compute.jobsSetRemoteCleanup',
      'compute.jobsTransitionAnalysis',
      'compute.list',
      'compute.listDir',
      'compute.listHostedTargets',
      'compute.listKubernetesTargets',
      'compute.listModalTargets',
      'compute.listRayTargets',
      'compute.listRayTokens',
      'compute.passwordCapability',
      'compute.probe',
      'compute.readOutputPreview',
      'compute.removeRayToken',
      'compute.replayApproval',
      'compute.replayPendingApprovals',
      'compute.resetPassword',
      'compute.respondApproval',
      'compute.revealInFolder',
      'compute.scratchClear',
      'compute.scratchSet',
      'compute.selectComputePythonRuntime',
      'compute.setRayToken',
      'compute.sshConfigAliases',
      'compute.updateTarget',
      'compute.useLocalAccount',
      'compute.verifyTarget'
    ])
    expect(
      invokePaths
        .filter((path) => path.startsWith('compute.'))
        .map((path) => WEB_INVOKE_CHANNELS[path as keyof typeof WEB_INVOKE_CHANNELS])
        .every(isWebRpcChannel)
    ).toBe(true)
    expect(eventPaths.filter((path) => path.startsWith('compute.'))).toEqual([
      'compute.onApprovalRequest',
      'compute.onApprovalSettled',
      'compute.onJobUpdated'
    ])
  })

  it('pins the local Web Notebook, environment, and runtime surfaces', () => {
    const invokePaths = Object.keys(WEB_INVOKE_CHANNELS)
    const eventPaths = Object.keys(WEB_EVENT_CHANNELS)

    expect(invokePaths.filter((path) => path.startsWith('notebook.'))).toEqual([
      'notebook.abortCodeCell',
      'notebook.appendCodeCell',
      'notebook.backgroundTasks',
      'notebook.beginCodeCell',
      'notebook.cancelBackgroundRun',
      'notebook.execute',
      'notebook.exportIpynb',
      'notebook.exportIpynbAll',
      'notebook.finishCodeCell',
      'notebook.getBackgroundRun',
      'notebook.getMemoryPolicyState',
      'notebook.getProcessMonitor',
      'notebook.getProjectActivity',
      'notebook.getProjectResources',
      'notebook.getReference',
      'notebook.getResourceRelease',
      'notebook.inspectNamespace',
      'notebook.readInputPreview',
      'notebook.releaseSessionResources',
      'notebook.restart',
      'notebook.retryResourceRelease',
      'notebook.runCell',
      'notebook.runEvidence',
      'notebook.runFigure',
      'notebook.runIndex',
      'notebook.shutdown',
      'notebook.state',
      'notebook.terminateMonitoredProcess'
    ])
    expect(invokePaths.filter((path) => path.startsWith('notebookEnv.'))).toEqual([
      'notebookEnv.cancel',
      'notebookEnv.getStatus',
      'notebookEnv.provision',
      'notebookEnv.repair'
    ])
    expect(invokePaths.filter((path) => path.startsWith('runtime.'))).toEqual([
      'runtime.describeUsage',
      'runtime.getAgentEnvironmentCreationEnabled',
      'runtime.getEnablement',
      'runtime.listEnvironments',
      'runtime.listPackageCounts',
      'runtime.listPackages',
      'runtime.pickInterpreter',
      'runtime.registerInterpreter',
      'runtime.setAgentEnvironmentCreationEnabled',
      'runtime.setEnvironmentEnabled',
      'runtime.setInstallAuthorized',
      'runtime.setSandboxAccess',
      'runtime.unregisterInterpreter'
    ])
    expect(eventPaths.filter((path) => path.startsWith('notebook.'))).toEqual([
      'notebook.onAvailable',
      'notebook.onChanged',
      'notebook.onExecutionRefused',
      'notebook.onMemoryPolicyChanged',
      'notebook.onMemoryRejected'
    ])
    // This generated mapping remains dormant for Web: production publishes environment progress
    // directly to Electron BrowserWindows and never adds it to ApplicationEventMap.
    expect(eventPaths.filter((path) => path.startsWith('notebookEnv.'))).toEqual([
      'notebookEnv.onProgress'
    ])
  })

  it('validates versioned request and response envelopes at runtime', () => {
    expect(
      webRpcRequestSchema.safeParse({
        protocolVersion: WEB_RPC_PROTOCOL_VERSION,
        args: [{ projectId: 'project-1' }, Uint8Array.from([1, 2, 3])]
      }).success
    ).toBe(true)
    expect(webRpcRequestSchema.safeParse({ protocolVersion: 2, args: [] }).success).toBe(false)
    expect(
      webRpcRequestSchema.safeParse({
        protocolVersion: WEB_RPC_PROTOCOL_VERSION,
        args: 'not-an-array'
      }).success
    ).toBe(false)
    expect(
      webRpcResponseSchema.safeParse({
        protocolVersion: WEB_RPC_PROTOCOL_VERSION,
        ok: false,
        error: { code: 'invalid_request', message: 'Invalid request.' }
      }).success
    ).toBe(true)
    expect(
      webRpcResponseSchema.safeParse({
        protocolVersion: WEB_RPC_PROTOCOL_VERSION,
        ok: false,
        error: {
          code: 'invalid-command-arguments',
          message: 'Invalid project request.'
        }
      }).success
    ).toBe(true)
  })

  it.each([{ electron: '1', chrome: '1', node: '1' }, { node: '24.21.0' }])(
    'accepts desktop and Node host versions in bootstrap data: %j',
    (versions) => {
      expect(
        webRpcBootstrapSchema.safeParse({
          platform: 'test',
          webCallerLocation: 'local',
          versions,
          rpcProtocolVersion: WEB_RPC_PROTOCOL_VERSION,
          rpcCapabilities: [WEB_RPC_CAPABILITY_UPDATE_CLI_V1],
          rpcChannels: [],
          eventStream: {
            protocolVersion: WEB_EVENT_STREAM_PROTOCOL_VERSION,
            streamId: 'stream-1',
            latestSequence: 0
          }
        }).success
      ).toBe(true)
    }
  )

  it('accepts bootstrap data from an older protocol-v1 Main without caller location', () => {
    expect(
      webRpcBootstrapSchema.safeParse({
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' },
        rpcProtocolVersion: WEB_RPC_PROTOCOL_VERSION,
        rpcCapabilities: [WEB_RPC_CAPABILITY_UPDATE_CLI_V1],
        rpcChannels: [],
        eventStream: {
          protocolVersion: WEB_EVENT_STREAM_PROTOCOL_VERSION,
          streamId: 'stream-1',
          latestSequence: 0
        }
      }).success
    ).toBe(true)
  })
})
