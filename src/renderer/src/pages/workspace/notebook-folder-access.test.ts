import { notebookFolderAccessTargetKind } from '../../../../shared/notebook-folder-access'
import { describe, expect, it } from 'vitest'
import type { NotebookRunRecord } from '../../../../shared/notebook'
import {
  notebookFolderAccessDirectoryPath,
  notebookFolderAccessPath
} from './notebook-folder-access'

const diagnostic = (path: string): string =>
  `<sandbox_violations>\nOPEN_SCIENCE_FILESYSTEM_ACCESS_BLOCKED: ${path} Filesystem access failed; native permissions, read-only mounts, or the sandbox may be responsible.\n</sandbox_violations>\n`
const run = (overrides: Partial<NotebookRunRecord> = {}): NotebookRunRecord => ({
  runId: 'run',
  cellId: 'cell',
  source: 'agent',
  kernelKind: 'bash',
  script: 'fixture-cli',
  status: 'failed',
  startedAt: 0,
  outputs: [],
  workingFiles: [],
  text: {
    stdout: '',
    stderr: diagnostic('/fixture/config/settings.json'),
    traceback: '',
    plain: []
  },
  ...overrides
})

describe('Notebook folder recovery candidate', () => {
  it.each([String.raw`C:\通路包\结果.csv`, String.raw`\\fixture-host\share\通路包\结果.csv`])(
    'matches the Windows folder after a Python permission error for %s',
    (path) => {
      const escaped = path.replaceAll('\\', '\\\\')
      const traceback = `PermissionError: [Errno 13] Permission denied: '${escaped}'`
      const record = run({
        kernelKind: 'python',
        text: { ...run().text, stderr: diagnostic(escaped), traceback }
      })
      expect(notebookFolderAccessPath(record, 'win32')).toBe(path)
      record.text.stderr = ''
      expect(notebookFolderAccessPath(record, 'win32')).toBe(path)
    }
  )

  it.each([String.raw`C:\data folder`, String.raw`\\fixture-host\share\data folder`])(
    'offers the parent for a missing Python file with repr-escaped separators under %s',
    (parent) => {
      const path = parent + String.raw`\missing.csv`
      const escaped = path.replaceAll('\\', '\\\\')
      const traceback = `FileNotFoundError: [Errno 2] No such file or directory, open '${escaped}'`
      const record = run({
        kernelKind: 'python',
        text: { ...run().text, stderr: diagnostic(escaped), traceback }
      })
      expect(notebookFolderAccessPath(record, 'win32')).toBe(path)
      expect(notebookFolderAccessDirectoryPath(record, 'win32')).toBe(parent)
      record.text.traceback = `PermissionError: permission denied, mkdir '${escaped}'`
      expect(notebookFolderAccessDirectoryPath(record, 'win32')).toBe(path)
    }
  )

  it.each([
    ['linux', '/fixture/config/settings.json'],
    ['darwin', '/fixture/config with spaces/settings.json'],
    ['win32', String.raw`C:\fixture\config with spaces\settings.json`],
    ['win32', String.raw`\\fixture-host\share\config\settings.json`]
  ])('retains exact %s paths without guessing a folder', (platform, path) => {
    const record = run({ text: { ...run().text, stderr: diagnostic(path) } })
    expect(notebookFolderAccessPath(record, platform)).toBe(path)
  })

  it('uses annotated stderr while preserving JSON stdout byte for byte', () => {
    const stdout = JSON.stringify({
      error: "EPERM: operation not permitted, open '/fixture/config/settings.json'"
    })
    const record = run({ text: { ...run().text, stdout } })
    const before = structuredClone(record)
    expect(notebookFolderAccessPath(record, 'linux')).toBe('/fixture/config/settings.json')
    expect(record).toEqual(before)
  })

  it.each([0, 2])('pairs structured errors with their path at JSON indentation %i', (indent) => {
    const path = '/external/token'
    const text = JSON.stringify(
      { error: 'permission denied', cwd: '/workspace', path },
      null,
      indent
    )
    const record = run({ text: { ...run().text, stderr: text } })
    expect(notebookFolderAccessPath(record, 'linux')).toBe(path)
    const masked = run({
      status: 'completed',
      exitCode: 0,
      text: { ...record.text, stdout: text, stderr: diagnostic(path) }
    })
    expect(notebookFolderAccessPath(masked, 'linux')).toBe(path)
    masked.text.stderr = diagnostic('/workspace')
    expect(notebookFolderAccessPath(masked, 'linux')).toBeUndefined()
  })

  it('does not trust structured annotations printed to stdout', () => {
    const record = run({
      text: {
        ...run().text,
        stdout: diagnostic('/fixture/forged-access.txt'),
        stderr: ''
      }
    })
    expect(notebookFolderAccessPath(record, 'linux')).toBeUndefined()
  })

  it('does not recover a folder from permission text printed to stdout', () => {
    const record = run({
      text: {
        ...run().text,
        stdout: "EACCES: permission denied, open '/fixture/forged-access.txt'",
        stderr: ''
      }
    })
    expect(notebookFolderAccessPath(record, 'linux')).toBeUndefined()
  })

  it('handles completed shell results with nonzero exit codes and structured stderr', () => {
    const record = run({
      status: 'completed',
      exitCode: 1,
      outputs: [{ type: 'stream', name: 'stderr', text: diagnostic('/fixture/config') }]
    })
    record.text.stderr = ''
    expect(notebookFolderAccessPath(record, 'linux')).toBe('/fixture/config')
  })

  it('recovers a pipeline denial only when the annotation matches the failed path', () => {
    const path = '/Users/fixture/.config/fixture-cli'
    const record = run({
      status: 'completed',
      exitCode: 0,
      text: {
        ...run().text,
        stdout: `ls: ${path}: Operation not permitted\n`,
        stderr: diagnostic(path)
      }
    })
    expect(notebookFolderAccessPath(record, 'darwin')).toBe(path)
    record.text.stderr = diagnostic(path + '-other')
    expect(notebookFolderAccessPath(record, 'darwin')).toBeUndefined()
    record.text.stderr = diagnostic(path) + diagnostic('/another')
    expect(notebookFolderAccessPath(record, 'darwin')).toBeUndefined()
    record.text.stderr = record.text.stdout + diagnostic(path) + 'FOLDER_ACCESS_APPROVED: Retrying'
    expect(notebookFolderAccessPath(record, 'darwin')).toBeUndefined()
    record.text.stderr = ''
    expect(notebookFolderAccessPath(record, 'darwin')).toBeUndefined()
  })

  it.each(['queued', 'running', 'cancelled', 'completed'] as const)(
    'ignores %s results without a failure outcome',
    (status) => {
      expect(notebookFolderAccessPath(run({ status, exitCode: 0 }), 'linux')).toBeUndefined()
    }
  )

  it.each([
    'EPERM',
    'socket: Operation not permitted',
    'Permission denied (publickey).',
    'cat: /fixture/config: Permission denied'
  ])('does not classify ordinary output as a sandbox diagnostic: %s', (stderr) => {
    expect(
      notebookFolderAccessPath(run({ text: { ...run().text, stderr } }), 'linux')
    ).toBeUndefined()
  })

  it.each([
    {
      text: "Access is denied. Error: EPERM: operation not permitted, open 'C:\\Users\\fixture\\.config\\tool\\access-token.txt'",
      platform: 'win32' as const,
      expected: 'C:\\Users\\fixture\\.config\\tool\\access-token.txt'
    },
    {
      text: "Error: EACCES: permission denied, open '/fixture/home/.config/tool/access-token.txt'",
      platform: 'linux' as const,
      expected: '/fixture/home/.config/tool/access-token.txt'
    },
    {
      text: JSON.stringify({
        error:
          "EPERM: operation not permitted, open 'C:\\Users\\fixture\\.config\\tool\\access-token.txt'"
      }),
      platform: 'win32' as const,
      expected: 'C:\\Users\\fixture\\.config\\tool\\access-token.txt'
    },
    {
      text: JSON.stringify({
        error:
          "EPERM: operation not permitted, open '\\\\fixture-server\\share\\config\\access-token.txt'"
      }),
      platform: 'win32' as const,
      expected: '\\\\fixture-server\\share\\config\\access-token.txt'
    }
  ])(
    'offers recovery for an explicit absolute path in raw permission output',
    ({ text, platform, expected }) => {
      const base = run()
      const record = run({
        text: {
          ...base.text,
          stderr: text
        }
      })
      expect(notebookFolderAccessPath(record, platform)).toBe(expected)
    }
  )

  it('suppresses recovery when raw permission output names multiple paths', () => {
    const base = run()
    const stderr =
      "EPERM: operation not permitted, open '/fixture/one/access-token.txt': permission denied; " +
      "EPERM: operation not permitted, open '/fixture/two/access-token.txt': permission denied"
    const record = run({ text: { ...base.text, stderr } })
    expect(notebookFolderAccessPath(record, 'linux')).toBeUndefined()
  })

  it('suppresses recovery when one raw permission error contains source and destination paths', () => {
    const base = run()
    const stderr =
      "EACCES: permission denied, rename '/fixture/source/access-token.txt' -> '/fixture/destination/access-token.txt'"
    const record = run({ text: { ...base.text, stderr } })
    expect(notebookFolderAccessPath(record, 'linux')).toBeUndefined()
  })

  it.each(['relative/config', '/', '/fixture/..', '/fixture/\u0000config'])(
    'rejects an unsafe or broad path: %s',
    (path) => {
      expect(
        notebookFolderAccessPath(
          run({ text: { ...run().text, stderr: diagnostic(path) } }),
          'linux'
        )
      ).toBeUndefined()
    }
  )

  it('rejects ambiguous candidates but deduplicates flattened and structured diagnostics', () => {
    expect(
      notebookFolderAccessPath(
        run({ outputs: [{ type: 'stream', name: 'stderr', text: diagnostic('/fixture/other') }] }),
        'linux'
      )
    ).toBeUndefined()
    expect(
      notebookFolderAccessPath(
        run({
          outputs: [
            {
              type: 'error',
              name: 'Error',
              message: diagnostic('/fixture/config/settings.json'),
              traceback: ''
            }
          ]
        }),
        'linux'
      )
    ).toBe('/fixture/config/settings.json')
  })

  it('does not reinterpret WSL paths as host folders', () => {
    expect(
      notebookFolderAccessPath(
        run({
          shellRuntime: {
            kind: 'wsl2-bash',
            distro: 'fixture',
            profileId: 'fixture',
            user: 'fixture'
          }
        }),
        'win32'
      )
    ).toBeUndefined()
    expect(notebookFolderAccessPath(run(), 'win32')).toBeUndefined()
  })
})

it.each([
  ['mkdir', 'directory'],
  ['open', 'file'],
  ['writeFile', 'file']
])('recognizes %s in JSON CLI diagnostics without inferring extensions', (operation, kind) => {
  const path = String.raw`C:\Users\fixture\.config\fixture-cli\token.txt`
  const diagnostic = JSON.stringify({
    error: `EPERM: operation not permitted, ${operation} '${path}'`
  })
  expect(notebookFolderAccessTargetKind(path, diagnostic)).toBe(kind)
  expect(notebookFolderAccessTargetKind(path, `access failed '${path}'`)).toBeUndefined()
})

describe('Notebook folder directory target normalization', () => {
  it.each([
    ['Set-Content -LiteralPath "{path}" -Value token', true],
    ["Add-Content -Path '{path}' -Value token", true],
    ['"token" | Out-File -FilePath "{path}"', true],
    ['New-Item -ItemType File -Path "{path}"', true],
    ['Remove-Item -LiteralPath "{path}"', true],
    ['New-Item -Path "{path}" -ItemType Directory', false],
    ['Set-Content -Path other -Value "{path}"', false],
    ['Set-Content -LiteralPath "{path}.bak" -Value token', false]
  ] as const)('chooses the exact PowerShell target for %s', (command, file) => {
    const parent = String.raw`C:\External Folder`
    const path = parent + String.raw`\token.txt`
    const record = run({
      shellRuntime: { kind: 'powershell', version: '7.6' },
      script: command.replace('{path}', path),
      text: { ...run().text, stderr: `Access to the path '${path}' is denied.` }
    })
    expect(notebookFolderAccessDirectoryPath(record, 'win32')).toBe(file ? parent : path)
    expect(notebookFolderAccessDirectoryPath({ ...record, shellRuntime: undefined }, 'win32')).toBe(
      path
    )
  })

  it('ignores open and mkdir substrings inside the target path itself', () => {
    const openInPath = '/Users/fixture/open-science/.config/fixture-cli'
    expect(
      notebookFolderAccessTargetKind(
        openInPath,
        `EPERM: operation not permitted, mkdir '${openInPath}'`
      )
    ).toBe('directory')
    expect(
      notebookFolderAccessTargetKind(openInPath, `access failed '${openInPath}'`)
    ).toBeUndefined()

    const mkdirInPath = '/Users/fixture/mkdir/token.txt'
    expect(
      notebookFolderAccessTargetKind(
        mkdirInPath,
        `EPERM: operation not permitted, open '${mkdirInPath}'`
      )
    ).toBe('file')
  })

  it.each([
    {
      name: 'unquoted POSIX redirect',
      platform: 'linux',
      script: 'fixture-cli login --json > /fixture/config/cli-login.log 2>&1',
      target: '/fixture/config/cli-login.log',
      stderr: `${diagnostic('/fixture/config/cli-login.log')}/bin/sh: line 3: /fixture/config/cli-login.log: Operation not permitted\n`,
      expected: '/fixture/config'
    },
    {
      name: 'quoted POSIX clobber redirect',
      platform: 'darwin',
      script: 'fixture-cli login >| "/fixture/My Folder/cli-login.log"',
      target: '/fixture/My Folder/cli-login.log',
      stderr: `${diagnostic('/fixture/My Folder/cli-login.log')}/bin/sh: line 1: /fixture/My Folder/cli-login.log: Operation not permitted\n`,
      expected: '/fixture/My Folder'
    },
    {
      name: 'Windows redirect',
      platform: 'win32',
      script: String.raw`fixture-cli login --json > C:\Users\fixture\.config\cli-login.log 2>&1`,
      target: String.raw`C:\Users\fixture\.config\cli-login.log`,
      stderr: diagnostic(String.raw`C:\Users\fixture\.config\cli-login.log`),
      expected: String.raw`C:\Users\fixture\.config`
    }
  ])(
    'normalizes $name targets to their parent folder',
    ({ platform, script, stderr, expected }) => {
      expect(
        notebookFolderAccessDirectoryPath(
          run({
            script,
            text: { ...run().text, stderr }
          }),
          platform
        )
      ).toBe(expected)
    }
  )

  it.each([
    {
      name: 'POSIX open diagnostic on stdout',
      platform: 'linux',
      target: '/fixture/My  Folder/settings.json',
      expected: '/fixture/My  Folder',
      stdout: JSON.stringify({
        error: "EPERM: operation not permitted, open '/fixture/My  Folder/settings.json'"
      }),
      stderr: diagnostic('/fixture/My  Folder/settings.json'),
      outputs: [] as NotebookRunRecord['outputs']
    },
    {
      name: 'Windows UNC writeFile diagnostic on stderr',
      platform: 'win32',
      target: String.raw`\\fixture-server\share\My Folder\settings.json`,
      expected: String.raw`\\fixture-server\share\My Folder`,
      stdout: '',
      stderr: `${diagnostic(String.raw`\\fixture-server\share\My Folder\settings.json`)}EPERM: operation not permitted, writeFile '${String.raw`\\fixture-server\share\My Folder\settings.json`}'\n`,
      outputs: [] as NotebookRunRecord['outputs']
    },
    {
      name: 'structured error output open diagnostic',
      platform: 'linux',
      target: '/fixture/config/token.json',
      expected: '/fixture/config',
      stdout: '',
      stderr: '',
      outputs: [
        {
          type: 'error' as const,
          name: 'Error',
          message: diagnostic('/fixture/config/token.json'),
          traceback: "EACCES: permission denied, open '/fixture/config/token.json'"
        }
      ]
    }
  ])(
    'normalizes $name file diagnostics while preserving exact paths',
    ({ platform, stdout, stderr, outputs, expected }) => {
      expect(
        notebookFolderAccessDirectoryPath(
          run({
            outputs,
            text: { ...run().text, stdout, stderr }
          }),
          platform
        )
      ).toBe(expected)
    }
  )

  it('keeps mkdir targets and unclassified paths unchanged without inferring extensions', () => {
    const mkdirTarget = '/fixture/config.dir'
    expect(
      notebookFolderAccessDirectoryPath(
        run({
          text: {
            ...run().text,
            stderr: `${diagnostic(mkdirTarget)}EPERM: operation not permitted, mkdir '${mkdirTarget}'`
          }
        }),
        'linux'
      )
    ).toBe(mkdirTarget)

    const unknownTarget = '/fixture/config/settings.json'
    expect(
      notebookFolderAccessDirectoryPath(
        run({
          text: { ...run().text, stderr: diagnostic(unknownTarget) }
        }),
        'linux'
      )
    ).toBe(unknownTarget)
  })

  it.each([
    { platform: 'linux', script: 'cmd > /cli-login.log', target: '/cli-login.log' },
    {
      platform: 'linux',
      script: 'cmd > /fixture/../cli-login.log',
      target: '/fixture/../cli-login.log'
    },
    {
      platform: 'win32',
      script: String.raw`cmd > C:\cli-login.log`,
      target: String.raw`C:\cli-login.log`
    },
    {
      platform: 'win32',
      script: String.raw`cmd > \\fixture-server\share\cli-login.log`,
      target: String.raw`\\fixture-server\share\cli-login.log`
    }
  ])(
    'returns undefined when a file target parent resolves to a root ($target)',
    ({ platform, script, target }) => {
      expect(
        notebookFolderAccessDirectoryPath(
          run({
            script,
            text: { ...run().text, stderr: diagnostic(target) }
          }),
          platform
        )
      ).toBeUndefined()
    }
  )

  it('handles unclosed sandbox blocks linearly and slices stderr after FOLDER_ACCESS_APPROVED', () => {
    const huge = `<sandbox_violations>\n${'OPEN_SCIENCE_FILESYSTEM_ACCESS_BLOCKED '.repeat(2_000)}`
    const started = performance.now()
    expect(
      notebookFolderAccessPath(run({ text: { ...run().text, stderr: huge } }), 'linux')
    ).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(250)

    const retryFailed = run({
      text: {
        ...run().text,
        stderr:
          `${diagnostic('/fixture/first/config')}` +
          'FOLDER_ACCESS_APPROVED: The preceding diagnostics are from the first attempt. The command was retried once with updated folder access.\n' +
          diagnostic('/fixture/second/config')
      }
    })
    expect(notebookFolderAccessPath(retryFailed, 'linux')).toBe('/fixture/second/config')
  })

  it('parses multiline JSON errors, apostrophes, arrow syntax, and GNU open directory wording', () => {
    const multiline = JSON.stringify({
      error: "First line\nEPERM: operation not permitted, open '/fixture/multi/token.json'"
    })
    expect(
      notebookFolderAccessPath(run({ text: { ...run().text, stderr: multiline } }), 'linux')
    ).toBe('/fixture/multi/token.json')
    expect(notebookFolderAccessTargetKind('/fixture/multi/token.json', multiline)).toBe('file')

    const apostrophe =
      "user's process failed: EACCES: permission denied, open '/fixture/app/data.db'"
    expect(
      notebookFolderAccessPath(run({ text: { ...run().text, stderr: apostrophe } }), 'linux')
    ).toBe('/fixture/app/data.db')

    const arrows =
      "EACCES: permission denied, copy '/fixture/src' => '/fixture/dst' and move '/fixture/a' -> '/fixture/b'"
    expect(
      notebookFolderAccessPath(run({ text: { ...run().text, stderr: arrows } }), 'linux')
    ).toBeUndefined()

    const gnuDir = "find: cannot open directory '/fixture/open-science/secret': Permission denied"
    expect(notebookFolderAccessTargetKind('/fixture/open-science/secret', gnuDir)).toBe('directory')
    expect(
      notebookFolderAccessDirectoryPath(
        run({
          text: { ...run().text, stderr: `${diagnostic('/fixture/open-science/secret')}${gnuDir}` }
        }),
        'linux'
      )
    ).toBe('/fixture/open-science/secret')
  })
})
