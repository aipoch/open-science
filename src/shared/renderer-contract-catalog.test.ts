import { describe, expect, it } from 'vitest'

import { WEB_EVENT_CHANNELS, WEB_INVOKE_CHANNELS } from './web-api-map.generated'
import {
  ELECTRON_APPLICATION_COMMAND_CHANNELS,
  RENDERER_CONTRACT_CATALOG,
  RENDERER_CONTRACT_GROUPS
} from './renderer-contract-catalog'
import { projectRendererContractMaps } from './renderer-contract'

const paths = (
  predicate: (contract: (typeof RENDERER_CONTRACT_CATALOG)[number]) => boolean
): string[] => RENDERER_CONTRACT_CATALOG.filter(predicate).map(({ publicPath }) => publicPath)

describe('renderer contract catalog', () => {
  it('installs bulk browser revocation on every renderer with caller authorization in the owner', () => {
    expect(
      RENDERER_CONTRACT_CATALOG.find(
        ({ publicPath }) => publicPath === 'remoteAccess.revokeBrowsers'
      )
    ).toMatchObject({
      surfaceInstallation: { electron: 'preload', localWeb: 'web-rpc', remoteWeb: 'web-rpc' }
    })
    expect(WEB_INVOKE_CHANNELS['remoteAccess.revokeBrowsers']).toBe('remote-access:revoke-browsers')
  })
  it('registers all local model methods across the intended surfaces', () => {
    const group = RENDERER_CONTRACT_GROUPS.find(({ capability }) => capability === 'local-models')
    expect(group?.contracts.map(({ publicPath }) => publicPath).sort()).toEqual([
      'localModels.cancel',
      'localModels.cancelTranscription',
      'localModels.getSnapshot',
      'localModels.install',
      'localModels.prepareTranscription',
      'localModels.remove',
      'localModels.setOcrLanguages',
      'localModels.transcribe'
    ])
    for (const contract of group!.contracts) {
      if (
        [
          'localModels.prepareTranscription',
          'localModels.transcribe',
          'localModels.cancelTranscription'
        ].includes(contract.publicPath)
      ) {
        expect(contract.surfaceInstallation.electron).toBe('preload')
        expect(contract.surfaceInstallation.localWeb).toBe('web-rpc')
        expect(contract.surfaceInstallation.remoteWeb).not.toBe('web-rpc')
        continue
      }
      expect(contract.surfaceInstallation).toMatchObject({
        electron: 'preload',
        localWeb: 'web-rpc',
        remoteWeb: 'web-rpc'
      })
    }
  })

  it('exposes Skill Marketplace browsing, installation, and source listing while keeping source mutations local', () => {
    for (const publicPath of [
      'settings.listSkillMarketplace',
      'settings.getSkillMarketplaceDetail',
      'settings.installSkillMarketplace',
      'settings.startSkillMarketplaceBatch',
      'settings.getSkillMarketplaceBatch',
      'settings.stopSkillMarketplaceBatch',
      'settings.listSkillMarketplaceSources'
    ]) {
      expect(
        RENDERER_CONTRACT_CATALOG.find((contract) => contract.publicPath === publicPath)
      ).toMatchObject({
        surfaceInstallation: { electron: 'preload', localWeb: 'web-rpc', remoteWeb: 'web-rpc' }
      })
    }
    for (const publicPath of [
      'settings.inspectSkillMarketplaceSource',
      'settings.addSkillMarketplaceSource',
      'settings.removeSkillMarketplaceSource'
    ]) {
      expect(
        RENDERER_CONTRACT_CATALOG.find((contract) => contract.publicPath === publicPath)
      ).toMatchObject({
        surfaceInstallation: {
          electron: 'preload',
          localWeb: 'web-rpc',
          remoteWeb: 'unavailable'
        }
      })
    }
  })
  it('exposes organization Skill operations to local Web and Electron', () => {
    expect(
      RENDERER_CONTRACT_CATALOG.find(
        ({ publicPath }) => publicPath === 'settings.organizationSkill'
      )
    ).toMatchObject({
      surfaceInstallation: {
        electron: 'preload',
        localWeb: 'web-rpc',
        remoteWeb: 'unavailable'
      }
    })
    expect(Object.values(WEB_INVOKE_CHANNELS)).toContain('settings:organization-skill')
  })
  it('exposes managed file inspection to remote Web without exposing edits', () => {
    const contracts = new Map(
      RENDERER_CONTRACT_CATALOG.map((contract) => [contract.publicPath, contract])
    )

    expect(contracts.get('managedFileVersions.inspect')).toMatchObject({
      surfaceInstallation: { electron: 'preload', localWeb: 'web-rpc', remoteWeb: 'web-rpc' }
    })
    for (const publicPath of [
      'managedFileVersions.saveTextEdit',
      'managedFileVersions.saveBinaryEdit',
      'managedFileVersions.diffText',
      'managedFileVersions.cancelDiff'
    ]) {
      expect(contracts.get(publicPath)?.surfaceInstallation.remoteWeb).not.toBe('web-rpc')
    }
    expect(WEB_INVOKE_CHANNELS['managedFileVersions.inspect']).toBe('managed-file-versions:inspect')
    expect(WEB_INVOKE_CHANNELS['managedFileVersions.saveTextEdit']).toBe(
      'managed-file-versions:save-text-edit'
    )
    expect(WEB_INVOKE_CHANNELS['managedFileVersions.saveBinaryEdit']).toBe(
      'managed-file-versions:save-binary-edit'
    )
    expect(WEB_INVOKE_CHANNELS['managedFileVersions.diffText']).toBe(
      'managed-file-versions:diff-text'
    )
    expect(WEB_INVOKE_CHANNELS['managedFileVersions.cancelDiff']).toBe(
      'managed-file-versions:cancel-diff'
    )
  })

  it('does not expose the retired Runtime Selection API', () => {
    expect(
      RENDERER_CONTRACT_CATALOG.filter(({ publicPath }) =>
        ['runtime.setSelection', 'runtime.survey'].includes(publicPath)
      )
    ).toEqual([])
    expect(Object.values(WEB_INVOKE_CHANNELS)).not.toContain('runtime:set-selection')
    expect(Object.values(WEB_INVOKE_CHANNELS)).not.toContain('runtime:survey')
  })

  it('does not expose the obsolete disk-scanned Project Files command', () => {
    expect(
      RENDERER_CONTRACT_CATALOG.find(
        ({ publicPath }) => publicPath === 'artifacts.listProjectFiles'
      )
    ).toBeUndefined()
    expect(Object.values(WEB_INVOKE_CHANNELS)).not.toContain('artifacts:list-project-files')
  })

  it('keeps the Remote Access probe local-only', () => {
    expect(
      RENDERER_CONTRACT_CATALOG.find(({ publicPath }) => publicPath === 'remoteAccess.probe')
    ).toMatchObject({
      surfaceInstallation: {
        electron: 'preload',
        localWeb: 'web-rpc',
        remoteWeb: 'rejecting-stub'
      }
    })
  })

  it('keeps every logs command local-only', () => {
    const logs = RENDERER_CONTRACT_GROUPS.find(({ capability }) => capability === 'logs')

    expect(logs?.contracts.length).toBeGreaterThan(0)
    expect(
      logs?.contracts.every(
        ({ surfaceInstallation }) => surfaceInstallation.remoteWeb === 'rejecting-stub'
      )
    ).toBe(true)
  })

  it('keeps custom Connector lifecycle mutations local-only', () => {
    const publicPaths = [
      'settings.addCustomServer',
      'settings.setCustomServerEnabled',
      'settings.removeCustomServer',
      'settings.updateCustomServer'
    ]

    expect(
      publicPaths.map((publicPath) =>
        RENDERER_CONTRACT_CATALOG.find((contract) => contract.publicPath === publicPath)
      )
    ).toEqual(
      publicPaths.map((publicPath) =>
        expect.objectContaining({
          publicPath,
          surfaceInstallation: {
            electron: 'preload',
            localWeb: 'web-rpc',
            remoteWeb: 'rejecting-stub'
          }
        })
      )
    )
  })

  it('publishes remote-access route management only on Electron', () => {
    expect(
      RENDERER_CONTRACT_CATALOG.filter(({ publicPath }) =>
        ['remoteAccess.detect', 'remoteAccess.disable', 'remoteAccess.setMode'].includes(publicPath)
      ).map(({ publicPath, surfaceInstallation, dispatchPolicy }) => ({
        publicPath,
        surfaceInstallation,
        dispatchPolicy
      }))
    ).toEqual(
      ['remoteAccess.detect', 'remoteAccess.disable', 'remoteAccess.setMode'].map((publicPath) => ({
        publicPath,
        surfaceInstallation: {
          electron: 'preload',
          localWeb: 'unavailable',
          remoteWeb: 'unavailable'
        },
        dispatchPolicy: {
          electron: 'electron-ipc-request',
          localWeb: 'none',
          remoteWeb: 'none'
        }
      }))
    )
  })

  it('pins the complete capability-owned inventory and legacy map projection', () => {
    const projection = projectRendererContractMaps(RENDERER_CONTRACT_CATALOG)

    expect(projection.invoke).toEqual(WEB_INVOKE_CHANNELS)
    expect(projection.event).toEqual(WEB_EVENT_CHANNELS)
  })

  it('separates actual Web installation from the generated compatibility projection', () => {
    expect(
      paths(({ surfaceInstallation }) => surfaceInstallation.localWeb === 'browser-native')
    ).toEqual([
      'artifacts.openInBrowser',
      'getRuntimeVersions',
      'saveBlobFile',
      'saveManagedFile',
      'window.close'
    ])
    expect(
      RENDERER_CONTRACT_CATALOG.filter(({ publicPath }) =>
        ['saveBlobFile', 'window.close'].includes(publicPath)
      ).every(
        ({ dispatchPolicy, authorityFlow }) =>
          dispatchPolicy.electron === 'electron-ipc-request' &&
          dispatchPolicy.localWeb === 'surface-native' &&
          authorityFlow.electron === 'electron-sender'
      )
    ).toBe(true)
    expect(
      RENDERER_CONTRACT_CATALOG.find(({ publicPath }) => publicPath === 'saveManagedFile')
    ).toMatchObject({
      dispatchPolicy: {
        electron: 'electron-ipc-request',
        localWeb: 'browser-native-with-direct-application-request',
        remoteWeb: 'browser-native-with-direct-application-request'
      },
      authorityFlow: {
        electron: 'electron-sender',
        localWeb: 'caller-context',
        remoteWeb: 'caller-context'
      }
    })

    expect(
      paths(
        ({ surfaceInstallation, eventDeliverability }) =>
          surfaceInstallation.localWeb === 'web-event' &&
          eventDeliverability.localWeb !== 'application-event'
      )
    ).toEqual([])
  })

  it('records every intentional and known-deviating argument codec without normalizing it', () => {
    expect(
      RENDERER_CONTRACT_CATALOG.find(({ publicPath }) => publicPath === 'sessions.importPackage')
        ?.parameterCodec
    ).toEqual({ electron: 'session-package-import-file', web: 'positional' })
    expect(
      RENDERER_CONTRACT_CATALOG.find(({ publicPath }) => publicPath === 'uploads.stageLocalFile')
        ?.parameterCodec
    ).toEqual({ electron: 'native-file-upload-request', web: 'native-file-upload-request' })

    expect(
      RENDERER_CONTRACT_CATALOG.filter(({ publicPath }) =>
        ['acp.connect', 'acp.createSession'].includes(publicPath)
      ).map(({ publicPath, parameterCodec }) => ({ publicPath, parameterCodec }))
    ).toEqual([
      {
        publicPath: 'acp.connect',
        parameterCodec: {
          electron: 'default-empty-object',
          web: 'default-empty-object-absent-only'
        }
      },
      {
        publicPath: 'acp.createSession',
        parameterCodec: {
          electron: 'default-empty-object',
          web: 'default-empty-object-absent-only'
        }
      }
    ])

    expect(
      RENDERER_CONTRACT_CATALOG.find(({ publicPath }) => publicPath === 'notebookEnv.cancel')
        ?.parameterCodec
    ).toEqual({ electron: 'optional-argument-slot', web: 'positional' })

    expect(
      paths(
        ({ parameterCodec, surfaceInstallation }) =>
          surfaceInstallation.localWeb === 'web-rpc' &&
          parameterCodec.electron !== parameterCodec.web
      )
    ).toEqual([
      'acp.connect',
      'acp.createSession',
      'notebookEnv.cancel',
      'sessions.importPackage',
      'sessions.saveSession'
    ])

    const explicitEquivalentTransforms = paths(
      ({ parameterCodec }) =>
        parameterCodec.electron === parameterCodec.web &&
        parameterCodec.web !== 'positional' &&
        parameterCodec.web !== 'event-listener' &&
        parameterCodec.web !== 'surface-native'
    )
    expect(explicitEquivalentTransforms).toEqual([
      'packageAttachments.expandDroppedPaths',
      'runtime.describeUsage',
      'runtime.getEnablement',
      'runtime.listPackageCounts',
      'runtime.listPackages',
      'runtime.registerInterpreter',
      'runtime.setEnvironmentEnabled',
      'runtime.setInstallAuthorized',
      'runtime.setSandboxAccess',
      'runtime.unregisterInterpreter',
      'storage.commitAndRelaunch',
      'storage.discardMigratedCopy',
      'storage.inspectDataRoot',
      'storage.migrate',
      'storage.setDataRootAndRelaunch',
      'storage.validateDataRoot',
      'uploads.stageLocalFile'
    ])
  })

  it('preserves Specialist, Permission, and Compute surface asymmetry', () => {
    const specialist = RENDERER_CONTRACT_CATALOG.filter(({ publicPath }) =>
      publicPath.startsWith('specialist.')
    )
    expect(specialist).toHaveLength(35)
    expect(
      specialist
        .filter(({ surfaceInstallation }) => surfaceInstallation.remoteWeb !== 'unavailable')
        .map(({ publicPath }) => publicPath)
    ).toEqual([
      'specialist.abortPackageUpload',
      'specialist.beginPackageUpload',
      'specialist.cancelMarketplaceCandidate',
      'specialist.cancelPackage',
      'specialist.delete',
      'specialist.getMarketplaceRelease',
      'specialist.installMarketplace',
      'specialist.installPackage',
      'specialist.list',
      'specialist.listMarketplace',
      'specialist.onCatalogChanged',
      'specialist.prepareMarketplaceInstall',
      'specialist.previewDelete',
      'specialist.previewPackageUpload',
      'specialist.setEnabled',
      'specialist.setSessionSpecialist',
      'specialist.update'
    ])

    const permissionPaths = [
      'acp.respondToPermission',
      'acp.revokePermissionGrant',
      'acp.setPermissionProfile',
      'permissions.extendUndo',
      'permissions.list',
      'permissions.restore',
      'permissions.revoke'
    ]
    expect(
      RENDERER_CONTRACT_CATALOG.filter(({ publicPath }) =>
        permissionPaths.includes(publicPath)
      ).every(
        ({ surfaceInstallation, authorityFlow }) =>
          surfaceInstallation.remoteWeb === 'web-rpc' &&
          authorityFlow.remoteWeb === 'caller-context'
      )
    ).toBe(true)

    const compute = RENDERER_CONTRACT_CATALOG.filter(({ publicPath }) =>
      publicPath.startsWith('compute.')
    )
    expect(compute).toHaveLength(60)
    expect(
      compute
        .filter(({ surfaceInstallation }) => surfaceInstallation.remoteWeb === 'rejecting-stub')
        .map(({ publicPath }) => publicPath)
    ).toEqual([
      'compute.accountStatus',
      'compute.cancelAccountConnection',
      'compute.changeAuthentication',
      'compute.connectAccount',
      'compute.createHostedTarget',
      'compute.createKubernetesTarget',
      'compute.createModalTarget',
      'compute.createPassword',
      'compute.createRayTarget',
      'compute.disconnectAccount',
      'compute.download',
      'compute.getComputePythonRuntime',
      'compute.jobsSetRemoteCleanup',
      'compute.listRayTokens',
      'compute.passwordCapability',
      'compute.removeRayToken',
      'compute.resetPassword',
      'compute.revealInFolder',
      'compute.selectComputePythonRuntime',
      'compute.setRayToken',
      'compute.updateTarget',
      'compute.useLocalAccount',
      'compute.verifyTarget'
    ])
  })

  it('publishes Session projection reads on every renderer surface', () => {
    const projectionReads = RENDERER_CONTRACT_CATALOG.filter(({ publicPath }) =>
      ['sessions.list', 'sessions.loadOne', 'sessions.loadUsage'].includes(publicPath)
    )

    expect(projectionReads).toHaveLength(3)
    expect(
      projectionReads.every(
        ({ surfaceInstallation }) =>
          surfaceInstallation.electron === 'preload' &&
          surfaceInstallation.localWeb === 'web-rpc' &&
          surfaceInstallation.remoteWeb === 'web-rpc'
      )
    ).toBe(true)
  })

  it('keeps opening Session recovery folders on the Electron surface', () => {
    expect(
      RENDERER_CONTRACT_CATALOG.find(
        ({ publicPath }) => publicPath === 'sessions.openRecoveryFolder'
      )
    ).toMatchObject({
      surfaceInstallation: {
        electron: 'preload',
        localWeb: 'unavailable',
        remoteWeb: 'unavailable'
      },
      dispatchPolicy: {
        electron: 'electron-ipc-request',
        localWeb: 'none',
        remoteWeb: 'none'
      }
    })
  })

  it('records the paired window lifecycle channels and teardown ordering', () => {
    const lifecycleFor = (publicPath: string): unknown =>
      RENDERER_CONTRACT_CATALOG.find((contract) => contract.publicPath === publicPath)
        ?.lifecycleDispatch

    expect(lifecycleFor('window.onCloseActivePane')).toEqual({
      activateChannel: 'shortcut:close-active-pane-ready',
      activate: 'after-subscribe',
      deactivateChannel: 'shortcut:close-active-pane-unready',
      deactivate: 'after-unsubscribe'
    })
    expect(lifecycleFor('window.announceWindowFindReady')).toEqual({
      activateChannel: 'shortcut:window-find-ready',
      activate: 'on-call',
      deactivateChannel: 'shortcut:window-find-unready',
      deactivate: 'on-dispose'
    })
  })

  it('keeps preview frame context-menu requests on the Electron surface only', () => {
    expect(
      RENDERER_CONTRACT_CATALOG.find(
        ({ publicPath }) => publicPath === 'previewContextMenu.onRequested'
      )
    ).toMatchObject({
      kind: 'event',
      channel: 'preview-context-menu:requested',
      surfaceInstallation: {
        electron: 'preload',
        localWeb: 'unavailable',
        remoteWeb: 'unavailable'
      },
      dispatchPolicy: {
        electron: 'electron-ipc-subscription',
        localWeb: 'none',
        remoteWeb: 'none'
      },
      mapProjection: 'none'
    })
  })

  it('publishes the complete Memory capability from the typed renderer contract', () => {
    const memory = RENDERER_CONTRACT_GROUPS.find(({ capability }) => capability === 'memory')

    expect(
      memory?.contracts.map(({ publicPath, channel, kind, applicationCommand }) => ({
        publicPath,
        channel,
        kind,
        applicationCommand
      }))
    ).toEqual([
      {
        publicPath: 'memory.clearAll',
        channel: 'memory:clear-all',
        kind: 'method',
        applicationCommand: 'runtime-validated'
      },
      {
        publicPath: 'memory.createCategory',
        channel: 'memory:create-category',
        kind: 'method',
        applicationCommand: 'runtime-validated'
      },
      {
        publicPath: 'memory.createEntry',
        channel: 'memory:create-entry',
        kind: 'method',
        applicationCommand: 'runtime-validated'
      },
      {
        publicPath: 'memory.deleteCategory',
        channel: 'memory:delete-category',
        kind: 'method',
        applicationCommand: 'runtime-validated'
      },
      {
        publicPath: 'memory.deleteEntry',
        channel: 'memory:delete-entry',
        kind: 'method',
        applicationCommand: 'runtime-validated'
      },
      {
        publicPath: 'memory.onChanged',
        channel: 'memory:changed',
        kind: 'event',
        applicationCommand: undefined
      },
      {
        publicPath: 'memory.setEnabled',
        channel: 'memory:set-enabled',
        kind: 'method',
        applicationCommand: 'runtime-validated'
      },
      {
        publicPath: 'memory.snapshot',
        channel: 'memory:snapshot',
        kind: 'method',
        applicationCommand: 'runtime-validated'
      },
      {
        publicPath: 'memory.updateCategory',
        channel: 'memory:update-category',
        kind: 'method',
        applicationCommand: 'runtime-validated'
      },
      {
        publicPath: 'memory.updateEntry',
        channel: 'memory:update-entry',
        kind: 'method',
        applicationCommand: 'runtime-validated'
      }
    ])
  })

  it('marks the runtime-validated command slice', () => {
    expect(paths(({ applicationCommand }) => applicationCommand === 'runtime-validated')).toEqual([
      'acp.discardUnavailablePlan',
      'acp.respondPlan',
      'acp.respondToElicitation',
      'acp.respondToPermission',
      'acp.setForegroundSessions',
      'bookmarks.create',
      'bookmarks.delete',
      'bookmarks.list',
      'bookmarks.resolvePdfSource',
      'bookmarks.updateNote',
      'caseAttachments.close',
      'caseAttachments.open',
      'caseAttachments.progress',
      'caseAttachments.read',
      'lifecycle.claimRuntimeWriter',
      'literature.addPdf',
      'literature.cancelPdfImport',
      'literature.cancelRelated',
      'literature.citationStyles',
      'literature.collect',
      'literature.completeMetadata',
      'literature.exportRecord',
      'literature.formatDocument',
      'literature.formatReferences',
      'literature.fullText',
      'literature.get',
      'literature.getCandidateStates',
      'literature.importPdf',
      'literature.importRecords',
      'literature.jobs',
      'literature.journals',
      'literature.lookupMetadata',
      'literature.overviewBatch',
      'literature.publicationCheck',
      'literature.related',
      'literature.search',
      'literature.searchSource',
      'literature.sources',
      'literature.studySnapshot',
      'literature.supplementAttachment',
      'literature.supplementAttachmentProgress',
      'literature.supplements',
      'literature.team',
      'literature.transact',
      'memory.clearAll',
      'memory.createCategory',
      'memory.createEntry',
      'memory.deleteCategory',
      'memory.deleteEntry',
      'memory.setEnabled',
      'memory.snapshot',
      'memory.updateCategory',
      'memory.updateEntry',
      'pdfAnnotations.cancelImport',
      'pdfAnnotations.create',
      'pdfAnnotations.delete',
      'pdfAnnotations.importNative',
      'pdfAnnotations.list',
      'pdfAnnotations.reconcile',
      'pdfAnnotations.update',
      'pdfStructure.cancel',
      'pdfStructure.clearCache',
      'pdfStructure.parse',
      'pdfStructure.readCached',
      'pdfStructure.readThumbnail',
      'projects.cancelPromptOptimization',
      'projects.create',
      'projects.delete',
      'projects.get',
      'projects.list',
      'projects.listDeletionCleanup',
      'projects.optimizePrompt',
      'projects.recordOptimizationEvent',
      'projects.retryDeletionCleanup',
      'projects.update',
      'projects.updateArchive',
      'resourceRecording.getState',
      'resourceRecording.start',
      'resourceRecording.stop',
      'schedules.create',
      'schedules.delete',
      'schedules.edit',
      'schedules.get',
      'schedules.history',
      'schedules.list',
      'sessionReplay.get',
      'sessionReplay.getSelectionSnapshot',
      'sessionReplay.list',
      'sessionReplay.listSelectionSnapshots',
      'sessionReplay.saveSelectionSnapshot',
      'sessionReplay.saveView',
      'sessionReplay.unlinkSession',
      'sessions.cancelDiagnostics',
      'sessions.deleteRecoveryFile',
      'sessions.deleteSession',
      'sessions.editDetails',
      'sessions.exportDiagnostics',
      'sessions.exportPackage',
      'sessions.filterPdfContextCandidates',
      'sessions.fork',
      'sessions.importPackage',
      'sessions.inspectDiagnostics',
      'sessions.linkPdfContext',
      'sessions.orgCaseCancelImport',
      'sessions.orgCaseDetail',
      'sessions.orgCaseImport',
      'sessions.orgCasesList',
      'sessions.packageOperation',
      'sessions.rename',
      'sessions.retryRuntimeTerminalCommit',
      'sessions.setDelegationPolicy',
      'sessions.setPinned',
      'sessions.unlinkPdfContext',
      'sessions.updateArchive',
      'sessions.useCaseCatalog',
      'sessions.useCaseHasAttachments',
      'sessions.useCaseIntroduction',
      'settings.getSettings',
      'speech.cancelReadAnswer',
      'speech.readAnswerPcmChunk',
      'speech.readAnswerSegment',
      'tags.create',
      'tags.delete',
      'tags.reorder',
      'tags.setAssignment',
      'tags.snapshot',
      'tags.update',
      'uploads.finalizeSession',
      'uploads.recoverDraft'
    ])
    expect(ELECTRON_APPLICATION_COMMAND_CHANNELS).toEqual([
      'acp:discard-unavailable-plan',
      'acp:respond-elicitation',
      'acp:respond-permission',
      'acp:respond-plan',
      'acp:set-foreground-sessions',
      'bookmarks:create',
      'bookmarks:delete',
      'bookmarks:list',
      'bookmarks:resolve-pdf-source',
      'bookmarks:update-note',
      'caseAttachments:close',
      'caseAttachments:open',
      'caseAttachments:progress',
      'caseAttachments:read',
      'lifecycle:claim-runtime-writer',
      'literature:add-pdf',
      'literature:cancel-pdf-import',
      'literature:cancel-related',
      'literature:citation-styles',
      'literature:collect',
      'literature:complete-metadata',
      'literature:export-record',
      'literature:format-document',
      'literature:format-references',
      'literature:full-text',
      'literature:get',
      'literature:get-candidate-states',
      'literature:import-pdf',
      'literature:import-records',
      'literature:jobs',
      'literature:journals',
      'literature:lookup-metadata',
      'literature:overview-batch',
      'literature:publication-check',
      'literature:related',
      'literature:search',
      'literature:search-source',
      'literature:sources',
      'literature:study-snapshot',
      'literature:supplement-attachment',
      'literature:supplement-attachment-progress',
      'literature:supplements',
      'literature:team',
      'literature:transact',
      'memory:clear-all',
      'memory:create-category',
      'memory:create-entry',
      'memory:delete-category',
      'memory:delete-entry',
      'memory:set-enabled',
      'memory:snapshot',
      'memory:update-category',
      'memory:update-entry',
      'pdf-annotations:cancel-import',
      'pdf-annotations:create',
      'pdf-annotations:delete',
      'pdf-annotations:import-native',
      'pdf-annotations:list',
      'pdf-annotations:reconcile',
      'pdf-annotations:update',
      'pdf-structure:cancel',
      'pdf-structure:clear-cache',
      'pdf-structure:parse',
      'pdf-structure:read-cached',
      'pdf-structure:read-thumbnail',
      'projects:cancel-prompt-optimization',
      'projects:create',
      'projects:delete',
      'projects:get',
      'projects:list',
      'projects:list-deletion-cleanup',
      'projects:optimize-prompt',
      'projects:record-optimization-event',
      'projects:retry-deletion-cleanup',
      'projects:update',
      'projects:update-archive',
      'resource-recording:get-state',
      'resource-recording:start',
      'resource-recording:stop',
      'schedules:create',
      'schedules:delete',
      'schedules:edit',
      'schedules:get',
      'schedules:history',
      'schedules:list',
      'session-replay:get',
      'session-replay:get-selection-snapshot',
      'session-replay:list',
      'session-replay:list-selection-snapshots',
      'session-replay:save-selection-snapshot',
      'session-replay:save-view',
      'session-replay:unlink-session',
      'sessions:cancel-diagnostics',
      'sessions:delete-recovery-file',
      'sessions:delete-session',
      'sessions:edit-details',
      'sessions:export-diagnostics',
      'sessions:export-package',
      'sessions:filter-pdf-context-candidates',
      'sessions:fork',
      'sessions:import-package',
      'sessions:inspect-diagnostics',
      'sessions:link-pdf-context',
      'sessions:org-case-cancel-import',
      'sessions:org-case-detail',
      'sessions:org-case-import',
      'sessions:org-cases-list',
      'sessions:package-operation',
      'sessions:rename',
      'sessions:retry-runtime-terminal-commit',
      'sessions:set-delegation-policy',
      'sessions:set-pinned',
      'sessions:unlink-pdf-context',
      'sessions:update-archive',
      'sessions:use-case-catalog',
      'sessions:use-case-has-attachments',
      'sessions:use-case-introduction',
      'settings:get-settings',
      'speech:cancel-read-answer',
      'speech:read-answer-pcm-chunk',
      'speech:read-answer-segment',
      'tags:create',
      'tags:delete',
      'tags:reorder',
      'tags:set-assignment',
      'tags:snapshot',
      'tags:update',
      'uploads:finalize-session',
      'uploads:recover-draft'
    ])
  })
})
