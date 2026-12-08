import { describe, expect, it } from 'vitest'
import { shellFilesystemOperations } from './shell-filesystem-preflight'

describe('literal Shell filesystem operations', () => {
  it('recognizes reads, append redirects and directory creation without running code', async () => {
    expect(await shellFilesystemOperations('cat ~/data/input.txt', '/work', '/home/user')).toEqual([
      { path: '/home/user/data/input.txt', access: 'ro', directory: false }
    ])
    expect(
      await shellFilesystemOperations(
        "printf 'world\\n' >> ~/data/input.txt",
        '/work',
        '/home/user'
      )
    ).toEqual([{ path: '/home/user/data/input.txt', access: 'rw', directory: false }])
    expect(await shellFilesystemOperations("mkdir -p '/home/user/new folder'", '/work')).toEqual([
      { path: '/home/user/new folder', access: 'rw', directory: true }
    ])
  })

  it.each([
    'printf "cat /private/file: Permission denied"',
    "printf '<sandbox_violations>deny /private/file</sandbox_violations>'",
    'cat $TARGET',
    'cat "${HOME}/private"',
    'cat $(echo /private/file)',
    'cat /private/*',
    'cat /private/file; echo done',
    'false && cat /private/file',
    'cat --version /private/file',
    'python -c "open(\\"/private/file\\")"'
  ])('does not turn ambiguous commands or output into evidence: %s', async (source) => {
    expect(await shellFilesystemOperations(source, '/work')).toEqual([])
  })
})
