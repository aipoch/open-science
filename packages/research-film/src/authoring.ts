import {
  buildExhibitTour,
  sceneCover,
  SCENE_SERIES,
  SCENE_EXHIBIT_PROMPT
} from './scene-adapter.js'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import {
  parseResearchVideoScreenplay,
  RESEARCH_VIDEO_ANIMATION_PROMPT,
  RESEARCH_VIDEO_SCREENPLAY_PROMPT,
  applyExplanationStyle,
  type ResearchVideoScreenplay
} from './screenplay.js'
import {
  writeResearchVideoAnimations,
  researchVideoAnimationPlan,
  type ResearchVideoAnimationInput
} from './animation-authoring.js'
import { sceneExcerptRows } from './scene-session.js'
import type { ResearchVideoSessionSource } from './source.js'
import type { FilmVisualIssue } from './visual-review.js'
import type { VideoSpec } from './timeline.js'
import { researchFilmResources } from './resources.js'
import {
  checkFilmScript,
  FILM_SCRIPT_REVIEW_PROMPT,
  scoreFilmScript,
  type FilmNarration
} from './script-review.js'
import { parseReplayCase, REPLAY_AUTHORING_PROMPT, REPLAY_RUNTIME_VERSION } from './replay-case.js'
import {
  parseSceneVideoTour,
  SCENE_VIDEO_AUTHORING_PROMPT,
  SCENE_WORLD_PROMPT,
  sceneWorldSchema,
  type SceneVideoTour
} from './scene-video.js'
import {
  ResearchFilmDraftError,
  writeWithResearchFilmCorrection,
  type FilmAuthoringCheckpoint,
  type ResearchFilmCorrection as Correction
} from './authoring-correction.js'
import { assertEnglishVideoSpec } from './narration-language.js'

// Offer the schematic for explicit, affirmative English descriptions of this mechanism.
function describesRaisedGateReflection(text: string): boolean {
  return (
    /\b(?:waves?|crests?)\b/iu.test(text) &&
    /\b(?:gate|barrier)\b/iu.test(text) &&
    /\b(?:rais(?:e|ed|es|ing)|lift(?:ed|ing|s)?)\b/iu.test(text) &&
    /\breflect(?:s|ed|ion|ing)?\b/iu.test(text) &&
    /\bupstream\b/iu.test(text) &&
    !/\?|\b(?:no|not|never|without|may|might|could|hypothes\w*|if)\b/iu.test(text)
  )
}

export type ResearchFilmAuthor = {
  reviewScript?(
    source: ResearchVideoSessionSource,
    narration: FilmNarration,
    warnings: string[],
    signal: AbortSignal,
    correction?: Correction
  ): Promise<string>
  writeReplay?(
    source: ResearchVideoSessionSource,
    signal: AbortSignal,
    correction?: Correction
  ): Promise<string>
  writeSceneWorld?(
    source: ResearchVideoSessionSource,
    tour: SceneVideoTour,
    signal: AbortSignal,
    correction?: Correction
  ): Promise<string>
  writeSceneTour?(
    source: ResearchVideoSessionSource,
    signal: AbortSignal,
    correction?: Correction
  ): Promise<string>
  writeScreenplay(
    source: ResearchVideoSessionSource,
    signal: AbortSignal,
    correction?: Correction
  ): Promise<string>
  writeAnimation?(
    source: ResearchVideoSessionSource,
    input: ResearchVideoAnimationInput,
    signal: AbortSignal,
    correction?: Correction
  ): Promise<string>
}

/** The host selects the model and accounts for usage; prompts and authoring resources belong here. */
export function createResearchFilmAuthor(
  infer: (
    source: ResearchVideoSessionSource,
    systemPrompt: string,
    payload: unknown,
    signal: AbortSignal
  ) => Promise<string>
): ResearchFilmAuthor {
  const standard = (): Promise<string> =>
    readFile(join(researchFilmResources().authoringDirectory, 'SCRIPT.md'), 'utf8')
  return {
    reviewScript: async (source, narration, warnings, signal, correction) =>
      infer(
        source,
        FILM_SCRIPT_REVIEW_PROMPT + '\n\n' + (await standard()),
        { source, narration, warnings, correction },
        signal
      ),
    writeReplay: (source, signal, correction) =>
      infer(
        source,
        REPLAY_AUTHORING_PROMPT,
        {
          source: {
            ...source,
            messages: [],
            replay: source.replay && {
              ...source.replay,
              events: source.replay.events.map((event, index) => ({
                ...event,
                position: index + 1
              }))
            }
          },
          correction
        },
        signal
      ),
    writeSceneWorld: async (source, tour, signal, correction) => {
      const cue = tour.narration.findIndex(
        (line) => line.role !== 'signoff' && describesRaisedGateReflection(line.text ?? '')
      )
      const observations = source.messages
        .filter((m) => m.role === 'agent' || m.role === 'assistant')
        .flatMap((m) => m.md.split(/(?<=[.!?])\s+|\n/u))
        .filter(describesRaisedGateReflection)
      if (cue >= 0 && observations.length) {
        const choice = await infer(
          source,
          'Does a qualitative scene of a raised gate reflecting incoming water waves upstream accurately illustrate the narrated finding? Check the context for corrections, negations and discarded hypotheses. Return JSON with kind "wave-reflection" and evidence copied exactly from one supporting observation, or kind "geometry" for other subjects.',
          { source, tour, cue, observations, correction },
          signal
        )
        try {
          const selection = JSON.parse(choice.trim().replace(/^```json\s*([\s\S]*?)\s*```$/u, '$1'))
          if (selection?.kind === 'wave-reflection' && observations.includes(selection.evidence))
            return JSON.stringify({ kind: 'wave-reflection', evidence: selection.evidence, cue })
        } catch {
          // Use ordinary geometry if the optional representation selection is malformed.
        }
      }
      return infer(source, SCENE_WORLD_PROMPT, { source, tour, correction }, signal)
    },
    writeSceneTour: (source, signal, correction) => {
      if (source.scene?.exhibits?.length)
        return infer(source, SCENE_EXHIBIT_PROMPT, { source, correction }, signal)
      const cover = source.scene
        ? sceneCover(source.scene)
        : {
            title: source.sessionTitle,
            titleLines: [source.sessionTitle],
            series: SCENE_SERIES
          }
      return infer(
        source,
        SCENE_VIDEO_AUTHORING_PROMPT,
        {
          source,
          correction,
          formatExample: {
            ...cover,
            duration: 16,
            layerDefaults: Object.fromEntries(
              (source.scene?.layers ?? []).map((name) => [name, 0])
            ),
            cameraTracks: {
              subject: [
                { at: 0, eye: [5, 4, 6], aim: [0, 0, 0], fov: 42, shift: 0.19 },
                { at: 2.5, eye: [5, 4, 6], aim: [0, 0, 0], fov: 42, shift: 0.19 },
                { at: 4, eye: [3, 2, 4], aim: [0, 0, 0], fov: 40 },
                { at: 6, eye: [2, 1.8, 3.5], aim: [0, 0, 0], fov: 38 },
                { at: 8, eye: [2, 1.8, 3.5], aim: [0, 0, 0], fov: 38 },
                { at: 10, eye: [5, 4, 6], aim: [0, 0, 0], fov: 42 }
              ]
            },
            shots: [0, 2.5, 8].map((at, i) => ({
              at,
              title: [
                cover.title,
                source.scene?.layers?.join(' / ') || 'Observed result',
                'Return to the session'
              ][i],
              treatment: ['open', 'middle', 'close'][i],
              cameraTrack: 'subject',
              layers: Object.fromEntries(
                (source.scene?.layers ?? []).map((name) => [
                  name,
                  i === 1 ? [3, 3.8, 0, 1] : i === 2 ? 1 : 0
                ])
              )
            })),
            narration: [
              {
                at: 0.4,
                role: 'body',
                text: cover.title
              },
              {
                at: 3,
                role: 'body',
                text: 'Show the visible change as the selected feature moves into view.'
              },
              { at: 8.3, role: 'signoff', text: 'Science, Open to All' }
            ]
          }
        },
        signal
      )
    },
    writeScreenplay: async (source, signal, correction) =>
      infer(
        source,
        RESEARCH_VIDEO_SCREENPLAY_PROMPT + '\n\n' + (await standard()),
        correction ? { source, correction } : source,
        signal
      ),
    async writeAnimation(source, input, signal, correction) {
      const kit = await readFile(join(researchFilmResources().authoringDirectory, 'KIT.md'), 'utf8')
      signal.throwIfAborted()
      const scenes = input.spec.scenes.filter((scene) =>
        scene.panels.some((panel) =>
          input.shared
            ? Array.isArray(panel.use) && panel.use.includes(input.path)
            : panel.script === input.path
        )
      )
      const references = new Set(
        scenes.flatMap((scene) => [scene.msg, ...(Array.isArray(scene.cite) ? scene.cite : [])])
      )
      // File names need not equal Artifact IDs. Keep the evidence when a cite cannot be resolved.
      const unresolvedCitation = [...references].some(
        (reference) =>
          typeof reference === 'string' &&
          !source.messages.some(
            (message) => message.id === reference || message.artifactIds.includes(reference)
          )
      )
      const helpers = new Set(
        scenes.flatMap((scene) =>
          scene.panels.flatMap((panel) =>
            panel.script === input.path ||
            (input.shared && Array.isArray(panel.use) && panel.use.includes(input.path))
              ? Array.isArray(panel.use)
                ? panel.use
                : []
              : []
          )
        )
      )
      return infer(
        source,
        RESEARCH_VIDEO_ANIMATION_PROMPT + '\n\n' + kit,
        {
          source: {
            ...source,
            messages: source.messages.filter(
              (message) =>
                unresolvedCitation ||
                references.has(message.i) ||
                references.has(message.id) ||
                message.artifactIds.some((id) => references.has(id))
            )
          },
          ...input,
          spec: { ...input.spec, scenes },
          sharedFiles: Object.fromEntries(
            Object.entries(input.sharedFiles).filter(([path]) => helpers.has(path))
          ),
          correction
        },
        signal
      )
    }
  }
}

/** Author one frozen source, with one bounded correction and drained parallel animation requests. */
export async function authorResearchFilmSource(options: {
  source: ResearchVideoSessionSource
  directory: string
  author: ResearchFilmAuthor
  signal: AbortSignal
  checkpoint?: FilmAuthoringCheckpoint
  visualIssues?: FilmVisualIssue[]
  reviewedScripts?: ReadonlyMap<string, string>
  sceneTimingFeedback?: string
  drawSessionApp?: 'switch' | 'continue'
  onAnimations?: (completed: number, total: number) => void
}): Promise<{
  specPath: string
  title: string
  spec?: VideoSpec
  scriptScore?: number
  sceneTour?: SceneVideoTour
}> {
  const { source, directory, author, signal } = options
  signal.throwIfAborted()
  if (source.provenance.mode === 'operation-replay') {
    if (!author.writeReplay) throw new Error('Operation replay authoring is unavailable.')
    const spec = await writeWithResearchFilmCorrection(
      (correction) => author.writeReplay!(source, signal, correction),
      (output) => parseReplayCase(output, source),
      signal,
      options.checkpoint,
      `${REPLAY_RUNTIME_VERSION}:case`
    )
    const specPath = join(directory, 'video.json')
    await writeFile(specPath, JSON.stringify(spec), { flag: 'wx', mode: 0o600, signal })
    return { specPath, title: spec.title }
  }
  if (source.provenance.mode === 'scene-video') {
    if (!author.writeSceneTour) throw new Error('Scene video authoring is unavailable.')
    const tour = await writeWithResearchFilmCorrection(
      (correction) => author.writeSceneTour!(source, signal, correction),
      (output) => {
        const raw = JSON.parse(output.trim().replace(/^```json\s*([\s\S]*?)\s*```$/u, '$1'))
        const exhibits = source.scene?.exhibits
        const tour = parseSceneVideoTour(
          exhibits?.length
            ? buildExhibitTour(raw, exhibits, source.scene?.interaction, source)
            : raw,
          source.scene
        )
        if (!exhibits?.length && tour.excerpt) sceneExcerptRows(source, tour.excerpt)
        const closingShot = tour.shots.at(-1)
        const signoff = tour.narration.at(-1)
        if (
          closingShot?.treatment !== 'close' ||
          signoff?.role !== 'signoff' ||
          signoff.at < closingShot.at
        )
          throw new Error(
            'End the tour with a close shot and place the final signoff cue inside it.'
          )
        if (source.scene && tour.shots[0]?.treatment !== 'open')
          throw new Error(
            'Start the scene walkthrough with an open shot so the scene name is visible.'
          )
        if (source.scene && /[?？]\s*$/u.test(tour.narration[0]?.text ?? ''))
          throw new Error(
            'Introduce the 3D space and what the visitor sees or can try in a statement, then show its interactions.'
          )
        const spoken = tour.narration
          .map((cue) => cue.text ?? '')
          .join(' ')
          .trim()
        const words = spoken.split(/\s+/u).length
        if (words > (tour.extensionReason ? 120 : 100))
          throw new Error(
            `The draft has ${words} spoken words. Cut secondary stops and figures; aim for 85 words including signoff, keeping the scene introduction and its distinctive interactions.`
          )
        return tour
      },
      signal,
      options.checkpoint,
      'scene-video-tour-v4',
      options.sceneTimingFeedback
    )
    if (!source.scene) {
      const writeWorld = author.writeSceneWorld
      if (!writeWorld) throw new Error('Scene geometry authoring is unavailable.')
      const { world } = await writeWithResearchFilmCorrection(
        (correction) => writeWorld(source, tour, signal, correction),
        (output) => {
          const raw = JSON.parse(output.trim().replace(/^```json\s*([\s\S]*?)\s*```$/u, '$1'))
          if (raw?.kind === 'wave-reflection') {
            const line = tour.narration[raw.cue]
            if (
              !Number.isInteger(raw.cue) ||
              line?.role === 'signoff' ||
              !describesRaisedGateReflection(line?.text ?? '') ||
              typeof raw.evidence !== 'string' ||
              !describesRaisedGateReflection(raw.evidence) ||
              !source.messages.some(
                (m) => (m.role === 'assistant' || m.role === 'agent') && m.md.includes(raw.evidence)
              )
            )
              throw new Error(
                'The reflection scene needs a supported Session observation and matching narration cue.'
              )
            return { world: [{ kind: 'wave-reflection', at: line!.at }] }
          }
          const draft = sceneWorldSchema.parse(raw)
          if (draft.world.some((item) => item.motion && item.motion.to > tour.duration))
            throw new Error('Finish scene movements within the tour duration.')
          return draft
        },
        signal,
        options.checkpoint,
        options.sceneTimingFeedback ? 'scene-video-world-timed-v2' : 'scene-video-world-v2'
      )
      const template = await readFile(
        join(researchFilmResources().sceneDirectory, 'world.html'),
        'utf8'
      )
      await writeFile(
        join(directory, 'scene.html'),
        template.replace(/\/\*WORLD\*\/\s*\[\]/u, () =>
          JSON.stringify(world).replaceAll('<', '\\u003c')
        ),
        { flag: 'wx', mode: 0o600, signal }
      )
    }
    const specPath = join(directory, 'tour.json')
    await writeFile(specPath, JSON.stringify(tour), { flag: 'wx', mode: 0o600, signal })
    return { specPath, title: tour.title, sceneTour: tour }
  }
  const filesDirectory = join(directory, 'files')
  // Inspect host storage outside model correction. Only staged, portable asset names reach prompts.
  const entries = await readdir(filesDirectory, { recursive: true, withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    }
  )
  const stagedFiles = new Set(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) =>
        relative(filesDirectory, join(entry.parentPath, entry.name)).split(sep).join('/')
      )
  )
  const layoutIssues = options.visualIssues?.filter((issue) => !issue.script)
  const previous = layoutIssues?.length ? await options.checkpoint?.read('screenplay') : undefined
  // Layout repairs preserve narration outside the reported lines.
  const mergeRepair = (output: string): string => {
    if (!previous || !layoutIssues?.length) return output
    const parse = (
      raw: string
    ): {
      version?: number
      scenes: {
        id?: string
        panels: VideoSpec['scenes'][number]['panels']
        layout?: unknown
        highlight?: unknown
        lines: VideoSpec['scenes'][number]['lines']
      }[]
    } => JSON.parse(raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/u, '$1'))
    const original = parse(previous)
    const revised = parse(output)
    for (const [i, scene] of original.scenes.entries()) {
      if (!layoutIssues.some((issue) => issue.scene === (scene.id ?? `scene-${i + 1}`))) continue
      const replacement = scene.id
        ? revised.scenes.find((item) => item.id === scene.id)
        : revised.scenes[i]
      if (!replacement) throw new Error('Return the affected scene with its original id.')
      // Style 01 keeps the accepted v1 panel types and order, regardless of the author's profile.
      if (
        original.version === 1 &&
        (scene.panels.length !== replacement.panels.length ||
          scene.panels.some((p, index) => p.type !== replacement.panels[index]?.type))
      )
        throw new Error(
          'Keep the original panel types and order during a layout repair. Reflow the card or shorten its labels while preserving its evidence.'
        )
      scene.panels = replacement.panels
      for (const field of ['layout', 'highlight'] as const) scene[field] = replacement[field]
      for (const issue of layoutIssues)
        if (issue.scene === scene.id && issue.line !== undefined && replacement.lines[issue.line])
          scene.lines[issue.line] = replacement.lines[issue.line]
    }
    return JSON.stringify(original)
  }
  const writeSpec = async (feedback?: string): Promise<ResearchVideoScreenplay> => {
    return writeWithResearchFilmCorrection(
      (correction) => author.writeScreenplay(source, signal, correction),
      (output) => {
        const parsed = parseResearchVideoScreenplay(mergeRepair(output), source.messages.length)
        const lastScene = parsed.scenes.at(-1)!
        // Older illustration screenplays have no scene roles. Supply the fixed
        // user-profile sign-off when resuming one through the generation path.
        if (lastScene.role === undefined) {
          if (lastScene.panels.at(-1)?.type === 'end_card') lastScene.role = 'outro'
          else
            parsed.scenes.push({
              id: 'outro',
              role: 'outro',
              msg: lastScene.msg,
              lines: [{ caption: 'Made with Open-Science.' }],
              panels: [{ type: 'end_card' }]
            })
        } else {
          if (lastScene.role !== 'outro' || lastScene.panels.at(-1)?.type !== 'end_card')
            throw new Error('Finish with an outro scene whose final panel is an end_card.')
          applyExplanationStyle(parsed)
          checkFilmScript(parsed)
        }
        assertEnglishVideoSpec(parsed)
        researchVideoAnimationPlan(parsed)
        const libs = parsed.libs
        if (
          (libs !== undefined &&
            !(
              source.sessionApp &&
              !options.drawSessionApp &&
              Array.isArray(libs) &&
              libs.length === 1 &&
              libs[0] === 'libs/app.js'
            )) ||
          parsed.assets ||
          parsed.subjects
        )
          throw new Error(
            'Use only the approved session app, when supplied, as libs:["libs/app.js"]. External libraries and asset bundles are not supported.'
          )
        const voice = parsed.voice as { voice?: unknown; speed?: unknown } | undefined
        if (
          voice &&
          ((voice.voice !== undefined && voice.voice !== 'af_heart') ||
            (voice.speed !== undefined && voice.speed !== 1))
        )
          throw new Error('This version supports af_heart English narration at speed 1 only')
        const assets = new Set<unknown>([parsed.start_file])
        for (const scene of parsed.scenes) {
          assets.add(scene.file)
          for (const panel of scene.panels) {
            assets.add(panel.file)
            assets.add(panel.csv)
            if (Array.isArray(panel.data)) for (const file of panel.data) assets.add(file)
          }
        }
        for (const file of assets) {
          signal.throwIfAborted()
          if (file === undefined) continue
          if (typeof file !== 'string' || !stagedFiles.has(file))
            throw new Error(
              'Reference only files staged in the supplied session; omit unavailable assets.'
            )
        }
        return parsed
      },
      signal,
      previous && options.checkpoint
        ? {
            read: options.checkpoint.read,
            save: (key, value) => options.checkpoint!.save(key, mergeRepair(value))
          }
        : options.checkpoint,
      'screenplay',
      feedback
    )
  }
  const layoutFeedback = layoutIssues
    ?.map((issue) => `Scene ${issue.scene}: ${issue.message}`)
    .join('\n')
  const spec = await writeSpec(
    layoutFeedback ||
      (options.drawSessionApp === 'switch'
        ? 'The session app could not run. Omit libs and use a self-contained drawing of the subject. Keep the source facts and approved narration.'
        : undefined)
  )
  const review = author.reviewScript
  const scriptScore = review
    ? (
        await scoreFilmScript(
          spec,
          (lines, warnings) => review(source, lines, warnings, signal),
          signal,
          options.checkpoint
        )
      )?.score
    : undefined
  await writeResearchVideoAnimations(
    spec,
    directory,
    author.writeAnimation
      ? (input, signal, correction) => author.writeAnimation!(source, input, signal, correction)
      : undefined,
    signal,
    options.checkpoint,
    options.onAnimations,
    options.visualIssues,
    options.reviewedScripts
  )
  signal.throwIfAborted()
  const specPath = join(directory, 'video.json')
  await writeFile(specPath, JSON.stringify(spec), { flag: 'wx', mode: 0o600, signal })
  return { specPath, title: spec.title, spec, scriptScore }
}

// The loose screenplay and animations must travel with the standalone player and source bundle.
const draftFiles = ['output', 'video.json', 'anims'] as const
async function moveFilmDraft(from: string, to: string): Promise<void> {
  const entries = await readdir(from)
  for (const name of draftFiles) {
    if (name === 'anims' && !entries.includes(name)) continue
    await rename(join(from, name), join(to, name))
  }
}

/** Complete source-to-player pipeline. Storage publication and model leases remain host-owned. */
export async function generateResearchFilm(
  options: Parameters<typeof authorResearchFilmSource>[0] & {
    generate: import('./generation.js').ResearchVideoGenerate
    modelDirectory: string
    modelRevision: string
    drawnSessionApp?: boolean
    engineDirectory: string
    speech?: import('./remote-speech.js').RemoteSpeechConfig
    onProgress?: (progress: import('./progress.js').ResearchVideoStep) => void
    reviewPlayer?: (
      source: ResearchVideoSessionSource,
      playerPath: string,
      spec: VideoSpec,
      signal: AbortSignal
    ) => Promise<FilmVisualIssue[]>
  }
): Promise<
  import('./generation.js').ResearchVideoGenerationResult & {
    title: string
    scriptScore?: number
    usedSessionApp?: boolean
  }
> {
  options.onProgress?.({ phase: 'writing' })
  // A checked draft may need a second build. Keep authoring units available between passes,
  // including for callers without persistent recovery storage.
  const memory = new Map<string, string>()
  const checkpoint = options.checkpoint ?? {
    read: async (key: string) => memory.get(key),
    save: async (key: string, value: string) => {
      memory.set(key, value)
    }
  }
  const review = options.source.provenance.mode !== 'operation-replay' && options.reviewPlayer
  let visualIssues: FilmVisualIssue[] = []
  let drawSessionApp = false
  const reviewedScripts = new Map<string, string>()
  const bestDirectory = join(options.directory, 'best-layout')
  let best:
    | {
        renderFailures: number
        textDefects: number
        result: Awaited<ReturnType<typeof generateResearchFilm>>
      }
    | undefined
  let ownsBestDirectory = false
  const restoreBest = async (
    result: Awaited<ReturnType<typeof generateResearchFilm>>
  ): Promise<typeof result> => {
    for (const name of draftFiles)
      await rm(join(options.directory, name), { recursive: true, force: true })
    await moveFilmDraft(bestDirectory, options.directory)
    options.signal.throwIfAborted()
    return result
  }
  let sceneTimingFeedback: string | undefined
  let visualRepairs = 0
  try {
    for (let pass = 0; ; pass++) {
      const { specPath, title, spec, scriptScore, sceneTour } = await authorResearchFilmSource({
        ...options,
        checkpoint,
        visualIssues,
        reviewedScripts,
        sceneTimingFeedback,
        drawSessionApp: drawSessionApp ? (pass === 0 ? 'switch' : 'continue') : undefined,
        onAnimations: pass ? undefined : options.onAnimations
      })
      options.signal.throwIfAborted()
      if (pass === 0) options.onProgress?.({ phase: 'loading' })
      const result = await options.generate(
        {
          specPath,
          mode: options.source.provenance.mode,
          retainNarration: Boolean(options.checkpoint),
          modelDirectory: options.modelDirectory,
          engineDirectory: options.engineDirectory,
          outputDirectory: join(options.directory, 'output'),
          ...(options.speech ? { speech: options.speech } : {}),
          provenance: {
            ...options.source.provenance,
            kind: 'session-source-snapshot',
            ...(scriptScore !== undefined && { scriptScore }),
            ...(options.drawnSessionApp && { sessionAppMode: 'drawn' }),
            modelRevision: options.modelRevision
          }
        },
        options.signal,
        pass === 0 ? options.onProgress : undefined
      )
      const usedSessionApp = Boolean(
        spec && 'libs' in spec && Array.isArray(spec.libs) && spec.libs.includes('libs/app.js')
      )
      const candidate = { ...result, title, scriptScore, usedSessionApp }
      if (sceneTour && result.duration > (sceneTour.extensionReason ? 70 : 60)) {
        const seconds = Math.ceil(result.duration)
        if (sceneTimingFeedback)
          throw new Error(
            `The revised scene film still runs ${seconds} seconds including the ending. Shorten the tour before publishing.`
          )
        const words = sceneTour.narration
          .map((cue) => cue.text)
          .join(' ')
          .trim()
          .split(/\s+/u).length
        const target = Math.max(
          1,
          Math.floor(words * Math.min(0.85, 48 / Math.max(1, seconds - 8)))
        )
        sceneTimingFeedback = `The voiced preview measured ${seconds} seconds including the full ending. Rewrite for at most ${target} spoken words and 60 seconds including the ending. Drop the least essential demonstration, shorten holds and remove secondary numbers. Keep the scene introduction, real controls and visible responses.`
        options.onProgress?.({ phase: 'repairing' })
        // Only rebuild this invocation's private draft. The last published presentation stays available.
        for (const name of ['output', 'tour.json', ...(options.source.scene ? [] : ['scene.html'])])
          await rm(join(options.directory, name), { recursive: true, force: true })
        continue
      }
      if (!review || !spec) return candidate
      options.onProgress?.({ phase: 'verifying' })
      const observations = await review(options.source, result.playerPath, spec, options.signal)
      // Unclassified findings from custom reviewers retain their existing repair behavior.
      visualIssues = observations.filter(
        (issue) => issue.app || issue.renderFailure || issue.textLayout !== false
      )
      options.signal.throwIfAborted()
      if (!visualIssues.length) return candidate
      const ranked = visualIssues.every(
        (issue) => !issue.app && (issue.renderFailure || issue.textLayout)
      )
      const renderFailures = visualIssues.filter((issue) => issue.renderFailure).length
      const textDefects = visualIssues.filter((issue) => issue.textLayout).length
      const blocking = visualIssues.find((issue) => issue.cardOverflow || issue.opaqueOutline)
      const better =
        !blocking &&
        ranked &&
        (!best ||
          renderFailures < best.renderFailures ||
          (renderFailures === best.renderFailures && textDefects < best.textDefects))
      if (ranked && visualRepairs >= 3) {
        if (blocking && !best)
          throw new Error(
            (blocking.cardOverflow ? 'Text still extends outside a film card. ' : '') +
              blocking.message
          )
        if (better || !best) return candidate
        return await restoreBest(best.result)
      }
      if (ranked) visualRepairs++
      const useDrawing =
        usedSessionApp && (visualIssues.some((i) => i.app) || (!ranked && pass >= 3))
      if (pass >= 3 && !ranked && !useDrawing)
        throw new Error(
          'The HTML film still needs visual repairs. ' +
            visualIssues
              .slice(0, 6)
              .map((issue) => `${issue.scene}: ${issue.message}`)
              .join(' ')
        )
      options.onProgress?.({ phase: 'repairing' })
      const { shared, scripts } = researchVideoAnimationPlan(spec)
      reviewedScripts.clear()
      if (useDrawing) {
        drawSessionApp = true
        visualIssues = []
        pass = -1
      } else
        for (const name of [...shared, ...scripts])
          reviewedScripts.set(
            name,
            await readFile(join(options.directory, name), {
              encoding: 'utf8',
              signal: options.signal
            })
          )

      // These are private staging files. Narration and authoring checkpoints survive rebuilding.
      if (better) {
        if (!ownsBestDirectory) {
          await mkdir(bestDirectory)
          ownsBestDirectory = true
        } else {
          for (const name of draftFiles)
            await rm(join(bestDirectory, name), { recursive: true, force: true })
        }
        await moveFilmDraft(options.directory, bestDirectory)
        best = { renderFailures, textDefects, result: candidate }
        continue
      }
      for (const name of draftFiles) {
        options.signal.throwIfAborted()
        await rm(join(options.directory, name), { recursive: true, force: true })
      }
    }
  } catch (error) {
    if (!best || !(error instanceof ResearchFilmDraftError) || options.signal.aborted) throw error
    return await restoreBest(best.result)
  } finally {
    if (ownsBestDirectory) await rm(bestDirectory, { recursive: true, force: true })
  }
}
