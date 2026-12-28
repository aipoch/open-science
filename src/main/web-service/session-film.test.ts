import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi, type Mock } from 'vitest'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { createFilmFileAccess } from '../research-video/stored-presentation'
import {
  sessionFilm,
  type FilmAction,
  type FilmResponse,
  type SessionFilmPorts
} from './session-film'

function fixture(access = createFilmFileAccess()): {
  start: Mock
  status: Mock
  cancelObserved: Mock
  capture: Mock
  call(action: FilmAction, input: unknown): Promise<FilmResponse>
} {
  const find = vi.fn(
    async () =>
      ({
        id: 's',
        projectId: 'p',
        conversationGraph: { rootFrameId: 'root', frames: [{ id: 'root', activeBranchId: 'b' }] }
      }) as PersistedChatSession
  )
  const start = vi.fn(async () => ({ progress: { phase: 'preparing' as const, startedAt: 1 } }))
  const status = vi.fn(async () => ({
    result: {
      id: 'f',
      duration: 1,
      title: 'Demo',
      sourcePath: 'private.zip',
      playerPath: 'private.html'
    }
  }))
  const cancelObserved = vi.fn(() => false)
  const capture = vi.fn(access.capture)
  const ports = {
    researchVideoPresentation: { start, status, cancelObserved },
    filmFileAccess: { capture }
  } as unknown as SessionFilmPorts
  return {
    start,
    status,
    cancelObserved,
    capture,
    call: (action: Parameters<typeof sessionFilm>[3], input: unknown) =>
      sessionFilm(ports, find, 's', action, input, new AbortController().signal)
  }
}
describe('Session Film Task API', () => {
  it('pins generation to the resolved Session branch and projects only public metadata', async () => {
    const f = fixture()
    expect(await f.call('generate', { mode: 'scene-video' })).toMatchObject({
      projectId: 'p',
      sessionId: 's',
      branchId: 'b',
      mode: 'scene-video'
    })
    expect(f.start).toHaveBeenCalledWith(
      { projectId: 'p', sessionId: 's', branchId: 'b', mode: 'scene-video' },
      'web'
    )
    const result = await f.call('status', { branchId: 'other' })
    expect(result).toMatchObject({ branchId: 'other', result: { filmId: 'f' } })
    expect(JSON.stringify(result)).not.toContain('private')
  })
  it('reports a busy generator and the public cause of an overlong scene draft', async () => {
    const f = fixture()
    f.start.mockRejectedValue(new Error('Another film is being generated. Wait for it to finish.'))
    await expect(f.call('generate', {})).rejects.toMatchObject({ code: 'film_busy' })
    f.status.mockResolvedValue({ error: 'The draft has 159 spoken words. Private diagnostics.' })
    expect(await f.call('status', { mode: 'scene-video' })).toMatchObject({
      error: 'The 3D narration draft exceeded the word limit (159 words).'
    })
  })
  it('rejects stale cancellation and only exports the exact published result', async () => {
    const f = fixture()
    await expect(f.call('cancel', { expectedStartedAt: 1 })).rejects.toThrow(/changed/)
    expect(f.cancelObserved).toHaveBeenCalledWith(expect.objectContaining({ branchId: 'b' }), 1)
    await expect(f.call('export', { filmId: 'old', format: 'html' })).rejects.toThrow(/available/)
    expect(f.capture).toHaveBeenCalledOnce()
  })
  it('keeps the captured publication readable while the owner replaces it', async () => {
    const access = createFilmFileAccess()
    const f = fixture(access)
    const reading = Promise.withResolvers<void>()
    const replaced = Promise.withResolvers<void>()
    const directory = await mkdtemp(join(tmpdir(), 'session-film-retire-'))
    const path = join(directory, 'player.html')
    const publication = {
      id: 'f',
      title: 'Original',
      duration: 1,
      playerPath: path,
      sourcePath: ''
    }
    const remove = async (): Promise<boolean> => {
      await rm(path)
      return true
    }
    await writeFile(path, '<title>Original</title>')
    try {
      f.status.mockImplementationOnce(async () => {
        reading.resolve()
        await replaced.promise
        return { result: publication }
      })
      const pending = f.call('export', { format: 'html', filmId: 'f' })
      await reading.promise
      f.status.mockResolvedValue({ result: { ...publication, id: 'replacement' } })
      expect(await access.retire(remove)).toBe(false)
      replaced.resolve()
      const exported = await pending
      if (!('dispose' in exported)) throw new Error('expected a staged publication')
      try {
        expect(await access.retire(remove)).toBe(true)
        expect(await readFile(exported.path, 'utf8')).toBe('<title>Original</title>')
        await expect(f.call('export', { format: 'html', filmId: 'f' })).rejects.toMatchObject({
          code: 'film_not_found'
        })
      } finally {
        await exported.dispose()
      }
    } finally {
      replaced.resolve()
      await rm(directory, { recursive: true, force: true })
    }
  })
  it('delivers standalone HTML and disposes the staged file', async () => {
    const f = fixture()
    const dir = await mkdtemp(join(tmpdir(), 'session-film-test-'))
    try {
      const html = '<meta name="open-science-research-video" content="1"><title>Film</title>'
      const playerPath = join(dir, 'film.html')
      await writeFile(playerPath, html)
      f.status.mockResolvedValue({
        result: { id: 'f', title: 'Demo', duration: 1, playerPath, sourcePath: '' }
      })
      const output = await f.call('export', { filmId: 'f', format: 'html' })
      if (!('dispose' in output)) throw new Error('expected file')
      try {
        expect(await readFile(output.path, 'utf8')).toBe(html)
      } finally {
        await output.dispose()
      }
      await expect(readFile(output.path)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
