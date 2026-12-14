import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const renameFailure = new Error('simulated Windows sharing violation')
const restoreLock = { held: true, blockBackupRemoval: false }

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (restoreLock.blockBackupRemoval && String(args[0]).endsWith('.content.backup')) {
        throw new Error('simulated locked backup')
      }
      return actual.rm(...args)
    },
    rename: vi.fn(async (source: string, target: string) => {
      if (restoreLock.held && source.endsWith('.backup') && basename(target) === 'result.txt') {
        throw renameFailure
      }
      return actual.rename(source, target)
    })
  }
})

import { ArtifactRepository } from './repository'

let storageRoot: string | undefined

afterEach(async () => {
  restoreLock.held = true
  restoreLock.blockBackupRemoval = false
  if (storageRoot) await rm(storageRoot, { recursive: true, force: true })
  storageRoot = undefined
})

describe('ArtifactRepository pending-file rollback', () => {
  it('keeps the journal with a locked obsolete backup after a successful save', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-artifact-rollback-'))
    const repository = new ArtifactRepository(storageRoot)
    const request = {
      projectId: 'project',
      sessionId: 'session',
      runId: 'run',
      filename: 'result.txt',
      source: { kind: 'inline' as const, content: 'first', encoding: 'utf8' as const }
    }
    await repository.writePendingFile(request)
    restoreLock.blockBackupRemoval = true
    const saved = await repository.writePendingFile({
      ...request,
      source: { ...request.source, content: 'second' }
    })
    const entries = await readdir(join(dirname(saved.path), '.metadata'))
    const backup = entries.find((name) => name.endsWith('.content.backup'))
    expect(backup).toBeDefined()
    expect(entries).toContain(backup!.replace('.content.backup', '.journal'))
    await expect(readFile(saved.path, 'utf8')).resolves.toBe('second')
  })

  it.each([false, true])(
    'preserves the original backup and bounds diagnostics (long: %s)',
    async (long) => {
      renameFailure.message =
        'simulated Windows sharing violation' +
        (long ? ' password="CLEANUP_SECRET"\n' + 'y'.repeat(20_000) + '\ncleanup tail' : '')
      storageRoot = await mkdtemp(join(tmpdir(), 'open-science-artifact-rollback-'))
      const repository = new ArtifactRepository(storageRoot)
      const request = {
        projectId: 'project-1',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'result.txt',
        source: { kind: 'inline' as const, content: 'original', encoding: 'utf8' as const }
      }
      const original = await repository.writePendingFile(request)

      const failure = await repository
        .withPendingFileTransaction(
          {
            ...request,
            source: { kind: 'inline', content: 'replacement', encoding: 'utf8' }
          },
          {},
          async () => {
            throw new Error(
              'durable Version write failed' +
                (long ? ' password="PRIMARY_SECRET"\n' + 'x'.repeat(20_000) + '\nprimary tail' : '')
            )
          }
        )
        .then(
          () => {
            throw new Error('Expected rollback failure')
          },
          (error: Error) => error
        )
      for (const fact of [
        'durable Version write failed',
        'simulated Windows sharing violation',
        'publication was not confirmed',
        'backup retained'
      ]) {
        expect(failure.message).toContain(fact)
      }

      const directory = join(dirname(original.path), '.metadata')
      const backup = (await readdir(directory)).find((entry) => entry.endsWith('.content.backup'))
      expect(backup).toBeDefined()
      expect(failure.message).toContain(join(directory, backup!))
      if (long) {
        expect(failure.message).not.toMatch(/PRIMARY_SECRET|CLEANUP_SECRET/)
        expect(failure.message).toContain('primary tail')
        expect(failure.message).toContain('cleanup tail')
        expect(failure.message).toContain('[diagnostic truncated]')
        expect(failure.message.length).toBeLessThan(4_000)
      }
      await expect(readFile(join(directory, backup!), 'utf8')).resolves.toBe('original')
      // The retained backup is attributed by its journal and hidden from enumeration.
      expect((await readdir(directory)).filter((entry) => entry.endsWith('.journal'))).toHaveLength(
        1
      )
      await expect(
        repository.listPendingRunFiles({
          projectId: request.projectId,
          sessionId: request.sessionId,
          runId: request.runId
        })
      ).resolves.toEqual([])

      // Once the sharing violation clears, finalization consumes the backup instead of
      // deleting it, so the original bytes and metadata are published under their own name.
      await expect(
        repository.finalizeRunArtifacts({
          projectId: request.projectId,
          sessionId: request.sessionId,
          runId: request.runId,
          messageId: 'message-1'
        })
      ).rejects.toThrow('sharing violation')
      await expect(readFile(join(directory, backup!), 'utf8')).resolves.toBe('original')
      restoreLock.held = false
      const finalized = await repository.finalizeRunArtifacts({
        projectId: request.projectId,
        sessionId: request.sessionId,
        runId: request.runId,
        messageId: 'message-1'
      })
      expect(finalized.map((file) => file.name)).toEqual(['result.txt'])
      await expect(readFile(finalized[0].path, 'utf8')).resolves.toBe('original')
      expect((await readdir(dirname(finalized[0].path))).sort()).toEqual([
        '.metadata',
        'result.txt'
      ])
    }
  )
})
