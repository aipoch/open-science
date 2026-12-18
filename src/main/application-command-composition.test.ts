import { composeHandoff } from './composition/handoff'
import { specialistDesktopCommandGroup } from './specialist/desktop-commands'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const routerFactoryControl = vi.hoisted(() => ({
  actual: undefined as ((onDiagnostic?: unknown) => unknown) | undefined,
  replacement: undefined as ((onDiagnostic?: unknown) => unknown) | undefined
}))

vi.mock('./application-command-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./application-command-router')>()
  routerFactoryControl.actual = actual.createApplicationCommandRouter as unknown as (
    onDiagnostic?: unknown
  ) => unknown
  return {
    ...actual,
    createApplicationCommandRouter: (
      onDiagnostic?: Parameters<typeof actual.createApplicationCommandRouter>[0]
    ) =>
      routerFactoryControl.replacement?.(onDiagnostic) ??
      actual.createApplicationCommandRouter(onDiagnostic)
  }
})

import { RENDERER_CONTRACT_CATALOG } from '../shared/renderer-contract-catalog'
import type { Project } from '../shared/projects'
import {
  createApplicationCommandComposition,
  type ApplicationCommandCompositionDependencies
} from './application-command-composition'
import {
  defineApplicationCommand,
  defineApplicationCommandGroup,
  type ApplicationCommandInstallation,
  type ApplicationCommandRouter,
  type ApplicationCommandRegistrationScope,
  type ApplicationInvocation
} from './application-command-router'
import { createCallerContext } from './caller-context'
import { waitForDataRootWriters } from './storage/migration-state'
import { ApplicationCallerLeaseRegistry } from './caller-lifecycle'
import { createManagedPreviewOwnerRegistry } from './managed-preview-ipc'
import { ManagedPreviewResources } from './managed-preview-resources'
import { LocalFsService } from './local-fs/service'
import { HeadlessTaskApi } from './web-service/task-api'
import type { ManagedPreviewResource, ManagedPreviewRangeResult } from '../shared/preview-resources'

const EMPTY_OWNER = Object.freeze({})

it('exposes bootstrap only to local Task callers without widening renderer management', async () => {
  const bootstrap = vi.fn(async () => ({ ok: true }))
  const composition = createApplicationCommandComposition({
    ...dependencies(),
    settingsCore: {
      service: { bootstrap },
      emitInstallEvent: vi.fn(),
      snapshotCommits: { projectAfter: (pending: Promise<unknown>) => pending }
    } as never
  })
  expect(composition.localWeb.commandNames()).not.toContain('settings:bootstrap')
  expect(composition.remoteWeb.commandNames()).not.toContain('settings:bootstrap')
  await expect(
    composition.task.invoke('settings:bootstrap', {
      ...invocation('remote'),
      args: [{ action: 'runtime' }]
    })
  ).resolves.toEqual({ ok: false, code: 'invalid_request' })
  expect(bootstrap).not.toHaveBeenCalled()
  await expect(
    composition.task.invoke('settings:bootstrap', {
      ...invocation(),
      args: [{ action: 'runtime' }]
    })
  ).resolves.toEqual({ ok: true })
  expect(bootstrap).toHaveBeenCalledOnce()
  await composition.dispose()
})
const unexpectedCommand = defineApplicationCommand<'test:unexpected', readonly [], void>(
  'test:unexpected'
)
const unexpectedGroup = defineApplicationCommandGroup('test-unexpected', [unexpectedCommand])
const project = (id: string): Project => ({
  id,
  name: 'Project',
  description: '',
  isExample: false,
  createdAt: 1,
  updatedAt: 1
})

const dependencies = (): ApplicationCommandCompositionDependencies =>
  ({
    pdfTranslation: EMPTY_OWNER,
    sideChat: {
      list: vi.fn(),
      start: vi.fn(),
      send: vi.fn(),
      cancel: vi.fn(),
      close: vi.fn()
    } as never,
    acp: EMPTY_OWNER,
    notebook: {
      workflows: { configureResourceReleaseGuard: vi.fn() }
    } as unknown as ApplicationCommandCompositionDependencies['notebook'],
    notebookEnvironment: EMPTY_OWNER,
    notebookRuntime: EMPTY_OWNER,
    settingsCore: EMPTY_OWNER,
    settingsIntegration: EMPTY_OWNER,
    settingsRuntime: EMPTY_OWNER,
    compute: EMPTY_OWNER,
    permissionGrants: EMPTY_OWNER,
    tags: EMPTY_OWNER,
    specialist: {
      desktop: Object.fromEntries(
        specialistDesktopCommandGroup.commands.map((command) => [command.name, vi.fn()])
      ),
      dispose: vi.fn()
    } as unknown as ApplicationCommandCompositionDependencies['specialist'],
    memory: EMPTY_OWNER,
    literature: EMPTY_OWNER,
    schedules: {
      history: vi.fn(),
      summaries: vi.fn(),
      get: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
      edit: vi.fn()
    },
    bookmarks: EMPTY_OWNER,
    sessionReplay: EMPTY_OWNER,
    pdfAnnotations: EMPTY_OWNER,
    dataContent: EMPTY_OWNER,
    speech: {
      readSegment: vi.fn(),
      cancel: vi.fn(),
      close: vi.fn(async () => {})
    } as never,
    host: EMPTY_OWNER
  }) as unknown as ApplicationCommandCompositionDependencies

const expectedLocalWebCommands = (): string[] =>
  RENDERER_CONTRACT_CATALOG.flatMap(({ channel, kind, surfaceInstallation }) =>
    channel !== null && kind === 'method' && surfaceInstallation.localWeb === 'web-rpc'
      ? [channel]
      : []
  ).sort()

const expectedRemoteCommands = (): string[] =>
  RENDERER_CONTRACT_CATALOG.flatMap(({ channel, kind, surfaceInstallation }) =>
    channel !== null && kind === 'method' && surfaceInstallation.remoteWeb === 'web-rpc'
      ? [channel]
      : []
  ).sort()

const expectedRemoteRejections = (): string[] =>
  RENDERER_CONTRACT_CATALOG.flatMap(({ channel, kind, surfaceInstallation }) =>
    channel !== null &&
    kind === 'method' &&
    surfaceInstallation.localWeb === 'web-rpc' &&
    surfaceInstallation.remoteWeb !== 'web-rpc'
      ? [channel]
      : []
  ).sort()

const installInstrumentedRouterFactory = (
  events: string[],
  options: Readonly<{
    failInstallAt?: number
    failCompleteAt?: number
    failUninstallAt?: ReadonlySet<number>
    failRouterDispose?: boolean
    registerUnexpectedCommand?: boolean
    skipRegisteredGroup?: string
    onRegisterGroup?: (groupName: string, handlers: unknown) => void
  }> = {}
): void => {
  const actualFactory = routerFactoryControl.actual as unknown as (
    onDiagnostic?: unknown
  ) => ApplicationCommandRouter
  routerFactoryControl.replacement = (onDiagnostic): ApplicationCommandRouter => {
    const router = actualFactory(onDiagnostic)
    let nextScope = 0

    return Object.freeze({
      ...router,
      registrar: Object.freeze({
        createScope: (): ApplicationCommandRegistrationScope => {
          const index = nextScope++
          events.push(`install:${index}`)
          if (options.failInstallAt === index) throw new Error(`install failed:${index}`)
          const scope = router.registrar.createScope()
          const registerGroup: ApplicationCommandRegistrationScope['registerGroup'] = (
            group,
            handlers
          ) => {
            options.onRegisterGroup?.(group.name, handlers)
            if (options.skipRegisteredGroup === group.name) return
            scope.registerGroup(group, handlers)
          }
          return Object.freeze({
            ...scope,
            registerGroup,
            complete: (cleanup): ApplicationCommandInstallation => {
              if (options.registerUnexpectedCommand && index === 0) {
                scope.registerGroup(unexpectedGroup, { 'test:unexpected': () => undefined })
              }
              if (options.failCompleteAt === index) {
                throw new Error(`complete failed:${index}`)
              }
              const installation = scope.complete(cleanup)
              return Object.freeze({
                uninstall: (): void => {
                  events.push(`uninstall:${index}`)
                  installation.uninstall()
                  if (options.failUninstallAt?.has(index)) {
                    throw new Error(`uninstall failed:${index}`)
                  }
                }
              })
            }
          })
        }
      }),
      dispose: (): void => {
        events.push('router:dispose')
        router.dispose()
        if (options.failRouterDispose) throw new Error('router dispose failed')
      }
    })
  }
}

afterEach(() => {
  routerFactoryControl.replacement = undefined
})

const invocation = (
  location: 'local' | 'remote' = 'local'
): ApplicationInvocation<readonly unknown[]> => {
  const callerContext = createCallerContext({
    clientId: 'web-client',
    lifecycleClientId: 'web:web-client',
    leaseId: 'lease-1',
    surface: 'web',
    location,
    principalKind: 'human',
    actionOrigin: 'human'
  })
  return Object.freeze({
    callerContext,
    callerLease: Object.freeze({
      leaseId: callerContext.leaseId,
      generation: 1,
      signal: new AbortController().signal,
      isCurrent: () => true
    }),
    args: Object.freeze([])
  })
}

describe('application command composition', () => {
  it('joins the runtime-validated contracts into the Electron view', () => {
    const composition = createApplicationCommandComposition(dependencies())

    expect(composition.electron.commandNames()).toEqual([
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

  it('certifies the complete group inventory behind the local Web view', () => {
    const composition = createApplicationCommandComposition(dependencies())

    expect(composition.localWeb.commandNames()).toEqual(expectedLocalWebCommands())
  })

  it('admits paired Web Film controls and retains local-only export and deletion', async () => {
    const composition = createApplicationCommandComposition(dependencies())
    for (const name of [
      'preview-resources:export-research-video',
      'preview-resources:cancel-research-video-export',
      'preview-resources:research-video-progress',
      'research-video:active-sessions',
      'research-video:remove'
    ]) {
      expect(composition.desktop.commandNames()).toContain(name)
      expect(composition.localWeb.commandNames()).toContain(name)
      expect(composition.remoteWeb.commandNames()).not.toContain(name)
      expect(composition.task.commandNames()).not.toContain(name)
    }
    for (const name of [
      'research-video:start',
      'research-video:status',
      'research-video:cancel',
      'research-video:acquire-preview'
    ]) {
      expect(composition.desktop.commandNames()).toContain(name)
      expect(composition.localWeb.commandNames()).toContain(name)
      expect(composition.remoteWeb.commandNames()).toContain(name)
      expect(composition.task.commandNames()).not.toContain(name)
    }
    for (const surface of [
      composition.desktop,
      composition.localWeb,
      composition.remoteWeb,
      composition.task
    ]) {
      expect(surface.commandNames()).not.toContain('research-video:progress')
    }
    await composition.dispose()
  })

  it('partitions remote Web dispatch from fail-closed pre-dispatch rejections', async () => {
    const listProjects = vi.fn().mockResolvedValue([project('project-1')])
    const onDiagnostic = vi.fn()
    const composition = createApplicationCommandComposition(
      {
        ...dependencies(),
        dataContent: {
          projects: { list: listProjects },
          withDataRootWrite: async (operation: () => Promise<unknown>) => operation()
        } as never
      },
      onDiagnostic
    )

    expect(composition.remoteWeb.commandNames()).toEqual(expectedRemoteCommands())
    expect(composition.remoteWeb.rejectedCommandNames()).toEqual(expectedRemoteRejections())

    await expect(
      composition.remoteWeb.invoke('compute:download', invocation('remote'))
    ).rejects.toThrow('Application command is rejected before dispatch: compute:download')
    expect(onDiagnostic).not.toHaveBeenCalled()
    await expect(
      composition.remoteWeb.invoke('projects:list', invocation('remote'))
    ).resolves.toEqual([project('project-1')])
    expect(listProjects).toHaveBeenCalledOnce()
  })

  it('lets remote Web inspect managed files and rejects identity drift', async () => {
    const inspect = vi.fn(async (request: { projectId: string; fileId: string }) => ({
      ok: true as const,
      value: {
        source: 'artifact',
        projectId: request.projectId,
        fileId: request.fileId,
        sessionId: 'session-1'
      }
    }))
    const composition = createApplicationCommandComposition({
      ...dependencies(),
      dataContent: {
        managedFileVersions: { inspect },
        projects: { list: vi.fn() },
        withDataRootWrite: async (operation: () => Promise<unknown>) => operation()
      } as never
    })
    const request = { source: 'artifact', projectId: 'project-1', fileId: 'file-1' }

    expect(composition.remoteWeb.commandNames()).toContain('managed-file-versions:inspect')
    expect(composition.remoteWeb.rejectedCommandNames()).not.toContain(
      'managed-file-versions:inspect'
    )
    await expect(
      composition.remoteWeb.invoke('managed-file-versions:inspect', {
        ...invocation('remote'),
        args: [request]
      })
    ).resolves.toMatchObject({ ok: true, value: { projectId: 'project-1', fileId: 'file-1' } })

    inspect.mockResolvedValueOnce({
      ok: true,
      value: {
        source: 'artifact',
        projectId: 'project-2',
        fileId: 'file-1',
        sessionId: 'session-1'
      }
    })
    await expect(
      composition.remoteWeb.invoke('managed-file-versions:inspect', {
        ...invocation('remote'),
        args: [request]
      })
    ).rejects.toThrow('identity')
    inspect.mockResolvedValueOnce({
      ok: true,
      value: {
        source: 'artifact',
        projectId: 'project-1',
        fileId: 'different-file',
        sessionId: 'session-1'
      }
    })
    await expect(
      composition.remoteWeb.invoke('managed-file-versions:inspect', {
        ...invocation('remote'),
        args: [{ source: 'artifact', fileId: 'file-1' }]
      })
    ).rejects.toThrow('identity')
    await composition.dispose()
  })

  it.each([{}, { versionNumber: 2 }])(
    'acquires HTML with selection %j through the real Task command view',
    async (selection) => {
      const identity = { source: 'artifact', fileId: 'file-1', ...selection }
      const inspect = vi.fn().mockResolvedValue({
        ok: true,
        value: {
          projectId: 'project-1',
          fileId: identity.fileId,
          headVersionId: 'version-2',
          selectedVersion: {
            id: 'version-2',
            versionNumber: 2,
            fileId: identity.fileId,
            displayName: 'report.html',
            contentType: 'text/html'
          }
        }
      })
      const acquire = vi.fn().mockResolvedValue({
        id: 'resource-1',
        url: 'managed-preview://resource-1',
        mimeType: 'text/html',
        size: 42
      })
      const release = vi.fn()
      const composition = createApplicationCommandComposition({
        ...dependencies(),
        dataContent: {
          managedFileVersions: { inspect },
          managedPreview: { acquire, release }
        } as never
      })
      // Keep the production Task allowlist and router between the API and its service owners.
      const tasks = new HeadlessTaskApi({ commands: composition.task, agent: {} as never })
      try {
        const acquired = await tasks.acquireArtifact(identity.fileId, selection)
        expect(acquired).toMatchObject({
          resourceId: 'resource-1',
          url: 'managed-preview://resource-1',
          name: 'report.html',
          mimeType: 'text/html',
          size: 42
        })
        expect(inspect).toHaveBeenCalledExactlyOnceWith(identity)
        expect(acquire).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
          source: 'artifact',
          projectId: 'project-1',
          fileId: identity.fileId,
          versionId: 'version-2',
          mimeType: 'text/html'
        })
        await acquired.release()
        expect(release).toHaveBeenCalledExactlyOnceWith(acquire.mock.calls[0][0], {
          resourceId: 'resource-1'
        })
      } finally {
        await tasks.dispose()
        await composition.dispose()
      }
    }
  )

  it.each([
    ['localWeb', 'web', 'local'],
    ['remoteWeb', 'web', 'remote'],
    ['desktop', 'electron', 'local']
  ] as const)(
    'limits managed file inspection capabilities for %s',
    async (view, surface, location) => {
      const value = Object.freeze({
        source: 'artifact',
        projectId: 'project-1',
        fileId: 'file-1',
        sessionId: 'session-1',
        headVersionId: 'version-2',
        headVersion: { id: 'version-2', checksum: 'sha256' },
        text: 'second\n',
        canEdit: true,
        canDiff: true
      })
      const inspect = vi.fn().mockResolvedValue({ ok: true, value })
      const composition = createApplicationCommandComposition({
        ...dependencies(),
        dataContent: { managedFileVersions: { inspect } } as never
      })
      const base = invocation(location)
      const request = { source: 'artifact', projectId: value.projectId, fileId: value.fileId }

      await expect(
        composition[view].invoke('managed-file-versions:inspect', {
          ...base,
          callerContext: createCallerContext({ ...base.callerContext, surface }),
          args: [request]
        })
      ).resolves.toEqual({
        ok: true,
        value: { ...value, canEdit: location === 'local', canDiff: location === 'local' }
      })
      expect(inspect).toHaveBeenCalledWith(request)
      await composition.dispose()
    }
  )

  it('exposes only Reviewer run and reads to Task automation', () => {
    const composition = createApplicationCommandComposition(dependencies())
    const reviewerCommands = ['reviewer:abort-fix-loop', 'reviewer:get-for-session', 'reviewer:run']

    expect(composition.localWeb.commandNames()).toEqual(expect.arrayContaining(reviewerCommands))
    expect(composition.remoteWeb.commandNames()).toEqual(expect.arrayContaining(reviewerCommands))
    for (const command of reviewerCommands) {
      expect(composition.remoteWeb.rejectedCommandNames()).not.toContain(command)
    }
    expect(composition.task.commandNames()).toEqual(
      expect.arrayContaining(['reviewer:abort', 'reviewer:get-for-session', 'reviewer:run'])
    )
    expect(composition.task.commandNames()).not.toContain('reviewer:abort-fix-loop')
  })

  it('exposes only the explicit Task commands and no transport-wide capability', async () => {
    const composition = createApplicationCommandComposition(dependencies())

    expect(composition.task.commandNames()).toEqual([
      'settings:bootstrap',
      'cli:install',
      'settings:get-preflight',
      'notebook-env:status',
      'notebook-env:provision',
      'settings:get-notebook-network-status',
      'settings:install-notebook-network',
      'notebook:memory-policy-state',
      'settings:list-skills',
      'settings:list-connectors',
      'settings:get-connector-detail',
      'settings:set-connector-enabled',
      'settings:set-custom-server-enabled',
      'settings:add-custom-server',
      'settings:update-custom-server',
      'settings:remove-custom-server',
      'settings:test-custom-server',
      'settings:list-device-credentials',
      'settings:create-device-credential',
      'settings:update-device-credential',

      'projects:list',
      'projects:create',
      'projects:update',
      'projects:update-archive',
      'projects:update-session-defaults',
      'settings:get-settings',
      'settings:set-agent-routing',
      'sessions:load-all',
      'sessions:load-one',
      'sessions:save-session',
      'sessions:bind-task-session',
      'sessions:admit-task-turn',
      'sessions:stage-task-completion',
      'sessions:settle-task-completion',
      'sessions:fail-task-run',
      'sessions:set-delegation-policy',
      'sessions:update-archive',
      'sessions:update-configuration',
      'acp:get-plan-projection',
      'acp:respond-plan',
      'reviewer:abort',
      'reviewer:get-for-session',
      'reviewer:run',
      'artifacts:finalize-run',
      'artifacts:resolve-version-descriptors',
      'managed-file-versions:inspect',
      'preview-resources:acquire',
      'preview-resources:release'
    ])
    await expect(
      composition.task.invoke('sessions:export-conversation', invocation())
    ).rejects.toThrow(
      'Application command is unavailable in this view: sessions:export-conversation'
    )
    await expect(composition.task.invoke('cli:get-status', invocation())).rejects.toThrow(
      'Application command is unavailable in this view: cli:get-status'
    )
    expect(composition).not.toHaveProperty('registrar')
    expect(composition).not.toHaveProperty('dispatcher')
    expect(composition).not.toHaveProperty('cli')
    expect(composition).not.toHaveProperty('localRpc')
    expect(composition).not.toHaveProperty('specialist')
  })

  it('late-binds the single Remote Access owner and fails closed around its lifetime', async () => {
    const snapshot = Object.freeze({
      canManage: true,
      canManagePairing: true,
      mode: 'off' as const,
      enabled: false,
      lifecycle: 'disabled' as const,
      remoteIt: Object.freeze({ installed: false, loggedIn: false, registered: false }),
      pendingRequests: Object.freeze([]),
      trustedBrowsers: Object.freeze([])
    })
    const firstSnapshot = vi.fn(() => snapshot)
    const firstOwner = {
      snapshot: firstSnapshot,
      probe: vi.fn(),
      detect: vi.fn(),
      setMode: vi.fn(),
      disable: vi.fn(),
      approve: vi.fn(),
      reject: vi.fn(),
      revoke: vi.fn(),
      revokeBrowsers: vi.fn(async () => snapshot)
    }
    const replacementSnapshot = vi.fn(() =>
      Object.freeze({ ...snapshot, mode: 'remoteit' as const, enabled: true, lifecycle: 'running' })
    )
    const replacementOwner = { ...firstOwner, snapshot: replacementSnapshot }
    const composition = createApplicationCommandComposition(dependencies())

    await expect(
      composition.remoteWeb.invoke('remote-access:get-snapshot', invocation('remote'))
    ).rejects.toThrow('Remote Access command owner is not bound.')

    composition.bindRemoteAccess(firstOwner as never)
    await expect(
      composition.remoteWeb.invoke('remote-access:get-snapshot', invocation('remote'))
    ).resolves.toBe(snapshot)
    expect(firstSnapshot).toHaveBeenCalledOnce()
    const batch = { browserIds: ['first', 'second'] }
    await expect(
      composition.remoteWeb.invoke('remote-access:revoke-browsers', {
        ...invocation('remote'),
        callerContext: createCallerContext({
          ...invocation('remote').callerContext,
          authorities: ['manage-remote-pairing']
        }),
        args: [batch]
      })
    ).resolves.toBe(snapshot)
    expect(firstOwner.revokeBrowsers).toHaveBeenCalledExactlyOnceWith(batch.browserIds, false, true)

    expect(() => composition.bindRemoteAccess(replacementOwner as never)).toThrow(
      'Remote Access command owner is already bound.'
    )
    expect(replacementSnapshot).not.toHaveBeenCalled()

    await composition.dispose()
    await composition.dispose()
    expect(() => composition.bindRemoteAccess(firstOwner as never)).toThrow(
      'Remote Access command owner slot is disposed.'
    )
    await expect(
      composition.remoteWeb.invoke('remote-access:get-snapshot', invocation('remote'))
    ).rejects.toThrow('Application command router is disposed.')
  })

  it('rejects declared commands that are missing from the installed router inventory', () => {
    const events: string[] = []
    installInstrumentedRouterFactory(events, { skipRegisteredGroup: 'acp' })

    expect(() => createApplicationCommandComposition(dependencies())).toThrow(
      'declared commands are not installed: acp:'
    )
    expect(events.at(-1)).toBe('router:dispose')
  })

  it('rejects installed commands that are missing from the declared inventory', () => {
    const events: string[] = []
    installInstrumentedRouterFactory(events, { registerUnexpectedCommand: true })

    expect(() => createApplicationCommandComposition(dependencies())).toThrow(
      'installed commands are not declared: test:unexpected'
    )
    expect(events.at(-1)).toBe('router:dispose')
  })

  it('installs every command module and stops at a partial failure', async () => {
    const source = dependencies()
    const normalEvents: string[] = []
    installInstrumentedRouterFactory(normalEvents)
    const composition = createApplicationCommandComposition(source)
    const installEvents = [...normalEvents]
    const installationCount = installEvents.length
    const lastInstallationIndex = installationCount - 1
    const uninstallEvents = Array.from(
      { length: installationCount },
      (_, index) => `uninstall:${lastInstallationIndex - index}`
    )
    expect(installationCount).toBeGreaterThan(0)
    expect(installEvents).toEqual(
      Array.from({ length: installationCount }, (_, index) => `install:${index}`)
    )
    await composition.dispose()
    expect(normalEvents).toEqual([...installEvents, ...uninstallEvents, 'router:dispose'])
    const disposedEventCount = normalEvents.length
    await composition.dispose()
    expect(normalEvents).toHaveLength(disposedEventCount)

    const partialEvents: string[] = []
    installInstrumentedRouterFactory(partialEvents, { failInstallAt: 4 })
    expect(() => createApplicationCommandComposition(source)).toThrow('install failed:4')
    expect(partialEvents).toEqual([
      'install:0',
      'install:1',
      'install:2',
      'install:3',
      'install:4',
      'uninstall:3',
      'uninstall:2',
      'uninstall:1',
      'uninstall:0',
      'router:dispose'
    ])

    const cleanupFailureEvents: string[] = []
    installInstrumentedRouterFactory(cleanupFailureEvents, {
      failInstallAt: 4,
      failUninstallAt: new Set([3, 1]),
      failRouterDispose: true
    })
    let constructionFailure: unknown
    try {
      createApplicationCommandComposition(source)
    } catch (error) {
      constructionFailure = error
    }
    expect(constructionFailure).toBeInstanceOf(AggregateError)
    expect(
      (constructionFailure as AggregateError).errors.map((error) => (error as Error).message)
    ).toEqual([
      'install failed:4',
      'uninstall failed:3',
      'uninstall failed:1',
      'router dispose failed'
    ])
    expect(cleanupFailureEvents.slice(5)).toEqual([
      'uninstall:3',
      'uninstall:2',
      'uninstall:1',
      'uninstall:0',
      'router:dispose'
    ])

    const disposeFailureEvents: string[] = []
    let disposedRemoteAccessHandler:
      ((invocation: ApplicationInvocation<readonly unknown[]>) => unknown) | undefined
    installInstrumentedRouterFactory(disposeFailureEvents, {
      failUninstallAt: new Set([lastInstallationIndex, 3]),
      failRouterDispose: true,
      onRegisterGroup: (groupName, handlers) => {
        if (groupName !== 'remote-access') return
        disposedRemoteAccessHandler = (
          handlers as Record<
            string,
            (invocation: ApplicationInvocation<readonly unknown[]>) => unknown
          >
        )['remote-access:get-snapshot']
      }
    })
    const disposeFailure = createApplicationCommandComposition(source)
    let disposalFailure: unknown
    try {
      await disposeFailure.dispose()
    } catch (error) {
      disposalFailure = error
    }
    expect(disposalFailure).toBeInstanceOf(AggregateError)
    expect(
      (disposalFailure as AggregateError).errors.map((error) => (error as Error).message)
    ).toEqual([
      `uninstall failed:${lastInstallationIndex}`,
      'uninstall failed:3',
      'router dispose failed'
    ])
    expect(disposeFailureEvents.slice(installationCount)).toEqual([
      ...uninstallEvents,
      'router:dispose'
    ])
    await expect(disposeFailure.dispose()).rejects.toBe(disposalFailure)
    expect(() => disposedRemoteAccessHandler?.(invocation('remote'))).toThrow(
      'Remote Access command owner slot is disposed.'
    )

    let remoteAccessHandler:
      ((invocation: ApplicationInvocation<readonly unknown[]>) => unknown) | undefined
    const slotFailureEvents: string[] = []
    installInstrumentedRouterFactory(slotFailureEvents, {
      failCompleteAt: lastInstallationIndex,
      failRouterDispose: true,
      onRegisterGroup: (groupName, handlers) => {
        if (groupName !== 'remote-access') return
        remoteAccessHandler = (
          handlers as Record<
            string,
            (invocation: ApplicationInvocation<readonly unknown[]>) => unknown
          >
        )['remote-access:get-snapshot']
      }
    })
    let slotConstructionFailure: unknown
    try {
      createApplicationCommandComposition(source)
    } catch (error) {
      slotConstructionFailure = error
    }
    expect(slotConstructionFailure).toBeInstanceOf(AggregateError)
    expect(
      (slotConstructionFailure as AggregateError).errors.map((error) => (error as Error).message)
    ).toEqual([`complete failed:${lastInstallationIndex}`, 'router dispose failed'])
    expect(slotFailureEvents.slice(installationCount)).toEqual([
      ...uninstallEvents.slice(1),
      'router:dispose'
    ])
    expect(() => remoteAccessHandler?.(invocation('remote'))).toThrow(
      'Remote Access command owner slot is disposed.'
    )
  })

  it('routes different narrow views through one shared command owner', async () => {
    const listProjects = vi
      .fn()
      .mockResolvedValueOnce([project('from-local-web')])
      .mockResolvedValueOnce([project('from-task')])
    const composition = createApplicationCommandComposition({
      ...dependencies(),
      dataContent: {
        projects: { list: listProjects },
        withDataRootWrite: async (operation: () => Promise<unknown>) => operation()
      } as never
    })

    await expect(composition.localWeb.invoke('projects:list', invocation())).resolves.toEqual([
      project('from-local-web')
    ])
    await expect(composition.task.invoke('projects:list', invocation())).resolves.toEqual([
      project('from-task')
    ])
    expect(listProjects).toHaveBeenCalledTimes(2)
  })
})

it('routes Task Connector reads to the existing Settings owner without adding Web diagnostics', async () => {
  const snapshot = { connectors: [], customServers: [], ncbi: { hasApiKey: false } }
  const listConnectors = vi.fn(async () => snapshot)
  const composition = createApplicationCommandComposition({
    ...dependencies(),
    settingsCore: { service: { listConnectors } } as never
  })
  await expect(composition.task.invoke('settings:list-connectors', invocation())).resolves.toEqual(
    snapshot
  )
  expect(listConnectors).toHaveBeenCalledOnce()
  expect(composition.localWeb.commandNames()).not.toContain('settings:test-custom-server')
  expect(composition.remoteWeb.commandNames()).not.toContain('settings:test-custom-server')
  await composition.dispose()
})

it('routes Task doctor prerequisites to the existing Settings owners', async () => {
  const preflight = {
    claudeReady: false,
    opencodeReady: false,
    codebuddyReady: false,
    codexReady: true,
    agentFrameworkId: 'codex',
    agentReady: true,
    activeProviderReady: true
  }
  const skills = [{ id: 'literature-review' }]
  const getPreflight = vi.fn(async () => preflight)
  const listSkills = vi.fn(async () => skills)
  const composition = createApplicationCommandComposition({
    ...dependencies(),
    settingsCore: { service: { getPreflight, listSkills } } as never
  })

  await expect(composition.task.invoke('settings:get-preflight', invocation())).resolves.toEqual(
    preflight
  )
  await expect(composition.task.invoke('settings:list-skills', invocation())).resolves.toEqual(
    skills
  )
  await composition.dispose()
})

it.each(['desktop', 'localWeb'] as const)(
  'validates speech pulls and cancellation only on local surfaces: %s',
  async (surface) => {
    const requestId = crypto.randomUUID()
    const messageId = 'message'
    const first = { requestId, messageId, content: 'Read aloud.', sequence: 0 }
    const next = { requestId, sequence: 1 }
    const readSegment = vi.fn(async (_client: object, { sequence }: { sequence: number }) => ({
      requestId,
      messageId,
      sequence,
      audioBase64: 'AQ==',
      isLast: sequence === 1
    }))
    const cancel = vi.fn()
    const close = vi.fn(async () => {})
    const composition = createApplicationCommandComposition({
      ...dependencies(),
      speech: { readSegment, cancel, close } as never
    })
    const caller = invocation()
    const channel = 'speech:read-answer-segment'
    for (const invalid of [
      { ...first, content: 'a'.repeat(200001) },
      { ...first, sequence: 1 },
      { ...next, sequence: 0 },
      { ...next, sequence: 128 }
    ]) {
      await expect(
        composition[surface].invoke(channel, { ...caller, args: [invalid] })
      ).rejects.toThrow()
    }
    for (const view of [composition.remoteWeb, composition.task]) {
      expect(view.commandNames()).not.toContain(channel)
      expect(view.commandNames()).not.toContain('speech:cancel-read-answer')
    }
    expect(readSegment).not.toHaveBeenCalled()
    for (const request of [first, next]) {
      await expect(
        composition[surface].invoke(channel, { ...caller, args: [request] })
      ).resolves.toMatchObject({ requestId, sequence: request.sequence })
      expect(readSegment).toHaveBeenLastCalledWith(
        caller.callerLease,
        request,
        caller.callerLease.signal
      )
    }
    await composition[surface].invoke('speech:cancel-read-answer', { ...caller, args: [requestId] })
    expect(cancel).toHaveBeenCalledWith(caller.callerLease, requestId)
    await composition.dispose()
    expect(close).toHaveBeenCalledOnce()
  }
)

it.each(['desktop', 'localWeb'] as const)(
  'validates PCM speech pulls only on local surfaces: %s',
  async (surface) => {
    const requestId = crypto.randomUUID()
    const messageId = 'message'
    const readPcmChunk = vi.fn(async (_client: object, request: { sequence: number }) => ({
      supported: true as const,
      requestId,
      messageId,
      sequence: request.sequence,
      pcmBase64: request.sequence === 0 ? 'AEA=' : '',
      sampleRate: 24_000 as const,
      channels: 1 as const,
      isLast: request.sequence === 1
    }))
    const cancel = vi.fn()
    const close = vi.fn(async () => {})
    const composition = createApplicationCommandComposition({
      ...dependencies(),
      speech: { readPcmChunk, readSegment: vi.fn(), cancel, close } as never
    })
    const caller = invocation()
    const first = { requestId, messageId, content: 'Read aloud.', sequence: 0 }
    const next = { requestId, sequence: 1 }
    for (const view of [composition.remoteWeb, composition.task]) {
      expect(view.commandNames()).not.toContain('speech:read-answer-pcm-chunk')
    }
    await expect(
      composition[surface].invoke('speech:read-answer-pcm-chunk', { ...caller, args: [first] })
    ).resolves.toMatchObject({ supported: true, sequence: 0 })
    await expect(
      composition[surface].invoke('speech:read-answer-pcm-chunk', { ...caller, args: [next] })
    ).resolves.toMatchObject({ supported: true, isLast: true })
    expect(readPcmChunk).toHaveBeenCalledTimes(2)
    await composition[surface].invoke('speech:cancel-read-answer', { ...caller, args: [requestId] })
    expect(cancel).toHaveBeenCalledWith(caller.callerLease, requestId)
    await composition.dispose()
    expect(close).toHaveBeenCalledOnce()
  }
)

it('validates bounded reference exports through the shared Web command boundary', async () => {
  const exported = { chunk: '{"title":"Reference"}', digest: 'a'.repeat(64) }
  const exportRecord = vi.fn(async () => exported)
  const composition = createApplicationCommandComposition({
    ...dependencies(),
    literature: { exportRecord } as never
  })
  await expect(
    composition.localWeb.invoke('literature:export-record', {
      ...invocation(),
      args: [{ itemId: 'reference', offset: -1 }]
    })
  ).rejects.toThrow()
  expect(exportRecord).not.toHaveBeenCalled()
  await expect(
    composition.remoteWeb.invoke('literature:export-record', {
      ...invocation('remote'),
      args: [{ itemId: 'reference' }]
    })
  ).resolves.toEqual(exported)
  expect(exportRecord).toHaveBeenCalledWith({ itemId: 'reference' })
  await composition.dispose()
})

it.each(['electron', 'localWeb', 'remoteWeb'] as const)(
  'validates publication checks and cancellation through %s',
  async (surface) => {
    const result = { itemId: 'paper', metadataRevision: 1 }
    const publicationCheck = vi.fn(async () => result)
    const composition = createApplicationCommandComposition({
      ...dependencies(),
      literature: { publicationCheck } as never
    })
    const call = {
      ...invocation(surface === 'remoteWeb' ? 'remote' : 'local'),
      args: [{ mode: 'check', itemId: 'paper', expectedMetadataRevision: 1 }]
    }
    try {
      await expect(
        composition[surface].invoke('literature:publication-check', call)
      ).resolves.toEqual(result)
      expect(publicationCheck).toHaveBeenCalledWith(call.args[0], expect.any(AbortSignal))
      for (const request of [
        { ...call.args[0], url: 'http://127.0.0.1' },
        { ...call.args[0], expectedMetadataRevision: 0 },
        { ...call.args[0], mode: 'background' }
      ]) {
        await expect(
          composition[surface].invoke('literature:publication-check', {
            ...call,
            args: [request]
          })
        ).rejects.toThrow()
      }
      expect(publicationCheck).toHaveBeenCalledTimes(1)
    } finally {
      await composition.dispose()
    }
  }
)

it('aborts publication checks and drains their cleanup before completing disposal', async () => {
  let signal: AbortSignal | undefined
  let entered!: () => void
  let release!: () => void
  let cleaned = false
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const cleanup = new Promise<void>((resolve) => {
    release = resolve
  })
  const publicationCheck = vi.fn(async (_request, callerSignal: AbortSignal) => {
    signal = callerSignal
    entered()
    await new Promise<void>((_resolve, reject) => {
      callerSignal.addEventListener('abort', () => reject(callerSignal.reason), { once: true })
    }).finally(async () => {
      await cleanup
      cleaned = true
    })
    return { itemId: 'paper', metadataRevision: 1 }
  })
  const composition = createApplicationCommandComposition({
    ...dependencies(),
    literature: { publicationCheck } as never
  })
  const pending = composition.localWeb.invoke('literature:publication-check', {
    ...invocation(),
    args: [{ mode: 'check', itemId: 'paper', expectedMetadataRevision: 1 }]
  })
  const rejected = expect(pending).rejects.toThrow('uninstalled')
  await started
  // A pending network lookup must not keep the data migration writer gate occupied.
  let writersDrained = false
  void waitForDataRootWriters().then(() => {
    writersDrained = true
  })
  await Promise.resolve()
  expect(writersDrained).toBe(true)
  let disposed = false
  const shutdown = composition.dispose().then(() => {
    disposed = true
  })
  await Promise.resolve()
  expect(signal?.aborted).toBe(true)
  expect(disposed).toBe(false)
  expect(cleaned).toBe(false)
  release()
  await shutdown
  await rejected
  expect(cleaned).toBe(true)
})

it.each(['electron', 'localWeb', 'remoteWeb'] as const)(
  'validates supplement queries through %s',
  async (surface) => {
    const result = {
      itemId: 'paper',
      metadataRevision: 1,
      provider: 'datacite',
      state: 'complete',
      records: [],
      issues: []
    }
    const supplements = vi.fn(async () => result)
    const composition = createApplicationCommandComposition({
      ...dependencies(),
      literature: { supplements } as never
    })
    const call = {
      ...invocation(surface === 'remoteWeb' ? 'remote' : 'local'),
      args: [{ itemId: 'paper', expectedMetadataRevision: 1, provider: 'datacite' }]
    }
    try {
      await expect(composition[surface].invoke('literature:supplements', call)).resolves.toEqual(
        result
      )
      expect(supplements).toHaveBeenCalledWith(call.args[0], expect.any(AbortSignal))
      await expect(
        composition[surface].invoke('literature:supplements', {
          ...call,
          args: [{ ...call.args[0], url: 'http://127.0.0.1' }]
        })
      ).rejects.toThrow()
      expect(supplements).toHaveBeenCalledTimes(1)
    } finally {
      await composition.dispose()
    }
  }
)

it.each(['electron', 'localWeb', 'remoteWeb'] as const)(
  'validates supplement attachment requests through %s',
  async (surface) => {
    const result = {
      attachmentId: 'attachment',
      versionId: 'version'
    }
    const supplementAttachment = vi.fn(async () => result)
    const metrics = { phase: 'downloading', receivedBytes: 512, bytesPerSecond: 128 }
    const supplementAttachmentProgress = vi.fn(() => metrics)
    const composition = createApplicationCommandComposition({
      ...dependencies(),
      literature: { supplementAttachment, supplementAttachmentProgress } as never
    })
    const call = {
      ...invocation(surface === 'remoteWeb' ? 'remote' : 'local'),
      args: [
        {
          itemId: 'paper',
          expectedMetadataRevision: 1,
          downloadId: 'd1b720c7-1000-4000-8000-000000000001'
        }
      ]
    }
    try {
      await expect(
        composition[surface].invoke('literature:supplement-attachment', call)
      ).resolves.toEqual(result)
      expect(supplementAttachment).toHaveBeenCalledWith(call.args[0], expect.any(AbortSignal))
      await expect(
        composition[surface].invoke('literature:supplement-attachment', {
          ...call,
          args: [{ ...call.args[0], url: 'http://127.0.0.1' }]
        })
      ).rejects.toThrow()
      expect(supplementAttachment).toHaveBeenCalledTimes(1)
      await expect(
        composition[surface].invoke('literature:supplement-attachment-progress', call)
      ).resolves.toEqual(metrics)
      expect(supplementAttachmentProgress).toHaveBeenCalledWith(call.args[0])
      await expect(
        composition[surface].invoke('literature:supplement-attachment-progress', {
          ...call,
          args: [{ ...call.args[0], url: 'http://127.0.0.1' }]
        })
      ).rejects.toThrow()
      expect(supplementAttachmentProgress).toHaveBeenCalledTimes(1)
    } finally {
      await composition.dispose()
    }
  }
)

describe('TB-01 remote preview admission', () => {
  it.each([
    ['remote', 'local'],
    ['local', 'local'],
    ['remote', 'literature'],
    ['remote', 'notebook-input']
  ] as const)('enforces %s caller admission for %s preview sources', async (surface, source) => {
    const location = surface === 'remote' ? 'remote' : 'local'
    const directory = await mkdtemp(join(tmpdir(), 'preview-admission-'))
    const path = join(directory, 'outside-project.txt')
    const content = 'host-only-test-content'
    await writeFile(path, content)
    const localFs = new LocalFsService()
    const resolvePath = vi.fn(async (_source, request) => localFs.resolveFilePath(request))
    const trustedLease = {
      path,
      checksum: 'a'.repeat(64),
      size: content.length,
      versionToken: 1,
      snapshot: { dev: 1n, ino: 1n, size: BigInt(content.length), mtimeNs: 1n },
      read: vi.fn(),
      readRange: async (begin: number, end: number) => Buffer.from(content).subarray(begin, end),
      verifyUnchanged: async () => undefined,
      close: async () => undefined
    }
    const resources = new ManagedPreviewResources({
      resolvePath,
      openLiterature: async () => trustedLease,
      openNotebookInput: async () => trustedLease
    })
    const owners = createManagedPreviewOwnerRegistry(resources)
    const deps = dependencies()
    const composition = createApplicationCommandComposition({
      ...deps,
      dataContent: { ...deps.dataContent, managedPreview: owners }
    })
    const leases = new ApplicationCallerLeaseRegistry()
    const initial = invocation(location)
    const caller = { ...initial, callerLease: leases.acquire(initial.callerContext).lease }
    const dispatcher = location === 'remote' ? composition.remoteWeb : composition.localWeb
    let resource: ManagedPreviewResource | undefined
    try {
      const acquired = dispatcher.invoke('preview-resources:acquire', {
        ...caller,
        args: [{ source, path }]
      }) as Promise<ManagedPreviewResource>
      if (location === 'remote' && source === 'local') {
        // Capture actual bytes if admission unexpectedly succeeds, without hiding the failed guard.
        resource = await acquired.catch(() => undefined)
        if (resource) {
          const range = (await dispatcher.invoke('preview-resources:read-range', {
            ...caller,
            args: [{ resourceId: resource.id, begin: 0, end: content.length }]
          })) as ManagedPreviewRangeResult
          expect
            .soft(Buffer.from(range.data).toString(), 'remote caller received host-only bytes')
            .not.toBe(content)
        }
        await expect.soft(acquired).rejects.toThrow(/local app/)
        expect.soft(resource, 'remote local-file request must be rejected').toBeUndefined()
        expect(resolvePath, 'reject before filesystem resolution').not.toHaveBeenCalled()
      } else {
        resource = await acquired
        expect(resource.sourceChecksum).toBe(source === 'local' ? undefined : trustedLease.checksum)
        const range = (await dispatcher.invoke('preview-resources:read-range', {
          ...caller,
          args: [{ resourceId: resource.id, begin: 0, end: content.length }]
        })) as ManagedPreviewRangeResult
        expect(Buffer.from(range.data).toString()).toBe(content)
      }
    } finally {
      if (resource) owners.release(caller.callerLease, { resourceId: resource.id })
      leases.dispose()
      await composition.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  })
})

it('keeps PDF translation on the desktop view and passes its document lease to the shared owner', async () => {
  const begin = vi.fn().mockResolvedValue({ operationId: 'translation' })
  const composition = createApplicationCommandComposition({
    ...dependencies(),
    pdfTranslation: {
      begin
    } as unknown as ApplicationCommandCompositionDependencies['pdfTranslation']
  })
  const request = {
    resourceRequestKey: 'paper',
    fingerprint: 'sha',
    language: '中文',
    glossary: [],
    sources: ['cell']
  }
  const base = invocation()
  const caller = {
    ...base,
    callerContext: createCallerContext({ ...base.callerContext, surface: 'electron' }),
    args: [request]
  }
  await expect(composition.desktop.invoke('pdf-translation:begin', caller)).resolves.toEqual({
    operationId: 'translation'
  })
  expect(begin).toHaveBeenCalledWith(request, caller.callerLease)
  expect(composition.localWeb.commandNames()).not.toContain('pdf-translation:begin')
  expect(composition.remoteWeb.commandNames()).not.toContain('pdf-translation:begin')
  expect(composition.task.commandNames()).not.toContain('pdf-translation:begin')
  await composition.dispose()
})

it.each([false, true])(
  'waits for admitted Literature import cleanup before disposing the router (cleanup fails: %s)',
  async (cleanupFails) => {
    const events: string[] = []
    installInstrumentedRouterFactory(events)
    const entered = Promise.withResolvers<void>()
    const cleaning = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let signal: AbortSignal | undefined
    const cleanup = async (): Promise<void> => {
      cleaning.resolve()
      await release.promise
      events.push('import:cleanup')
      if (cleanupFails) throw new Error('Import cleanup failed')
    }
    const importPdf = vi.fn(async (_request: unknown, currentSignal?: AbortSignal) => {
      signal = currentSignal
      entered.resolve()
      try {
        await new Promise<void>((_resolve, reject) =>
          currentSignal!.addEventListener('abort', () => reject(currentSignal!.reason), {
            once: true
          })
        )
        throw new Error('Unexpected completed import')
      } finally {
        await cleanup()
      }
    })
    const composition = createApplicationCommandComposition({
      ...dependencies(),
      literature: {
        importPdf
      } as unknown as ApplicationCommandCompositionDependencies['literature']
    })
    const call = {
      ...invocation(),
      args: [
        {
          itemId: 'item',
          attachment: {
            id: 'upload',
            sessionId: 'session',
            name: 'paper.pdf',
            originalName: 'paper.pdf',
            path: '/managed/paper.pdf',
            size: 10
          }
        }
      ]
    }
    const pending = composition.localWeb.invoke('literature:import-pdf', call)
    const rejected = expect(pending).rejects.toThrow(
      cleanupFails ? 'Import cleanup failed' : 'uninstalled'
    )
    await entered.promise
    let disposed = false
    const shutdown = composition.dispose()
    void shutdown.then(() => {
      disposed = true
    })
    expect(composition.dispose()).toBe(shutdown)
    await cleaning.promise
    try {
      expect(signal?.aborted).toBe(true)
      expect(disposed).toBe(false)
      expect(events).not.toContain('router:dispose')
      await expect(composition.localWeb.invoke('literature:import-pdf', call)).rejects.toThrow(
        'Unknown application command'
      )
      expect(importPdf).toHaveBeenCalledOnce()
    } finally {
      release.resolve()
      await shutdown
      await rejected
    }
    expect(events.slice(-2)).toEqual(['import:cleanup', 'router:dispose'])
    expect(disposed).toBe(true)
  }
)

it('closes new work across all transports while preserving cancellation and final saves', async () => {
  const composition = createApplicationCommandComposition(dependencies())
  composition.beginStopping()
  for (const view of [
    composition.desktop,
    composition.localWeb,
    composition.remoteWeb,
    composition.task
  ]) {
    await expect(view.invoke('acp:prompt', invocation())).rejects.toMatchObject({
      code: 'command-unavailable',
      message: 'The local service is stopping.'
    })
  }
  // The existing owner still receives settlement requests. Missing fixture methods may reject,
  // but the admission fence must not substitute its stop error for the owner's result.
  await expect(
    composition.desktop
      .invoke('sessions:save-session', invocation())
      .catch((error) => error.message)
  ).resolves.not.toBe('The local service is stopping.')
  for (const command of [
    'acp:cancel',
    'acp:get-state',
    'notebook:background-run',
    'notebook:abort-code-cell',
    'sessions:stage-task-completion',
    'sessions:settle-task-completion',
    'sessions:fail-task-run',
    'artifacts:finalize-run'
  ]) {
    await expect(
      composition.desktop.invoke(command, invocation()).catch((error) => error.message)
    ).resolves.not.toBe('The local service is stopping.')
  }
  await composition.dispose()
})

it('holds update admission through final saves and reopens only after update abort', async () => {
  const composition = createApplicationCommandComposition(dependencies())
  const release = composition.holdUpdateAdmission()
  for (const view of [
    composition.desktop,
    composition.localWeb,
    composition.remoteWeb,
    composition.task
  ]) {
    await expect(view.invoke('acp:prompt', invocation())).rejects.toMatchObject({
      code: 'command-unavailable'
    })
    await expect(view.invoke('notebook:execute', invocation())).rejects.toMatchObject({
      code: 'command-unavailable'
    })
  }
  await expect(
    composition.desktop
      .invoke('sessions:save-session', invocation())
      .catch((error) => error.message)
  ).resolves.not.toBe('The local service is stopping.')
  release()
  release()
  await expect(
    composition.desktop.invoke('acp:prompt', invocation()).catch((error) => error.message)
  ).resolves.not.toBe('The local service is stopping.')
  const releaseLater = composition.holdUpdateAdmission()
  composition.beginStopping()
  releaseLater()
  await expect(composition.desktop.invoke('acp:prompt', invocation())).rejects.toMatchObject({
    code: 'command-unavailable'
  })
  await composition.dispose()
})

it('keeps real handoff admission held after renderer durability and releases it on abort or refusal', async () => {
  const composition = createApplicationCommandComposition(dependencies())
  const rootAbort = vi.fn()
  const packageHandoffHeld = { current: false }
  let packageActive = true
  const session = { projectId: 'project', sessionId: 'session' }
  const summary = { projectId: session.projectId, id: session.sessionId, title: 'Research' }
  let activeSessions = [session]
  const shutdownForUpdateGate = vi.fn(async () => ({ reaped: true }))
  let durable = true
  const handoff = await composeHandoff({
    holdUpdateAdmission: () => composition.holdUpdateAdmission(),
    declareElectronAdapter: vi.fn(),
    webSessionPersistenceFlush: {},
    settingsService: { hasActiveInstall: () => false, holdInstallAdmission: () => vi.fn() },
    sessionPackageDesktopLifecycle: { isActive: () => packageActive },
    packageHandoffHeld,
    getActiveDelegatedSessions: () => [],
    getActiveSideChatSessions: () => [],
    notebookLifecycle: {
      shutdownAll: async () => ({ reaped: true }),
      getActiveNotebookSessions: () => []
    },
    runtime: {
      holdUpdateAdmission: () => rootAbort,
      shutdownForUpdateGate,
      getQuitBlockingPromptSessions: () => activeSessions
    },
    sideChatRuntime: { suspendAll: async () => ({ reaped: true }), resumeAfterHandoff: vi.fn() },
    translate: (text: string) => text,
    confirmRendererDurability: async () => durable,
    notifyRendererDurabilityAborted: vi.fn(),
    loadSessionSummaries: async () => [summary],
    modules: { add: async () => undefined }
  } as unknown as Parameters<typeof composeHandoff>[0])
  await expect(handoff.prepareDesktopUpdate()).rejects.toThrow('Session package operation')
  expect(packageHandoffHeld.current).toBe(false)
  packageActive = false
  await expect(handoff.prepareDesktopUpdate()).resolves.toMatchObject({
    completed: false,
    blockedBy: ['agent'],
    blockedTasks: [{ ...session, kind: 'agent', title: summary.title }]
  })
  expect(packageHandoffHeld.current).toBe(false)
  expect(shutdownForUpdateGate).not.toHaveBeenCalled()
  expect(activeSessions).toEqual([session])
  await expect(
    composition.localWeb.invoke('acp:prompt', invocation()).catch((error) => error.message)
  ).resolves.not.toBe('The local service is stopping.')
  activeSessions = []
  await expect(handoff.prepareDesktopUpdate()).resolves.toMatchObject({
    stopAuthorized: true
  })
  await expect(composition.localWeb.invoke('acp:prompt', invocation())).rejects.toMatchObject({
    code: 'command-unavailable'
  })
  handoff.abortDesktopUpdate()
  expect(rootAbort).toHaveBeenCalled()
  await expect(
    composition.localWeb.invoke('acp:prompt', invocation()).catch((error) => error.message)
  ).resolves.not.toBe('The local service is stopping.')
  durable = false
  await expect(handoff.prepareDesktopUpdate({ force: true })).resolves.toMatchObject({
    completed: false,
    reaped: false
  })
  await expect(
    composition.localWeb.invoke('acp:prompt', invocation()).catch((error) => error.message)
  ).resolves.not.toBe('The local service is stopping.')
  await composition.dispose()
})

it.each(
  (['electron', 'localWeb', 'remoteWeb'] as const).flatMap((surface) =>
    (['literature:related', 'literature:lookup-metadata'] as const).map((channel) => ({
      surface,
      channel
    }))
  )
)('cancels $channel within its caller lease through $surface', async ({ surface, channel }) => {
  const entered = Promise.withResolvers<AbortSignal>()
  const related = vi.fn(async (_request: unknown, signal: AbortSignal) => {
    entered.resolve(signal)
    await new Promise<void>((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    )
  })
  const composition = createApplicationCommandComposition({
    ...dependencies(),
    literature: { related, lookupMetadata: related } as never
  })
  const call = invocation(surface === 'remoteWeb' ? 'remote' : 'local')
  const requestId = '11111111-1111-4111-8111-111111111111'
  const request = {
    requestId,
    itemId: 'paper',
    expectedMetadataRevision: 1,
    direction: 'references'
  }
  try {
    const lookup = composition[surface].invoke(channel, {
      ...call,
      args: channel === 'literature:related' ? [request] : ['pmid:123', requestId]
    })
    const rejected = expect(lookup).rejects.toThrow()
    const signal = await entered.promise
    const other = {
      ...call,
      callerContext: { ...call.callerContext, leaseId: 'other' },
      callerLease: { ...call.callerLease, leaseId: 'other' }
    }
    await composition[surface].invoke('literature:cancel-related', {
      ...other,
      args: [{ requestId }]
    })
    expect(signal.aborted).toBe(false)
    await composition[surface].invoke('literature:cancel-related', {
      ...call,
      args: [{ requestId }]
    })
    expect(signal.aborted).toBe(true)
    await rejected
    const nextId = '22222222-2222-4222-8222-222222222222'
    await composition[surface].invoke('literature:cancel-related', {
      ...call,
      args: [{ requestId: nextId }]
    })
    await expect(
      composition[surface].invoke('literature:related', {
        ...call,
        args: [{ ...request, requestId: nextId }]
      })
    ).rejects.toThrow()
    await expect(
      composition[surface].invoke('literature:lookup-metadata', {
        ...call,
        args: ['pmid:123', nextId]
      })
    ).rejects.toThrow()
    expect(related).toHaveBeenCalledTimes(1)
    await expect(
      composition[surface].invoke('literature:cancel-related', {
        ...call,
        args: [{ requestId: '../invalid' }]
      })
    ).rejects.toThrow()
  } finally {
    await composition.dispose()
  }
})

it('shares citation lookup capacity with callers that omit the request ID', async () => {
  const release = Promise.withResolvers<void>()
  const lookupMetadata = vi.fn(async () => {
    await release.promise
    throw new Error('Provider unavailable')
  })
  const composition = createApplicationCommandComposition({
    ...dependencies(),
    literature: { lookupMetadata } as never
  })
  const invoke = (requestId?: string): Promise<unknown> =>
    composition.localWeb.invoke('literature:lookup-metadata', {
      ...invocation(),
      args: requestId ? ['pmid:123', requestId] : ['pmid:123']
    })
  const active = Promise.allSettled(Array.from({ length: 200 }, () => invoke()))
  try {
    await vi.waitFor(() => expect(lookupMetadata).toHaveBeenCalledTimes(200))
    await expect(invoke(crypto.randomUUID())).rejects.toThrow('Too many active citation requests.')
    await expect(invoke()).rejects.toThrow('Too many active citation requests.')
    release.resolve()
    await active
    await expect(invoke()).rejects.toThrow('Provider unavailable')
    expect(lookupMetadata).toHaveBeenCalledTimes(201)
  } finally {
    release.resolve()
    await active
    await composition.dispose()
  }
})

it('hides app-owned notebook folder approvals from remote callers and rejects remote responses', async () => {
  const folderPermission = {
    requestId: 'folder-1',
    sessionId: 'session-1',
    toolCallId: 'app-approval:folder-1',
    title: 'Folder access required',
    appOwned: true as const,
    rawInput: {
      notebookFolderApproval: {
        path: '/fixture/external',
        command: 'fixture-cli login',
        access: 'rw' as const,
        createDirectory: false
      }
    },
    options: [
      { optionId: 'grant-and-retry', name: 'Grant and retry', kind: 'allow_once', scope: 'once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
    ]
  }
  const regularPermission = {
    requestId: 'tool-1',
    sessionId: 'session-1',
    toolCallId: 'call-1',
    title: 'Read file',
    options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
  }
  const regularEvent = { kind: 'permission', raw: regularPermission }
  const snapshot = {
    connected: true,
    revision: 1,
    sessionIds: ['session-1'],
    pendingPermissions: [folderPermission, regularPermission],
    events: [{ kind: 'permission', raw: folderPermission }, regularEvent]
  }
  const respondToPermission = vi.fn(async () => ({
    connected: true,
    sessionIds: ['session-1'],
    pendingPermissions: []
  }))
  const composition = createApplicationCommandComposition({
    ...dependencies(),
    acp: {
      runtime: {
        getSnapshot: () => snapshot,
        connect: vi.fn(async () => ({
          status: 'connected',
          revision: 1,
          cwd: '/workspace',
          sessionIds: ['session-1'],
          pendingPermissions: snapshot.pendingPermissions,
          permissionProfiles: {},
          permissionGrants: {},
          contextUsageBySession: {},
          promptInFlight: false,
          promptInFlightSessionIds: []
        })),
        respondToPermission
      },
      workflows: {}
    } as never
  })
  try {
    const localState = (await composition.localWeb.invoke(
      'acp:get-state',
      invocation('local')
    )) as {
      pendingPermissions: unknown[]
    }
    expect(localState.pendingPermissions).toHaveLength(2)
    expect(localState).toMatchObject({ events: snapshot.events })

    const remoteState = (await composition.remoteWeb.invoke(
      'acp:get-state',
      invocation('remote')
    )) as { pendingPermissions: unknown[] }
    expect(remoteState.pendingPermissions).toEqual([regularPermission])
    expect(remoteState).toMatchObject({ events: [regularEvent] })

    const remoteConnect = (await composition.remoteWeb.invoke('acp:connect', {
      ...invocation('remote'),
      args: [{}]
    })) as { result: { pendingPermissions: unknown[] } }
    expect(remoteConnect.result.pendingPermissions).toEqual([regularPermission])

    await expect(
      composition.remoteWeb.invoke('acp:respond-permission', {
        ...invocation('remote'),
        args: [{ requestId: 'folder-1', optionId: 'grant-and-retry' }]
      })
    ).rejects.toThrow()
    expect(respondToPermission).not.toHaveBeenCalled()
    snapshot.pendingPermissions = [regularPermission]
    await expect(
      composition.remoteWeb.invoke('acp:get-state', invocation('remote'))
    ).resolves.toMatchObject({
      events: [regularEvent]
    })
    expect(snapshot.events).toHaveLength(2)
  } finally {
    await composition.dispose()
  }
})
