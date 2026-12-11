import { SessionExportBlockedError } from '../archive/availability-error'
import { printConversationPdf } from './conversation-pdf-electron'
import { join } from 'node:path'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PersistedChatSession } from '../../shared/session-persistence'

const { fromWebContents, ipcHandlers } = vi.hoisted(() => ({
  fromWebContents: vi.fn(),
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn() },
  BrowserWindow: Object.assign(vi.fn(), { fromWebContents }),
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      ipcHandlers.set(channel, handler)
  }
}))

import {
  createConversationExportService,
  registerConversationExportIpcHandler
} from './conversation-export'
import { publishUserFile as productionPublishUserFile } from '../user-file-publisher'

const session: PersistedChatSession = {
  id: 'session-1',
  projectId: 'project-1',
  title: 'Export test',
  cwd: '/workspace',
  status: 'idle',
  messages: [
    {
      id: 'message-1',
      role: 'user',
      content: 'Hello',
      status: 'complete',
      eventIds: [],
      createdAt: 1,
      updatedAt: 1
    }
  ],
  createdAt: 1,
  updatedAt: 2
}

describe('conversation export service', () => {
  const loadSession = vi.fn()
  const isSessionActive = vi.fn()
  const showSaveDialog = vi.fn()
  const writeExportFile = vi.fn()
  const createTempDirectory = vi.fn()
  const removeDirectory = vi.fn()
  const executeJavaScript = vi.fn()
  const printToPDF = vi.fn()
  const loadFile = vi.fn()
  const destroy = vi.fn()
  const createPrintWindow = vi.fn(() => ({
    loadFile,
    webContents: { executeJavaScript, printToPDF },
    destroy
  }))
  const publishDirectly: typeof productionPublishUserFile = async (
    destinationPath,
    write,
    options
  ) => {
    await write(destinationPath)
    await options?.validateDestination?.()
  }

  beforeEach(() => {
    vi.clearAllMocks()
    loadSession.mockResolvedValue(session)
    isSessionActive.mockReturnValue(false)
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: '/downloads/export.md' })
    writeExportFile.mockResolvedValue(undefined)
    createTempDirectory.mockResolvedValue('/tmp/open-science-conversation-export-test')
    removeDirectory.mockResolvedValue(undefined)
    loadFile.mockResolvedValue(undefined)
    executeJavaScript.mockResolvedValue(true)
    printToPDF.mockResolvedValue(Buffer.from('pdf'))
  })

  const createService = (
    overrides: Record<string, unknown> = {}
  ): ReturnType<typeof createConversationExportService> =>
    createConversationExportService({
      loadSession,
      isSessionActive,
      showSaveDialog,
      writeFile: writeExportFile,
      createTempDirectory,
      removeDirectory,
      printPdf: (request) => printConversationPdf(request, createPrintWindow),
      getDownloadsPath: () => '/downloads',
      getTempPath: () => '/tmp',
      now: () => 3,
      publishUserFile: publishDirectly,
      ...overrides
    } as Parameters<typeof createConversationExportService>[0])

  it('destroys the PDF window on caller cancellation and never prints a late-loaded document', async () => {
    let finishLoad!: () => void
    loadFile.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishLoad = resolve
        })
    )
    const controller = new AbortController()
    const pending = printConversationPdf(
      { htmlPath: '/temporary/export.html', timeoutMs: 120_000, timeoutMessage: 'Timeout' },
      createPrintWindow,
      controller.signal
    )
    const rejected = expect(pending).rejects.toThrow('Caller left')
    controller.abort(new Error('Caller left'))
    await rejected
    expect(destroy).toHaveBeenCalledOnce()
    finishLoad()
    await Promise.resolve()
    expect(executeJavaScript).not.toHaveBeenCalled()
    expect(printToPDF).not.toHaveBeenCalled()
  })

  it.each(['markdown', 'pdf'] as const)(
    'exports imported %s history but still rejects live runtime activity',
    async (format) => {
      const imported: PersistedChatSession = {
        ...session,
        status: 'waiting-for-user',
        packageOrigin: {
          importId: 'import-1',
          sourceProjectId: 'source-project',
          sourceSessionId: 'source-session',
          importedAt: 1,
          manifestChecksum: 'a'.repeat(64)
        }
      }
      loadSession.mockResolvedValue(imported)
      await expect(
        createService().exportConversation({
          projectId: session.projectId,
          sessionId: session.id,
          format
        })
      ).resolves.toMatchObject({ saved: true })
      isSessionActive.mockReturnValue(true)
      await expect(
        createService().exportConversation({
          projectId: session.projectId,
          sessionId: session.id,
          format
        })
      ).rejects.toThrow('Wait for the conversation')
    }
  )

  it.each(['markdown', 'pdf'] as const)(
    'requires durable terminal preflight before %s reads or publishes',
    async (format) => {
      const reserveExport = vi.fn(async () => {
        throw new Error('retained terminal write failed')
      })
      await expect(
        createService({ reserveExport }).exportConversation({
          projectId: 'project-1',
          sessionId: 'session-1',
          format
        })
      ).rejects.toThrow('retained terminal write failed')
      reserveExport.mockRejectedValueOnce(new SessionExportBlockedError('compute'))
      await expect(
        createService({ reserveExport, translate: () => '计算作业仍在进行。' }).exportConversation({
          projectId: 'project-1',
          sessionId: 'session-1',
          format
        })
      ).rejects.toThrow('计算作业仍在进行。')
      expect(reserveExport).toHaveBeenCalledWith('project-1', 'session-1')
      expect(loadSession).not.toHaveBeenCalled()
      expect(showSaveDialog).not.toHaveBeenCalled()
      expect(writeExportFile).not.toHaveBeenCalled()
      expect(printToPDF).not.toHaveBeenCalled()
    }
  )

  it.each(['markdown', 'pdf'] as const)(
    'releases %s reservation when the native selection is cancelled',
    async (format) => {
      const release = vi.fn()
      const reserveExport = vi.fn(async () => release)
      showSaveDialog.mockResolvedValue({ canceled: true })
      await expect(
        createService({ reserveExport }).exportConversation({
          projectId: 'project-1',
          sessionId: 'session-1',
          format
        })
      ).resolves.toEqual({ saved: false })
      expect(release).toHaveBeenCalledOnce()
      expect(writeExportFile).not.toHaveBeenCalled()
    }
  )

  it('loads the durable session and saves normalized Markdown', async () => {
    const result = await createService().exportConversation({
      projectId: 'project-1',
      sessionId: 'session-1',
      format: 'markdown'
    })

    expect(loadSession).toHaveBeenCalledWith('project-1', 'session-1')
    expect(showSaveDialog).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        defaultPath: join('/downloads', 'Export test.md'),
        filters: [{ name: 'Markdown', extensions: ['md'] }]
      })
    )
    expect(writeExportFile).toHaveBeenCalledWith(
      '/downloads/export.md',
      expect.stringContaining('# Export test')
    )
    expect(createPrintWindow).not.toHaveBeenCalled()
    expect(result).toEqual({ saved: true, filePath: '/downloads/export.md' })
  })

  it.each(['markdown', 'pdf'] as const)(
    'returns browser-ready %s content without opening a native save dialog',
    async (format) => {
      const result = await createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format,
        browserDownload: true
      })

      expect(result).toMatchObject({ saved: true, download: true, format })
      if (result.saved && result.download) {
        expect(result.content).toContain(format === 'markdown' ? '# Export test' : '<html')
        expect(result.fileName).toBe(format === 'markdown' ? 'Export test.md' : 'Export test.pdf')
      }
      expect(showSaveDialog).not.toHaveBeenCalled()
      expect(printToPDF).not.toHaveBeenCalled()
    }
  )

  it('preserves an existing Markdown destination when writing fails after partial output', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-conversation-export-failure-'))
    const destinationPath = join(root, 'export.md')
    await writeFile(destinationPath, 'existing conversation')
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: destinationPath })
    writeExportFile.mockImplementation(async (path: string) => {
      await writeFile(path, 'partial conversation')
      throw new Error('disk full')
    })

    try {
      await expect(
        createService({ publishUserFile: productionPublishUserFile }).exportConversation({
          projectId: 'project-1',
          sessionId: 'session-1',
          format: 'markdown'
        })
      ).rejects.toThrow('disk full')
      await expect(readFile(destinationPath, 'utf8')).resolves.toBe('existing conversation')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('saves only the selected durable turns in conversation order', async () => {
    loadSession.mockResolvedValue({
      ...session,
      messages: [
        ...session.messages,
        {
          id: 'message-2',
          role: 'agent',
          content: 'First answer',
          status: 'complete',
          eventIds: [],
          createdAt: 2,
          updatedAt: 2
        },
        {
          id: 'message-3',
          role: 'user',
          content: 'Follow-up',
          status: 'complete',
          eventIds: [],
          createdAt: 3,
          updatedAt: 3
        },
        {
          id: 'message-4',
          role: 'agent',
          content: 'Selected answer',
          status: 'complete',
          eventIds: [],
          createdAt: 4,
          updatedAt: 4
        }
      ]
    })

    await createService().exportConversation({
      projectId: 'project-1',
      sessionId: 'session-1',
      format: 'markdown',
      selectedPromptMessageIds: ['message-3']
    })

    const markdown = writeExportFile.mock.calls[0]?.[1]
    expect(markdown).toContain('Follow-up')
    expect(markdown).toContain('Selected answer')
    expect(markdown).not.toContain('First answer')
  })

  it('rejects empty, duplicate, and stale turn selections before saving', async () => {
    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'markdown',
        selectedPromptMessageIds: []
      })
    ).rejects.toThrow('Invalid conversation export request.')
    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'markdown',
        selectedPromptMessageIds: ['message-1', 'message-1']
      })
    ).rejects.toThrow('Invalid conversation export request.')
    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'markdown',
        selectedPromptMessageIds: ['missing-message']
      })
    ).rejects.toThrow('Selected conversation turns are no longer available.')

    expect(showSaveDialog).not.toHaveBeenCalled()
  })

  it('prints dedicated HTML to PDF and always destroys the hidden window', async () => {
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: '/downloads/export.pdf' })

    const result = await createService().exportConversation({
      projectId: 'project-1',
      sessionId: 'session-1',
      format: 'pdf'
    })

    expect(createTempDirectory).toHaveBeenCalledWith(
      join('/tmp', 'open-science-conversation-export-')
    )
    expect(writeExportFile).toHaveBeenNthCalledWith(
      1,
      join('/tmp/open-science-conversation-export-test', 'conversation.html'),
      expect.stringContaining('<!doctype html>')
    )
    expect(loadFile).toHaveBeenCalledWith(
      join('/tmp/open-science-conversation-export-test', 'conversation.html')
    )
    expect(executeJavaScript).toHaveBeenCalledOnce()
    expect(printToPDF).toHaveBeenCalledWith(
      expect.objectContaining({ pageSize: 'A4', printBackground: true })
    )
    expect(writeExportFile).toHaveBeenNthCalledWith(2, '/downloads/export.pdf', Buffer.from('pdf'))
    expect(destroy).toHaveBeenCalledOnce()
    expect(removeDirectory).toHaveBeenCalledWith('/tmp/open-science-conversation-export-test')
    expect(result).toEqual({ saved: true, filePath: '/downloads/export.pdf' })
  })

  it('rejects oversized message and image selections before opening Save As', async () => {
    loadSession.mockResolvedValue({
      ...session,
      messages: [
        ...session.messages,
        {
          ...session.messages[0],
          id: 'message-2',
          images: [{ id: 'image-1', mimeType: 'image/png', data: 'AAAAAA' }]
        }
      ]
    })
    const exportLimits = {
      maxMessages: 1,
      maxImageBase64Bytes: 5,
      maxHtmlBytes: 1_000_000,
      pdfPrintTimeoutMs: 1_000
    }

    await expect(
      createService({ exportLimits }).exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'pdf'
      })
    ).rejects.toThrow(/select fewer conversation turns/i)
    await expect(
      createService({ exportLimits: { ...exportLimits, maxMessages: 10 } }).exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'pdf'
      })
    ).rejects.toThrow(/select fewer conversation turns/i)
    expect(showSaveDialog).not.toHaveBeenCalled()
  })

  it('rejects oversized rendered HTML before creating a print window', async () => {
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: '/downloads/export.pdf' })

    await expect(
      createService({
        exportLimits: {
          maxMessages: 10,
          maxImageBase64Bytes: 1_000_000,
          maxHtmlBytes: 100,
          pdfPrintTimeoutMs: 1_000
        }
      }).exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'pdf'
      })
    ).rejects.toThrow(/select fewer conversation turns/i)
    expect(createPrintWindow).not.toHaveBeenCalled()
  })

  it('times out PDF printing and destroys the hidden window', async () => {
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: '/downloads/export.pdf' })
    printToPDF.mockReturnValue(new Promise(() => undefined))
    const exportPromise = createService({
      exportLimits: {
        maxMessages: 10,
        maxImageBase64Bytes: 1_000_000,
        maxHtmlBytes: 1_000_000,
        pdfPrintTimeoutMs: 5
      }
    }).exportConversation({
      projectId: 'project-1',
      sessionId: 'session-1',
      format: 'pdf'
    })

    const outcome = await Promise.race([
      exportPromise.then(
        () => 'resolved',
        (error: unknown) => error
      ),
      new Promise<'still-pending'>((resolve) => setTimeout(() => resolve('still-pending'), 50))
    ])

    expect(outcome).toBeInstanceOf(Error)
    expect((outcome as Error).message).toMatch(/timed out/i)
    expect(destroy).toHaveBeenCalledOnce()
    expect(removeDirectory).toHaveBeenCalledWith('/tmp/open-science-conversation-export-test')
  })

  it.each(['page loading', 'font readiness'])(
    'bounds %s with the PDF generation deadline',
    async (stage) => {
      vi.useFakeTimers()
      let release!: () => void
      const blocked = new Promise<void>((resolve) => {
        release = resolve
      })
      const dependency = stage === 'page loading' ? loadFile : executeJavaScript
      dependency.mockReturnValue(blocked)
      const outcome = vi.fn()
      const promise = createService({
        exportLimits: {
          maxMessages: 10,
          maxImageBase64Bytes: 1_000_000,
          maxHtmlBytes: 1_000_000,
          pdfPrintTimeoutMs: 20
        }
      })
        .exportConversation({ projectId: 'project-1', sessionId: 'session-1', format: 'pdf' })
        .then(outcome, outcome)
      try {
        await vi.advanceTimersByTimeAsync(120)
        expect(dependency).toHaveBeenCalledOnce()
        expect(outcome).toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringMatching(/timed out/i) })
        )
        expect(destroy).toHaveBeenCalledOnce()
        expect(removeDirectory).toHaveBeenCalledOnce()
        expect(printToPDF).not.toHaveBeenCalled()
        release()
        await vi.advanceTimersByTimeAsync(0)
        expect(printToPDF).not.toHaveBeenCalled()
      } finally {
        release()
        await promise
        vi.useRealTimers()
      }
    }
  )

  it('reports a published PDF as saved even when temporary HTML cleanup fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'conversation-export-cleanup-'))
    const destination = join(root, 'export.pdf')
    createTempDirectory.mockResolvedValue(root)
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: destination })
    const cleanupError = new Error('EBUSY: temporary HTML cleanup failed')
    removeDirectory.mockRejectedValue(cleanupError)
    try {
      const outcome = await createService({ publishUserFile: productionPublishUserFile, writeFile })
        .exportConversation({ projectId: 'project-1', sessionId: 'session-1', format: 'pdf' })
        .catch((error: unknown) => error)
      // A real file was published; only print rendering is substituted with deterministic bytes.
      expect(await readFile(destination)).toEqual(Buffer.from('pdf'))
      expect(outcome).toEqual({ saved: true, filePath: destination })
    } finally {
      await rm(root, { recursive: true, force: true })
      vi.restoreAllMocks()
    }
  })

  it('preserves the generation error when temporary cleanup also fails', async () => {
    const failure = new Error('print failed')
    printToPDF.mockRejectedValue(failure)
    removeDirectory.mockRejectedValue(new Error('EBUSY'))
    try {
      await expect(
        createService().exportConversation({
          projectId: 'project-1',
          sessionId: 'session-1',
          format: 'pdf'
        })
      ).rejects.toBe(failure)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('destroys the print window when PDF generation fails', async () => {
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: '/downloads/export.pdf' })
    printToPDF.mockRejectedValue(new Error('print failed'))

    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'pdf'
      })
    ).rejects.toThrow('print failed')
    expect(destroy).toHaveBeenCalledOnce()
    expect(removeDirectory).toHaveBeenCalledWith('/tmp/open-science-conversation-export-test')
  })

  it('removes the temporary directory when writing the print document fails', async () => {
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: '/downloads/export.pdf' })
    writeExportFile.mockRejectedValueOnce(new Error('temporary write failed'))

    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'pdf'
      })
    ).rejects.toThrow('temporary write failed')
    expect(createPrintWindow).not.toHaveBeenCalled()
    expect(removeDirectory).toHaveBeenCalledWith('/tmp/open-science-conversation-export-test')
  })

  it('does no rendering or writing when Save As is canceled', async () => {
    showSaveDialog.mockResolvedValue({ canceled: true })

    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'pdf'
      })
    ).resolves.toEqual({ saved: false })
    expect(createPrintWindow).not.toHaveBeenCalled()
    expect(writeExportFile).not.toHaveBeenCalled()
  })

  it('rejects a live prompt after its durable status was normalized on load', async () => {
    loadSession.mockResolvedValue({ ...session, status: 'error' })
    isSessionActive.mockReturnValue(true)

    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'markdown'
      })
    ).rejects.toThrow('finish before exporting')

    expect(isSessionActive).toHaveBeenCalledWith('project-1', 'session-1')
    expect(showSaveDialog).not.toHaveBeenCalled()
  })

  it('rejects durable delegated activity while the root session is idle', async () => {
    loadSession.mockResolvedValueOnce({
      ...session,
      runtimeContext: {
        version: 1,
        revision: 1,
        delegatedWork: {
          records: [
            {
              agentFrameId: 'frame-1',
              attempts: [
                {
                  id: 'attempt-1',
                  status: 'running',
                  startedAt: 3,
                  resolvedAgent: { kind: 'main' },
                  runtimeSegmentIds: []
                }
              ]
            }
          ]
        }
      }
    })
    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'markdown'
      })
    ).rejects.toThrow('finish before exporting')

    loadSession.mockResolvedValueOnce({
      ...session,
      runtimeContext: {
        version: 1,
        revision: 1,
        delegatedWork: {
          records: [],
          questionRequests: [
            {
              requestId: 'question-1',
              sourceFrameId: 'frame-1',
              sourceName: 'Researcher',
              rootBranchId: 'root-branch',
              rootOriginMessageId: 'message-1',
              sourceMessageBranchId: 'delegate-branch',
              question: 'Choose a source',
              askedAt: 3,
              status: 'pending'
            }
          ]
        }
      }
    })
    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'pdf'
      })
    ).rejects.toThrow('finish before exporting')

    expect(showSaveDialog).not.toHaveBeenCalled()
  })

  it('rejects missing, empty, active and malformed conversations', async () => {
    loadSession.mockResolvedValueOnce(undefined)
    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'missing',
        format: 'markdown'
      })
    ).rejects.toThrow('Conversation not found.')

    loadSession.mockResolvedValueOnce({ ...session, messages: [] })
    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'markdown'
      })
    ).rejects.toThrow('no messages')

    loadSession.mockResolvedValueOnce({ ...session, status: 'running' })
    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'pdf'
      })
    ).rejects.toThrow('finish before exporting')

    loadSession.mockResolvedValueOnce({ ...session, status: 'waiting-permission' })
    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'markdown'
      })
    ).rejects.toThrow('finish before exporting')

    loadSession.mockResolvedValueOnce({ ...session, status: 'waiting-for-user' })
    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'markdown'
      })
    ).rejects.toThrow('finish before exporting')

    loadSession.mockResolvedValueOnce({ ...session, status: 'waiting-plan-approval' })
    await expect(
      createService().exportConversation({
        projectId: 'project-1',
        sessionId: 'session-1',
        format: 'markdown'
      })
    ).rejects.toThrow('finish before exporting')

    await expect(
      createService().exportConversation({
        projectId: '',
        sessionId: 'session-1',
        format: 'markdown'
      })
    ).rejects.toThrow('Invalid conversation export request.')
    expect(showSaveDialog).not.toHaveBeenCalled()
  })
})

describe('conversation export IPC handler', () => {
  beforeEach(() => {
    ipcHandlers.clear()
    fromWebContents.mockReset()
  })

  it('registers the export channel and forwards the request with its authenticated caller identity', async () => {
    const request = {
      projectId: 'project-1',
      sessionId: 'session-1',
      format: 'pdf' as const
    }
    const sender = { id: 7 }
    const parentWindow = { id: 8 }
    const exportConversation = vi.fn().mockResolvedValue({ saved: false })
    fromWebContents.mockReturnValue(parentWindow)

    registerConversationExportIpcHandler({ exportConversation })

    expect([...ipcHandlers.keys()]).toEqual(['sessions:export-conversation'])
    await expect(
      ipcHandlers.get('sessions:export-conversation')?.({ sender }, request)
    ).resolves.toEqual({ saved: false })
    expect(fromWebContents).not.toHaveBeenCalled()
    expect(exportConversation).toHaveBeenCalledWith(request, '7')
  })
})

await (
  await import('../../../test/runtime-host')
).configureTestElectronHost(await import('electron'))
