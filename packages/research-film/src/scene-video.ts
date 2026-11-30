import { sceneSoundCue, closingKeySounds, mixSceneEffects } from './scene-sound.js'
import { adaptNativeScene } from './scene-adapter.js'
import { readFile, mkdir, writeFile, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { zipSync } from 'fflate'
import { z } from 'zod'
import { encodeVideoWav, type SpeechSynthesizer } from './narration.js'
import { decodeWav } from './remote-speech.js'
import { researchFilmResources } from './resources.js'
import type { ResearchVideoStep } from './progress.js'
import { assertResearchVideoPlayerSize } from './source.js'

export const SCENE_VIDEO_ALIGNMENT_ENGINE = 'kokoro-token-frames-v1'
export const SCENE_VIDEO_AUTHORING_PROMPT = `Author a branded Open-Science 3D scene video as strict JSON. Return title, titleLines (the title broken into one or two lines), series, duration in seconds, shots, layerDefaults, and narration. Omit optional theme and cameraTracks when unused. Write for a viewer of the scientific scene. Open with the research question or the subject on screen. Narrate visible observations, actions, and their scientific limits. Omit implementation notes, HTML metadata, camera instructions, and publication or debugging history from all viewer-facing prose. Ground the geometry, camera, and narration in the selected Session messages. Follow the requested route in order. When the source switches content at fixed scene times, keep each visible action inside its source window in authored seconds. Narration can extend playback independently. Give each requested stop a shot that shows its subject, including camera-only stops with no changing layer. Hold long enough to see what the narration describes before travelling on. Choose additional shots from the distinct research observations, actions and outcomes. Name each shot for the actual subject or action. The example illustrates the JSON shape; vary shot count and timing with the evidence. Every narration cue needs an absolute at and text. Each shot has an absolute at, title, and treatment (open, middle, close). For a walkthrough, connect shots with one named cameraTrack referencing cameraTracks[name], an array of absolute-time poses with at, eye, aim and fov. Follow the actual aisles with intermediate waypoints, turn toward each exhibit during the approach and ease into its detail view. For each transfer between exhibits, split the timeline into a departure shot that fades the panel closed before the camera moves, a travel shot with the panel held closed, and an arrival shot that opens it only once the camera settles. Each layer can have only one ramp per shot. Check the layer value at every travel waypoint: the room and its landmarks must be visible throughout the move. For standalone shots use start and finish poses. A pose has eye and aim (three numbers each) and fov in degrees. Target the origin unless the evidence specifies otherwise. For the opening allow enough horizontal shift for the title. Use only numeric layers listed under source.scene.layers. Animate a layer in shot.layers with [fromSecond,toSecond,fromValue,toValue], and carry its end value into later shots. Show the observed transition on screen. Move the camera closer to the subject for the middle shot, then pull back. Use the layer name exactly as supplied. Keep each body cue under 12 words. Time each action to its spoken cue and hold its visible result for the explanation. Leave enough room for each spoken line to finish. End with a short signoff cue with role signoff, text "Science, Open to All". Keep closing and signoff in the last shot. Do not return markdown fences or commentary.`

export const SCENE_WORLD_PROMPT = `Build a scientific schematic of the findings in the supplied Session. Return strict JSON with a single world array of 3D primitives. Each primitive has kind (sphere, ring, disc, or line), center [x,y,z], radius, axis [x,y,z], color (six-digit hex), and optional short label. For a line, axis is the offset from center to its endpoint. For a ring or disc it is the plane normal. Translate each distinct subject in the research into its own appropriately sized primitive. Honor positions, plane normals, relative sizes, quantities and colors explicitly given in the messages. Use small spheres for small markers. A disc represents a filled plane and a ring represents a circular path. Compose distinct elements around the origin within two units, use camera distances of 4 to 8 units and 38-degree fov. Show relationships described in the research. Mark schematic geometry as illustrative where appropriate. Never invent measured results. Use the colors and proportions of real evidence. Use the supplied tour as the timeline. For a change of position supported by the research, add motion: {from, to, offset:[dx,dy,dz]} to the affected primitive. Times are absolute seconds on the tour. The primitive starts at center, moves during that interval, and stays at center + offset. Line up the movement with the corresponding spoken action. Explicitly set motion to null for a stationary object. For an action such as lifting, translating or approaching, identify which subject changes position, and give that subject a nonzero offset in the direction described by the evidence. A label alone cannot show the action. Check every named feature against the Session before returning the scene.`
export const sceneWorldSchema = z.object({
  world: z
    .array(
      z
        .object({
          kind: z.enum(['sphere', 'ring', 'disc', 'line']),
          center: z.tuple([z.number(), z.number(), z.number()]),
          axis: z.tuple([z.number(), z.number(), z.number()]),
          radius: z.number().nonnegative().max(100),
          color: z.string().regex(/^#[0-9a-f]{6}$/iu),
          motion: z
            .object({
              from: z.number(),
              to: z.number(),
              offset: z.tuple([z.number(), z.number(), z.number()])
            })
            .transform((m) => (m.offset.every((value) => value === 0) ? null : m))
            .refine(
              (m) => !m || (m.from >= 0 && m.to > m.from),
              'Motion must start within the tour and end after it starts'
            )
            .nullish(),
          label: z.string().max(60).optional()
        })
        .refine((item) => item.kind === 'line' || item.radius > 0, 'Use a positive surface radius')
        .refine(
          (item) => item.kind === 'sphere' || Math.hypot(...item.axis) > 0,
          'Use a nonzero direction'
        )
    )
    .min(1)
    .max(100)
})

const poseSchema = z.object({
  eye: z.array(z.number()).length(3),
  aim: z.array(z.number()).length(3),
  fov: z.number().positive(),
  shift: z.number().optional()
})

const sceneNarrationSchema = z.object({
  at: z.number().nonnegative(),
  text: z.string().min(1).optional(),
  captionLines: z.array(z.string()).optional(),
  role: z.enum(['body', 'signoff']).optional()
})

export const sceneVideoTourSchema = z
  .object({
    title: z.string().min(1).max(200),
    titleLines: z.array(z.string()).min(1).max(4),
    series: z.string().min(1).max(100),
    duration: z.number().positive().max(600),
    soundCues: z.array(sceneSoundCue).max(128).optional(),
    backgroundMusic: z.enum(['Umbra', 'Phase Relay']).optional(),
    theme: z
      .object({
        sceneColor: z.string().regex(/^#[0-9a-f]{6}$/i),
        mode: z.enum(['auto', 'light', 'dark']).optional()
      })
      .optional(),
    narration: z.array(sceneNarrationSchema).min(1),
    shots: z
      .array(
        z
          .object({
            at: z.number().nonnegative(),
            title: z.string().min(1).max(160),
            treatment: z.enum(['open', 'middle', 'close']).optional(),
            cameraTrack: z.string().optional(),
            exhibit: z.string().max(100).optional(),
            demonstrate: z.boolean().optional(),
            productionCreditAt: z.number().nonnegative().optional(),
            start: poseSchema.optional(),
            finish: poseSchema.optional()
          })
          .passthrough()
      )
      .min(1),
    cameraTracks: z
      .record(z.string(), z.array(poseSchema.extend({ at: z.number().nonnegative() })).min(2))
      .optional(),
    layerDefaults: z.record(z.string(), z.number()).optional()
  })
  .passthrough()

export type SceneVideoTour = z.infer<typeof sceneVideoTourSchema>
export type SceneVideoWord = [word: string, start: number, end: number]

export function parseSceneVideoTour(value: unknown): SceneVideoTour {
  const parsed = sceneVideoTourSchema.parse(value)
  const tour = {
    ...parsed,
    narration: parsed.narration.map((cue) => {
      const text = cue.text ?? (cue.role === 'signoff' ? 'Science, Open to All' : undefined)
      if (!text) throw new Error('Scene narration text is missing.')
      return { ...cue, text }
    })
  }
  if (tour.shots[0]?.at !== 0) throw new Error('Scene video shots must start at zero.')
  if (
    tour.shots.some(
      (shot, index) => shot.at >= tour.duration || (index && shot.at <= tour.shots[index - 1]!.at)
    )
  )
    throw new Error('Scene video shot times must increase before the tour end.')
  if (tour.narration.some((cue) => cue.at >= tour.duration))
    throw new Error('Place each narration cue before the end of the tour.')
  if (tour.narration.some((line, index) => index && line.at <= tour.narration[index - 1]!.at))
    throw new Error('Scene video narration times must increase.')
  if (
    tour.narration.some(
      (cue, i) =>
        cue.role === 'signoff' &&
        (i !== tour.narration.length - 1 || cue.text !== 'Science, Open to All')
    )
  )
    throw new Error(
      'Use role body for scientific narration. Only the last cue can be a signoff reading "Science, Open to All".'
    )
  if (!tour.narration.some((cue) => cue.role !== 'signoff'))
    throw new Error('A scene film needs spoken scientific content.')
  for (const [name, keys] of Object.entries(tour.cameraTracks ?? {})) {
    if (keys.some((key, i) => key.at > tour.duration || (i > 0 && key.at <= keys[i - 1]!.at)))
      throw new Error(
        `Camera track "${name}" keyframe times must increase within the tour duration.`
      )
  }
  for (const shot of tour.shots) {
    if (
      shot.productionCreditAt !== undefined &&
      (shot !== tour.shots.at(-1) ||
        shot.treatment !== 'close' ||
        shot.productionCreditAt < shot.at ||
        shot.productionCreditAt >= tour.duration)
    )
      throw new Error('Place the production credit within the closing shot.')
    if (
      shot.cameraTrack
        ? !Object.hasOwn(tour.cameraTracks ?? {}, shot.cameraTrack)
        : !shot.start || !shot.finish
    )
      throw new Error('Each scene shot needs a valid camera track or start and finish poses.')
  }
  return tour
}

async function alignWords(
  text: string,
  duration: number,
  at: number,
  synthesizer: SpeechSynthesizer
): Promise<SceneVideoWord[]> {
  const words = text.trim().split(/\s+/u)
  const measure = (part: string): Promise<number> =>
    synthesizer.measureDuration?.(part) ??
    synthesizer.synthesize(part).then((audio) => audio.samples.length / audio.sampleRate)
  const edges = [at]
  for (let i = 1; i < words.length; i++) {
    const prefix = await measure(words.slice(0, i).join(' '))
    const suffix = await measure(words.slice(i).join(' '))
    edges.push(
      Math.min(at + duration, Math.max(edges[i - 1]!, at + (prefix + duration - suffix) / 2))
    )
  }
  edges.push(at + duration)
  return words.map((word, i) => [word, edges[i]!, edges[i + 1]!])
}

function splitCaptionLines(
  cue: SceneVideoTour['narration'][number],
  text: string,
  words: SceneVideoWord[]
): SceneVideoWord[][] {
  const lines = cue.captionLines?.map((line) => line.trim().split(/\s+/u).filter(Boolean))
  if (!lines?.length) {
    const phrases: SceneVideoWord[][] = []
    let phrase: SceneVideoWord[] = []
    let length = 0
    for (const word of words) {
      if (phrase.length && length + word[0].length > 52) {
        phrases.push(phrase)
        phrase = []
        length = 0
      }
      phrase.push(word)
      length += word[0].length + 1
    }
    phrases.push(phrase)
    return phrases
  }
  if (
    lines.flat().length !== words.length ||
    lines.flat().some((word, index) => word !== words[index]?.[0])
  )
    throw new Error(`Scene caption lines do not match narration: ${text}`)
  let cursor = 0
  return lines.map((line) => {
    const result = words.slice(cursor, cursor + line.length)
    cursor += line.length
    return result
  })
}

type SceneClock = [authored: number, playback: number][]
function playbackTime(clock: SceneClock, at: number): number {
  const index = clock.findIndex(([time]) => time > at)
  const [x, y] = (index < 0 ? clock.at(-1) : clock[index - 1]) ?? [0, 0]
  if (index < 0) return y + at - x
  const [next, end] = clock[index]!
  return y + ((at - x) / (next - x)) * (end - y)
}

type ClosingSchedule = {
  creditAt: number
  start: number
  brandAt: number
  end: number
  authoredEnd: number
  address: { at: number; enterAt: number; keys: number[] }
}

// These lengths come from the two packaged 24 kHz Kokoro recordings.
function closingSchedule(tour: SceneVideoTour, clock: SceneClock): ClosingSchedule | undefined {
  const cue = tour.narration.at(-1),
    shot = tour.shots.at(-1)
  if (cue?.role !== 'signoff' || shot?.treatment !== 'close') return undefined
  const creditAt = playbackTime(
    clock,
    typeof shot.productionCreditAt === 'number' ? shot.productionCreditAt : cue.at
  )
  const start = Math.max(playbackTime(clock, cue.at), creditAt + 3.642583 + 0.14)
  return {
    creditAt,
    start,
    brandAt: start + 1.454,
    end: start + 4.4,
    authoredEnd: tour.duration,
    address: {
      at: 1.61,
      enterAt: 0.99,
      keys: Array.from('aipoch.com/open-science', (_, i) => i * 0.044)
    }
  }
}

async function packagedAudio(name: string): Promise<ReturnType<typeof decodeWav>> {
  return decodeWav(
    await readFile(join(researchFilmResources().sceneDirectory, 'audio', name + '.wav'))
  )
}

export async function prepareSceneVideoNarration(options: {
  tour: SceneVideoTour
  synthesizer: SpeechSynthesizer
  outputDirectory: string
  signal: AbortSignal
  onProgress?: (progress: ResearchVideoStep) => void
}): Promise<{ mix: Buffer; captions: SceneVideoWord[][]; clock: SceneClock }> {
  await mkdir(options.outputDirectory, { recursive: false })
  const sampleRate = 24_000
  const clock: SceneClock = []
  const clips: { start: number; samples: Float32Array }[] = []
  let delay = 0
  const captions: SceneVideoWord[][] = []
  try {
    for (const [index, cue] of options.tour.narration.entries()) {
      options.signal.throwIfAborted()
      const text = cue.text ?? (cue.role === 'signoff' ? 'Science, Open to All' : undefined)
      if (!text) throw new Error('Scene narration text is missing.')
      const branded = cue.role === 'signoff' && closingSchedule(options.tour, clock)
      const audio: Awaited<ReturnType<SpeechSynthesizer['synthesize']>> = branded
        ? await packagedAudio('closing-voice')
        : await options.synthesizer.synthesize(text)
      if (!Number.isSafeInteger(audio.sampleRate) || audio.sampleRate <= 0 || !audio.samples.length)
        throw new Error('Scene narration returned an unsupported audio format.')
      const duration = audio.samples.length / audio.sampleRate
      if (duration > 600)
        throw new Error('Spoken narration exceeds the ten-minute scene film limit.')
      let samples = audio.samples
      if (audio.sampleRate !== sampleRate) {
        samples = new Float32Array(Math.max(1, Math.round(duration * sampleRate)))
        for (let i = 0; i < samples.length; i++) {
          const position = Math.min(audio.samples.length - 1, (i * audio.sampleRate) / sampleRate)
          const left = Math.floor(position)
          const right = Math.min(left + 1, audio.samples.length - 1)
          samples[i] =
            audio.samples[left]! +
            (position - left) * (audio.samples[right]! - audio.samples[left]!)
        }
      }
      const at = cue.at + delay
      if (!branded) {
        const next = options.tour.narration[index + 1]?.at ?? options.tour.duration
        const overrun = at + duration - (next + delay)
        if (overrun > 0) {
          if (clock.at(-1)?.[0] !== cue.at) clock.push([cue.at, at])
          delay += overrun
          if (options.tour.duration + delay > 600)
            throw new Error('Spoken narration exceeds the ten-minute scene film limit.')
          clock.push([next, next + delay])
        }
        const words: SceneVideoWord[] = audio.wordEdges
          ? text
              .trim()
              .split(/\s+/u)
              .map((word, i) => [word, at + audio.wordEdges![i]!, at + audio.wordEdges![i + 1]!])
          : await alignWords(text, duration, at, options.synthesizer)
        captions.push(...splitCaptionLines(cue, text, words))
      }
      clips.push({ start: branded ? branded.start : at, samples })
      await writeFile(
        join(options.outputDirectory, `cue-${index}.wav`),
        encodeVideoWav(samples, sampleRate),
        {
          flag: 'wx',
          signal: options.signal
        }
      )
      options.onProgress?.({
        phase: 'voice',
        completed: index + 1,
        total: options.tour.narration.length
      })
    }
    const ending = closingSchedule(options.tour, clock)
    const duration = Math.max(options.tour.duration + delay, ending?.end ?? 0)
    if (duration > 600) throw new Error('The complete scene film exceeds ten minutes.')
    const mix = new Float32Array(Math.ceil(duration * sampleRate))
    for (const { start, samples } of clips) mix.set(samples, Math.round(start * sampleRate))
    if (ending) {
      const credit = await packagedAudio('production-credit')
      const offset = Math.round(ending.creditAt * sampleRate)
      for (let i = 0; i < credit.samples.length; i++) mix[offset + i] += credit.samples[i]!
    }
    const bed = await packagedAudio(options.tour.backgroundMusic ?? 'Umbra')
    let activity = 0
    for (let i = 0; i < mix.length; i++) {
      activity = Math.max(Math.min(1, Math.abs(mix[i]!) * 12), activity * 0.9998)
      const fade = Math.min(1, i / (sampleRate * 0.035), (mix.length - i) / (sampleRate * 0.9))
      mix[i] += bed.samples[i % bed.samples.length]! * 10 ** ((-12.5 - 5 * activity) / 20) * fade
    }
    const cues = (options.tour.soundCues ?? []).map((cue) => ({
      ...cue,
      from: playbackTime(clock, cue.from),
      to: playbackTime(clock, cue.to),
      crest: cue.crest === undefined ? undefined : playbackTime(clock, cue.crest)
    }))
    const effects = ending ? [...cues, ...closingKeySounds(ending)] : cues
    const soundtrack = effects.length ? mixSceneEffects(mix, effects, sampleRate) : mix
    let peak = 0
    for (const value of soundtrack) peak = Math.max(peak, Math.abs(value))
    if (peak > 0.92)
      for (let i = 0; i < soundtrack.length; i++) soundtrack[i] = (soundtrack[i]! * 0.92) / peak
    await writeFile(join(options.outputDirectory, 'captions.json'), JSON.stringify(captions), {
      flag: 'wx',
      signal: options.signal
    })
    return { mix: encodeVideoWav(soundtrack, sampleRate, effects.length ? 2 : 1), captions, clock }
  } catch (error) {
    await rm(options.outputDirectory, { recursive: true, force: true })
    throw error
  }
}

function dataUrl(name: string, bytes: Buffer): string {
  const mime = name.endsWith('.svg')
    ? 'image/svg+xml'
    : name.endsWith('.woff2')
      ? 'font/woff2'
      : name.endsWith('.wav')
        ? 'audio/wav'
        : 'application/octet-stream'
  return `data:${mime};base64,${bytes.toString('base64')}`
}

function json(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c')
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }
    return entities[character]!
  })
}

async function injectSceneBridge(scene: string): Promise<string> {
  if (['tour-frame', 'tour-ready', 'tour-painted'].every((message) => scene.includes(message)))
    return scene
  if (/\battachSceneTour\s*\(\s*\{/u.test(scene)) {
    const runtime = await readFile(
      join(researchFilmResources().sceneDirectory, 'scene_bridge.js'),
      'utf8'
    )
    const script = '<script>' + runtime + '</script>'
    return /<head(?:\s[^>]*)?>/iu.test(scene)
      ? scene.replace(/<head(?:\s[^>]*)?>/iu, (head) => head + script)
      : script + scene
  }
  const nativeScene = await adaptNativeScene(scene)
  if (nativeScene) return nativeScene
  const layers = Array.from(
    scene.matchAll(/^let\s+([A-Za-z_$][\w$]*)\s*=\s*[01]\s*;/gmu),
    ([, name]) =>
      `if (typeof ${name} === "number" && Number.isFinite(frame.values?.[${JSON.stringify(name)}])) ${name}=frame.values[${JSON.stringify(name)}];`
  ).join('\n')
  const bridge = `<style>button{display:none}</style>
<script>
(() => {
  const canvas = document.querySelector('canvas')
  const send = (message) => parent.postMessage(message, '*')
  const repaint = (frame = {}) => {
    try {
      if (typeof draw !== 'function') throw Error('The scene requires a tour-frame adapter.')
      ${layers}
      draw(frame.time ?? 0, frame.pose)
      send({ kind: 'tour-painted', seq: frame.seq, points: {} })
    } catch (error) {
      send({ kind: 'tour-error', text: String(error) })
    }
  }
  if (!canvas) {
    send({ kind: 'tour-error', text: 'The scene has no canvas.' })
    return
  }
  window.addEventListener('message', (event) => {
    if (event.source === parent && event.data?.kind === 'tour-frame') repaint(event.data)
  })
  send({ kind: 'tour-ready' })
})()
</script>`
  const adapted = scene.replace(/<\/body>|<\/html>\s*$/iu, (closing) => `${bridge}${closing}`)
  return adapted === scene ? `${scene}${bridge}` : adapted
}

export async function buildSceneVideoPlayer(options: {
  tourPath: string
  clock?: SceneClock
  scenePath: string
  session?: import('./source.js').ResearchVideoSessionSource
  mix: Buffer
  captions: SceneVideoWord[][]
  outputDirectory: string
  signal?: AbortSignal
}): Promise<{ playerPath: string; sourcePath: string; duration: number; preparationMs: number }> {
  const started = performance.now()
  const tour = parseSceneVideoTour(JSON.parse(await readFile(options.tourPath, 'utf8')))
  const resources = researchFilmResources().sceneDirectory
  const [template, player, rawScene, font, logo, sessionCss, workspaceCss, workspaceTemplate] =
    await Promise.all([
      readFile(join(resources, 'player/walk.html'), 'utf8'),
      readFile(join(resources, 'player/player.js'), 'utf8'),
      readFile(options.scenePath, 'utf8'),
      readFile(join(resources, 'brand/Inter.woff2')),
      readFile(join(resources, 'brand/Open-Science.svg')),
      readFile(join(resources, 'player/session.css'), 'utf8'),
      readFile(join(resources, 'player/native/workspace.css'), 'utf8'),
      readFile(join(resources, 'player/session.html'), 'utf8')
    ])
  const scene = await injectSceneBridge(rawScene)
  options.signal?.throwIfAborted()
  const mode = tour.theme?.mode === 'dark' ? 'dark' : 'light'
  const closingLogo = logo
    .toString()
    .replace('<svg ', '<svg id="closingLogo" role="img" aria-label="Open-Science" ')
  const filename = options.session?.scene?.filename ?? basename(options.scenePath)
  const tokens: Record<string, string> = {
    PROJECT: options.session?.project ?? '',
    SESSION: options.session?.sessionTitle ?? tour.title,
    FILE: filename,
    STEM: filename.replace(/\.[^.]+$/u, ''),
    EXT: filename.match(/\.[^.]+$/u)?.[0] ?? '',
    VERSION: options.session?.scene?.versionNumber ? 'v' + options.session.scene.versionNumber : '',
    NUMBER: String(options.session?.sessionNumber ?? '')
  }
  const workspace = workspaceTemplate
    .replace('v@@VERSION@@', '@@VERSION@@')
    .replace(/@@(\w+)@@/gu, (_, key: string) => escapeHtml(tokens[key] ?? ''))
    .replace('__SCENE_BACKDROP__', () => escapeHtml(tour.theme?.sceneColor ?? '#f4f4f4'))
    .replace('/* RELEASE CSS */', () => workspaceCss)
    .replace('<!-- NATIVE REPLY -->', () =>
      escapeHtml(
        options.session?.messages
          .filter((m) => m.role !== 'user')
          .at(-1)
          ?.md.split(/\n## /u)[0] ?? ''
      )
    )
    .replace(
      '<!-- LIVE FRAME -->',
      '<iframe id="world" title="Live 3D scene" sandbox="allow-scripts"></iframe>'
    )
  const clock = options.clock ?? []
  const ending = closingSchedule(tour, clock)
  const duration = Math.max(playbackTime(clock, tour.duration), ending?.end ?? 0)
  const page = template
    .replaceAll('__BUILD_NAME__', () => escapeHtml(tour.title))
    .replaceAll('__SITE_URL__', 'https://aipoch.com/open-science')
    .replaceAll('__COLOR_MODE__', mode)
    .replaceAll('__OPENING_BG__', mode === 'dark' ? '#20252b' : '#f2f4f5')
    .replaceAll('__CLOSING_BG__', mode === 'dark' ? '#292f36' : '#e3e8e9')
    .replaceAll('__INTER__', dataUrl('Inter.woff2', font))
    .replace('/* SESSION STYLE */', sessionCss)
    .replace('/* WALK_PLAYER */', () => player)
    .replace(
      '<!-- SCENE SURFACE -->',
      '<div id="sessionPlane"><iframe id="workspace" title="Open-Science session workspace" tabindex="-1"></iframe></div>'
    )
    .replace(
      '<!-- OPENING WORKSPACE -->',
      '<div id="openingSession"><iframe id="openingWorkspace" tabindex="-1" sandbox="allow-same-origin"></iframe></div>'
    )
    .replace('<!-- CLOSING SIGNATURE -->', closingLogo)
  const payload = {
    tour: { ...tour, theme: undefined },
    duration,
    clock,
    captions: options.captions,
    signoff: 'Science, Open to All',
    scene,
    audio: dataUrl('mix.wav', options.mix),
    workspace,
    ending
  }
  const html = page.replace('/* TOUR_PACKAGE */', () => json(payload))

  const bytes = Buffer.from(html)
  assertResearchVideoPlayerSize(bytes.length)
  await mkdir(options.outputDirectory, { recursive: false })
  const playerPath = join(options.outputDirectory, 'player.html')
  const sourcePath = join(options.outputDirectory, 'sources.zip')
  try {
    await writeFile(playerPath, bytes, { flag: 'wx', signal: options.signal })
    const sourceFiles: Record<string, Uint8Array> = {
      'tour.json': Buffer.from(JSON.stringify(tour)),
      ...(options.session && {
        'scene-source.json': Buffer.from(
          JSON.stringify({
            provenance: options.session.provenance,
            source: options.session.scene ?? 'schematic'
          })
        )
      }),
      ...(clock.length ? { 'scene-clock.json': Buffer.from(JSON.stringify(clock)) } : {}),
      'scene.html': Buffer.from(scene),
      'captions.json': Buffer.from(JSON.stringify(options.captions)),
      'mix.wav': options.mix
    }
    await writeFile(sourcePath, Buffer.from(zipSync(sourceFiles)), {
      flag: 'wx',
      signal: options.signal
    })
  } catch (error) {
    await rm(options.outputDirectory, { recursive: true, force: true })
    throw error
  }
  return {
    playerPath,
    sourcePath,
    duration,
    preparationMs: performance.now() - started
  }
}
