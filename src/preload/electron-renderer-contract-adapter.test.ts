import {
  literatureDeletionError,
  parseLiteratureDeletionError
} from '../shared/literature-deletion'
import { describe, expect, it, vi, type Mock } from 'vitest'

import {
  ApplicationCommandError,
  toApplicationCommandErrorEnvelope
} from '../shared/application-command-contract'
import { createElectronRendererContractAdapter } from './electron-renderer-contract-adapter'
import { literatureItemInputSchema } from '@aipoch/literature-library/item'

type MockPort = Readonly<{
  invoke: Mock<(channel: string, ...args: unknown[]) => Promise<unknown>>
  send: Mock<(channel: string, ...args: unknown[]) => void>
  on: Mock<(channel: string, listener: (event: unknown, payload: unknown) => void) => void>
  removeListener: Mock<
    (channel: string, listener: (event: unknown, payload: unknown) => void) => void
  >
  getPathForFile: Mock<(file: unknown) => string>
}>

const createPort = (): MockPort => ({
  invoke: vi
    .fn<(channel: string, ...args: unknown[]) => Promise<unknown>>()
    .mockResolvedValue(undefined),
  send: vi.fn<(channel: string, ...args: unknown[]) => void>(),
  on: vi.fn<(channel: string, listener: (event: unknown, payload: unknown) => void) => void>(),
  removeListener:
    vi.fn<(channel: string, listener: (event: unknown, payload: unknown) => void) => void>(),
  getPathForFile: vi.fn<(file: unknown) => string>()
})

it('carries the inspected target and intent across the Electron storage boundary', async () => {
  const port = createPort()
  port.invoke.mockResolvedValue({ ok: true, result: { ok: true } })
  const selection = {
    pickedPath: '/picked',
    dataRoot: '/picked/Open-Science',
    kind: 'move',
    identity: 'inspection'
  }
  const adapter = createElectronRendererContractAdapter(port)
  await adapter.invoke('storage.migrate', selection.dataRoot, selection)
  await adapter.invoke('storage.setDataRootAndRelaunch', selection.dataRoot, false, selection)
  expect(port.invoke.mock.calls).toEqual([
    ['storage:migrate', { parent: selection.dataRoot, selection }],
    [
      'storage:set-data-root-and-relaunch',
      { parent: selection.dataRoot, markOnboarding: false, selection }
    ]
  ])
})

describe('electron renderer contract adapter', () => {
  it('delivers a committed private bookmark without leaking the command envelope', async () => {
    const port = createPort()
    const result = { id: 'bookmark-1', note: 'Keep this result' }
    port.invoke.mockResolvedValue({ ok: true, result })
    const request = {
      projectId: 'project-1',
      sessionId: 'session-1',
      id: 'bookmark-1',
      expectedNote: '',
      note: 'Keep this result'
    }
    await expect(
      createElectronRendererContractAdapter(port).invoke('bookmarks.updateNote', request)
    ).resolves.toEqual(result)
    expect(port.invoke).toHaveBeenCalledWith('bookmarks:update-note', request)
    const error = { code: 'edit-conflict', message: 'Bookmark note changed.' }
    port.invoke.mockResolvedValue({ ok: false, error })
    await expect(
      createElectronRendererContractAdapter(port).invoke('bookmarks.updateNote', request)
    ).rejects.toEqual(error)
  })
  it.each([{}, { projectId: 'target' }])(
    'resolves dropped packages through the native File boundary with target %j',
    async (target) => {
      const port = createPort()
      port.invoke.mockResolvedValue({ ok: true, result: null })
      port.getPathForFile.mockReturnValue('/data/research.science')
      const adapter = createElectronRendererContractAdapter(port)
      const file = { name: 'research.science' }
      await adapter.invoke('sessions.importPackage', target, file)
      expect(port.getPathForFile).toHaveBeenCalledExactlyOnceWith(file)
      expect(port.invoke).toHaveBeenCalledExactlyOnceWith(
        'sessions:import-package',
        target,
        '/data/research.science'
      )
    }
  )

  it('rejects a dropped File without a native path instead of opening a picker', async () => {
    const port = createPort()
    port.getPathForFile.mockReturnValue('')
    const adapter = createElectronRendererContractAdapter(port)
    await expect(
      adapter.invoke('sessions.importPackage', { projectId: 'target' }, {})
    ).rejects.toThrow()
    expect(port.invoke).not.toHaveBeenCalled()
  })

  it('passes a staged upload path through without resolving it as a File', async () => {
    const port = createPort()
    port.invoke.mockResolvedValue({ ok: true, result: null })
    const adapter = createElectronRendererContractAdapter(port)
    await adapter.invoke(
      'sessions.importPackage',
      { projectId: 'target' },
      '/uploads/study.science',
      { stagedUpload: true }
    )
    expect(port.getPathForFile).not.toHaveBeenCalled()
    expect(port.invoke).toHaveBeenCalledExactlyOnceWith(
      'sessions:import-package',
      { projectId: 'target' },
      '/uploads/study.science',
      { stagedUpload: true }
    )
  })

  it('rejects an unmarked string package path instead of crossing the File boundary', async () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)
    await expect(
      adapter.invoke('sessions.importPackage', { projectId: 'target' }, '/uploads/study.science')
    ).rejects.toThrow('no native path')
    expect(port.invoke).not.toHaveBeenCalled()
  })

  it('dispatches a Zotero revision and its reviewed result through the shared contract', async () => {
    const port = createPort()
    const item = literatureItemInputSchema.parse({ itemType: 'journalArticle', title: 'Corrected' })
    const request = {
      kind: 'zotero-revise',
      snapshotId: 'original',
      key: 'ABCDEFGH',
      item,
      policy: 'separate'
    }
    const result = {
      snapshotId: 'revised',
      entries: [
        {
          key: 'ABCDEFGH',
          title: item.title,
          item,
          policy: 'separate',
          pdfCount: 0,
          identity: { status: 'new', reason: 'new', identifiers: [], matches: [] }
        }
      ],
      savedItemIds: [],
      failures: [],
      pdfCount: 0
    }
    port.invoke.mockResolvedValue({ ok: true, result })
    const adapter = createElectronRendererContractAdapter(port)
    await expect(adapter.invoke('literature.collect', request)).resolves.toEqual(result)
    expect(port.invoke).toHaveBeenCalledWith('literature:collect', request)
  })
  it('dispatches collector requests through the validated application command envelope', async () => {
    const port = createPort()
    const result = { entries: [], savedItemIds: ['item-1'], failures: [], pdfCount: 0 }
    port.invoke.mockResolvedValue({ ok: true, result })
    const adapter = createElectronRendererContractAdapter(port)
    const request = { kind: 'zotero-preview' }
    await expect(adapter.invoke('literature.collect', request)).resolves.toEqual(result)
    expect(port.invoke).toHaveBeenCalledWith('literature:collect', request)
  })
  it.each([
    {
      publicPath: 'diagnostics.reportRendererFailure',
      channel: 'diagnostics:renderer-failure',
      args: [{ source: 'renderer', message: 'render failed' }]
    },
    {
      publicPath: 'notifications.syncViewState',
      channel: 'notifications:sync-unread-view',
      args: [{ visible: true }]
    },
    {
      publicPath: 'officePreview.reportState',
      channel: 'office-preview:report-state',
      args: ['session-1', { ready: true }]
    },
    {
      publicPath: 'sessions.sendFlushResponse',
      channel: 'sessions:flush-response',
      args: [{ requestId: 'flush-1' }]
    },
    {
      publicPath: 'window.announceWindowFindAppearance',
      channel: 'window:find-appearance-changed',
      args: [{ height: 42 }]
    },
    { publicPath: 'window.clearFind', channel: 'window:clear-find-in-page', args: [] },
    { publicPath: 'window.closeFind', channel: 'window:find-close', args: [] },
    {
      publicPath: 'window.findInPage',
      channel: 'window:find-in-page',
      args: [{ query: 'science' }]
    },
    {
      publicPath: 'window.sendCloseConfirmResponse',
      channel: 'window:close-confirm-response',
      args: [{ requestId: 'close-1', confirmed: true }]
    }
  ])(
    'dispatches $publicPath as a catalog-defined one-way message',
    ({ publicPath, channel, args }) => {
      const port = createPort()
      const adapter = createElectronRendererContractAdapter(port)

      adapter.send(publicPath, ...args)

      expect(port.send).toHaveBeenCalledWith(channel, ...args)
    }
  )

  it('preserves recoverable deletion diagnostics without turning rejection into success', async () => {
    const diagnostic = {
      reason: 'scan-incomplete' as const,
      references: [],
      issues: [
        {
          kind: 'corrupt' as const,
          projectId: 'project',
          fileName: 'session.json',
          recovered: true
        }
      ],
      truncated: false
    }
    const error = literatureDeletionError(diagnostic)
    const port = createPort()
    port.invoke.mockResolvedValue(
      JSON.parse(JSON.stringify({ ok: false, error: toApplicationCommandErrorEnvelope(error) }))
    )
    const adapter = createElectronRendererContractAdapter(port)
    const result = await adapter
      .invoke('literature.transact', { kind: 'delete-items-permanently', itemIds: ['item'] })
      .catch((error) => error)
    expect(result).toBeInstanceOf(Error)
    expect(parseLiteratureDeletionError(result)).toEqual(diagnostic)
  })

  it.each(['sessions.loadOne', 'sessions.loadHistoryPage'])(
    'preserves the read failure across the Electron bridge for %s',
    async (name) => {
      const port = createPort()
      const error = { code: 'response-too-large', message: 'Response exceeds the limit.' }
      port.invoke.mockResolvedValue({ ok: false, error })
      await expect(
        createElectronRendererContractAdapter(port).invoke(name, { projectId: 'p', sessionId: 's' })
      ).rejects.toEqual(error)
    }
  )

  it('preserves package import contention across the Electron context bridge', async () => {
    const error = toApplicationCommandErrorEnvelope(
      new ApplicationCommandError(
        'session-package-busy',
        'A Session package operation is already in progress.'
      )
    )
    const port = createPort()
    port.invoke.mockResolvedValue({ ok: false, error })
    const adapter = createElectronRendererContractAdapter(port)

    await expect(
      adapter.invoke('sessions.importPackage', {}, { useCase: 'research' })
    ).rejects.toEqual(error)
  })

  it('rejects lifecycle-managed contracts from generic send and subscribe paths', () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)

    expect(() => adapter.send('window.announceWindowFindReady')).toThrow(
      'Renderer contract requires dedicated Electron lifecycle dispatch: window.announceWindowFindReady'
    )
    expect(() => adapter.subscribe('window.onCloseActivePane', vi.fn())).toThrow(
      'Renderer contract requires dedicated Electron lifecycle dispatch: window.onCloseActivePane'
    )
    expect(port.send).not.toHaveBeenCalled()
    expect(port.on).not.toHaveBeenCalled()
  })

  it('resolves ACP session requests and supplies their default empty objects', async () => {
    const result = { status: 'connected' }
    const port = createPort()
    port.invoke.mockResolvedValue(result)
    const adapter = createElectronRendererContractAdapter(port)

    await expect(adapter.invoke('acp.connect')).resolves.toBe(result)
    await adapter.invoke('acp.connect', undefined)
    await adapter.invoke('acp.createSession')
    await adapter.invoke('acp.createSession', undefined)

    expect(port.invoke).toHaveBeenNthCalledWith(1, 'acp:connect', {})
    expect(port.invoke).toHaveBeenNthCalledWith(2, 'acp:connect', {})
    expect(port.invoke).toHaveBeenNthCalledWith(3, 'acp:create-session', {})
    expect(port.invoke).toHaveBeenNthCalledWith(4, 'acp:create-session', {})
  })

  it('forwards the explicitly authorized external R library', async () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)
    await adapter.invoke('runtime.setInstallAuthorized', 'r', 'external-r', true, '/user/R/library')
    expect(port.invoke).toHaveBeenCalledWith('runtime:set-install-authorized', {
      language: 'r',
      envId: 'external-r',
      authorized: true,
      library: '/user/R/library'
    })
  })

  it('preserves positional request arguments and result identity', async () => {
    const result = { saved: true }
    const port = createPort()
    port.invoke.mockResolvedValue(result)
    const adapter = createElectronRendererContractAdapter(port)
    const request = { projectId: 'project-1', content: 'preview' }

    await expect(adapter.invoke('preview.save', request)).resolves.toBe(result)

    expect(port.invoke).toHaveBeenCalledWith('preview:save', request)
  })

  it('forwards Project ZIP logical file identities without narrowing the request', async () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)
    const request = {
      projectId: 'project-1',
      projectName: 'Research',
      files: [
        {
          source: 'artifact',
          sessionId: 'session-1',
          path: '/stale/report.md',
          fileId: 'artifact-file-1',
          versionId: 'artifact-version-2',
          suggestedName: 'report.md'
        }
      ]
    }

    await adapter.invoke('saveProjectArtifacts', request)

    expect(port.invoke).toHaveBeenCalledWith('file:save-project-artifacts', request)
  })

  it('propagates request failures unchanged', async () => {
    const failure = new Error('main process unavailable')
    const port = createPort()
    port.invoke.mockRejectedValue(failure)
    const adapter = createElectronRendererContractAdapter(port)

    await expect(adapter.invoke('preview.load', { projectId: 'project-1' })).rejects.toBe(failure)
  })

  it('unwraps runtime-validated Project outcomes and reconstructs public failures', async () => {
    const project = { id: 'project-1' }
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)
    port.invoke.mockResolvedValueOnce({ ok: true, result: project }).mockResolvedValueOnce({
      ok: false,
      error: {
        code: 'invalid-command-arguments',
        message: 'Invalid arguments for application command: projects:create'
      }
    })

    await expect(adapter.invoke('projects.get', 'project-1')).resolves.toBe(project)
    await expect(adapter.invoke('projects.create', { name: 42 })).rejects.toEqual(
      expect.objectContaining<ApplicationCommandError>({
        name: 'ApplicationCommandError',
        code: 'invalid-command-arguments',
        message: 'Invalid arguments for application command: projects:create'
      })
    )
  })

  it('reconstructs Session size-limit failures from the Electron ACP command boundary', async () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)
    port.invoke.mockResolvedValue({
      ok: false,
      error: {
        code: 'session-size-limit',
        message: 'Session exceeds the persistence limit.'
      }
    })

    await expect(
      adapter.invoke('acp.respondToPermission', {
        requestId: 'permission-1',
        optionId: 'allow-once'
      })
    ).rejects.toMatchObject({
      name: 'ApplicationCommandError',
      code: 'session-size-limit'
    })
  })

  it.each([
    { code: 'csl-invalid-xml', message: 'Invalid XML.' },
    {
      code: 'csl-undefined-macro',
      message: 'Undefined macro.',
      parameters: { macro: 'author-原名' }
    }
  ])('preserves $code as a serializable rejection for contextBridge', async (error) => {
    const port = createPort()
    port.invoke.mockResolvedValue({ ok: false, error })
    const adapter = createElectronRendererContractAdapter(port)

    const failure = await adapter
      .invoke('literature.citationStyles', { kind: 'import', content: '<' })
      .catch((cause: unknown) => cause)

    expect(failure).not.toBeInstanceOf(Error)
    expect(failure).toEqual(error)
    expect(JSON.parse(JSON.stringify(failure))).toEqual(error)
  })

  it('rejects surface-native methods from the IPC request path', async () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)

    await expect(adapter.invoke('getRuntimeVersions')).rejects.toThrow(
      'Renderer contract is not an Electron IPC request: getRuntimeVersions'
    )
    expect(port.invoke).not.toHaveBeenCalled()
  })

  it('preserves the optional notebook cancellation argument slot', async () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)

    await adapter.invoke('notebookEnv.cancel')
    await adapter.invoke('notebookEnv.cancel', undefined)

    expect(port.invoke).toHaveBeenNthCalledWith(1, 'notebook-env:cancel', undefined)
    expect(port.invoke).toHaveBeenNthCalledWith(2, 'notebook-env:cancel', undefined)
  })

  it('omits the optional session save argument when it is absent or falsy', async () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)
    const session = { id: 'session-1' }
    const options = { expectedRevision: 4 }

    await adapter.invoke('sessions.saveSession', session)
    await adapter.invoke('sessions.saveSession', session, undefined)
    await adapter.invoke('sessions.saveSession', session, null)
    await adapter.invoke('sessions.saveSession', session, options)

    expect(port.invoke).toHaveBeenNthCalledWith(1, 'sessions:save-session', session)
    expect(port.invoke).toHaveBeenNthCalledWith(2, 'sessions:save-session', session)
    expect(port.invoke).toHaveBeenNthCalledWith(3, 'sessions:save-session', session)
    expect(port.invoke).toHaveBeenNthCalledWith(4, 'sessions:save-session', session, options)
  })

  it('encodes storage parent requests as objects', async () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)

    await adapter.invoke('storage.validateDataRoot', '/data/open-science')

    expect(port.invoke).toHaveBeenCalledWith('storage:validate-data-root', {
      parent: '/data/open-science'
    })
  })

  it('encodes the storage data-root relaunch request as one object', async () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)

    await adapter.invoke('storage.setDataRootAndRelaunch', '/data/open-science', true)

    expect(port.invoke).toHaveBeenCalledWith('storage:set-data-root-and-relaunch', {
      parent: '/data/open-science',
      markOnboarding: true
    })
  })

  it('returns null without IPC when a local upload has no native path', async () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)
    const file = { name: 'clipboard.csv' }

    await expect(
      adapter.invoke('uploads.stageLocalFile', file, { transferId: 'transfer-1' })
    ).resolves.toBeNull()

    expect(port.getPathForFile).toHaveBeenCalledWith(file)
    expect(port.invoke).not.toHaveBeenCalled()
  })

  it('merges a native upload path into the request before IPC dispatch', async () => {
    const attachment = { id: 'attachment-1' }
    const port = createPort()
    port.getPathForFile.mockReturnValue('/data/large.csv')
    port.invoke.mockResolvedValue(attachment)
    const adapter = createElectronRendererContractAdapter(port)
    const file = { name: 'large.csv' }
    const request = { transferId: 'transfer-1', projectId: 'project-1' }

    await expect(adapter.invoke('uploads.stageLocalFile', file, request)).resolves.toBe(attachment)

    expect(port.getPathForFile).toHaveBeenCalledWith(file)
    expect(port.invoke).toHaveBeenCalledWith('uploads:stage-local-file', {
      ...request,
      sourcePath: '/data/large.csv'
    })
  })

  it('encodes Electron runtime deviations without leaking them into preload callers', async () => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)

    await adapter.invoke('runtime.listPackages', 'python', 'science')
    await adapter.invoke('runtime.getEnablement', 'r')
    await adapter.invoke('runtime.setEnvironmentEnabled', 'r', 'renv', true, false)
    await adapter.invoke('runtime.setInstallAuthorized', 'python', 'science', true)
    await adapter.invoke('runtime.registerInterpreter', 'python', '/usr/bin/python3')

    expect(port.invoke).toHaveBeenNthCalledWith(1, 'runtime:list-packages', {
      language: 'python',
      envId: 'science'
    })
    expect(port.invoke).toHaveBeenNthCalledWith(2, 'runtime:get-enablement', {
      language: 'r'
    })
    expect(port.invoke).toHaveBeenNthCalledWith(3, 'runtime:set-environment-enabled', {
      language: 'r',
      envId: 'renv',
      enabled: true,
      force: false
    })
    expect(port.invoke).toHaveBeenNthCalledWith(4, 'runtime:set-install-authorized', {
      language: 'python',
      envId: 'science',
      authorized: true
    })
    expect(port.invoke).toHaveBeenNthCalledWith(5, 'runtime:register-interpreter', {
      language: 'python',
      path: '/usr/bin/python3'
    })
  })

  it.each([
    {
      publicPath: 'specialist.onPendingSwitch',
      channel: 'specialist:pending-switch',
      payload: { specialistId: 'specialist-1' }
    },
    {
      publicPath: 'window.onCloseConfirmDismiss',
      channel: 'window:close-confirm-dismiss',
      payload: { requestId: 'close-1' }
    }
  ])('strips Electron events and unsubscribes $publicPath', ({ publicPath, channel, payload }) => {
    const port = createPort()
    const adapter = createElectronRendererContractAdapter(port)
    const listener = vi.fn()

    const unsubscribe = adapter.subscribe(publicPath, listener)
    const wrappedListener = port.on.mock.calls[0]?.[1]

    wrappedListener?.({ sender: 'electron' }, payload)
    unsubscribe()

    expect(port.on).toHaveBeenCalledWith(channel, wrappedListener)
    expect(listener).toHaveBeenCalledWith(payload)
    expect(port.removeListener).toHaveBeenCalledWith(channel, wrappedListener)
  })
})

it('passes a catalog slug to main without treating it as a dropped File', async () => {
  const port = createPort()
  port.invoke.mockResolvedValue({ ok: true, result: null })
  await createElectronRendererContractAdapter(port).invoke(
    'sessions.importPackage',
    {},
    { useCase: 'research' }
  )
  expect(port.getPathForFile).not.toHaveBeenCalled()
  expect(port.invoke).toHaveBeenCalledWith('sessions:import-package', {}, { useCase: 'research' })
})

it('preserves schedule error codes as plain rejections through contextBridge', async () => {
  const port = createPort()
  const error = { code: 'schedule-limit-reached', message: 'Run limit reached.' }
  port.invoke.mockResolvedValue({ ok: false, error })
  const rejected = await createElectronRendererContractAdapter(port)
    .invoke('schedules.edit', {})
    .catch((error) => error)
  expect(rejected).toEqual(error)
  expect(rejected).not.toBeInstanceOf(Error)
})

it.each([
  'literature-metadata-temporarily-unavailable',
  'literature-metadata-lookup-failed'
] as const)(
  'preserves %s diagnostics as a serializable rejection through contextBridge',
  async (code) => {
    const error = {
      code,
      message: 'Reference metadata lookup failed.',
      parameters: {
        failures: [{ source: 'datacite', reason: 'rate-limit' }]
      }
    }
    const port = createPort()
    port.invoke.mockResolvedValue({ ok: false, error })
    const rejection = await createElectronRendererContractAdapter(port)
      .invoke('literature.lookupMetadata', 'doi:10.1234/paper')
      .catch((value: unknown) => value)
    expect(rejection).toEqual(error)
    expect(rejection).not.toBeInstanceOf(Error)
    expect(JSON.parse(JSON.stringify(rejection))).toEqual(error)
  }
)
