import { describe, expect, it } from 'vitest'

import {
  describeInvalidLocalPath,
  describeLocalListingError,
  isLocalPathCoveredByRoot,
  isLocalPathRoot,
  isSensitiveLocalPath,
  localDriveRootFor,
  localPathLookupKey,
  parentLocalPath,
  resolveLocalPath,
  sameLocalDirectory,
  sortLocalEntries,
  splitLocalPathPrefixes,
  validateGrantCandidate,
  validateLocalPath,
  type LocalDirEntry,
  type LocalDrive
} from './local-fs'
import { isSensitiveFolderPath } from './sandbox-folder-approval'

describe('validateLocalPath', () => {
  it('accepts absolute paths', () => {
    expect(validateLocalPath('/Users/roxi/Documents', 'darwin')).toBeUndefined()
    expect(validateLocalPath('/', 'linux')).toBeUndefined()
    expect(validateLocalPath('C:\\Users\\roxi\\Documents', 'win32')).toBeUndefined()
    expect(validateLocalPath('C:/Users/roxi/Documents', 'win32')).toBeUndefined()
    expect(validateLocalPath('\\\\server\\share\\Documents', 'win32')).toBeUndefined()
    expect(validateLocalPath('//server/share/Documents', 'win32')).toBeUndefined()
  })

  it('rejects non-absolute or empty input', () => {
    expect(validateLocalPath('relative/path', 'linux')).toBe('not_absolute')
    expect(validateLocalPath('C:relative\\path', 'win32')).toBe('not_absolute')
    expect(validateLocalPath('\\root-relative', 'win32')).toBe('not_absolute')
    expect(validateLocalPath('\\\\server', 'win32')).toBe('not_absolute')
    expect(validateLocalPath('C:\\Users\\roxi', 'linux')).toBe('not_absolute')
    expect(validateLocalPath('/Users/roxi', 'win32')).toBe('not_absolute')
    expect(validateLocalPath('', 'linux')).toBe('not_absolute')
    // @ts-expect-error runtime guard for non-string IPC input
    expect(validateLocalPath(undefined, 'linux')).toBe('not_absolute')
  })

  it('rejects paths with control characters', () => {
    expect(validateLocalPath('/Users/roxi/\x00evil', 'linux')).toBe('control_chars')
    expect(validateLocalPath('/Users/roxi/\x1ffile', 'linux')).toBe('control_chars')
  })
})

describe('describeInvalidLocalPath', () => {
  it('explains not_absolute with a platform-appropriate example', () => {
    expect(describeInvalidLocalPath('not_absolute', 'darwin')).toBe(
      'Enter an absolute path, starting at /.'
    )
    expect(describeInvalidLocalPath('not_absolute', 'linux')).toBe(
      'Enter an absolute path, starting at /.'
    )
    expect(describeInvalidLocalPath('not_absolute', 'win32')).toBe(
      'Enter an absolute path, like C:\\folder.'
    )
  })

  it('explains control_chars the same everywhere', () => {
    expect(describeInvalidLocalPath('control_chars', 'darwin')).toBe(
      'That path contains invalid characters.'
    )
    expect(describeInvalidLocalPath('control_chars', 'win32')).toBe(
      'That path contains invalid characters.'
    )
  })
})

describe('isSensitiveLocalPath', () => {
  it('flags credential dirs and files', () => {
    expect(isSensitiveLocalPath('/Users/roxi/.ssh', 'linux')).toBe(true)
    expect(isSensitiveLocalPath('/Users/roxi/project/.env', 'linux')).toBe(true)
    expect(isSensitiveLocalPath('/Users/roxi/.env.local', 'linux')).toBe(true)
    expect(isSensitiveLocalPath('/etc/ssl/private/server.key', 'linux')).toBe(true)
    expect(isSensitiveLocalPath('/Users/roxi/cert.pem', 'linux')).toBe(true)
    expect(isSensitiveLocalPath('C:\\Users\\roxi\\.ssh', 'win32')).toBe(true)
  })

  it('flags suffix-less secret files (SSH keys, cloud credentials)', () => {
    expect(isSensitiveLocalPath('/Users/roxi/.ssh/id_rsa', 'linux')).toBe(true)
    expect(isSensitiveLocalPath('/Users/roxi/.ssh/id_ed25519', 'linux')).toBe(true)
    expect(isSensitiveLocalPath('/Users/roxi/.aws/credentials', 'linux')).toBe(true)
    expect(isSensitiveLocalPath('/Users/roxi/.pgpass', 'linux')).toBe(true)
    expect(isSensitiveLocalPath('/Users/roxi/keystore.p12', 'linux')).toBe(true)
    // case-insensitive on the basename
    expect(isSensitiveLocalPath('/Users/roxi/.ssh/ID_RSA', 'linux')).toBe(true)
  })

  it('does not flag lookalikes that are not secrets', () => {
    expect(isSensitiveLocalPath('/Users/roxi/.ssh/id_rsa.pub', 'linux')).toBe(false)
    expect(isSensitiveLocalPath('/Users/roxi/credentials.md', 'linux')).toBe(false)
  })

  it('treats ordinary files as non-sensitive', () => {
    expect(isSensitiveLocalPath('/Users/roxi/Documents/notes.md', 'linux')).toBe(false)
    expect(isSensitiveLocalPath('/Users/roxi/data.csv', 'linux')).toBe(false)
    expect(isSensitiveLocalPath('/', 'linux')).toBe(false)
    expect(isSensitiveLocalPath('/tmp/folder\\.ssh', 'linux')).toBe(false)
  })
})

describe('sortLocalEntries', () => {
  it('orders directories first, then case-insensitive alphabetical', () => {
    const entries: LocalDirEntry[] = [
      { name: 'zebra.txt', isDirectory: false, size: 1, mtimeMs: 0 },
      { name: 'Apple', isDirectory: true, size: 0, mtimeMs: 0 },
      { name: 'banana.md', isDirectory: false, size: 2, mtimeMs: 0 },
      { name: 'apricot', isDirectory: true, size: 0, mtimeMs: 0 }
    ]
    expect(sortLocalEntries(entries).map((e) => e.name)).toEqual([
      'Apple',
      'apricot',
      'banana.md',
      'zebra.txt'
    ])
  })

  it('does not mutate the input array', () => {
    const entries: LocalDirEntry[] = [
      { name: 'b', isDirectory: false, size: 0, mtimeMs: 0 },
      { name: 'a', isDirectory: false, size: 0, mtimeMs: 0 }
    ]
    sortLocalEntries(entries)
    expect(entries.map((e) => e.name)).toEqual(['b', 'a'])
  })
})

describe('resolveLocalPath', () => {
  it('returns absolute input unchanged', () => {
    expect(resolveLocalPath('/Users/roxi', '/etc/hosts', 'linux')).toBe('/etc/hosts')
  })

  it('joins relative input onto cwd', () => {
    expect(resolveLocalPath('/Users/roxi', 'Documents', 'linux')).toBe('/Users/roxi/Documents')
    expect(resolveLocalPath('/Users/roxi/', 'Documents', 'linux')).toBe('/Users/roxi/Documents')
    expect(resolveLocalPath('/', 'etc', 'linux')).toBe('/etc')
  })

  it('returns cwd for empty input', () => {
    expect(resolveLocalPath('/Users/roxi', '', 'linux')).toBe('/Users/roxi')
  })

  it('resolves Windows drive and UNC paths', () => {
    expect(resolveLocalPath('C:\\Users\\roxi', 'Documents', 'win32')).toBe(
      'C:\\Users\\roxi\\Documents'
    )
    expect(resolveLocalPath('C:\\Users\\roxi', 'D:\\Data', 'win32')).toBe('D:\\Data')
    expect(resolveLocalPath('\\\\server\\share', 'Documents', 'win32')).toBe(
      '\\\\server\\share\\Documents'
    )
    expect(resolveLocalPath('C:\\Users\\roxi', '//server/share', 'win32')).toBe('//server/share')
  })
})

describe('local path navigation', () => {
  it('finds parents and roots with host path semantics', () => {
    expect(parentLocalPath('/Users/roxi/Documents', 'linux')).toBe('/Users/roxi')
    expect(parentLocalPath('/tmp/folder\\name', 'linux')).toBe('/tmp')
    expect(parentLocalPath('/', 'linux')).toBe('/')
    expect(parentLocalPath('C:\\Users\\roxi', 'win32')).toBe('C:\\Users')
    expect(parentLocalPath('C:\\', 'win32')).toBe('C:\\')
    expect(parentLocalPath('\\\\server\\share\\Documents', 'win32')).toBe('\\\\server\\share')
    expect(parentLocalPath('//server/share/Documents', 'win32')).toBe('//server/share')
    expect(parentLocalPath('\\\\server\\share', 'win32')).toBe('\\\\server\\share')
    expect(isLocalPathRoot('C:\\', 'win32')).toBe(true)
    expect(isLocalPathRoot('//server/share/', 'win32')).toBe(true)
    expect(isLocalPathRoot('/fixture/..', 'linux')).toBe(true)
    expect(isLocalPathRoot(String.raw`C:\fixture\..`, 'win32')).toBe(true)
    expect(isLocalPathRoot(String.raw`\\server\share\fixture\..`, 'win32')).toBe(true)
    expect(isLocalPathRoot('C:\\Users', 'win32')).toBe(false)
  })

  it('compares Windows directories case-insensitively and ignores trailing separators', () => {
    expect(sameLocalDirectory('/Users/roxi/', '/Users/roxi', 'linux')).toBe(true)
    expect(sameLocalDirectory('/tmp/folder\\', '/tmp/folder', 'linux')).toBe(false)
    expect(sameLocalDirectory('C:\\Users\\Roxi\\', 'c:\\users\\roxi', 'win32')).toBe(true)
    expect(sameLocalDirectory('C:/Users/Roxi', 'c:\\users\\roxi', 'win32')).toBe(true)
    expect(sameLocalDirectory('//server/share', '\\\\SERVER\\share\\', 'win32')).toBe(true)
    expect(sameLocalDirectory('C:\\Users', 'D:\\Users', 'win32')).toBe(false)
  })
})

describe('describeLocalListingError', () => {
  // What listDir actually rejects with: Electron's IPC wrapper around the node errno text.
  const ipc = (body: string): string =>
    `Error invoking remote method 'local-fs:list-dir': Error: ${body}`

  it('maps a missing path to a plain sentence plus the path', () => {
    expect(
      describeLocalListingError(ipc("ENOENT: no such file or directory, realpath '/nope'"), '/nope')
    ).toEqual({ summary: 'No such folder:', path: '/nope' })
  })

  it('distinguishes not-a-directory, permission and symlink failures', () => {
    expect(describeLocalListingError(ipc('ENOTDIR: not a directory'), '/etc/hosts').summary).toBe(
      'Not a folder:'
    )
    expect(describeLocalListingError(ipc('EACCES: permission denied'), '/root').summary).toBe(
      "You don't have access to:"
    )
    expect(describeLocalListingError(ipc('EPERM: operation not permitted'), '/root').summary).toBe(
      "You don't have access to:"
    )
    expect(describeLocalListingError(ipc('ELOOP: too many symbolic links'), '/a').summary).toBe(
      'Too many symlinks to follow:'
    )
  })

  it('maps the validation rejections and omits the path for them', () => {
    expect(describeLocalListingError(ipc('Local path must be absolute.'), 'rel')).toEqual({
      summary: 'Enter an absolute path, starting at /.'
    })
    expect(describeLocalListingError(ipc('Local path contains invalid characters.'), '/a')).toEqual(
      {
        summary: 'That path contains invalid characters.'
      }
    )
  })

  it('keeps unrecognized text but strips the IPC wrapper', () => {
    expect(describeLocalListingError(ipc('EIO: i/o error'), '/a')).toEqual({
      summary: 'EIO: i/o error'
    })
  })

  it('falls back to a generic sentence when there is no message', () => {
    expect(describeLocalListingError('', '/a')).toEqual({ summary: 'Could not open that folder.' })
  })
})

describe('localDriveRootFor', () => {
  const posixDrives: LocalDrive[] = [
    { path: '/', label: '/' },
    { path: '/Volumes/External', label: 'External' },
    { path: '/media/user/usb', label: 'usb' },
    { path: '/mnt/data', label: 'data' }
  ]
  const winDrives: LocalDrive[] = [
    { path: 'C:\\', label: 'C:' },
    { path: 'D:\\', label: 'D:' }
  ]

  it('picks the longest matching mount point on POSIX', () => {
    expect(localDriveRootFor('/media/user/usb/sub', posixDrives, 'linux')).toBe('/media/user/usb')
    expect(localDriveRootFor('/mnt/data', posixDrives, 'linux')).toBe('/mnt/data')
    expect(localDriveRootFor('/Volumes/External/docs', posixDrives, 'darwin')).toBe(
      '/Volumes/External'
    )
    expect(localDriveRootFor('/Users/roxi', posixDrives, 'darwin')).toBe('/')
  })

  it('does not match siblings sharing a prefix', () => {
    expect(localDriveRootFor('/media/user/usb2/sub', posixDrives, 'linux')).toBe('/')
  })

  it('matches Windows drives case-insensitively and across separators', () => {
    expect(localDriveRootFor('c:\\Users\\roxi', winDrives, 'win32')).toBe('C:\\')
    expect(localDriveRootFor('D:/Data/raw', winDrives, 'win32')).toBe('D:\\')
  })

  it('falls back to the lexical root when no enumerated drive matches', () => {
    expect(localDriveRootFor('E:\\Data', winDrives, 'win32')).toBe('E:\\')
    expect(localDriveRootFor('\\\\server\\share\\docs', winDrives, 'win32')).toBe(
      '\\\\server\\share'
    )
    expect(localDriveRootFor('/Users/roxi', [], 'darwin')).toBe('/')
  })
})

describe('validateGrantCandidate', () => {
  const home = '/Users/roxi'

  it('accepts a folder inside home', () => {
    expect(validateGrantCandidate('/Users/roxi/Documents', home, 'linux')).toEqual({ ok: true })
  })

  it('accepts an arbitrary absolute path outside home (cross-drive granting)', () => {
    expect(validateGrantCandidate('/etc', home, 'linux')).toEqual({ ok: true })
    expect(validateGrantCandidate('/Volumes/External/data', home, 'darwin')).toEqual({ ok: true })
    expect(validateGrantCandidate('D:\\Data', 'C:\\Users\\roxi', 'win32')).toEqual({ ok: true })
  })

  it('rejects non-absolute input', () => {
    expect(validateGrantCandidate('relative/path', home, 'linux')).toEqual({
      ok: false,
      reason: 'not-absolute'
    })
    expect(validateGrantCandidate('/Users/roxi/\x00x', home, 'linux')).toEqual({
      ok: false,
      reason: 'not-absolute'
    })
  })

  it('rejects home itself', () => {
    expect(validateGrantCandidate(home, home, 'linux')).toEqual({
      ok: false,
      reason: 'is-home'
    })
    expect(validateGrantCandidate(`${home}/`, home, 'linux')).toEqual({
      ok: false,
      reason: 'is-home'
    })
  })

  it('rejects filesystem roots after lexical normalization', () => {
    expect(validateGrantCandidate('/fixture/..', home, 'linux')).toEqual({
      ok: false,
      reason: 'is-root'
    })
    expect(
      validateGrantCandidate(String.raw`C:\fixture\..`, String.raw`C:\Users\roxi`, 'win32')
    ).toEqual({
      ok: false,
      reason: 'is-root'
    })
    expect(
      validateGrantCandidate(
        String.raw`\\server\share\fixture\..`,
        String.raw`C:\Users\roxi`,
        'win32'
      )
    ).toEqual({ ok: false, reason: 'is-root' })
  })
})

it('preserves POSIX backslashes when comparing a grant with Home', () => {
  expect(validateGrantCandidate('/Users/research\\home', '/Users/research/home', 'darwin')).toEqual(
    { ok: true }
  )
})

describe('isLocalPathCoveredByRoot', () => {
  it('matches exact and descendant paths without matching sibling prefixes', () => {
    expect(isLocalPathCoveredByRoot('/Users/a/.config', '/Users/a/.config', 'darwin')).toBe(true)
    expect(
      isLocalPathCoveredByRoot('/Users/a/.config/helixlife/token.txt', '/Users/a/.config/', 'linux')
    ).toBe(true)
    expect(isLocalPathCoveredByRoot('/Users/a/.config-other', '/Users/a/.config', 'linux')).toBe(
      false
    )
    expect(
      isLocalPathCoveredByRoot('c:/Users/A/.config/helixlife', 'C:\\Users\\a\\.config\\', 'win32')
    ).toBe(true)
    expect(isLocalPathCoveredByRoot('relative/path', '/Users/a', 'linux')).toBe(false)
  })
})

describe('localPathLookupKey and splitLocalPathPrefixes', () => {
  it('normalizes lookup keys and splits path prefixes per platform', () => {
    expect(localPathLookupKey('/Users/a/.ssh/id_ed25519', 'darwin')).toBe(
      '/Users/a/.ssh/id_ed25519'
    )
    expect(localPathLookupKey('C:/Users/A/.ssh', 'win32')).toBe('c:\\users\\a\\.ssh')
    expect(splitLocalPathPrefixes('/Users/a/.ssh/config', 'darwin')).toEqual([
      '/Users',
      '/Users/a',
      '/Users/a/.ssh',
      '/Users/a/.ssh/config'
    ])
    expect(splitLocalPathPrefixes('C:\\Users\\a\\.ssh', 'win32')).toEqual([
      'C:\\Users',
      'C:\\Users\\a',
      'C:\\Users\\a\\.ssh'
    ])
  })
})

describe('UNC folder sensitivity', () => {
  it.each([String.raw`\\server\share\.ssh\config`, '//server/share/.ssh/config'])(
    'preserves the share root for %s',
    (path) => {
      expect(splitLocalPathPrefixes(path, 'win32')).toEqual([
        String.raw`\\server\share`,
        String.raw`\\server\share\.ssh`,
        String.raw`\\server\share\.ssh\config`
      ])
      expect(isSensitiveFolderPath(path, 'win32')).toBe(true)
    }
  )

  it('checks sensitive share roots without flagging ordinary shares or server names', () => {
    expect(isSensitiveFolderPath(String.raw`\\server\.ssh\config`, 'win32')).toBe(true)
    expect(isSensitiveFolderPath(String.raw`\\server\share\data.csv`, 'win32')).toBe(false)
    expect(isSensitiveFolderPath(String.raw`\\.ssh\share\data.csv`, 'win32')).toBe(false)
    expect(splitLocalPathPrefixes('//server/share', 'win32')).toEqual([String.raw`\\server\share`])
  })
})
