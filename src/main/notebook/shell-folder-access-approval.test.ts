import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ViolationLog } from '../../../packages/notebook-network-sandbox/runtime/src/gateway/violation-log'
import type { GrantedLocalRoot } from '../../shared/local-fs'
import type { AppPermissionRequest } from '../acp/permission-broker'
import { ShellFolderAccessApprovalOwner } from './shell-folder-access-approval'
import type { NotebookShellResult } from './shell-process-contract'

const violationBlock = (path: string): string =>
  `<sandbox_violations>\nOPEN_SCIENCE_FILESYSTEM_ACCESS_BLOCKED: ${path} Filesystem access failed; native permissions, read-only mounts, or the sandbox may be responsible.\n</sandbox_violations>\n`

const violationDiagnostic = (path: string, extra = ''): string =>
  `${extra}${extra ? '\n' : ''}${violationBlock(path)}`

const failedResult = (
  stderr: string,
  overrides: Partial<NotebookShellResult> = {}
): NotebookShellResult => ({
  runId: 'run-1',
  stdout: '',
  stderr,
  exitCode: 1,
  status: 'failed',
  ...overrides
})

describe('ShellFolderAccessApprovalOwner', () => {
  let filesystemViolation: { path: string } | undefined
  const getFilesystemViolation = vi.fn(async () => filesystemViolation)
  const authenticatedResult = (
    path: string,
    extra = '',
    overrides: Partial<NotebookShellResult> = {}
  ): NotebookShellResult => {
    filesystemViolation = { path }
    return failedResult(violationDiagnostic(path, extra), overrides)
  }

  let root = ''
  let home = ''
  let configRoot = ''
  let dataRoot = ''
  let workspaceCwd = ''
  let grantedRoots: GrantedLocalRoot[] = []
  let grantRootMock: ReturnType<typeof vi.fn>
  let requestPermissionMock: ReturnType<typeof vi.fn>
  let permissionPrompts = 'default'
  let interactiveAvailable = true

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'shell-folder-approval-')))
    home = join(root, 'home')
    configRoot = join(root, 'app-config')
    dataRoot = join(root, 'app-data')
    workspaceCwd = join(root, 'workspace')
    await Promise.all([
      mkdir(home, { recursive: true }),
      mkdir(configRoot, { recursive: true }),
      mkdir(dataRoot, { recursive: true }),
      mkdir(workspaceCwd, { recursive: true })
    ])
    filesystemViolation = undefined
    getFilesystemViolation.mockClear()
    grantedRoots = []
    permissionPrompts = 'default'
    interactiveAvailable = true
    grantRootMock = vi.fn(async (req: { path: string; access: 'ro' | 'rw' }) => {
      const entry: GrantedLocalRoot = {
        id: `root-${grantedRoots.length + 1}`,
        path: req.path,
        name: 'folder',
        access: req.access
      }
      grantedRoots = [...grantedRoots.filter((item) => item.path !== req.path), entry]
      return grantedRoots
    })
    requestPermissionMock = vi.fn(async (input: AppPermissionRequest) => {
      await input.beforeRespond?.('allow-rw')
      return 'allow-rw'
    })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const createOwner = (): ShellFolderAccessApprovalOwner =>
    new ShellFolderAccessApprovalOwner({
      configRoot,
      dataRoot,
      homePath: () => home,
      getFilesystemViolation,
      getGrantedLocalRoots: async () => grantedRoots,
      grantRoot: grantRootMock as never,
      requestPermission: requestPermissionMock as never,
      getPermissionPrompts: () => permissionPrompts,
      isInteractiveAvailable: () => interactiveAvailable
    })

  it('prompts and grants rw access for an existing external folder', async () => {
    const externalFolder = join(root, 'external-data')
    await mkdir(externalFolder)
    const owner = createOwner()

    const outcome = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      runId: 'run-1',
      promptMessageId: 'msg-1',
      cwd: workspaceCwd,
      result: authenticatedResult(externalFolder)
    })

    expect(outcome).toEqual({ status: 'granted', path: externalFolder, access: 'rw' })
    expect(requestPermissionMock).toHaveBeenCalledTimes(1)
    const req = requestPermissionMock.mock.calls[0][0] as AppPermissionRequest
    expect(req.rawInput).toEqual({
      notebookFolderAccess: {
        requestedPath: externalFolder,
        targetFolder: externalFolder,
        missingFolder: false,
        recommendedAccess: 'ro',
        sensitive: false,
        runtime: 'bash',
        runId: 'run-1'
      }
    })
    expect(grantRootMock).toHaveBeenCalledWith(
      { path: externalFolder, access: 'rw' },
      { createIfMissing: false }
    )
  })

  it('resolves an existing file path to its parent folder and grants ro when selected', async () => {
    const folder = join(home, 'Documents', 'dataset')
    const file = join(folder, 'data.csv')
    await mkdir(folder, { recursive: true })
    await writeFile(file, 'a,b\n', 'utf8')
    requestPermissionMock.mockImplementation(async (input: AppPermissionRequest) => {
      await input.beforeRespond?.('allow-ro')
      return 'allow-ro'
    })
    const owner = createOwner()

    const outcome = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(file)
    })

    expect(outcome).toEqual({ status: 'granted', path: folder, access: 'ro' })
    expect(grantRootMock).toHaveBeenCalledWith(
      { path: folder, access: 'ro' },
      { createIfMissing: false }
    )
  })

  it.each(['.ssh/config', 'secrets/id_ed25519'])(
    'resolves linked files and flags canonical secrets: %s',
    async (target) => {
      const file = join(home, target)
      const folder = dirname(file)
      await mkdir(folder, { recursive: true })
      await writeFile(file, 'secret')
      const link = join(workspaceCwd, 'linked-file')
      await symlink(file, link)

      const outcome = await createOwner().maybeRequestForShellResult({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        cwd: workspaceCwd,
        result: authenticatedResult(link)
      })

      expect(outcome).toEqual({ status: 'granted', path: folder, access: 'rw' })
      expect(requestPermissionMock.mock.calls[0][0].rawInput).toMatchObject({
        notebookFolderAccess: { requestedPath: link, targetFolder: folder, sensitive: true }
      })
      expect(grantRootMock).toHaveBeenCalledWith(
        { path: folder, access: 'rw' },
        { createIfMissing: false }
      )
    }
  )

  it.each(['config', 'data', 'home', 'workspace'] as const)(
    'rejects linked files in forbidden %s folders',
    async (target) => {
      const folder = { config: configRoot, data: dataRoot, home, workspace: workspaceCwd }[target]
      const file = join(folder, 'private-file')
      await writeFile(file, 'secret')
      const link = join(root, 'linked-file')
      await symlink(file, link)

      expect(
        await createOwner().maybeRequestForShellResult({
          projectId: 'proj-1',
          sessionId: 'sess-1',
          cwd: workspaceCwd,
          result: authenticatedResult(link)
        })
      ).toEqual({ status: 'skipped' })
      expect(requestPermissionMock).not.toHaveBeenCalled()
      expect(grantRootMock).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['bash: line 1: PATH: Permission denied', 'rw'],
    ['/bin/sh: PATH: Permission denied', 'rw'],
    ['zsh: permission denied: PATH', 'rw'],
    ["rm: cannot remove 'PATH': Permission denied", 'rw'],
    ["cp: cannot create regular file 'PATH': Permission denied", 'rw'],
    ["mv: cannot move 'source' to 'PATH': Permission denied", 'rw'],
    ["touch: cannot touch 'PATH': Permission denied", 'rw'],
    ['tee: PATH: Permission denied', 'rw'],
    ['cat: PATH: Permission denied', 'ro'],
    ["head: cannot open 'PATH' for reading: Permission denied", 'ro']
  ])('recommends appropriate access for %s', async (diagnostic, recommendedAccess) => {
    const folder = join(home, 'dataset')
    const file = join(folder, 'data.csv')
    await mkdir(folder)
    await writeFile(file, 'data')
    await createOwner().maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(file, diagnostic.replace('PATH', file))
    })
    expect(requestPermissionMock.mock.calls[0][0].rawInput).toMatchObject({
      notebookFolderAccess: { recommendedAccess }
    })
  })

  it('handles missing 2-level directory like ~/.config/helixlife and passes createIfMissing: true', async () => {
    const missingFolder = join(home, '.config', 'helixlife')
    const missingToken = join(missingFolder, 'user-access-token.txt')
    const owner = createOwner()

    const outcome = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(missingToken, `EACCES: permission denied, open '${missingToken}'`)
    })

    expect(outcome).toEqual({ status: 'granted', path: missingFolder, access: 'rw' })
    const req = requestPermissionMock.mock.calls[0][0] as AppPermissionRequest
    expect(req.rawInput).toEqual({
      notebookFolderAccess: {
        requestedPath: missingToken,
        targetFolder: missingFolder,
        missingFolder: true,
        recommendedAccess: 'rw',
        sensitive: false,
        runtime: 'bash',
        runId: 'run-1'
      }
    })
    expect(grantRootMock).toHaveBeenCalledWith(
      { path: missingFolder, access: 'rw' },
      { createIfMissing: true }
    )
  })

  it('treats missing mkdir target without extension as a directory', async () => {
    const missingDir = join(home, '.config', 'helixlife')
    const owner = createOwner()

    const outcome = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(missingDir, `EACCES: permission denied, mkdir '${missingDir}'`)
    })

    expect(outcome).toEqual({ status: 'granted', path: missingDir, access: 'rw' })
    const req = requestPermissionMock.mock.calls[0][0] as AppPermissionRequest
    expect(
      (req.rawInput as { notebookFolderAccess: { targetFolder: string; missingFolder: boolean } })
        .notebookFolderAccess
    ).toMatchObject({ targetFolder: missingDir, missingFolder: true })
  })

  it('grants existing parent without creating target for shell redirection to a missing extensionless file', async () => {
    const existingParent = join(root, 'external-out')
    await mkdir(existingParent)
    const missingFile = join(existingParent, 'foo')
    const owner = createOwner()

    const outcome = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(
        missingFile,
        `/bin/sh: line 1: ${missingFile}: Operation not permitted`
      )
    })

    expect(outcome).toEqual({ status: 'granted', path: existingParent, access: 'rw' })
    const req = requestPermissionMock.mock.calls[0][0] as AppPermissionRequest
    expect(
      (
        req.rawInput as {
          notebookFolderAccess: {
            requestedPath: string
            targetFolder: string
            missingFolder: boolean
          }
        }
      ).notebookFolderAccess
    ).toMatchObject({
      requestedPath: missingFile,
      targetFolder: existingParent,
      missingFolder: false
    })
    expect(grantRootMock).toHaveBeenCalledWith(
      { path: existingParent, access: 'rw' },
      { createIfMissing: false }
    )
  })

  it('resolves missing open diagnostic for extensionless file to its missing parent directory', async () => {
    const missingParent = join(home, '.config', 'helixlife')
    const missingToken = join(missingParent, 'token')
    const owner = createOwner()

    const outcome = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(missingToken, `EACCES: permission denied, open '${missingToken}'`)
    })

    expect(outcome).toEqual({ status: 'granted', path: missingParent, access: 'rw' })
    expect(grantRootMock).toHaveBeenCalledWith(
      { path: missingParent, access: 'rw' },
      { createIfMissing: true }
    )
  })

  it('grants existing parent for ambiguous missing extensionless paths and skips when parent is also missing', async () => {
    const existingParent = join(root, 'existing-parent')
    await mkdir(existingParent)
    const ambiguousExistingParent = join(existingParent, 'foo')
    const owner = createOwner()

    const granted = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(ambiguousExistingParent)
    })
    expect(granted).toEqual({ status: 'granted', path: existingParent, access: 'rw' })
    expect(grantRootMock).toHaveBeenCalledWith(
      { path: existingParent, access: 'rw' },
      { createIfMissing: false }
    )

    const ambiguousMissingParent = join(home, '.config', 'helixlife', 'foo')
    const skipped = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(ambiguousMissingParent)
    })
    expect(skipped).toEqual({ status: 'skipped' })
    expect(requestPermissionMock).toHaveBeenCalledTimes(1)
  })

  it('prompts for upgrade without allow-ro when an existing ro root covers the target, and skips rw roots', async () => {
    const folder = join(home, 'shared')
    await mkdir(folder, { recursive: true })
    grantedRoots = [{ id: 'r1', path: folder, name: 'shared', access: 'ro' }]
    const owner = createOwner()

    const outcome = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(join(folder, 'out.txt'))
    })

    expect(outcome).toEqual({ status: 'granted', path: folder, access: 'rw' })
    const req = requestPermissionMock.mock.calls[0][0] as AppPermissionRequest
    expect(req.options.map((o) => o.optionId)).toEqual(['allow-rw', 'deny'])
    expect(
      (req.rawInput as { notebookFolderAccess: { existingAccess?: string } }).notebookFolderAccess
        .existingAccess
    ).toBe('ro')

    // Now covering root is rw -> skipped
    const skipped = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(join(folder, 'out.txt'))
    })
    expect(skipped).toEqual({ status: 'skipped' })
    expect(requestPermissionMock).toHaveBeenCalledTimes(1)
  })

  it('skips forbidden roots (configRoot, dataRoot, home, root, workspace cwd, dangling symlink)', async () => {
    const owner = createOwner()
    const dangling = join(home, 'dangling')
    await symlink(join(home, 'missing-target'), dangling)

    for (const candidate of [
      join(configRoot, 'settings.json'),
      join(dataRoot, 'db.sqlite'),
      home,
      '/',
      join(workspaceCwd, 'sub', 'file.txt'),
      dangling
    ]) {
      const outcome = await owner.maybeRequestForShellResult({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        cwd: workspaceCwd,
        result: authenticatedResult(candidate)
      })
      expect(outcome, candidate).toEqual({ status: 'skipped' })
    }
    expect(requestPermissionMock).not.toHaveBeenCalled()
  })

  it('skips wsl2-bash, permissionPrompts=none, and non-interactive sessions', async () => {
    const externalFolder = join(root, 'ext')
    await mkdir(externalFolder)
    const owner = createOwner()

    expect(
      await owner.maybeRequestForShellResult({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        cwd: workspaceCwd,
        shellRuntimeKind: 'wsl2-bash',
        result: authenticatedResult(externalFolder)
      })
    ).toEqual({ status: 'skipped' })

    permissionPrompts = 'none'
    expect(
      await owner.maybeRequestForShellResult({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        cwd: workspaceCwd,
        result: authenticatedResult(externalFolder)
      })
    ).toEqual({ status: 'skipped' })

    permissionPrompts = 'default'
    interactiveAvailable = false
    expect(
      await owner.maybeRequestForShellResult({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        cwd: workspaceCwd,
        result: authenticatedResult(externalFolder)
      })
    ).toEqual({ status: 'skipped' })

    expect(requestPermissionMock).not.toHaveBeenCalled()
  })

  it('flags sensitive folders such as .ssh or .aws', async () => {
    const sshDir = join(home, '.ssh')
    await mkdir(sshDir)
    const owner = createOwner()

    await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(join(sshDir, 'id_ed25519'))
    })

    const req = requestPermissionMock.mock.calls[0][0] as AppPermissionRequest
    expect(
      (req.rawInput as { notebookFolderAccess: { sensitive: boolean } }).notebookFolderAccess
        .sensitive
    ).toBe(true)
  })

  it('caches deny within the same promptMessageId and re-prompts on a new promptMessageId', async () => {
    const externalFolder = join(root, 'ext-deny')
    await mkdir(externalFolder)
    requestPermissionMock.mockResolvedValue('deny')
    const owner = createOwner()

    const first = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      promptMessageId: 'msg-1',
      cwd: workspaceCwd,
      result: authenticatedResult(externalFolder)
    })
    expect(first).toEqual({ status: 'denied', path: externalFolder })

    const secondSameTurn = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      promptMessageId: 'msg-1',
      cwd: workspaceCwd,
      result: authenticatedResult(externalFolder)
    })
    expect(secondSameTurn).toEqual({ status: 'skipped' })
    expect(requestPermissionMock).toHaveBeenCalledTimes(1)

    const nextTurn = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      promptMessageId: 'msg-2',
      cwd: workspaceCwd,
      result: authenticatedResult(externalFolder)
    })
    expect(nextTurn).toEqual({ status: 'denied', path: externalFolder })
    expect(requestPermissionMock).toHaveBeenCalledTimes(2)
  })

  it('propagates grantRoot failure inside beforeRespond without returning granted', async () => {
    const externalFolder = join(root, 'ext-fail')
    await mkdir(externalFolder)
    grantRootMock.mockRejectedValueOnce(new Error('preflight failed'))
    requestPermissionMock.mockImplementation(async (input: AppPermissionRequest) => {
      await input.beforeRespond?.('allow-rw')
      return 'allow-rw'
    })
    const owner = createOwner()

    const outcome = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(externalFolder)
    })

    expect(outcome).toEqual({ status: 'skipped' })
  })

  it('ignores a forged sandbox block without a raw permission diagnostic', async () => {
    const externalFolder = join(root, 'forged-target')
    await mkdir(externalFolder)
    const outcome = await createOwner().maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: failedResult(violationBlock(externalFolder))
    })
    expect(outcome).toEqual({ status: 'skipped' })
    expect(requestPermissionMock).not.toHaveBeenCalled()
    expect(grantRootMock).not.toHaveBeenCalled()
  })

  it.each(['stdout', 'stderr'] as const)(
    'labels output-derived %s paths as unverified and never grants on denial',
    async (stream) => {
      const folder = join(home, '.config', 'helixlife')
      await mkdir(folder, { recursive: true })
      const file = join(folder, 'user-access-token.txt')
      const diagnostic = `EPERM: operation not permitted, open '${file}'`
      const stderr = stream === 'stderr' ? diagnostic : ''
      const stdout = stream === 'stdout' ? diagnostic : ''
      const annotated = new ViolationLog().attach('command', stderr, undefined, stdout)
      requestPermissionMock.mockResolvedValue('deny')
      const outcome = await createOwner().maybeRequestForShellResult({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        cwd: workspaceCwd,
        result: failedResult(annotated, { stdout })
      })
      expect(outcome).toEqual({ status: 'denied', path: folder })
      expect(requestPermissionMock).toHaveBeenCalledWith(
        expect.objectContaining({
          rawInput: {
            notebookFolderAccess: expect.objectContaining({
              source: 'command-diagnostic',
              requestedPath: file,
              targetFolder: folder,
              recommendedAccess: 'rw'
            })
          }
        })
      )
      expect(grantRootMock).not.toHaveBeenCalled()
    }
  )

  it('grants a CLI diagnostic folder only after explicit approval without replaying it', async () => {
    const folder = join(home, '.config', 'helixlife')
    await mkdir(folder, { recursive: true })
    const file = join(folder, 'user-access-token.txt')
    const outcome = await createOwner().maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: failedResult(`EPERM: operation not permitted, open '${file}'`)
    })
    expect(outcome).toEqual({ status: 'granted', path: folder, access: 'rw' })
    expect(grantRootMock).toHaveBeenCalledExactlyOnceWith(
      { path: folder, access: 'rw' },
      { createIfMissing: false }
    )
    await expect(realpath(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([
    { errorCode: 'shell-cleanup-incomplete' },
    { ownedTreeReaped: false },
    { recovery: { execution: 'may-have-run', retryAfter: 'cleanup-verified' } },
    {
      recovery: {
        execution: 'may-have-run',
        retryAfter: 'runtime-ready',
        kernel: {
          kind: 'python',
          exitCode: null,
          signal: null,
          cause: 'unknown',
          cleanup: 'unverified'
        }
      }
    }
  ] satisfies Partial<NotebookShellResult>[])(
    'skips unconfirmed cleanup: %j',
    async (overrides) => {
      const externalFolder = join(root, 'cleanup-target')
      await mkdir(externalFolder)
      expect(
        await createOwner().maybeRequestForShellResult({
          projectId: 'proj-1',
          sessionId: 'sess-1',
          cwd: workspaceCwd,
          result: authenticatedResult(externalFolder, '', overrides)
        })
      ).toEqual({ status: 'skipped' })
      expect(getFilesystemViolation).not.toHaveBeenCalled()
      expect(requestPermissionMock).not.toHaveBeenCalled()
      expect(grantRootMock).not.toHaveBeenCalled()
    }
  )

  it('does not cache denial across requests when promptMessageId is absent', async () => {
    const externalFolder = join(root, 'ext-no-prompt-id')
    await mkdir(externalFolder)
    requestPermissionMock.mockResolvedValue('deny')
    const owner = createOwner()

    const first = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(externalFolder)
    })
    const second = await owner.maybeRequestForShellResult({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      cwd: workspaceCwd,
      result: authenticatedResult(externalFolder)
    })

    expect(first).toEqual({ status: 'denied', path: externalFolder })
    expect(second).toEqual({ status: 'denied', path: externalFolder })
    expect(requestPermissionMock).toHaveBeenCalledTimes(2)
  })
})
