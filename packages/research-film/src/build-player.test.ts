import { assertResearchVideoPlayerSize } from './source.js'
import { researchFilmResources } from './resources.js'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, readFile, mkdir, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { unzipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import { buildResearchVideoPlayer, readVideoSourceFile } from './build-player.js'
import type { VideoPanel, VideoSpec } from './timeline.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function playerFixture(panels: VideoPanel[]): Promise<{
  root: string
  spec: VideoSpec & { title: string; session: string }
  options: Parameters<typeof buildResearchVideoPlayer>[0]
}> {
  const root = await mkdtemp(join(tmpdir(), 'research-video-'))
  roots.push(root)
  await mkdir(join(root, 'voice'))
  const spec = {
    title: 'Evidence',
    session: 'session.json',
    scenes: [
      {
        id: 's',
        msg: 0,
        lines: [{ caption: 'Evidence.' }],
        panels
      }
    ]
  }
  await writeFile(join(root, 'video.json'), JSON.stringify(spec))
  await writeFile(join(root, 'session.json'), JSON.stringify({ messages: [{ md: 'Evidence.' }] }))
  await writeFile(
    join(root, 'voice', 'timings.json'),
    JSON.stringify({ say: { s_0: 'Evidence.' }, lines: { s_0: 1 } })
  )
  await writeFile(join(root, 'voice', 'word-times.json'), JSON.stringify({ s_0: [[0, 1]] }))
  await writeFile(join(root, 'voice', 's_0.wav'), Buffer.from('test audio'))
  await writeFile(join(root, 'mix.wav'), Buffer.from('test audio'))
  const engineDirectory = join(researchFilmResources().stageDirectory, '')
  const options = {
    specPath: join(root, 'video.json'),
    voiceDirectory: join(root, 'voice'),
    engineDirectory,
    outputDirectory: join(root, 'output')
  }
  return { root, spec, options }
}

describe('research video source boundaries', () => {
  it('declares the spoken language rather than the subtitle language', async () => {
    const { root, spec, options } = await playerFixture([])
    const caption = 'Le niveau augmente.'
    spec.scenes[0].lines = [{ caption, auxCaption: 'The level rises.' }]
    await writeFile(options.specPath, JSON.stringify(spec))
    await writeFile(
      join(root, 'voice/timings.json'),
      JSON.stringify({ say: { s_0: caption }, lines: { s_0: 1 } })
    )
    await writeFile(join(root, 'voice/word-times.json'), JSON.stringify({ s_0: [] }))
    const result = await buildResearchVideoPlayer({
      ...options,
      languagePlan: { spoken: 'fr', auxiliary: 'en' }
    })
    const html = await readFile(result.playerPath, 'utf8')
    expect(html.slice(0, 128)).toMatch(
      /^<!doctype html><!--open-science-film-language:fr:en--><html lang="fr">/
    )
  })

  it('accepts the player byte limit and reports how to reduce an oversized film', () => {
    const limit = 200 * 1024 * 1024
    expect(() => assertResearchVideoPlayerSize(limit)).not.toThrow()
    expect(() => assertResearchVideoPlayerSize(limit + 1)).toThrow(
      'Shorten it or use smaller media.'
    )
  })

  it.each([false, true])(
    'embeds complete CSV tables only for explicit animation inputs (dynamic: %s)',
    async (dynamic) => {
      const { root, spec, options } = await playerFixture([
        {
          type: 'line_chart',
          csv: 'data.csv',
          x: 'day',
          series: [{ y: 'height', scale: 2 }],
          where: { group: 'selected' }
        },
        ...(dynamic ? [{ type: 'animation', script: 'draw.js', data: ['data.csv'] }] : [])
      ])
      const csv =
        'day,height,group,note\n1,4,selected,private-cell\n2,789123,excluded,other\n3,7,selected,more\n'
      await mkdir(join(root, 'files'))
      await writeFile(join(root, 'files', 'data.csv'), csv)
      await writeFile(join(root, 'draw.js'), 'k.ctx.fillRect(0,0,1,1)')
      const result = await buildResearchVideoPlayer(options)
      const html = await readFile(result.playerPath, 'utf8')
      expect(html).toContain('"x":[1,3],"ys":[[8,14]]')
      expect(html.includes('private-cell')).toBe(dynamic)
      expect(html.includes('789123')).toBe(dynamic)
      expect(html).not.toContain('"where":{"group":"selected"}')
      const zip = unzipSync(await readFile(result.sourcePath))
      expect(Buffer.from(zip['files/data.csv']).toString()).toBe(csv)
      expect(JSON.parse(Buffer.from(zip['video.json']).toString())).toEqual(spec)
    }
  )

  it('preserves engine and source bytes, and rejects source names that overwrite generated files', async () => {
    const { root, spec, options } = await playerFixture([{ type: 'title', text: 'Evidence' }])
    const drawing = JSON.stringify({ parts: [{ type: 'circle', r: 10 }] })
    await mkdir(join(root, 'subjects'))
    await writeFile(join(root, 'subjects', 'landmark.json'), drawing)
    const { engineDirectory } = options
    const result = await buildResearchVideoPlayer(options)
    const html = await readFile(result.playerPath, 'utf8')
    expect(html).toContain('"strokeOnlyOutlines":false')
    const domOptions: ConstructorParameters<typeof JSDOM>[1] = {
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.defineProperty(window.HTMLCanvasElement.prototype, 'getContext', {
          value: () => ({})
        })
        Object.defineProperty(window.document, 'fonts', { value: { ready: Promise.resolve() } })
        Object.defineProperty(window.HTMLImageElement.prototype, 'complete', { value: true })
      }
    }
    const player = new JSDOM(html, { ...domOptions, url: 'https://film.invalid/?render' })
    try {
      expect(player.window.document.documentElement.lang).toBe('en')
      expect(await player.window.__ready).toMatchObject({ duration: result.duration })
      const clock = new player.window.ResearchVideoPlaybackClock({ currentTime: 2 }, 5, () => {})
      expect(clock.time).toBe(2)
    } finally {
      player.window.close()
    }
    const preview = new JSDOM(html, { ...domOptions, url: 'https://film.invalid/?ar=16x9&t=0.5' })
    try {
      await preview.window.__ready
      const controls = preview.window.document.querySelector('#controls')!
      const position = controls.querySelector<HTMLInputElement>('input[type=range]')!
      const aspect = controls.querySelector<HTMLAnchorElement>('a')!
      expect(position.valueAsNumber).toBeCloseTo(0.5)
      expect(controls.querySelector('.mono')?.textContent).toBe('0.50')
      expect(aspect.getAttribute('href')).toBe('?ar=9x16&t=0.5')
      position.value = '0.8'
      position.dispatchEvent(new preview.window.Event('input'))
      expect(aspect.getAttribute('href')).toBe('?ar=9x16&t=0.8')
    } finally {
      preview.window.close()
    }
    const archive = unzipSync(await readFile(result.sourcePath))
    expect(Buffer.from(archive['engine/js/stage.js'])).toEqual(
      await readFile(join(engineDirectory, 'js/stage.js'))
    )
    expect(Buffer.from(archive['subjects/landmark.json']).toString()).toBe(drawing)
    expect(html).toContain(`"subjects":{"landmark":${drawing}}`)
    expect(Buffer.from(archive['video.json'])).toEqual(await readFile(options.specPath))
    expect(JSON.parse(Buffer.from(archive['manifest.json']).toString()).files).toContainEqual({
      path: 'engine/js/stage.js',
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/)
    })
    const appOptions = { ...options, outputDirectory: join(root, 'app-output') }
    await mkdir(join(root, 'libs'))
    const appBytes = Buffer.from('window.APP = { position(t) { return t * 2 } };')
    await writeFile(join(root, 'libs', 'app.js'), appBytes)
    await writeFile(options.specPath, JSON.stringify({ ...spec, libs: ['libs/app.js'] }))
    await expect(buildResearchVideoPlayer(appOptions)).rejects.toThrow('approval is required')
    await expect(
      buildResearchVideoPlayer({ ...appOptions, provenance: { sessionAppSha256: 'a'.repeat(64) } })
    ).rejects.toThrow('approved session app changed')
    const provenance = {
      kind: 'session-source-snapshot',
      sessionAppSha256: createHash('sha256').update(appBytes).digest('hex'),
      scriptScore: 0
    }
    const live = await buildResearchVideoPlayer({
      ...appOptions,
      provenance,
      languagePlan: { spoken: 'en' }
    })
    expect(await readFile(live.playerPath, 'utf8')).toContain('"strokeOnlyOutlines":true')
    const liveSources = unzipSync(await readFile(live.sourcePath))
    expect(Buffer.from(liveSources['libs/app.js'])).toEqual(appBytes)
    expect(JSON.parse(Buffer.from(liveSources['manifest.json']).toString()).provenance).toEqual(
      provenance
    )
    expect((await readFile(live.playerPath, 'utf8')).slice(0, 96)).toContain(
      '<!--open-science-film-card:0:live--><!--open-science-film-language:en:-->'
    )
    expect(await readFile(live.playerPath, 'utf8')).toContain('"scriptScore":0')
    await writeFile(options.specPath, JSON.stringify({ ...spec, session: 'engine/js/stage.js' }))
    await expect(buildResearchVideoPlayer(options)).rejects.toThrow(
      'conflicts with generated bundle files'
    )
  })
  it('reads contained files and rejects portable path escapes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'research-video-'))
    roots.push(root)
    await writeFile(join(root, 'data.json'), '{}')
    expect((await readVideoSourceFile(root, 'data.json')).toString()).toBe('{}')
    for (const name of [
      '../data.json',
      '/data.json',
      'C:/data.json',
      'sub\\data.json',
      'a/../data.json',
      './data.json'
    ]) {
      await expect(readVideoSourceFile(root, name)).rejects.toThrow('Invalid source path')
    }
  })
  it('rejects a symlink to a sibling source directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'research-video-'))
    roots.push(root)
    await mkdir(join(root, 'input'))
    await mkdir(join(root, 'outside'))
    await writeFile(join(root, 'outside', 'data.json'), '{}')
    await symlink(
      join(root, 'outside'),
      join(root, 'input', 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await expect(readVideoSourceFile(join(root, 'input'), 'linked/data.json')).rejects.toThrow(
      'escapes bundle'
    )
  })
})
