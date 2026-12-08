import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createFileDurability } from '@aipoch/durable-files'

import { publishUserFile } from './user-file-publisher'

let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'open-science-user-file-publisher-'))
})

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

describe('publishUserFile', () => {
  it('preserves an existing destination when the writer fails after partial output', async () => {
    const destinationPath = join(root, 'report.txt')
    await writeFile(destinationPath, 'existing bytes')

    await expect(
      publishUserFile(destinationPath, async (temporaryPath) => {
        await writeFile(temporaryPath, 'partial replacement')
        throw new Error('disk full')
      })
    ).rejects.toThrow('disk full')

    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('existing bytes')
    await expect(readdir(root)).resolves.toEqual(['report.txt'])
  })

  it('preserves the destination when cancellation occurs between replacement retries', async () => {
    const destinationPath = join(root, 'report.txt')
    await writeFile(destinationPath, 'existing bytes')
    const controller = new AbortController()
    const replace = vi.fn(async () => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    })
    await expect(
      publishUserFile(destinationPath, (path) => writeFile(path, 'new bytes'), {
        signal: controller.signal,
        replace,
        wait: async () => {
          controller.abort(new Error('cancelled'))
        }
      })
    ).rejects.toThrow('cancelled')
    expect(replace).toHaveBeenCalledTimes(1)
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('existing bytes')
    await expect(readdir(root)).resolves.toEqual(['report.txt'])
  })

  it('flushes complete bytes before atomically replacing the destination', async () => {
    const destinationPath = join(root, 'report.txt')
    await writeFile(destinationPath, 'old bytes')
    const events: string[] = []

    await publishUserFile(
      destinationPath,
      async (temporaryPath) => {
        events.push('write')
        await writeFile(temporaryPath, 'new bytes')
      },
      {
        durability: {
          syncFile: vi.fn(async () => {
            events.push('sync-file')
            await expect(readFile(destinationPath, 'utf8')).resolves.toBe('old bytes')
          }),
          syncDirectory: vi.fn(async () => {
            events.push('sync-directory')
            await expect(readFile(destinationPath, 'utf8')).resolves.toBe('new bytes')
          })
        }
      }
    )

    expect(events).toEqual(['write', 'sync-file', 'sync-directory'])
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('new bytes')
  })

  it.each([true, false])(
    'handles denied parent access with user-selected destination %s',
    async (userSelectedDestination) => {
      const destination = join(root, 'report.txt')
      const error = Object.assign(new Error('directory read denied'), { code: 'EACCES' })
      const durability = createFileDurability({
        openHandle: async (path, flags) => {
          if (path === root) {
            await expect(readFile(destination, 'utf8')).resolves.toBe('complete bytes')
            throw error
          }
          return open(path, flags)
        }
      })
      const result = publishUserFile(destination, (path) => writeFile(path, 'complete bytes'), {
        userSelectedDestination,
        durability
      })
      if (userSelectedDestination) await expect(result).resolves.toBeUndefined()
      else await expect(result).rejects.toBe(error)
      await expect(readdir(root)).resolves.toEqual(['report.txt'])
    }
  )

  it('does not replace an existing destination during exclusive publication', async () => {
    const destinationPath = join(root, 'report.txt')
    await writeFile(destinationPath, 'existing bytes')

    await expect(
      publishUserFile(destinationPath, (temporaryPath) => writeFile(temporaryPath, 'new bytes'), {
        exclusive: true
      })
    ).rejects.toMatchObject({ code: 'EEXIST' })

    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('existing bytes')
    await expect(readdir(root)).resolves.toEqual(['report.txt'])
  })

  it('publishes exclusively when the destination file system does not support hard links', async () => {
    const destinationPath = join(root, 'report.txt')
    const syncFile = vi.fn().mockResolvedValue(undefined)

    await publishUserFile(
      destinationPath,
      (temporaryPath) => writeFile(temporaryPath, 'new bytes'),
      {
        exclusive: true,
        linkFile: async () => {
          throw Object.assign(new Error('hard links are unsupported'), { code: 'EOPNOTSUPP' })
        },
        publishNoReplace: rename,
        durability: { syncFile, syncDirectory: vi.fn().mockResolvedValue(undefined) }
      }
    )

    expect(syncFile).toHaveBeenCalledTimes(2)
    expect(syncFile.mock.calls[1]?.[0]).toMatch(/\.open-science-publish-/)
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('new bytes')
    await expect(readdir(root)).resolves.toEqual(['report.txt'])
  })

  it('does not replace a destination that appears before the hard-link fallback', async () => {
    const destinationPath = join(root, 'report.txt')

    await expect(
      publishUserFile(destinationPath, (temporaryPath) => writeFile(temporaryPath, 'new bytes'), {
        exclusive: true,
        linkFile: async () => {
          await writeFile(destinationPath, 'racing bytes')
          throw Object.assign(new Error('hard links are unsupported'), { code: 'EOPNOTSUPP' })
        },
        publishNoReplace: async (sourcePath, targetPath) => {
          await copyFile(sourcePath, targetPath, constants.COPYFILE_EXCL)
          await rm(sourcePath)
        }
      })
    ).rejects.toMatchObject({ code: 'EEXIST' })

    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('racing bytes')
    await expect(readdir(root)).resolves.toEqual(['report.txt'])
  })

  it('does not expose partial output when the no-hard-link fallback copy fails', async () => {
    const destinationPath = join(root, 'report.txt')

    await expect(
      publishUserFile(destinationPath, (temporaryPath) => writeFile(temporaryPath, 'new bytes'), {
        exclusive: true,
        linkFile: async () => {
          throw Object.assign(new Error('hard links are unsupported'), { code: 'EOPNOTSUPP' })
        },
        copyFileExclusive: async (_sourcePath, targetPath) => {
          await writeFile(targetPath, 'partial bytes')
          throw new Error('disk full')
        }
      })
    ).rejects.toThrow('disk full')

    await expect(readFile(destinationPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readdir(root)).resolves.toEqual([])
  })

  it.runIf(process.platform !== 'win32')(
    'preserves existing destination permissions when replacing its bytes',
    async () => {
      const destinationPath = join(root, 'report.txt')
      await writeFile(destinationPath, 'existing bytes')
      await chmod(destinationPath, 0o600)

      await publishUserFile(destinationPath, async (temporaryPath) => {
        await writeFile(temporaryPath, 'new bytes')
        await chmod(temporaryPath, 0o644)
      })

      expect((await stat(destinationPath)).mode & 0o777).toBe(0o600)
    }
  )

  it.runIf(process.platform !== 'win32')(
    'replaces a read-only destination while preserving its permissions',
    async () => {
      const destinationPath = join(root, 'report.txt')
      await writeFile(destinationPath, 'existing bytes')
      await chmod(destinationPath, 0o444)

      await publishUserFile(destinationPath, (temporaryPath) =>
        writeFile(temporaryPath, 'new bytes')
      )

      await expect(readFile(destinationPath, 'utf8')).resolves.toBe('new bytes')
      expect((await stat(destinationPath)).mode & 0o777).toBe(0o444)
    }
  )

  it('retries a transient replacement denial before publishing', async () => {
    const destinationPath = join(root, 'report.txt')
    await writeFile(destinationPath, 'existing bytes')
    const wait = vi.fn().mockResolvedValue(undefined)
    const replace = vi.fn(async (sourcePath: string, targetPath: string) => {
      if (replace.mock.calls.length === 1) {
        throw Object.assign(new Error('replacement denied'), { code: 'EPERM' })
      }
      await rename(sourcePath, targetPath)
    })

    await publishUserFile(
      destinationPath,
      (temporaryPath) => writeFile(temporaryPath, 'new bytes'),
      { replace, wait }
    )

    expect(replace).toHaveBeenCalledTimes(2)
    expect(wait).toHaveBeenCalledWith(25)
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('new bytes')
  })
})

it.each(['private-file', 'fallback-copy', 'fallback-file'] as const)(
  'does not commit an exclusive file cancelled at the %s barrier',
  async (barrier) => {
    const controller = new AbortController()
    const destination = join(root, 'cancelled.txt')
    const publishNoReplace = vi.fn(rename)
    await expect(
      publishUserFile(destination, (temporary) => writeFile(temporary, 'complete bytes'), {
        exclusive: true,
        signal: controller.signal,
        linkFile: async () => {
          throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' })
        },
        copyFileExclusive: async (source, target) => {
          await copyFile(source, target, constants.COPYFILE_EXCL)
          if (barrier === 'fallback-copy') controller.abort(new Error('cancel publication'))
        },
        durability: {
          syncFile: async (path) => {
            const fallback = path.includes('.open-science-publish-')
            if (
              (barrier === 'private-file' && !fallback) ||
              (barrier === 'fallback-file' && fallback)
            )
              controller.abort(new Error('cancel publication'))
          },
          syncDirectory: vi.fn()
        },
        publishNoReplace
      })
    ).rejects.toThrow('cancel publication')
    expect(publishNoReplace).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])
    await publishUserFile(destination, (temporary) => writeFile(temporary, 'retry bytes'), {
      exclusive: true
    })
    expect(await readFile(destination, 'utf8')).toBe('retry bytes')
  }
)

describe('abandoned save directories', () => {
  // A process that has already exited yields a PID with no live owner.
  const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid!
  const stage = async (name: string, files: string[] = ['report.txt']): Promise<string> => {
    const path = join(root, name)
    await mkdir(path, { mode: 0o700 })
    for (const file of files) await writeFile(join(path, file), 'partial')
    return path
  }
  const publish = (): Promise<void> =>
    publishUserFile(join(root, 'report.txt'), (path) => writeFile(path, 'complete'))

  it('names its private save directory after the owning host PID', async () => {
    let temporaryPath = ''
    await publishUserFile(join(root, 'report.txt'), async (path) => {
      temporaryPath = path
      await writeFile(path, 'complete')
    })
    const [directory, file] = temporaryPath.split(/[\\/]/).slice(-2)
    expect(directory).toMatch(new RegExp(`^\\.open-science-save-${process.pid}-[A-Za-z0-9]{6}$`))
    expect(file).toBe('report.txt')
  })

  it.runIf(process.platform !== 'win32')(
    "removes only a dead host's private save directory beside the destination",
    async () => {
      const dead = deadPid()
      await stage(`.open-science-save-${dead}-abc123`)
      await stage(`.open-science-save-${dead}-empty1`, [])
      const keep = [
        await stage(`.open-science-save-${process.pid}-abc123`),
        await stage(`.open-science-save-${process.ppid}-abc123`),
        await stage('.open-science-save-Legacy'),
        await stage(`.open-science-save-${dead}-many12`, ['a', 'b']),
        await stage(`.open-science-save-${dead}-open12`)
      ]
      await chmod(keep[4], 0o755)
      const nested = await stage(`.open-science-save-${dead}-dir123`, [])
      await mkdir(join(nested, 'child'))
      keep.push(nested)

      await publish()

      expect((await readdir(root)).sort()).toEqual(
        ['report.txt', ...keep.map((path) => path.slice(root.length + 1))].sort()
      )
    }
  )

  it.runIf(process.platform !== 'win32')(
    'leaves save directories alone in a destination other accounts can rename entries in',
    async () => {
      const abandoned = await stage(`.open-science-save-${deadPid()}-abc123`)
      await chmod(root, 0o777)
      await publish()
      await expect(stat(abandoned)).resolves.toBeTruthy()
    }
  )

  it.runIf(process.platform === 'win32')(
    'leaves save directories alone where ownership cannot be verified',
    async () => {
      const abandoned = await stage(`.open-science-save-${deadPid()}-abc123`)
      await publish()
      await expect(stat(abandoned)).resolves.toBeTruthy()
    }
  )
})
