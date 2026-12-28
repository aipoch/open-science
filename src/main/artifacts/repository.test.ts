import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile
} from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ArtifactFile, ArtifactWriteSource } from '../../shared/artifacts'
import { createPngBytes, createPngInlineSource } from './artifact-test-fixtures'
import {
  ArtifactCompatibilityScanIncompleteError,
  ArtifactRepository,
  getArtifactCurrentRunFilePath,
  getProjectArtifactDir
} from './repository'
import { claimPendingStagingSuffix } from './pending-file-transaction'
import { ArtifactStorageAccess } from './storage-access'

let storageRoot: string | undefined

const createStorageRoot = async (): Promise<string> => {
  storageRoot = await mkdtemp(join(tmpdir(), 'open-science-artifacts-'))
  return storageRoot
}

const createInlineSource = (
  content: string,
  encoding: 'utf8' | 'base64' = 'utf8'
): ArtifactWriteSource => ({
  kind: 'inline' as const,
  content,
  encoding
})

const sha256 = (content: string | Buffer): string =>
  createHash('sha256').update(content).digest('hex')

afterEach(async () => {
  if (storageRoot) {
    await rm(storageRoot, { recursive: true, force: true })
    storageRoot = undefined
  }
})

describe('artifact repository', () => {
  it.each([250, 251])(
    'keeps metadata names bounded for a %i-character filename',
    async (length) => {
      const root = await createStorageRoot()
      const repository = new ArtifactRepository(root)
      const filename = 'a'.repeat(length - 4) + '.txt'
      const artifact = await repository.writePendingFile({
        projectId: 'p',
        sessionId: 's',
        runId: 'r',
        filename,
        mimeType: 'text/plain',
        source: createInlineSource('boundary')
      })
      const entries = await readdir(join(dirname(artifact.path), '.metadata'))
      expect(entries).toEqual([
        length === 250 ? filename + '.json' : `%sha256-${sha256(filename)}.json`
      ])
    }
  )

  it('reads pre-existing long encoded sidecars without migration', async () => {
    const root = await createStorageRoot()
    const filename = '非小细胞肺癌免疫治疗耐药与肿瘤相关巨噬细胞_综述.md'
    const directory = join(root, 'artifacts', 'p', 's', 'm')
    await mkdir(join(directory, '.metadata'), { recursive: true })
    await writeFile(join(directory, filename), 'legacy')
    await writeFile(
      join(directory, '.metadata', `${encodeURIComponent(filename)}.json`),
      JSON.stringify({
        mimeType: 'text/markdown',
        artifactId: 'a',
        versionId: 'v',
        versionNumber: 1
      })
    )
    await expect(
      new ArtifactRepository(root).listMessageFiles({
        projectId: 'p',
        sessionId: 's',
        messageId: 'm'
      })
    ).resolves.toMatchObject([
      { name: filename, artifactId: 'a', versionId: 'v', mimeType: 'text/markdown' }
    ])
  })

  it('keeps distinct long names and literal hash-looking names independent', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const first = '研'.repeat(70) + '.md'
    const names = [first, '研'.repeat(69) + '究.md', `%sha256-${sha256(first)}`]
    for (const [index, filename] of names.entries()) {
      await repository.writePendingFile({
        projectId: 'p',
        sessionId: 's',
        runId: 'r',
        filename,
        mimeType: 'text/plain',
        source: createInlineSource(String(index))
      })
    }
    const files = await repository.listPendingRunFiles({
      projectId: 'p',
      sessionId: 's',
      runId: 'r'
    })
    expect(files).toHaveLength(3)
    for (const file of files)
      expect(await readFile(file.path, 'utf8')).toBe(String(names.indexOf(file.name)))
    expect(await readdir(join(dirname(files[0].path), '.metadata'))).toHaveLength(3)
  })

  it.each([false, true])(
    'restores long filenames when routing bytes (replace: %s)',
    async (replace) => {
      const root = await createStorageRoot()
      const repository = new ArtifactRepository(root)
      const filename = 'a'.repeat(252) + '.md'
      const sourcePath = join(root, 'source.md')
      await writeFile(sourcePath, 'verified bytes')
      const directory = join(root, 'artifacts', 'p', 's', '.pending', 'r')
      await mkdir(directory, { recursive: true })
      if (replace) await writeFile(join(directory, filename), 'unrouted bytes')
      const request = {
        projectId: 'p',
        sessionId: 's',
        runId: 'r',
        filename,
        sourcePath,
        replaceUnroutedBytes: replace,
        routing: {
          artifactId: 'a',
          versionId: 'v',
          versionNumber: 1,
          artifactRunId: 'r',
          checksum: sha256('verified bytes'),
          mimeType: 'text/markdown'
        }
      }
      await expect(
        repository.ensurePendingVersionRouting({
          ...request,
          routing: { ...request.routing, checksum: sha256('wrong bytes') }
        })
      ).rejects.toThrow('checksum mismatch')
      if (replace)
        await expect(readFile(join(directory, filename), 'utf8')).resolves.toBe('unrouted bytes')
      else await expect(stat(join(directory, filename))).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await readdir(directory)).filter((name) => name.endsWith('.tmp'))).toEqual([])
      await repository.ensurePendingVersionRouting(request)
      await expect(readFile(join(directory, filename), 'utf8')).resolves.toBe('verified bytes')
      await expect(
        new ArtifactRepository(root).findPendingVersionRouting({
          projectId: 'p',
          artifactId: 'a',
          versionId: 'v'
        })
      ).resolves.toMatchObject({ filename, checksum: request.routing.checksum })
    }
  )

  it.each([
    '非小细胞肺癌免疫治疗耐药与肿瘤相关巨噬细胞_综述.md',
    '研'.repeat(70) + '.md',
    'a'.repeat(252) + '.md'
  ])(
    'publishes, replaces and rolls back a filesystem-valid long filename: %s',
    async (filename) => {
      const root = await createStorageRoot()
      const repository = new ArtifactRepository(root)
      const request = {
        projectId: 'project-1',
        sessionId: 'session-1',
        runId: 'run-1',
        filename,
        mimeType: 'text/markdown'
      }
      const first = await repository.writePendingFile({
        ...request,
        source: createInlineSource('original')
      })
      await repository.writePendingFile({ ...request, source: createInlineSource('replacement') })
      await expect(
        repository.withPendingFileTransaction(
          { ...request, mimeType: 'text/plain', source: createInlineSource('rejected') },
          {},
          async () => {
            throw new Error('reject publication')
          }
        )
      ).rejects.toThrow('reject publication')
      await expect(readFile(first.path, 'utf8')).resolves.toBe('replacement')
      await expect(repository.listPendingRunFiles(request)).resolves.toMatchObject([
        { name: filename, mimeType: 'text/markdown' }
      ])
      const [finalized] = await repository.finalizeRunArtifacts({
        projectId: request.projectId,
        sourceSessionId: request.sessionId,
        sessionId: request.sessionId,
        runId: request.runId,
        messageId: 'message-1'
      })
      expect(finalized.name).toBe(filename)
      await expect(readFile(finalized.path, 'utf8')).resolves.toBe('replacement')
      await expect(
        new ArtifactRepository(root).listMessageFiles({
          projectId: request.projectId,
          sessionId: request.sessionId,
          messageId: 'message-1'
        })
      ).resolves.toMatchObject([{ name: filename, mimeType: 'text/markdown' }])
      const metadata = await readdir(join(dirname(finalized.path), '.metadata'))
      expect(metadata).toHaveLength(1)
      expect(Buffer.byteLength(metadata[0])).toBeLessThanOrEqual(255)
    }
  )

  it('persists trusted Plan kind metadata beside pending immutable-Version bytes', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-plan',
      filename: 'plan.json',
      mimeType: 'application/json',
      kind: 'plan',
      source: createInlineSource('{"schema_version":1}')
    })

    await expect(
      readFile(
        join(
          root,
          'artifacts',
          'default-project',
          'session-1',
          '.pending',
          'run-plan',
          '.metadata',
          'plan.json.json'
        ),
        'utf8'
      ).then(JSON.parse)
    ).resolves.toMatchObject({ kind: 'plan' })
  })

  it('writes pending artifact files under the project and session run directory', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    const artifact = await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'report.xml',
      mimeType: 'application/xml',
      source: createInlineSource('<report />')
    })

    expect(artifact).toMatchObject({
      id: 'session-1:run-1:report.xml',
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      name: 'report.xml',
      mimeType: 'application/xml',
      size: '<report />'.length
    })
    expect(artifact.path).toBe(
      join(root, 'artifacts', 'default-project', 'session-1', '.pending', 'run-1', 'report.xml')
    )
    expect(artifact.fileUrl).toMatch(/^file:\/\//)
    await expect(readFile(artifact.path, 'utf8')).resolves.toBe('<report />')
  })

  it('writes large inline base64 artifacts without repository size limits', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const content = Buffer.alloc(4 * 1024 * 1024, 7).toString('base64')

    const artifact = await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'large.bin',
      source: { kind: 'inline', content, encoding: 'base64' }
    })

    expect(artifact.size).toBe(4 * 1024 * 1024)
  })

  it('copies a local source file from an allowed root into pending artifacts', async () => {
    const root = await createStorageRoot()
    const allowedRoot = join(root, 'notebook-session')
    const sourcePath = join(allowedRoot, 'plot.png')
    await mkdir(allowedRoot, { recursive: true })
    const png = createPngBytes([1, 2, 3])
    await writeFile(sourcePath, png)

    const repository = new ArtifactRepository(root)
    const artifact = await repository.writePendingFile(
      {
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'plot.png',
        mimeType: 'image/png',
        source: { kind: 'localPath', path: sourcePath }
      },
      { allowedImportRoots: [allowedRoot] }
    )

    await expect(readFile(artifact.path)).resolves.toEqual(png)
    await expect(readFile(sourcePath)).resolves.toEqual(png)
  })

  it('rejects inline content above the configured application file budget', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    await expect(
      repository.writePendingFile(
        {
          projectId: 'default-project',
          sessionId: 'session-1',
          runId: 'run-1',
          filename: 'too-large.txt',
          source: { kind: 'inline', content: '12345', encoding: 'utf8' }
        },
        { maxInlineBytes: 4 }
      )
    ).rejects.toMatchObject({ dimension: 'file', observedBytes: 5, limitBytes: 4 })
  })

  it('rejects a local source above the configured application file budget before copying', async () => {
    const root = await createStorageRoot()
    const allowedRoot = join(root, 'notebook-session')
    const sourcePath = join(allowedRoot, 'too-large.bin')
    await mkdir(allowedRoot, { recursive: true })
    await writeFile(sourcePath, '12345')
    const repository = new ArtifactRepository(root)

    await expect(
      repository.writePendingFile(
        {
          projectId: 'default-project',
          sessionId: 'session-1',
          runId: 'run-1',
          filename: 'too-large.bin',
          source: { kind: 'localPath', path: sourcePath }
        },
        { allowedImportRoots: [allowedRoot], maxFileBytes: 4 }
      )
    ).rejects.toMatchObject({ dimension: 'file', observedBytes: 5, limitBytes: 4 })
  })

  it('stops a local source that grows beyond its reservation while copying', async () => {
    const root = await createStorageRoot()
    const allowedRoot = join(root, 'notebook-session')
    const sourcePath = join(allowedRoot, 'growing.bin')
    await mkdir(allowedRoot, { recursive: true })
    await writeFile(sourcePath, '1234')
    const releaseFileReservation = vi.fn(async () => undefined)
    const repository = new ArtifactRepository(root)

    await expect(
      repository.writePendingFile(
        {
          projectId: 'default-project',
          sessionId: 'session-1',
          runId: 'run-1',
          filename: 'growing.bin',
          source: { kind: 'localPath', path: sourcePath }
        },
        {
          allowedImportRoots: [allowedRoot],
          reserveFile: async (fileBytes) => {
            await appendFile(sourcePath, '5')
            return { id: 'reservation-1', fileBytes }
          },
          releaseFileReservation
        }
      )
    ).rejects.toMatchObject({ dimension: 'file', observedBytes: 5, limitBytes: 4 })
    expect(releaseFileReservation).toHaveBeenCalledWith('reservation-1')
    await expect(
      readFile(
        join(root, 'artifacts', 'default-project', 'session-1', '.pending', 'run-1', 'growing.bin')
      )
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('copies the file opened during preflight when the source path is replaced', async () => {
    const root = await createStorageRoot()
    const allowedRoot = join(root, 'notebook-session')
    const sourcePath = join(allowedRoot, 'pinned.bin')
    const replacementPath = join(allowedRoot, 'replacement.bin')
    const displacedPath = join(allowedRoot, 'displaced.bin')
    await mkdir(allowedRoot, { recursive: true })
    await writeFile(sourcePath, 'old!')
    const fixedTimestamp = 1_577_836_800.123456
    await utimes(sourcePath, fixedTimestamp, fixedTimestamp)
    const sourceStat = await stat(sourcePath)
    await writeFile(replacementPath, 'new!')
    await utimes(replacementPath, fixedTimestamp, fixedTimestamp)
    await expect(stat(replacementPath)).resolves.toMatchObject({
      size: sourceStat.size,
      mtimeMs: sourceStat.mtimeMs
    })
    const repository = new ArtifactRepository(root)

    const artifact = await repository.withPendingFileTransaction(
      {
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'pinned.bin',
        source: { kind: 'localPath', path: sourcePath }
      },
      {
        allowedImportRoots: [allowedRoot],
        reserveFile: async (fileBytes) => {
          await rename(sourcePath, displacedPath)
          await rename(replacementPath, sourcePath)
          return { id: 'reservation-1', fileBytes }
        },
        releaseFileReservation: async () => undefined
      },
      async (file, observation) => {
        expect(observation?.mtimeMs).toBe(sourceStat.mtimeMs)
        return file
      }
    )

    await expect(readFile(artifact.path, 'utf8')).resolves.toBe('old!')
    await expect(readFile(sourcePath, 'utf8')).resolves.toBe('new!')
  })

  it('rejects a write that would consume the configured disk reserve', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    await expect(
      repository.writePendingFile(
        {
          projectId: 'default-project',
          sessionId: 'session-1',
          runId: 'run-1',
          filename: 'reserve.txt',
          source: { kind: 'inline', content: 'x', encoding: 'utf8' }
        },
        { diskReserveBytes: 1_000_000_000_000_000 }
      )
    ).rejects.toMatchObject({ dimension: 'disk-reserve' })
  })

  it('rejects a declared MIME type that conflicts with the source signature', async () => {
    const root = await createStorageRoot()
    const allowedRoot = join(root, 'notebook-session')
    const sourcePath = join(allowedRoot, 'plot.png')
    await mkdir(allowedRoot, { recursive: true })
    await writeFile(sourcePath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))

    const repository = new ArtifactRepository(root)
    await expect(
      repository.writePendingFile(
        {
          projectId: 'default-project',
          sessionId: 'session-1',
          runId: 'run-1',
          filename: 'plot.png',
          mimeType: 'image/png',
          source: { kind: 'localPath', path: sourcePath }
        },
        { allowedImportRoots: [allowedRoot] }
      )
    ).rejects.toThrow(/declared MIME type image\/png.*image\/jpeg/i)
  })

  it('resolves a relative local source path against the notebook data dir base', async () => {
    // The agent saves with a relative name (plt.savefig("plot.png")) inside the kernel cwd; passing
    // that bare name must resolve against the data dir, not the MCP process cwd.
    const root = await createStorageRoot()
    const dataDir = join(root, 'notebook-session', 'data')
    await mkdir(dataDir, { recursive: true })
    const png = createPngBytes([9, 8, 7])
    await writeFile(join(dataDir, 'plot.png'), png)

    const repository = new ArtifactRepository(root)
    const artifact = await repository.writePendingFile(
      {
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'plot.png',
        source: { kind: 'localPath', path: 'plot.png' }
      },
      { allowedImportRoots: [dataDir], relativeBaseDirs: [dataDir] }
    )

    await expect(readFile(artifact.path)).resolves.toEqual(png)
  })

  it('still honors an absolute local source path when a relative base is set', async () => {
    // path.resolve drops the base for an absolute path, so an explicit absolute path keeps working.
    const root = await createStorageRoot()
    const dataDir = join(root, 'notebook-session', 'data')
    const sourcePath = join(dataDir, 'chart.png')
    await mkdir(dataDir, { recursive: true })
    const png = createPngBytes([4, 5, 6])
    await writeFile(sourcePath, png)

    const repository = new ArtifactRepository(root)
    const artifact = await repository.writePendingFile(
      {
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'chart.png',
        source: { kind: 'localPath', path: sourcePath }
      },
      { allowedImportRoots: [dataDir], relativeBaseDirs: [dataDir] }
    )

    await expect(readFile(artifact.path)).resolves.toEqual(png)
  })

  it('falls back to the next relative base dir when the file is not under the first', async () => {
    // A plain-chat turn inside a notebook-capable runtime: the base list leads with the notebook
    // data dir (no kernel ran, so nothing is there) and the session workspace second; the file the
    // agent saved with plain shell tools must still resolve.
    const root = await createStorageRoot()
    const dataDir = join(root, 'notebook-session', 'data')
    const workspace = join(root, 'workspace')
    await mkdir(dataDir, { recursive: true })
    await mkdir(workspace, { recursive: true })
    const png = createPngBytes([1, 1, 1])
    await writeFile(join(workspace, 'plot.png'), png)

    const repository = new ArtifactRepository(root)
    const artifact = await repository.writePendingFile(
      {
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'plot.png',
        source: { kind: 'localPath', path: 'plot.png' }
      },
      { allowedImportRoots: [dataDir, workspace], relativeBaseDirs: [dataDir, workspace] }
    )

    await expect(readFile(artifact.path)).resolves.toEqual(png)
  })

  it('prefers the first relative base dir when the file exists under several', async () => {
    // The notebook data dir leads the base list, so a same-named file the agent left in the session
    // workspace must not shadow the kernel output of the current turn.
    const root = await createStorageRoot()
    const dataDir = join(root, 'notebook-session', 'data')
    const workspace = join(root, 'workspace')
    await mkdir(dataDir, { recursive: true })
    await mkdir(workspace, { recursive: true })
    const preferredPng = createPngBytes([9, 9, 9])
    await writeFile(join(dataDir, 'plot.png'), preferredPng)
    await writeFile(join(workspace, 'plot.png'), createPngBytes([2, 2, 2]))

    const repository = new ArtifactRepository(root)
    const artifact = await repository.writePendingFile(
      {
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'plot.png',
        source: { kind: 'localPath', path: 'plot.png' }
      },
      { allowedImportRoots: [dataDir, workspace], relativeBaseDirs: [dataDir, workspace] }
    )

    await expect(readFile(artifact.path)).resolves.toEqual(preferredPng)
  })

  it('rejects a relative local source path when no relative base dir is set', async () => {
    // Without a notebook data dir there is no base to resolve against; falling back to the process
    // cwd (the app process for the in-process HTTP MCP host) reports "does not exist" even when the
    // file sits inside an allowed root. Reject up front and demand an absolute path instead.
    const root = await createStorageRoot()
    const allowedRoot = join(root, 'workspace')
    await mkdir(allowedRoot, { recursive: true })
    await writeFile(join(allowedRoot, 'plot.png'), Buffer.from([1, 2, 3]))

    const repository = new ArtifactRepository(root)

    const attempt = repository.writePendingFile(
      {
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'plot.png',
        source: { kind: 'localPath', path: 'plot.png' }
      },
      { allowedImportRoots: [allowedRoot] }
    )
    await expect(attempt).rejects.toThrow(/does not exist/)
    await expect(attempt).rejects.toThrow(/absolute path/i)
  })

  it('rejects local source files outside allowed import roots', async () => {
    const root = await createStorageRoot()
    const allowedRoot = join(root, 'notebook-session')
    const sourcePath = join(root, 'outside.txt')
    await writeFile(sourcePath, 'nope', 'utf8')

    const repository = new ArtifactRepository(root)

    const attempt = repository.writePendingFile(
      {
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'outside.txt',
        source: { kind: 'localPath', path: sourcePath }
      },
      { allowedImportRoots: [allowedRoot] }
    )
    await expect(attempt).rejects.toThrow(/outside allowed artifact import roots/)
    // The rejection is actionable: it names the offending path and the allowed root so the agent can
    // re-save inside the sandbox instead of retrying blindly.
    await expect(attempt).rejects.toThrow(sourcePath)
    await expect(attempt).rejects.toThrow(allowedRoot)
  })

  it('rejects a non-existent local source file with a save-first message', async () => {
    // The agent's common mistake is calling write_artifact_file before the file is saved (e.g. after
    // plt.show() with no savefig). The rejection tells it to save the file first, not a raw ENOENT.
    const root = await createStorageRoot()
    const allowedRoot = join(root, 'notebook-session')
    const missingPath = join(allowedRoot, 'never-saved.png')

    const repository = new ArtifactRepository(root)

    const attempt = repository.writePendingFile(
      {
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'never-saved.png',
        source: { kind: 'localPath', path: missingPath }
      },
      { allowedImportRoots: [allowedRoot] }
    )
    await expect(attempt).rejects.toThrow(/does not exist/)
    await expect(attempt).rejects.toThrow(/before calling write_artifact_file/)
  })

  it('rejects path-like project, session, run, and filename segments', async () => {
    const repository = new ArtifactRepository(await createStorageRoot())

    await expect(
      repository.writePendingFile({
        projectId: '../default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'report.xml',
        source: createInlineSource('<report />')
      })
    ).rejects.toThrow(/Invalid artifact path segment/)
    await expect(
      repository.writePendingFile({
        projectId: 'default-project',
        sessionId: 'session/1',
        runId: 'run-1',
        filename: 'report.xml',
        source: createInlineSource('<report />')
      })
    ).rejects.toThrow(/Invalid artifact path segment/)
    await expect(
      repository.writePendingFile({
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: '../report.xml',
        source: createInlineSource('<report />')
      })
    ).rejects.toThrow(/Invalid artifact filename/)
    await expect(
      repository.writePendingFile({
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'nested\\report.xml',
        source: createInlineSource('<report />')
      })
    ).rejects.toThrow(/Invalid artifact filename/)
    await expect(
      repository.writePendingFile({
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'report:1.xml',
        source: createInlineSource('<report />')
      })
    ).rejects.toThrow(/Invalid artifact filename/)
    await expect(
      repository.writePendingFile({
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        filename: 'report\n.xml',
        source: createInlineSource('<report />')
      })
    ).rejects.toThrow(/Invalid artifact filename/)
  })

  it('finalizes a pending run by moving files into the message directory', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'report.xml',
      mimeType: 'application/xml',
      source: createInlineSource('<report />')
    })

    const files = await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      messageId: 'message-1'
    })

    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({
      id: 'session-1:message-1:report.xml',
      projectId: 'default-project',
      sessionId: 'session-1',
      messageId: 'message-1',
      name: 'report.xml',
      mimeType: 'application/xml'
    })
    expect(files[0].path).toBe(
      join(root, 'artifacts', 'default-project', 'session-1', 'message-1', 'report.xml')
    )
    await expect(readFile(files[0].path, 'utf8')).resolves.toBe('<report />')
    await expect(
      readdir(join(root, 'artifacts', 'default-project', 'session-1', '.pending'))
    ).resolves.not.toContain('run-1')
  })

  it('durably prepares a run for finalization before its terminal message is known', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const provenanceContext = {
      rootFrameId: 'root-frame-1',
      agentFrameId: 'agent-frame-1',
      messageBranchId: 'branch-1',
      runtimeSegmentId: 'runtime-segment-1',
      promptMessageId: 'prompt-1'
    }

    await repository.prepareRunFinalization({
      projectId: 'default-project',
      sourceSessionId: 'artifact-session-1',
      sessionId: 'session-1',
      runId: 'run-1',
      artifactVersionIds: ['version-1', 'version-2'],
      provenanceContext
    })

    await expect(
      repository.findRunFinalizationMarker('default-project', 'run-1')
    ).resolves.toMatchObject({
      sourceSessionId: 'artifact-session-1',
      sessionId: 'session-1',
      provenanceContext,
      artifactVersionIds: ['version-1', 'version-2']
    })
    await expect(
      repository.findRunFinalizationMarker('default-project', 'run-1')
    ).resolves.not.toHaveProperty('messageId')

    await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sourceSessionId: 'artifact-session-1',
      sessionId: 'session-1',
      runId: 'run-1',
      messageId: 'message-1'
    })

    await expect(
      repository.findRunFinalizationMarker('default-project', 'run-1')
    ).resolves.toMatchObject({
      sourceSessionId: 'artifact-session-1',
      sessionId: 'session-1',
      messageId: 'message-1',
      provenanceContext,
      artifactVersionIds: ['version-1', 'version-2']
    })
    await expect(
      repository.prepareRunFinalization({
        projectId: 'default-project',
        sourceSessionId: 'artifact-session-1',
        sessionId: 'session-1',
        runId: 'run-1',
        artifactVersionIds: ['version-2', 'version-1'],
        provenanceContext
      })
    ).resolves.toBeUndefined()
    await expect(
      repository.finalizeRunArtifacts({
        projectId: 'default-project',
        sourceSessionId: 'artifact-session-1',
        sessionId: 'session-1',
        runId: 'run-1',
        messageId: 'message-1',
        artifactVersionIds: ['version-1']
      })
    ).rejects.toThrow(/Version ids conflict/i)
    await expect(
      repository.prepareRunFinalization({
        projectId: 'default-project',
        sourceSessionId: 'artifact-session-1',
        sessionId: 'session-1',
        runId: 'run-1',
        artifactVersionIds: ['version-1', 'version-2'],
        provenanceContext: { ...provenanceContext, messageBranchId: 'branch-other' }
      })
    ).rejects.toThrow(/context conflicts/i)
  })

  it('discovers an unmarked pending publication as ownerless', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'storage-session-1',
      runId: 'run-ownerless',
      filename: 'draft.txt',
      source: createInlineSource('draft')
    })
    await mkdir(
      join(
        root,
        'artifacts',
        'default-project',
        'storage-session-1',
        '.pending',
        'run-empty',
        '.metadata'
      ),
      { recursive: true }
    )
    const handoff = getArtifactCurrentRunFilePath(root, 'default-project', 'storage-session-1')
    await writeFile(handoff, JSON.stringify({ runId: 'run-ownerless' }), 'utf8')

    await expect(repository.listPendingRunPublications('default-project')).resolves.toEqual([
      {
        sourceSessionId: 'storage-session-1',
        runId: 'run-ownerless'
      }
    ])
  })

  it('discovers a pending publication whose byte moved before its metadata sidecar', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const pending = await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'storage-session-1',
      runId: 'run-metadata-only',
      filename: 'result.txt',
      mimeType: 'text/plain',
      source: createInlineSource('result')
    })
    await rm(pending.path)

    await expect(repository.listPendingRunPublications('default-project')).resolves.toEqual([
      {
        sourceSessionId: 'storage-session-1',
        runId: 'run-metadata-only'
      }
    ])
  })

  it('cleans only legacy empty execution handoffs without treating the namespace as pending Artifact runs', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const legacyDirectories: string[] = []
    for (const [index, sessionId] of ['storage-session-1', 'storage-session-2'].entries()) {
      const executionsDirectory = join(
        root,
        'artifacts',
        'default-project',
        sessionId,
        '.pending',
        'executions'
      )
      legacyDirectories.push(executionsDirectory)
      await mkdir(executionsDirectory, { recursive: true })
      await writeFile(
        join(executionsDirectory, `artifact-run-100-${index + 1}.json`),
        '{}\n',
        'utf8'
      )
    }
    const liveDirectory = join(
      root,
      'artifacts',
      'default-project',
      'storage-session-3',
      '.pending',
      'executions'
    )
    const liveHandoff = join(liveDirectory, 'artifact-run-100-3.json')
    await mkdir(liveDirectory, { recursive: true })
    await writeFile(liveHandoff, '{"artifactRunId":"artifact-run-100-3"}\n', 'utf8')

    await expect(repository.listPendingRunPublications('default-project')).resolves.toEqual([])
    for (const directory of legacyDirectories) {
      await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    await expect(readFile(liveHandoff, 'utf8')).resolves.toContain('artifact-run-100-3')
  })

  it.each([false, true])('checks late delegation (existing .runs: %s)', async (existing) => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const session = join(getProjectArtifactDir(root, 'project'), 'storage')
    if (existing) await mkdir(join(session, '.runs'), { recursive: true })
    for (const runId of 'abcdefghijklmnop') {
      const run = join(session, '.pending', runId)
      await mkdir(run, { recursive: true })
      await writeFile(join(run, 'result.txt'), runId)
    }

    const readFiles = ArtifactStorageAccess.prototype.readFileEntries
    const scan = vi.spyOn(ArtifactStorageAccess.prototype, 'readFileEntries')
    scan.mockImplementationOnce(async function (this: ArtifactStorageAccess, directory) {
      if (!existing) await mkdir(join(session, '.runs'))
      await writeFile(
        join(session, '.runs', 'a.json'),
        JSON.stringify({ sessionId: 'owner', messageId: 'message' })
      )
      return readFiles.call(this, directory)
    })
    try {
      const runs = await repository.listPendingRunPublications('project')
      expect(runs.find(({ runId }) => runId === 'a')?.marker).toEqual({
        sessionId: 'owner',
        messageId: 'message'
      })
    } finally {
      scan.mockRestore()
    }
  })

  it('marks a corrupt pending publication marker as an incomplete scan', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'storage-session-1',
      runId: 'run-corrupt',
      filename: 'result.txt',
      source: createInlineSource('result')
    })
    const markerPath = join(
      root,
      'artifacts',
      'default-project',
      'storage-session-1',
      '.runs',
      'run-corrupt.json'
    )
    await mkdir(dirname(markerPath), { recursive: true })
    await writeFile(markerPath, '{not-json', 'utf8')
    await expect(repository.listPendingRunPublications('default-project')).rejects.toBeInstanceOf(
      ArtifactCompatibilityScanIncompleteError
    )
  })

  it('rejects a duplicate pending run across batches of storage sessions', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const project = getProjectArtifactDir(root, 'default-project')
    for (let i = 0; i < 20; i++) {
      await mkdir(join(project, 'storage-session-' + i), { recursive: true })
    }
    const sessions = await readdir(project)
    for (const sessionId of [sessions[0], sessions[sessions.length - 1]]) {
      await repository.writePendingFile({
        projectId: 'default-project',
        sessionId,
        runId: 'run-duplicate',
        filename: 'result.txt',
        source: createInlineSource(sessionId)
      })
    }

    await expect(repository.listPendingRunPublications('default-project')).rejects.toBeInstanceOf(
      ArtifactCompatibilityScanIncompleteError
    )
  })

  it('marks pending publication marker I/O failure as an incomplete scan', async () => {
    const root = await createStorageRoot()
    let failMarkerRead = false
    const repository = new ArtifactRepository(root, {
      syncFile: async () => undefined,
      syncDirectory: async () => undefined,
      readMarkerFile: async (path) => {
        if (failMarkerRead && path.endsWith('run-io.json')) {
          throw Object.assign(new Error('marker read failed'), { code: 'EIO' })
        }
        return readFile(path, 'utf8')
      }
    })
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'storage-session-1',
      runId: 'run-io',
      filename: 'result.txt',
      source: createInlineSource('result')
    })
    await repository.prepareRunFinalization({
      projectId: 'default-project',
      sourceSessionId: 'storage-session-1',
      sessionId: 'session-1',
      runId: 'run-io',
      artifactVersionIds: ['version-1'],
      provenanceContext: {
        rootFrameId: 'root-frame-1',
        agentFrameId: 'agent-frame-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-segment-1',
        promptMessageId: 'prompt-1'
      }
    })
    failMarkerRead = true

    await expect(repository.listPendingRunPublications('default-project')).rejects.toBeInstanceOf(
      ArtifactCompatibilityScanIncompleteError
    )
  })

  it('does not move files until the durable run marker directory barrier succeeds', async () => {
    const root = await createStorageRoot()
    const syncedFiles: string[] = []
    const syncedDirectories: string[] = []
    let directorySyncAttempts = 0
    const repository = new ArtifactRepository(root, {
      syncFile: async (path) => {
        syncedFiles.push(path)
      },
      syncDirectory: async (path) => {
        syncedDirectories.push(path)
        directorySyncAttempts += 1
        if (directorySyncAttempts === 1) throw new Error('marker directory barrier failed')
      }
    })
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'report.xml',
      source: createInlineSource('<report />')
    })
    const finalPath = join(
      root,
      'artifacts',
      'default-project',
      'session-1',
      'message-1',
      'report.xml'
    )

    await expect(
      repository.finalizeRunArtifacts({
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        messageId: 'message-1'
      })
    ).rejects.toThrow(/marker directory barrier failed/)
    await expect(readFile(finalPath)).rejects.toMatchObject({ code: 'ENOENT' })

    await expect(
      repository.finalizeRunArtifacts({
        projectId: 'default-project',
        sessionId: 'session-1',
        runId: 'run-1',
        messageId: 'message-1'
      })
    ).resolves.toHaveLength(1)
    expect(directorySyncAttempts).toBe(3)
    expect(syncedFiles.some((path) => path.endsWith('.tmp'))).toBe(true)
    expect(syncedDirectories.some((path) => path.endsWith('session-1'))).toBe(true)
    expect(syncedDirectories.some((path) => path.endsWith('.runs'))).toBe(true)
  })

  it('recovers a finalized file when a preview still references its old pending path', async () => {
    // Root cause of the transient "Failed to read artifact preview ENOENT": the renderer keeps the
    // `.pending/<run>/` path while finalizeRunArtifacts moves the file into the message directory.
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'plot.png',
      source: createPngInlineSource('img-bytes')
    })
    const pendingPath = join(
      root,
      'artifacts',
      'default-project',
      'session-1',
      '.pending',
      'run-1',
      'plot.png'
    )

    await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      messageId: 'message-7'
    })

    // The pending path is gone, but resolving/previewing it recovers the finalized copy.
    const resolved = await repository.resolveManagedFilePath({ path: pendingPath })
    const expected = await realpath(
      join(root, 'artifacts', 'default-project', 'session-1', 'message-7', 'plot.png')
    )
    expect(resolved).toBe(expected)

    await expect(readFile(resolved, 'utf8')).resolves.toContain('img-bytes')
  })

  it('recovers a same-named pending file to its own run, not the newest same-named file', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    // Two runs in one session each produce report.csv, finalized into different messages. The second
    // finalize is newer, so a newest-mtime recovery would wrongly resolve run A's path to run B's file.
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-a',
      filename: 'report.csv',
      source: createInlineSource('run-a-content')
    })
    await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-a',
      messageId: 'message-a'
    })
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-b',
      filename: 'report.csv',
      source: createInlineSource('run-b-content')
    })
    await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-b',
      messageId: 'message-b'
    })

    const pendingPathA = join(
      root,
      'artifacts',
      'default-project',
      'session-1',
      '.pending',
      'run-a',
      'report.csv'
    )
    const resolved = await repository.resolveManagedFilePath({ path: pendingPathA })
    expect(resolved).toBe(
      await realpath(
        join(root, 'artifacts', 'default-project', 'session-1', 'message-a', 'report.csv')
      )
    )
    await expect(readFile(resolved, 'utf8')).resolves.toContain('run-a-content')
  })

  it('never falls back to another run when a marker exists but its target file is gone', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    // Same two-run setup, but run A's finalized file is deleted afterward (e.g. by the user). A marker
    // for run A still exists, so recovery must NOT fall back to run B's same-named file — the artifact
    // is simply gone.
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-a',
      filename: 'report.csv',
      source: createInlineSource('run-a-content')
    })
    await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-a',
      messageId: 'message-a'
    })
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-b',
      filename: 'report.csv',
      source: createInlineSource('run-b-content')
    })
    await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-b',
      messageId: 'message-b'
    })

    await rm(join(root, 'artifacts', 'default-project', 'session-1', 'message-a', 'report.csv'))

    const pendingPathA = join(
      root,
      'artifacts',
      'default-project',
      'session-1',
      '.pending',
      'run-a',
      'report.csv'
    )
    await expect(repository.resolveManagedFilePath({ path: pendingPathA })).rejects.toThrow()
  })

  it('does NOT recover an unmarked stale pending path (absent marker == failed write, unsafe to guess)', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'legacy.txt',
      source: createInlineSource('legacy')
    })
    await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      messageId: 'message-1'
    })
    // Remove the run marker: an absent marker (legacy artifact OR a failed best-effort write) is
    // indistinguishable, so recovery must not guess even though the finalized file exists.
    await rm(join(root, 'artifacts', 'default-project', 'session-1', '.runs'), {
      recursive: true,
      force: true
    })

    const pendingPath = join(
      root,
      'artifacts',
      'default-project',
      'session-1',
      '.pending',
      'run-1',
      'legacy.txt'
    )
    await expect(repository.resolveManagedFilePath({ path: pendingPath })).rejects.toThrow()
  })

  it('does NOT recover an unmarked path when multiple same-named candidates exist', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    // Two runs both produced report.csv into different messages, then BOTH markers were lost (e.g. the
    // marker writes failed). Recovery must not guess between them — that is the cross-run mis-read.
    for (const [runId, messageId, content] of [
      ['run-a', 'message-a', 'a'],
      ['run-b', 'message-b', 'b']
    ] as const) {
      await repository.writePendingFile({
        projectId: 'default-project',
        sessionId: 'session-1',
        runId,
        filename: 'report.csv',
        source: createInlineSource(content)
      })
      await repository.finalizeRunArtifacts({
        projectId: 'default-project',
        sessionId: 'session-1',
        runId,
        messageId
      })
    }
    await rm(join(root, 'artifacts', 'default-project', 'session-1', '.runs'), {
      recursive: true,
      force: true
    })

    const pendingPathA = join(
      root,
      'artifacts',
      'default-project',
      'session-1',
      '.pending',
      'run-a',
      'report.csv'
    )
    await expect(repository.resolveManagedFilePath({ path: pendingPathA })).rejects.toThrow()
  })

  it('does NOT cross-read when a marker is present but corrupt and its target is gone', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    for (const [runId, messageId, content] of [
      ['run-a', 'message-a', 'a'],
      ['run-b', 'message-b', 'b']
    ] as const) {
      await repository.writePendingFile({
        projectId: 'default-project',
        sessionId: 'session-1',
        runId,
        filename: 'report.csv',
        source: createInlineSource(content)
      })
      await repository.finalizeRunArtifacts({
        projectId: 'default-project',
        sessionId: 'session-1',
        runId,
        messageId
      })
    }
    // Corrupt run-a's marker and delete its target file; run-b's identical-named file still exists.
    const runsDir = join(root, 'artifacts', 'default-project', 'session-1', '.runs')
    await writeFile(join(runsDir, 'run-a.json'), 'not json{', 'utf8')
    await rm(join(root, 'artifacts', 'default-project', 'session-1', 'message-a', 'report.csv'))

    const pendingPathA = join(
      root,
      'artifacts',
      'default-project',
      'session-1',
      '.pending',
      'run-a',
      'report.csv'
    )
    await expect(repository.resolveManagedFilePath({ path: pendingPathA })).rejects.toThrow()
  })

  it('still throws for a missing artifact path that was never finalized', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const missing = join(
      root,
      'artifacts',
      'default-project',
      'session-1',
      '.pending',
      'run-1',
      'nope.png'
    )
    await expect(repository.resolveManagedFilePath({ path: missing })).rejects.toThrow()
  })

  it('finalizes pending files from an internal artifact session scope', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'artifact-session-1',
      runId: 'run-1',
      filename: 'report.xml',
      source: createInlineSource('<report />')
    })

    const files = await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sourceSessionId: 'artifact-session-1',
      sessionId: 'real-session-1',
      runId: 'run-1',
      messageId: 'message-1'
    })

    expect(files[0]).toMatchObject({
      id: 'real-session-1:message-1:report.xml',
      sessionId: 'real-session-1',
      messageId: 'message-1',
      name: 'report.xml'
    })
    expect(files[0].path).toBe(
      join(root, 'artifacts', 'default-project', 'real-session-1', 'message-1', 'report.xml')
    )
    await expect(readFile(files[0].path, 'utf8')).resolves.toBe('<report />')
  })

  it('returns existing message files when a finalized run is replayed', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'report.xml',
      source: createInlineSource('<report />')
    })
    await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      messageId: 'message-1'
    })

    const files = await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      messageId: 'message-1'
    })

    expect(files.map((file) => file.name)).toEqual(['report.xml'])
    expect(files[0]).toMatchObject({
      sessionId: 'session-1',
      messageId: 'message-1'
    })
  })

  it('recovers when some pending files were already moved into the message directory', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const pendingDir = join(root, 'artifacts', 'default-project', 'session-1', '.pending', 'run-1')
    const messageDir = join(root, 'artifacts', 'default-project', 'session-1', 'message-1')

    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'alpha.txt',
      mimeType: 'text/plain',
      source: createInlineSource('a')
    })
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'zeta.txt',
      mimeType: 'text/plain',
      source: createInlineSource('z')
    })
    await mkdir(messageDir, { recursive: true })
    await rename(join(pendingDir, 'alpha.txt'), join(messageDir, 'alpha.txt'))

    const files = await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      messageId: 'message-1'
    })

    expect(files).toMatchObject([
      { name: 'alpha.txt', mimeType: 'text/plain' },
      { name: 'zeta.txt', mimeType: 'text/plain' }
    ])
    await expect(readFile(join(messageDir, 'alpha.txt'), 'utf8')).resolves.toBe('a')
    await expect(readFile(join(messageDir, 'zeta.txt'), 'utf8')).resolves.toBe('z')
  })

  it('recovers metadata for files already moved into the message directory', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const pendingDir = join(root, 'artifacts', 'default-project', 'session-1', '.pending', 'run-1')
    const messageDir = join(root, 'artifacts', 'default-project', 'session-1', 'message-1')

    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'alpha.svg',
      mimeType: 'image/svg+xml',
      source: createInlineSource('<svg />')
    })
    await mkdir(messageDir, { recursive: true })
    await rename(join(pendingDir, 'alpha.svg'), join(messageDir, 'alpha.svg'))

    const files = await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      messageId: 'message-1'
    })

    expect(files).toEqual([
      expect.objectContaining({
        name: 'alpha.svg',
        mimeType: 'image/svg+xml'
      })
    ])
  })

  it('lists pending run files before the renderer chooses a message owner', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'zeta.txt',
      source: createInlineSource('z')
    })
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'alpha.txt',
      source: createInlineSource('a')
    })

    const files = await repository.listPendingRunFiles({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1'
    })

    expect(files.map((file) => file.name)).toEqual(['alpha.txt', 'zeta.txt'])
    expect(files[0]).toMatchObject({
      id: 'session-1:run-1:alpha.txt',
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      name: 'alpha.txt'
    })
  })

  it('reuses a verified pending route on retry and rejects conflicting versions', async () => {
    const root = await createStorageRoot()
    const syncFile = vi.fn(async () => undefined)
    const syncDirectory = vi.fn(async () => undefined)
    const repository = new ArtifactRepository(root, {
      syncFile,
      syncDirectory
    })
    const content = 'immutable pending bytes'
    const pending = await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'storage-session-1',
      runId: 'artifact-run-1',
      filename: 'result.txt',
      mimeType: 'text/plain',
      source: createInlineSource(content)
    })
    const checksum = sha256(content)

    const request = {
      projectId: 'default-project',
      sessionId: 'storage-session-1',
      runId: 'artifact-run-1',
      filename: 'result.txt',
      sourcePath: pending.path,
      routing: {
        artifactId: 'artifact-1',
        versionId: 'version-1',
        versionNumber: 1,
        artifactRunId: 'artifact-run-1',
        checksum,
        mimeType: 'text/plain'
      }
    }
    // Legacy payloads can lack the entire routing directory.
    await rm(join(dirname(pending.path), '.metadata'), { recursive: true })
    await repository.ensurePendingVersionRouting(request)
    syncFile.mockClear()
    syncDirectory.mockClear()
    const retry = (): Promise<void> =>
      repository.ensurePendingVersionRouting({ ...request, replaceUnroutedBytes: true })
    await retry()
    const directory = join(dirname(pending.path), '.metadata')
    const stats = await stat(directory, { bigint: true })
    await retry()
    const trackable =
      process.platform !== 'win32' && stats.ino !== 0n && stats.ctimeNs % 1_000_000n !== 0n
    expect(syncDirectory).toHaveBeenCalledTimes(trackable ? 1 : 2)

    await utimes(directory, 1, 1)
    syncDirectory.mockClear().mockRejectedValueOnce(new Error('route sync failed'))
    await expect(retry()).rejects.toThrow('route sync failed')
    await retry()
    expect(syncDirectory).toHaveBeenCalledTimes(2)
    expect(syncFile).not.toHaveBeenCalled()

    const route = join(directory, 'result.txt.json')
    const original = await readFile(route, 'utf8')
    const conflict = original.replace('version-1', 'version-2')
    await writeFile(route, conflict)
    await expect(retry()).rejects.toThrow('Artifact pending routing conflicts')
    await writeFile(route, original)
    await retry()
    await rm(route)
    await retry()
    expect(JSON.parse(await readFile(route, 'utf8'))).toMatchObject(request.routing)

    await expect(
      repository.ensurePendingVersionRouting({
        ...request,
        routing: { ...request.routing, versionId: 'version-2', versionNumber: 2 }
      })
    ).rejects.toThrow('Artifact pending routing conflicts with an existing Version.')

    await expect(
      repository.findPendingVersionRouting({
        projectId: 'default-project',
        artifactId: 'artifact-1',
        versionId: 'version-1'
      })
    ).resolves.toMatchObject({
      storageSessionId: 'storage-session-1',
      artifactRunId: 'artifact-run-1',
      versionNumber: 1,
      checksum
    })
  })

  it('preserves a published Version route when the caller fails after binding it', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const request = {
      projectId: 'default-project',
      sessionId: 'storage-session-1',
      runId: 'artifact-run-1',
      filename: 'result.txt',
      mimeType: 'text/plain',
      source: createInlineSource('new immutable bytes')
    }
    await repository.writePendingFile({ ...request, source: createInlineSource('old bytes') })

    await expect(
      repository.withPendingFileTransaction(request, {}, async (artifact, _observation, bind) => {
        await bind(
          {
            artifactId: 'artifact-1',
            versionId: 'version-1',
            versionNumber: 1,
            artifactRunId: 'artifact-run-1',
            checksum: sha256('new immutable bytes'),
            mimeType: 'text/plain'
          },
          artifact.path
        )
        throw new Error('sqlite pending transition failed')
      })
    ).rejects.toThrow('sqlite pending transition failed')

    const route = await repository.findPendingVersionRouting({
      projectId: 'default-project',
      artifactId: 'artifact-1',
      versionId: 'version-1'
    })
    expect(route).toMatchObject({
      storageSessionId: 'storage-session-1',
      artifactRunId: 'artifact-run-1',
      checksum: sha256('new immutable bytes')
    })
    await expect(readFile(route!.path, 'utf8')).resolves.toBe('new immutable bytes')
  })

  it('fails closed when the same Version route appears in multiple storage sessions', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const content = 'duplicate route bytes'
    const checksum = sha256(content)

    for (const sessionId of ['storage-session-1', 'storage-session-2']) {
      const pending = await repository.writePendingFile({
        projectId: 'default-project',
        sessionId,
        runId: 'artifact-run-1',
        filename: 'result.txt',
        source: createInlineSource(content)
      })
      await repository.ensurePendingVersionRouting({
        projectId: 'default-project',
        sessionId,
        runId: 'artifact-run-1',
        filename: 'result.txt',
        sourcePath: pending.path,
        routing: {
          artifactId: 'artifact-1',
          versionId: 'version-1',
          versionNumber: 1,
          artifactRunId: 'artifact-run-1',
          checksum
        }
      })
    }

    await expect(
      repository.findPendingVersionRouting({
        projectId: 'default-project',
        artifactId: 'artifact-1',
        versionId: 'version-1'
      })
    ).rejects.toThrow('Artifact pending routing is ambiguous across compatibility storage.')
  })

  it('keeps legacy MIME-only metadata readable without inventing Version identity', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'legacy-session',
      runId: 'legacy-run',
      filename: 'legacy.svg',
      mimeType: 'image/svg+xml',
      source: createInlineSource('<svg />')
    })

    const [legacy] = await repository.listPendingRunFiles({
      projectId: 'default-project',
      sessionId: 'legacy-session',
      runId: 'legacy-run'
    })

    expect(legacy).toMatchObject({
      name: 'legacy.svg',
      mimeType: 'image/svg+xml'
    })
    expect(legacy.artifactId).toBeUndefined()
    expect(legacy.versionId).toBeUndefined()
    expect(legacy.versionNumber).toBeUndefined()
    expect(legacy.checksum).toBeUndefined()
  })

  it('lists finalized message files in stable filename order', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'zeta.txt',
      source: createInlineSource('z')
    })
    await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      filename: 'alpha.txt',
      source: createInlineSource('a')
    })
    await repository.finalizeRunArtifacts({
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'run-1',
      messageId: 'message-1'
    })

    const files = await repository.listMessageFiles({
      projectId: 'default-project',
      sessionId: 'session-1',
      messageId: 'message-1'
    })

    expect(files.map((file) => file.name)).toEqual(['alpha.txt', 'zeta.txt'])
  })

  it('reconciles a crash-orphaned pending artifact into its message directory', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    // Simulate the crash window: a pending file was written and its path persisted, but finalize never
    // ran (no run-registry claim survives a restart).
    const pending = await repository.writePendingFile({
      projectId: 'default-project',
      sessionId: 'artifact-session-1',
      runId: 'run-7',
      filename: 'chart.png',
      mimeType: 'image/png',
      source: createPngInlineSource('png')
    })
    expect(pending.path).toContain('.pending')

    const finalized = await repository.reconcilePendingArtifactPaths({
      projectId: 'default-project',
      sessionId: 'app-session-1',
      messageId: 'message-9',
      pendingPaths: [pending.path]
    })

    expect(finalized.map((file) => file.name)).toEqual(['chart.png'])
    expect(finalized[0].path).toBe(
      join(root, 'artifacts', 'default-project', 'app-session-1', 'message-9', 'chart.png')
    )
    await expect(readFile(finalized[0].path)).resolves.toEqual(createPngBytes('png'))

    // Idempotent: replaying the reconcile (e.g. a second startup) returns the same finalized file.
    const replayed = await repository.reconcilePendingArtifactPaths({
      projectId: 'default-project',
      sessionId: 'app-session-1',
      messageId: 'message-9',
      pendingPaths: [pending.path]
    })
    expect(replayed.map((file) => file.name)).toEqual(['chart.png'])
  })

  it('ignores non-pending paths during reconciliation instead of moving unrelated files', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)

    const finalized = await repository.reconcilePendingArtifactPaths({
      projectId: 'default-project',
      sessionId: 'app-session-1',
      messageId: 'message-1',
      pendingPaths: [
        join(root, 'artifacts', 'default-project', 'app-session-1', 'message-1', 'x.txt')
      ]
    })

    expect(finalized).toEqual([])
  })

  it('derives the project artifact directory from the app storage root', () => {
    // Build the expectation with join() so the separator matches the host the test runs on.
    expect(getProjectArtifactDir('/Users/example/.open-science', 'default-project')).toBe(
      join('/Users/example/.open-science', 'artifacts', 'default-project')
    )
  })

  describe('resolveSessionArtifactFilePath', () => {
    const pendingPlotPath = (root: string, project: string, session: string): string =>
      join(root, 'artifacts', project, session, '.pending', 'run-1', 'plot.png')

    const writePendingPlot = (
      repository: ArtifactRepository,
      project: string,
      session: string
    ): Promise<unknown> =>
      repository.writePendingFile({
        projectId: project,
        sessionId: session,
        runId: 'run-1',
        filename: 'plot.png',
        source: createPngInlineSource(`${project}/${session} bytes`)
      })

    it('resolves a file inside the declaring session subtree', async () => {
      const root = await createStorageRoot()
      const repository = new ArtifactRepository(root)
      await writePendingPlot(repository, 'default-project', 'session-1')

      const resolved = await repository.resolveSessionArtifactFilePath(
        'default-project',
        'session-1',
        pendingPlotPath(root, 'default-project', 'session-1')
      )

      expect(resolved).toBe(await realpath(pendingPlotPath(root, 'default-project', 'session-1')))
    })

    it('rejects a file from another session of the same project', async () => {
      const root = await createStorageRoot()
      const repository = new ArtifactRepository(root)
      await writePendingPlot(repository, 'default-project', 'session-1')
      // The declaring session exists too, so the rejection comes from the subtree comparison.
      await writePendingPlot(repository, 'default-project', 'session-2')

      await expect(
        repository.resolveSessionArtifactFilePath(
          'default-project',
          'session-2',
          pendingPlotPath(root, 'default-project', 'session-1')
        )
      ).rejects.toThrow('Artifact file is outside the declaring session.')
    })

    it('rejects a file from another project', async () => {
      const root = await createStorageRoot()
      const repository = new ArtifactRepository(root)
      await writePendingPlot(repository, 'default-project', 'session-1')
      await writePendingPlot(repository, 'other-project', 'session-1')

      await expect(
        repository.resolveSessionArtifactFilePath(
          'default-project',
          'session-1',
          pendingPlotPath(root, 'other-project', 'session-1')
        )
      ).rejects.toThrow('Artifact file is outside the declaring session.')
    })

    // File symlinks need elevated privileges on Windows; covered on POSIX CI.
    it.skipIf(process.platform === 'win32')(
      'rejects a symlink inside the session subtree that points into another session',
      async () => {
        const root = await createStorageRoot()
        const repository = new ArtifactRepository(root)
        await writePendingPlot(repository, 'default-project', 'session-1')
        await writePendingPlot(repository, 'default-project', 'session-2')
        const linkPath = join(
          root,
          'artifacts',
          'default-project',
          'session-1',
          '.pending',
          'run-1',
          'link.png'
        )
        await symlink(pendingPlotPath(root, 'default-project', 'session-2'), linkPath)

        await expect(
          repository.resolveSessionArtifactFilePath('default-project', 'session-1', linkPath)
        ).rejects.toThrow('Artifact file is outside the declaring session.')
      }
    )
  })
})

describe('artifact pending staging debris', () => {
  const projectId = 'default-project'
  const sessionId = 'session-1'
  const runId = 'run-1'
  const messageId = 'message-1'
  const suffix = (n: number): string => `0000000${n}-0000-4000-8000-000000000000`
  const pendingDir = (root: string): string =>
    join(root, 'artifacts', projectId, sessionId, '.pending', runId)
  const messageDir = (root: string): string =>
    join(root, 'artifacts', projectId, sessionId, messageId)
  const writeResult = (repository: ArtifactRepository, content: string): Promise<ArtifactFile> =>
    repository.writePendingFile({
      projectId,
      sessionId,
      runId,
      filename: 'result.txt',
      mimeType: 'text/plain',
      source: createInlineSource(content)
    })
  const finalize = (repository: ArtifactRepository): Promise<ArtifactFile[]> =>
    repository.finalizeRunArtifacts({ projectId, sessionId, runId, messageId })

  it('excludes staging entries from pending, budget and message enumeration', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    await writeResult(repository, 'artifact')
    const directory = pendingDir(root)
    await writeFile(join(directory, '.metadata', `.${suffix(1)}.tmp`), 'crashed copy')
    // An unjournaled backup cannot be attributed; it must stay hidden but never be deleted.
    await writeFile(
      join(directory, '.metadata', `.${suffix(2)}.content.backup`),
      'unattributed original'
    )
    await writeFile(join(directory, '.metadata', `.${suffix(3)}.tmp`), '{}')

    await expect(
      repository.listPendingRunFiles({ projectId, sessionId, runId })
    ).resolves.toMatchObject([{ name: 'result.txt' }])
    await expect(repository.listPendingRunPublications(projectId)).resolves.toEqual([
      { sourceSessionId: sessionId, runId }
    ])
    // The publication scan drops dead temporary copies but leaves backups for finalization.
    expect((await readdir(directory)).sort()).toEqual(['.metadata', 'result.txt'])
    await expect(readdir(join(directory, '.metadata'))).resolves.not.toContain(`.${suffix(3)}.tmp`)

    const files = await finalize(repository)
    expect(files.map((file) => file.name)).toEqual(['result.txt'])
    await expect(
      repository.listMessageFiles({ projectId, sessionId, messageId })
    ).resolves.toMatchObject([{ name: 'result.txt', mimeType: 'text/plain' }])
    await expect(
      readFile(join(messageDir(root), '.metadata', `.${suffix(2)}.content.backup`), 'utf8')
    ).resolves.toBe('unattributed original')
    await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not publish a run whose only entries are dead temporary copies', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const directory = pendingDir(root)
    await mkdir(join(directory, '.metadata'), { recursive: true })
    await writeFile(join(directory, '.metadata', `.${suffix(1)}.tmp`), 'crashed copy')
    await writeFile(join(directory, '.metadata', `.${suffix(2)}.tmp`), '{}')

    await expect(repository.listPendingRunPublications(projectId)).resolves.toEqual([])
    await expect(readdir(directory)).resolves.toEqual(['.metadata'])
    await expect(readdir(join(directory, '.metadata'))).resolves.toEqual([])
  })

  it('restores a journaled backup at finalization when its artifact name is absent', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    await writeResult(repository, 'original')
    const directory = pendingDir(root)
    const metadataName = (await readdir(join(directory, '.metadata')))[0]
    // Simulate a crash after both originals moved into backups and before the replacement landed.
    await rename(
      join(directory, 'result.txt'),
      join(directory, '.metadata', `.${suffix(1)}.content.backup`)
    )
    await rename(
      join(directory, '.metadata', metadataName),
      join(directory, '.metadata', `.${suffix(1)}.backup`)
    )
    await writeFile(
      join(directory, '.metadata', `.${suffix(1)}.journal`),
      JSON.stringify({ version: 1, filename: 'result.txt' })
    )
    await writeFile(join(directory, '.metadata', `.${suffix(1)}.tmp`), 'partial replacement')

    await expect(repository.listPendingRunPublications(projectId)).resolves.toEqual([
      { sourceSessionId: sessionId, runId }
    ])

    // A blocked sidecar must not publish the body or move its journal out of the pending run.
    const sidecar = join(directory, '.metadata', metadataName)
    await mkdir(sidecar)
    await expect(finalize(repository)).rejects.toThrow()
    await expect(stat(join(directory, 'result.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await rm(sidecar, { recursive: true })

    await expect(finalize(repository)).resolves.toMatchObject([
      { name: 'result.txt', mimeType: 'text/plain' }
    ])
    await expect(readFile(join(messageDir(root), 'result.txt'), 'utf8')).resolves.toBe('original')
    expect((await readdir(messageDir(root))).sort()).toEqual(['.metadata', 'result.txt'])
    await expect(readdir(join(messageDir(root), '.metadata'))).resolves.toEqual([metadataName])
  })

  it('retains a journaled backup when a replacement is already visible', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    await writeResult(repository, 'replacement')
    const directory = pendingDir(root)
    await writeFile(join(directory, '.metadata', `.${suffix(1)}.content.backup`), 'original')
    await writeFile(
      join(directory, '.metadata', `.${suffix(1)}.journal`),
      JSON.stringify({ version: 1, filename: 'result.txt' })
    )

    await expect(finalize(repository)).resolves.toMatchObject([{ name: 'result.txt' }])
    await expect(readFile(join(messageDir(root), 'result.txt'), 'utf8')).resolves.toBe(
      'replacement'
    )
    await expect(
      readFile(join(messageDir(root), '.metadata', `.${suffix(1)}.content.backup`), 'utf8')
    ).resolves.toBe('original')
    await expect(readdir(join(messageDir(root), '.metadata'))).resolves.toContain(
      `.${suffix(1)}.journal`
    )
  })

  it('never sweeps staging entries owned by a live transaction', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    await writeResult(repository, 'artifact')
    const staging = claimPendingStagingSuffix()
    const livePath = join(pendingDir(root), '.metadata', staging.name('tmp'))
    await writeFile(livePath, 'in flight')
    try {
      await repository.listPendingRunPublications(projectId)
      await expect(readFile(livePath, 'utf8')).resolves.toBe('in flight')
    } finally {
      staging.release()
    }
    await repository.listPendingRunPublications(projectId)
    await expect(stat(livePath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('preserves legacy user filenames during scanning and finalization without sidecars', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    const names = ['tmp', 'backup', 'journal'].map((kind) => `.${suffix(1)}.${kind}`)
    for (const filename of names) {
      await repository.writePendingFile({
        projectId,
        sessionId,
        runId,
        filename,
        source: createInlineSource(filename)
      })
    }
    await repository.listPendingRunPublications(projectId)
    const published = await finalize(repository)
    expect(published.map((file) => file.name).sort()).toEqual(names.sort())
    for (const file of published) expect(await readFile(file.path, 'utf8')).toBe(file.name)
  })

  it('leaves no staging entries after replacing an existing artifact', async () => {
    const root = await createStorageRoot()
    const repository = new ArtifactRepository(root)
    await writeResult(repository, 'first')
    await writeResult(repository, 'second')
    const directory = pendingDir(root)
    expect((await readdir(directory)).sort()).toEqual(['.metadata', 'result.txt'])
    expect(await readdir(join(directory, '.metadata'))).toHaveLength(1)
  })
})
