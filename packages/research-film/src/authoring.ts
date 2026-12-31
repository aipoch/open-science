import {
  buildExhibitTour,
  sceneCover,
  SCENE_SERIES,
  SCENE_EXHIBIT_PROMPT
} from './scene-adapter.js'
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import {
  parseResearchVideoScreenplay,
  parseResearchVideoScreenplayJson,
  RESEARCH_VIDEO_ANIMATION_PROMPT,
  RESEARCH_VIDEO_SCREENPLAY_PROMPT,
  applyExplanationStyle,
  type ResearchVideoScreenplay
} from './screenplay.js'
import {
  writeResearchVideoAnimations,
  researchVideoAnimationPlan,
  ResearchFilmAppUsageError,
  type ResearchVideoAnimationInput,
  type FilmAnimationSyntaxFailure
} from './animation-authoring.js'
import { isPortableResearchVideoPath, type ResearchVideoSessionSource } from './source.js'
import type { FilmVisualIssue } from './visual-review.js'
import { MAX_VISUAL_REPAIR_ROUNDS } from './progress.js'
import { readVideoSourceFile } from './build-player.js'
import { createFilmTableReader, FilmCsvError, projectFilmChart } from './csv.js'
import type { VideoSpec } from './timeline.js'
import { researchFilmResources } from './resources.js'
import {
  checkFilmScript,
  FILM_CLOSING_LINE,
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
  type FilmValidationAttempt,
  type ResearchFilmCorrection as Correction
} from './authoring-correction.js'
import {
  assertEnglishVideoSpec,
  effectiveFilmLanguagePlan,
  filmLanguages,
  resolveFilmLanguagePlan,
  narrationUnits,
  needsChineseFilmCaptions,
  requireChineseFilmCaption
} from './narration-language.js'
import type { RemoteSpeechConfig } from './remote-speech.js'

const legacyBrandCaption = 'Made with Open-Science.'

const directCanvasDraw =
  /: function (\w+)\(\s*ctx\s*,\s*(?:time|t)\s*,\s*(?:width|w)\s*,\s*(?:height|h)\s*\)/u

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
    correction?: Correction,
    stagedFiles?: readonly string[]
  ): Promise<string>
  writeAnimation?(
    source: ResearchVideoSessionSource,
    input: ResearchVideoAnimationInput,
    signal: AbortSignal,
    correction?: Correction
  ): Promise<string>
}

const readScriptStandard = (): Promise<string> =>
  readFile(join(researchFilmResources().authoringDirectory, 'SCRIPT.md'), 'utf8')

/** The host selects the model and accounts for usage; prompts and authoring resources belong here. */
export function createResearchFilmAuthor(
  infer: (
    source: ResearchVideoSessionSource,
    systemPrompt: string,
    payload: unknown,
    signal: AbortSignal
  ) => Promise<string>
): ResearchFilmAuthor {
  const captions = (
    source: ResearchVideoSessionSource,
    fields: string,
    reviewing = false
  ): string => {
    const plan = source.languagePlan
    if (plan) {
      const names = {
        en: 'English',
        zh: 'Mandarin Chinese',
        ja: 'Japanese',
        fr: 'French',
        es: 'Spanish',
        de: 'German',
        ko: 'Korean',
        ru: 'Russian'
      }
      const auxFields = fields
        .replaceAll('captionLinesZh', 'auxCaptionLines')
        .replaceAll('narrationZh', 'auxNarration')
        .replaceAll('openingZh', 'auxOpening')
        .replaceAll('captionZh', 'auxCaption')
      const translation = plan.auxiliary
        ? `Translate each body line faithfully into ${names[plan.auxiliary]} in ${auxFields}.`
        : source.subtitleLocale && !reviewing
          ? `Include a top-level conversationLanguage (${filmLanguages.join(', ')} or "und") in this same JSON. Infer one language from the visible conversation as a whole. Prefer user requests (human-input), then assistant prose. Ignore code, filenames, tools, tables, quotations and hidden messages. For ambiguous or unsupported content use "und". Use the conversation language for subtitles, or ${names[source.subtitleLocale]} (${source.subtitleLocale}) only for "und". If that language differs from ${names[plan.spoken]} (${plan.spoken}), translate every body line into it in ${auxFields}; otherwise omit auxiliary fields. Keep this decision on corrections.`
          : 'Omit auxiliary subtitle fields.'
      return `\nWrite every body narration, spoken override and matching caption in ${names[plan.spoken]}. Preserve verbatim evidence, numbers, units, qualifiers and the exact fixed brand signoff. ${translation} Never use legacy *Zh fields. Keep each cue to one short sentence (up to 32 CJK characters or 80 Latin or Cyrillic characters); split longer passages into separate cues with paired translations. In Chinese, Japanese and Korean count two characters per spoken word for length targets. Use line indices for timing, not word anchors. In exhibit plans include source.scene.interaction as a stop if present and translate its action.`
    }
    return needsChineseFilmCaptions(source)
      ? `\nThis conversation requires bilingual captions. Supply a concise Chinese translation in ${fields} for EVERY spoken body line. English remains the spoken track. Preserve verbatim evidence separately.`
      : '\nWrite English captions and narration only.'
  }
  return {
    reviewScript: async (source, narration, warnings, signal, correction) =>
      infer(
        source,
        FILM_SCRIPT_REVIEW_PROMPT +
          captions(source, 'each line’s captionZh', true) +
          '\n\n' +
          (await readScriptStandard()),
        { source, narration, warnings, correction },
        signal
      ),
    writeReplay: (source, signal, correction) =>
      infer(
        source,
        REPLAY_AUTHORING_PROMPT + captions(source, 'each scene’s narrationZh'),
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
        return infer(
          source,
          SCENE_EXHIBIT_PROMPT + captions(source, 'openingZh and every stop’s narrationZh'),
          { source, correction },
          signal
        )
      const cover = source.scene
        ? sceneCover(source.scene)
        : {
            title: source.sessionTitle,
            titleLines: [source.sessionTitle],
            series: SCENE_SERIES
          }
      return infer(
        source,
        SCENE_VIDEO_AUTHORING_PROMPT + captions(source, 'each body cue’s captionLinesZh array'),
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
    writeScreenplay: async (source, signal, correction, stagedFiles = []) =>
      infer(
        source,
        RESEARCH_VIDEO_SCREENPLAY_PROMPT +
          captions(
            source,
            'each line’s captionZh (including the concluding answer, except for the fixed brand line)'
          ) +
          '\n\n' +
          (await readScriptStandard()),
        { source, correction, stagedFiles },
        signal
      ),
    async writeAnimation(source, input, signal, correction) {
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
      const relatedMessages = source.messages.filter(
        (message) =>
          references.has(message.i) ||
          references.has(message.id) ||
          message.artifactIds.some((id) => references.has(id))
      )
      const kitExamples: string[] = []
      const sceneText = JSON.stringify(scenes)
      const chartEvidence = sceneText + ' ' + relatedMessages.map((message) => message.md).join(' ')
      if (/matrix|confusion|heat[ -]?map|矩阵|熱圖|热图/iu.test(chartEvidence))
        kitExamples.push(
          'Use k.matrix(box, { rows, cols, values, display, focus: [[row, column]] }, { p, tone: "blue" }) for every confusion matrix or heat map you draw. Do not lay out the grid or the cell values by hand. Pass the supplied rectangular data in row order. Omit display to show the raw numbers. Use a matching string[][] only for explicit cell labels. Focus uses zero-based indices.'
        )
      if (
        /\b(trend|threshold|trajectory|series|time course|error bars?)\b|趋势|阈值|趨勢|閾值|误差棒/iu.test(
          chartEvidence
        )
      )
        kitExamples.push(
          'Use k.seriesPlot(box, { x, series: [{ label, y, lo, hi, tone }], refs: [{ y, label }], marks: [{ series: 0, index: 0, label }] }, { p, xLabel, yLabel }). Use this for multi-series trends and error bars. Pass ordered numeric x values or category strings in display order. Match every series and any optional bounds to x. Let the primitive lay out axes, ticks and annotations. Use only observed points and supplied intervals.'
        )
      if (
        /confidence interval|credible interval|forest plot|\b(mean|bounds|intervals?)\b|置信区间|可信区间|区间估计|信賴區間/iu.test(
          chartEvidence
        )
      )
        kitExamples.push(
          'Use k.intervals(box, [{ label, mean, lo, hi, display, tone }], { p, ref: { value, label }, unit }). Use this for any plotted comparison of estimates with intervals. Let it place the row labels, estimates and bounds. The reference and unit are optional. Use the reported estimate and uncertainty bounds.'
        )
      if (input.shared)
        kitExamples.push(
          'Define reusable geometry in a function such as drawSubject(k, bounds, state). The calling scene supplies the position, size and state. Put the required chart primitive in this helper when it owns the chart; have dependent scenes call it instead of duplicating the chart.'
        )
      else
        kitExamples.push(
          'This file is already the body of (function(k) { ... }). At the top level call the supplied helper directly, for example: const box = { x: 30, y: 30, w: k.W - 60, h: k.H - 60 }; drawSubject(k, box, { progress: k.seg(0, 1) });',
          'Do not wrap the scene in an uncalled function draw(k). Return JavaScript statements, never raw <svg> or <html>. Use valid JavaScript even when populating k.dom.'
        )
      if (scenes.some((scene) => scene.panels.some((p) => Array.isArray(p.data) && p.data.length)))
        kitExamples.push(
          'Read only a CSV declared by the panel. k.data(name).col(column) returns its values. k.data(name).at(valueColumn, timeColumn, t) interpolates at t.'
        )
      if (
        source.sessionApp &&
        'libs' in input.spec &&
        Array.isArray(input.spec.libs) &&
        input.spec.libs.includes('libs/app.js')
      ) {
        kitExamples.push(
          'The user approved the Session App. Render the actual module using the export signatures in source.sessionApp.api. Do not draw a substitute or display the call as text. For a stateful renderer, keep one instance in k.once, step its world from k.t, reset on backward seeks, and blit its canvas with k.ctx.drawImage.'
        )
        if (input.requiresSessionAppCall)
          kitExamples.push(
            'This scene must execute a window.APP export call at runtime. Call the export as drawing code, or invoke a supplied shared helper that does so.'
          )
        for (const signature of source.sessionApp.api) {
          const draw = directCanvasDraw.exec(signature)
          if (draw)
            kitExamples.push(
              `This App exports a direct Canvas 2D drawing function. Use window.APP.${draw[1]}(k.ctx, k.seg(0, 'end'), k.W, k.H); do not redraw its geometry with the Kit.`
            )
        }
      }
      return infer(
        source,
        RESEARCH_VIDEO_ANIMATION_PROMPT,
        {
          kitExamples,
          source: {
            ...source,
            messages: unresolvedCitation ? source.messages : relatedMessages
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

export class ResearchFilmScreenplayAssetError extends Error {
  constructor(
    readonly category: 'invalid-path' | 'unstaged',
    message: string
  ) {
    super(message)
  }
}

function normalizeScreenplayAssets(
  spec: ResearchVideoScreenplay,
  stagedFiles: readonly string[],
  onPreviewOmitted?: (field: string) => void,
  onSceneError?: (id: string, error: ResearchFilmScreenplayAssetError) => void
): void {
  const staged = new Set(stagedFiles)
  const normalize = (value: unknown, field: string): string | undefined => {
    if (!isPortableResearchVideoPath(value))
      throw new ResearchFilmScreenplayAssetError(
        'invalid-path',
        `Invalid portable asset path at ${field}: ${JSON.stringify(value)}.`
      )
    if (staged.has(value)) return value
    const unprefixed = value.slice('files/'.length)
    if (value.startsWith('files/') && staged.has(unprefixed)) return unprefixed
    return undefined
  }
  const unavailable = (value: unknown, field: string, reason = ''): never => {
    const names = stagedFiles.slice(0, 16)
    const remaining = stagedFiles.length - names.length
    throw new ResearchFilmScreenplayAssetError(
      'unstaged',
      `Unstaged asset at ${field}: ${JSON.stringify(value)}. Available staged files: ${JSON.stringify(names)}${
        remaining ? ` (+${remaining} more)` : ''
      }.${reason}`
    )
  }
  const fields = [
    { owner: spec, field: 'start_file', key: 'start_file' },
    ...spec.scenes.map((scene) => ({
      owner: scene,
      field: `scene "${scene.id}".file`,
      key: 'file'
    }))
  ].filter(({ owner, key }) => owner[key] !== undefined)
  const tryScene = <T>(sceneId: string | undefined, check: () => T): T | undefined => {
    try {
      return check()
    } catch (error) {
      if (!sceneId || !onSceneError || !(error instanceof ResearchFilmScreenplayAssetError))
        throw error
      onSceneError(sceneId, error)
    }
  }
  const previews = fields.map(({ owner, field, key }) =>
    tryScene(key === 'file' ? String(owner.id) : undefined, () => normalize(owner[key], field))
  )
  const hasPreview = previews.some((file) => file !== undefined)
  const firstSceneFile = previews[fields.findIndex(({ owner }) => owner === spec.scenes[0])]
  for (const scene of spec.scenes) {
    tryScene(scene.id, () => {
      for (const [index, panel] of scene.panels.entries()) {
        const field = `scene "${scene.id}".panels[${index}].${panel.type}`
        for (const key of ['file', 'csv'] as const) {
          const value = panel[key]
          if (value !== undefined)
            panel[key] =
              normalize(value, `${field}.${key}`) ?? unavailable(value, `${field}.${key}`)
        }
        if (Array.isArray(panel.data))
          panel.data = panel.data.map((value, i) => {
            const item = `${field}.data[${i}]`
            return normalize(value, item) ?? unavailable(value, item)
          })
      }
    })
  }
  for (const [index, { owner, field, key }] of fields.entries()) {
    tryScene(key === 'file' ? String(owner.id) : undefined, () => {
      if (!isPortableResearchVideoPath(owner[key])) return
      const path = previews[index]
      if (path !== undefined) {
        owner[key] = path
      } else {
        // The player falls back to the previous scene's file or the first file in its preview tabs.
        if (hasPreview && !(key === 'start_file' && firstSceneFile !== undefined))
          unavailable(owner[key], field, ' Omitting this preview would show a different file.')
        delete owner[key]
        onPreviewOmitted?.(field)
      }
    })
  }
}

/** Author one frozen source, with one bounded correction and drained parallel animation requests. */
export async function authorResearchFilmSource(options: {
  source: ResearchVideoSessionSource
  speech?: RemoteSpeechConfig
  directory: string
  author: ResearchFilmAuthor
  signal: AbortSignal
  checkpoint?: FilmAuthoringCheckpoint
  visualIssues?: FilmVisualIssue[]
  reviewedScreenplay?: string
  reviewedSubtitleLanguage?: ResearchVideoSessionSource['subtitleLocale']
  reviewedScripts?: ReadonlyMap<string, string>
  sceneTimingFeedback?: string
  drawSessionApp?: 'switch' | 'continue'
  onAnimations?: (completed: number, total: number) => void
  onPreviewOmitted?: (field: string) => void
  onVoiceNormalized?: () => void
  onScreenplayAssetError?: (
    category: ResearchFilmScreenplayAssetError['category'],
    attempt: FilmValidationAttempt
  ) => void
  onAnimationSyntaxError?: (
    failure: FilmAnimationSyntaxFailure,
    attempt: FilmValidationAttempt,
    syntaxContext?: string
  ) => void
  onAnimationRepairFallback?: (file: string, category: string) => void
}): Promise<{
  specPath: string
  title: string
  spec?: VideoSpec
  screenplay?: string
  scriptScore?: number
  sceneTour?: SceneVideoTour
  languagePlan?: VideoSpec['languagePlan']
  requestedSubtitleLanguage?: ResearchVideoSessionSource['subtitleLocale']
  subtitleFallback?: true
}> {
  const { source, directory, author, signal } = options
  const bilingual = !source.languagePlan && needsChineseFilmCaptions(source)
  const automatic =
    source.languagePlan && !source.languagePlan.auxiliary ? source.subtitleLocale : undefined
  let languagePlan = source.languagePlan
  let selected = options.reviewedSubtitleLanguage
  // This author-only field must never enter a strict screenplay, tour or replay schema.
  const readLanguage = (draft: unknown, attempt: FilmValidationAttempt): void => {
    if (
      !automatic ||
      !source.languagePlan ||
      !draft ||
      typeof draft !== 'object' ||
      Array.isArray(draft)
    )
      return
    const data = draft as Record<string, unknown>
    languagePlan = resolveFilmLanguagePlan(
      source.languagePlan.spoken,
      selected ?? data.conversationLanguage,
      automatic
    )
    // A rejected checkpoint must not pin the language of the fresh draft that replaces it.
    if (attempt !== 'checkpoint') selected = languagePlan.auxiliary ?? languagePlan.spoken
    delete data.conversationLanguage
  }
  const requestedLanguage = (): ResearchVideoSessionSource['subtitleLocale'] =>
    automatic ? (languagePlan?.auxiliary ?? languagePlan?.spoken) : undefined
  // Store the chosen language atomically with each validated draft, never in the player spec.
  const checkpointDraft = (draft: string): string =>
    automatic
      ? JSON.stringify({ ...JSON.parse(draft), conversationLanguage: requestedLanguage() })
      : draft
  // Only a final, otherwise valid draft may lose the entire auxiliary track. Reset the
  // decision for each attempt, since an invalid checkpoint can be replaced by a new draft.
  let missing = false
  const validation = (
    final: boolean
  ): import('./narration-language.js').FilmLanguageValidationOptions => {
    missing = false
    return {
      localKokoro: !options.speech,
      onMissingTranslation: final
        ? () => {
            missing = true
          }
        : undefined
    }
  }
  const subtitles = (): {
    languagePlan?: VideoSpec['languagePlan']
    requestedSubtitleLanguage?: ResearchVideoSessionSource['subtitleLocale']
    subtitleFallback?: true
  } => ({
    ...(languagePlan && { languagePlan: effectiveFilmLanguagePlan(languagePlan, missing) }),
    ...(automatic && { requestedSubtitleLanguage: requestedLanguage() }),
    ...(missing && { subtitleFallback: true as const })
  })
  signal.throwIfAborted()
  if (source.provenance.mode === 'operation-replay') {
    if (!author.writeReplay) throw new Error('Operation replay authoring is unavailable.')
    const spec = await writeWithResearchFilmCorrection(
      (correction) => author.writeReplay!(source, signal, correction),
      (output, attempt, final) => {
        const raw = JSON.parse(
          output
            .trim()
            .replace(/^```(?:json)?/, '')
            .replace(/```$/, '')
        )
        readLanguage(raw, attempt)
        const replay = parseReplayCase(
          JSON.stringify(raw),
          { ...source, languagePlan },
          validation(final)
        )
        if (missing)
          for (const scene of replay.scenes) {
            delete scene.auxNarration
            delete scene.narrationZh
          }
        if (bilingual)
          for (const scene of replay.scenes)
            requireChineseFilmCaption(scene.narrationZh, `${scene.id}.narrationZh`)
        return replay
      },
      signal,
      options.checkpoint,
      `${REPLAY_RUNTIME_VERSION}:case`,
      undefined,
      (replay) => checkpointDraft(JSON.stringify(replay))
    )
    const specPath = join(directory, 'video.json')
    await writeFile(specPath, JSON.stringify(spec), { flag: 'wx', mode: 0o600, signal })
    return { specPath, title: spec.title, ...subtitles() }
  }
  if (source.provenance.mode === 'scene-video') {
    if (!author.writeSceneTour) throw new Error('Scene video authoring is unavailable.')
    const tour = await writeWithResearchFilmCorrection(
      (correction) => author.writeSceneTour!(source, signal, correction),
      (output, attempt, final) => {
        const raw = JSON.parse(output.trim().replace(/^```json\s*([\s\S]*?)\s*```$/u, '$1'))
        readLanguage(raw, attempt)
        const exhibits = source.scene?.exhibits
        const tour = parseSceneVideoTour(
          exhibits?.length
            ? buildExhibitTour(raw, exhibits, source.scene?.interaction, {
                ...source,
                languagePlan
              })
            : { ...raw, excerpt: undefined },
          source.scene,
          languagePlan,
          validation(final)
        )
        if (missing)
          for (const cue of tour.narration) {
            delete cue.auxCaptionLines
            delete cue.captionLinesZh
          }
        tour.workspaceChat = 'session'
        if (bilingual)
          for (const [i, cue] of tour.narration.entries()) {
            if (cue.role !== 'signoff')
              requireChineseFilmCaption(
                cue.captionLinesZh?.join(''),
                exhibits?.length
                  ? i === 0
                    ? 'openingZh'
                    : `stops[${i - 1}].narrationZh`
                  : `narration[${i}].captionLinesZh`
              )
          }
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
        const words = narrationUnits(spoken)
        if (words > (tour.extensionReason ? 120 : 100))
          throw new Error(
            `The draft has ${words} spoken words. Cut secondary stops and figures; aim for 85 words including signoff, keeping the scene introduction and its distinctive interactions.`
          )
        return tour
      },
      signal,
      options.checkpoint,
      'scene-video-tour-v6',
      options.sceneTimingFeedback,
      (_, output) =>
        automatic
          ? checkpointDraft(output.trim().replace(/^```json\s*([\s\S]*?)\s*```$/u, '$1'))
          : output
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
    return { specPath, title: tour.title, sceneTour: tour, ...subtitles() }
  }
  const filesDirectory = join(directory, 'files')
  // Inspect host storage outside model correction. Only staged, portable asset names reach prompts.
  const entries = await readdir(filesDirectory, { recursive: true, withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    }
  )
  const stagedFiles = entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      relative(filesDirectory, join(entry.parentPath, entry.name)).split(sep).join('/')
    )
    .filter(isPortableResearchVideoPath)
    .sort()
  const table = createFilmTableReader(async (name) => {
    signal.throwIfAborted()
    // Never include host storage paths in model feedback.
    return readVideoSourceFile(filesDirectory, name).catch(() => {
      throw new FilmCsvError(`Cannot read staged CSV: ${name}`)
    })
  })
  const layoutIssues = options.visualIssues?.filter((issue) => !issue.script)
  const previous = layoutIssues?.length
    ? (options.reviewedScreenplay ?? (await options.checkpoint?.read('screenplay')))
    : undefined
  // Layout repairs preserve narration outside the reported lines.
  const mergeRepair = (output: string): string => {
    if (!previous || !layoutIssues?.length) return output
    type RepairableScreenplay = {
      version?: number
      scenes: {
        id?: string
        panels: VideoSpec['scenes'][number]['panels']
        layout?: unknown
        highlight?: unknown
        lines: VideoSpec['scenes'][number]['lines']
      }[]
    }
    const parse = (raw: string): RepairableScreenplay =>
      parseResearchVideoScreenplayJson(raw) as RepairableScreenplay
    const original = parse(previous)
    if (automatic) readLanguage(original, 'checkpoint')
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
  const checkpoint =
    options.checkpoint && options.reviewedScreenplay !== undefined
      ? {
          read: async (): Promise<string> => options.reviewedScreenplay!,
          save: options.checkpoint.save
        }
      : options.checkpoint
  const mergeSceneCorrection = (
    output: string,
    original: ResearchVideoScreenplay,
    ids: ReadonlySet<string>
  ): string => {
    const revised = parseResearchVideoScreenplayJson(output) as Partial<ResearchVideoScreenplay>
    const replacements = new Map<string, VideoSpec['scenes'][number]>()
    if (!Array.isArray(revised?.scenes))
      throw new ResearchFilmDraftError('Return the corrected scenes with their original IDs.')
    for (const scene of revised.scenes) {
      if (!scene || typeof scene.id !== 'string' || replacements.has(scene.id))
        throw new ResearchFilmDraftError('Scene replacements need unique original IDs.')
      replacements.set(scene.id, scene)
    }
    const expected =
      replacements.size === ids.size ? ids : new Set(original.scenes.map((scene) => scene.id))
    if (expected.size !== replacements.size || [...expected].some((id) => !replacements.has(id)))
      throw new ResearchFilmDraftError('Return each affected scene with its original ID.')
    return JSON.stringify({
      ...original,
      scenes: original.scenes.map((scene) =>
        ids.has(scene.id) ? replacements.get(scene.id) : scene
      )
    })
  }
  const writeSpec = (
    feedback?: string
  ): Promise<{
    spec: ResearchVideoScreenplay
    screenplay: string
  }> => {
    let patch: { original: ResearchVideoScreenplay; ids: ReadonlySet<string> } | undefined
    return writeWithResearchFilmCorrection(
      (correction) =>
        author.writeScreenplay(
          source,
          signal,
          correction && patch
            ? { ...correction, draft: JSON.stringify(patch.original) }
            : correction,
          stagedFiles
        ),
      async (output, attempt, final) => {
        if (automatic) {
          const draft = parseResearchVideoScreenplayJson(output)
          readLanguage(draft, attempt)
          output = JSON.stringify(draft)
        }
        const merged = patch
          ? mergeSceneCorrection(output, patch.original, patch.ids)
          : mergeRepair(output)
        const rejects = new Map<string, Set<string>>()
        let assetCategory: ResearchFilmScreenplayAssetError['category'] | undefined
        const noteSceneError = (id: string, message: string): void => {
          const issues = rejects.get(id) ?? new Set<string>()
          issues.add(message)
          rejects.set(id, issues)
        }
        const parsed = parseResearchVideoScreenplay(merged, source.messages.length, {
          onMissingSource: (scene) =>
            noteSceneError(
              scene.id,
              `Scene "${scene.id}".msg ${scene.msg} refers to a missing source message. Choose its exact i from source.messages.`
            ),
          onVoiceNormalized: options.onVoiceNormalized
        })
        const lastScene = parsed.scenes.at(-1)!
        // Older illustration screenplays have no scene roles. Supply the fixed
        // user-profile sign-off when resuming one through the generation path.
        if (lastScene.role === undefined) {
          if (lastScene.panels.at(-1)?.type === 'end_card') lastScene.role = 'outro'
          else {
            parsed.scenes.push({
              id: 'outro',
              role: 'outro',
              msg: lastScene.msg,
              lines: [{ caption: legacyBrandCaption }],
              panels: [{ type: 'end_card' }]
            })
          }
        } else {
          if (lastScene.role !== 'outro' || lastScene.panels.at(-1)?.type !== 'end_card')
            throw new Error('Finish with an outro scene whose final panel is an end_card.')
          applyExplanationStyle(parsed)
          checkFilmScript(parsed)
        }
        assertEnglishVideoSpec(parsed, languagePlan, validation(final))
        if (missing)
          for (const scene of parsed.scenes)
            for (const line of scene.lines) {
              delete line.auxCaption
              delete line.captionZh
            }
        if (bilingual) {
          const finalLine = parsed.scenes.at(-1)!.lines.at(-1)!
          for (const scene of parsed.scenes)
            for (const [i, line] of scene.lines.entries()) {
              if (
                line === finalLine &&
                (line.caption === legacyBrandCaption || line.caption === FILM_CLOSING_LINE.caption)
              )
                continue
              requireChineseFilmCaption(line.captionZh, `${scene.id}.lines[${i}].captionZh`)
            }
        }
        const { scripts } = researchVideoAnimationPlan(parsed)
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
        if (
          !options.drawSessionApp &&
          source.sessionApp?.api.some((api) => directCanvasDraw.test(api))
        ) {
          if (!scripts.length)
            throw new ResearchFilmAppUsageError(
              'Add an animation panel for the approved Session App and draw it using its documented Canvas API.'
            )
          parsed.libs = ['libs/app.js']
        }
        signal.throwIfAborted()
        try {
          normalizeScreenplayAssets(parsed, stagedFiles, options.onPreviewOmitted, (id, error) => {
            options.onScreenplayAssetError?.(error.category, attempt)
            assetCategory ??= error.category
            noteSceneError(id, error.message)
          })
        } catch (error) {
          if (error instanceof ResearchFilmScreenplayAssetError)
            options.onScreenplayAssetError?.(error.category, attempt)
          throw error
        }
        // Validate both drafts and resumed checkpoints before accepting their evidence.
        for (const scene of parsed.scenes) {
          if (rejects.has(scene.id)) continue
          for (const panel of scene.panels) {
            try {
              if (panel.type === 'line_chart')
                projectFilmChart(panel, await table(String(panel.csv)))
              if (panel.type === 'animation' && Array.isArray(panel.data))
                for (const name of panel.data) await table(String(name))
            } catch (error) {
              if (!(error instanceof FilmCsvError)) throw error
              noteSceneError(scene.id, `Scene "${scene.id}": ${error.message}`)
            }
          }
        }
        if (rejects.size) {
          const canPatch = attempt === 'draft' && !feedback && parsed.case && rejects.size <= 2
          if (canPatch) patch = { original: parsed, ids: new Set(rejects.keys()) }
          const repair = canPatch
            ? `Return {"scenes":[...]} containing only these scenes with their original IDs: ${JSON.stringify([...rejects.keys()])}. Preserve supported captions, spoken text and values.`
            : 'Return a corrected complete script using the frozen evidence.'
          const reasons = [...rejects.values()].slice(0, 2).map((issues) => [...issues].join(' '))
          const message = [...reasons, repair].join('\n')
          if (assetCategory) throw new ResearchFilmScreenplayAssetError(assetCategory, message)
          throw new ResearchFilmDraftError(message)
        }
        // Style defaults add fields after parsing. Restore schema order before hashing animation inputs
        // so a checkpoint read produces the same script keys as the first attempt.
        if (parsed.case) {
          const spec = parseResearchVideoScreenplay(JSON.stringify(parsed), source.messages.length)
          return { spec, screenplay: JSON.stringify(spec) }
        }
        const original = parseResearchVideoScreenplayJson(merged) as { scenes: VideoSpec['scenes'] }
        // Legacy illustration checkpoints retain the legacy schema.
        return {
          spec: parsed,
          screenplay: JSON.stringify({
            title: parsed.title,
            scenes: parsed.scenes
              .slice(0, original.scenes.length)
              .map(({ msg, lines, panels }) => ({ msg, lines, panels }))
          })
        }
      },
      signal,
      checkpoint,
      options.drawSessionApp ? 'drawn-screenplay' : 'screenplay',
      feedback,
      (validated) => checkpointDraft(validated.screenplay)
    )
  }
  const layoutFeedback = layoutIssues
    ?.map((issue) => `Scene ${issue.scene}: ${issue.message}`)
    .join('\n')
  const { spec, screenplay } = await writeSpec(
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
          options.checkpoint,
          {
            messages: source.messages,
            standard: await readScriptStandard(),
            languagePlan: effectiveFilmLanguagePlan(languagePlan, missing)
          }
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
    options.reviewedScripts,
    options.onAnimationSyntaxError,
    options.onAnimationRepairFallback
  )
  signal.throwIfAborted()
  const specPath = join(directory, 'video.json')
  await writeFile(specPath, JSON.stringify(spec), { flag: 'wx', mode: 0o600, signal })
  return { specPath, title: spec.title, spec, screenplay, scriptScore, ...subtitles() }
}

// The loose screenplay and animations must travel with the standalone player and source bundle.
const draftFiles = ['output', 'video.json', 'anims'] as const
async function transferFilmDraft(from: string, to: string, retain = false): Promise<void> {
  const entries = await readdir(from)
  for (const name of draftFiles) {
    if (name === 'anims' && !entries.includes(name)) continue
    const source = join(from, name)
    const destination = join(to, name)
    if (retain) await cp(source, destination, { recursive: true, force: false, errorOnExist: true })
    else await rename(source, destination)
  }
}

export type ResearchFilmRepairDraft = {
  visualIssues: FilmVisualIssue[]
  visualRepairs: number
  screenplay: string
  requestedSubtitleLanguage?: ResearchVideoSessionSource['subtitleLocale']
  result: {
    title: string
    duration: number
    preparationMs: number
    scriptScore?: number
    usedSessionApp?: boolean
    visualIssueCount?: number
    languagePlan?: VideoSpec['languagePlan']
    subtitleFallback?: true
  }
}

export type ResearchFilmRepairCheckpoint = {
  resume?: ResearchFilmRepairDraft & { directory: string }
  save(directory: string, draft: ResearchFilmRepairDraft): Promise<void>
}

/** Complete source-to-player pipeline. Storage publication and model leases remain host-owned. */
export async function generateResearchFilm(
  options: Parameters<typeof authorResearchFilmSource>[0] &
    import('./generation.js').NarrationInput & {
      generate: import('./generation.js').ResearchVideoGenerate
      modelRevision: string
      drawnSessionApp?: boolean
      engineDirectory: string
      onProgress?: (progress: import('./progress.js').ResearchVideoStep) => void
      repairCheckpoint?: ResearchFilmRepairCheckpoint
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
    visualIssueCount?: number
    languagePlan?: VideoSpec['languagePlan']
    subtitleFallback?: true
  }
> {
  const review = options.source.provenance.mode !== 'operation-replay' && options.reviewPlayer
  const resumed = review ? options.repairCheckpoint?.resume : undefined
  // A checked draft may need a second build. Keep authoring units available between passes,
  // including for callers without persistent recovery storage.
  const memory = new Map<string, string>()
  const checkpoint = options.checkpoint ?? {
    read: async (key: string) => memory.get(key),
    save: async (key: string, value: string) => {
      memory.set(key, value)
    }
  }
  let visualIssues: FilmVisualIssue[] = resumed?.visualIssues ?? []
  let reviewedScreenplay = resumed?.screenplay
  let reviewedSubtitleLanguage = resumed?.requestedSubtitleLanguage
  let drawSessionApp = Boolean(
    resumed && options.source.sessionApp && !resumed.result.usedSessionApp
  )
  const reviewedScripts = new Map<string, string>()
  const rememberScripts = async (spec: VideoSpec, directory: string): Promise<void> => {
    const { shared, scripts } = researchVideoAnimationPlan(spec)
    reviewedScripts.clear()
    for (const name of [...shared, ...scripts])
      reviewedScripts.set(
        name,
        await readFile(join(directory, name), { encoding: 'utf8', signal: options.signal })
      )
  }
  const bestDirectory = join(options.directory, 'best-layout')
  let best:
    | {
        renderFailures: number
        textDefects: number
        directory: string
        result: Awaited<ReturnType<typeof generateResearchFilm>>
      }
    | undefined = resumed
    ? {
        renderFailures: 0,
        textDefects: resumed.visualIssues.length,
        directory: resumed.directory,
        result: {
          ...resumed.result,
          visualIssueCount: resumed.visualIssues.length,
          playerPath: join(options.directory, 'output', 'player.html'),
          sourcePath: join(options.directory, 'output', 'sources.zip')
        }
      }
    : undefined
  let ownsBestDirectory = false
  const restoreBest = async (
    draft: NonNullable<typeof best>
  ): Promise<NonNullable<typeof best>['result']> => {
    for (const name of draftFiles)
      await rm(join(options.directory, name), { recursive: true, force: true })
    await transferFilmDraft(draft.directory, options.directory, draft.directory !== bestDirectory)
    options.signal.throwIfAborted()
    return draft.result
  }
  let sceneTimingFeedback: string | undefined
  let visualRepairs = resumed?.visualRepairs ?? 0
  let repairRound = visualRepairs
  let boundedRepair = Boolean(resumed)
  const reportRepair = (completed?: number, total?: number): void => {
    options.onProgress?.({
      phase: 'repairing',
      repairRound: boundedRepair ? visualRepairs : repairRound,
      ...(boundedRepair && { maxRepairRounds: MAX_VISUAL_REPAIR_ROUNDS }),
      ...(total !== undefined && total > 0 && { completed, total })
    })
  }
  if (resumed) reportRepair()
  else options.onProgress?.({ phase: 'writing' })
  try {
    if (resumed)
      await rememberScripts(
        parseResearchVideoScreenplay(resumed.screenplay, options.source.messages.length),
        resumed.directory
      )
    for (let pass = 0; ; pass++) {
      const authored = await authorResearchFilmSource({
        ...options,
        checkpoint,
        visualIssues,
        reviewedScreenplay,
        reviewedSubtitleLanguage,
        reviewedScripts,
        sceneTimingFeedback,
        drawSessionApp: drawSessionApp
          ? pass === 0 && !resumed
            ? 'switch'
            : 'continue'
          : undefined,
        onAnimations: repairRound ? reportRepair : options.onAnimations
      }).catch((error: unknown) => {
        if (!(error instanceof ResearchFilmAppUsageError) || drawSessionApp) throw error
        return undefined
      })
      options.signal.throwIfAborted()
      if (!authored) {
        drawSessionApp = true
        visualIssues = []
        reviewedScreenplay = undefined
        reviewedScripts.clear()
        await rm(join(options.directory, 'anims'), { recursive: true, force: true })
        boundedRepair = false
        repairRound++
        reportRepair()
        pass = -1
        continue
      }
      const { specPath, title, spec, screenplay, scriptScore, sceneTour } = authored
      reviewedSubtitleLanguage = authored.requestedSubtitleLanguage
      if (pass === 0 && !resumed) options.onProgress?.({ phase: 'loading' })
      const result = await options.generate(
        {
          specPath,
          mode: options.source.provenance.mode,
          languagePlan: authored.languagePlan,
          retainNarration: Boolean(options.checkpoint),
          engineDirectory: options.engineDirectory,
          outputDirectory: join(options.directory, 'output'),
          ...(options.speech
            ? { speech: options.speech, speechConcurrency: 1 as const }
            : { modelDirectory: options.modelDirectory, localVoice: options.localVoice }),
          provenance: {
            ...options.source.provenance,
            kind: 'session-source-snapshot',
            ...(scriptScore !== undefined && { scriptScore }),
            ...(options.drawnSessionApp && { sessionAppMode: 'drawn' }),
            modelRevision: options.modelRevision
          }
        },
        options.signal,
        pass === 0 && !resumed ? options.onProgress : undefined
      )
      const usedSessionApp = Boolean(
        spec && 'libs' in spec && Array.isArray(spec.libs) && spec.libs.includes('libs/app.js')
      )
      const candidate: Awaited<ReturnType<typeof generateResearchFilm>> = {
        ...result,
        ...(authored.languagePlan && { languagePlan: authored.languagePlan }),
        ...(authored.subtitleFallback && { subtitleFallback: true }),
        title,
        scriptScore,
        usedSessionApp
      }
      if (sceneTour && result.duration > (sceneTour.extensionReason ? 70 : 60)) {
        const seconds = Math.ceil(result.duration)
        if (sceneTimingFeedback)
          throw new Error(
            `The revised scene film still runs ${seconds} seconds including the ending. Shorten the tour before publishing.`
          )
        const words = narrationUnits(
          sceneTour.narration
            .map((cue) => cue.text)
            .join(' ')
            .trim()
        )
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
      candidate.visualIssueCount = visualIssues.length
      const blocking = visualIssues.find((issue) => issue.cardOverflow || issue.opaqueOutline)
      const better =
        !blocking &&
        ranked &&
        (!best ||
          renderFailures < best.renderFailures ||
          (renderFailures === best.renderFailures && textDefects < best.textDefects))
      if (ranked && visualRepairs >= MAX_VISUAL_REPAIR_ROUNDS) {
        if (blocking && !best)
          throw new Error(
            (blocking.cardOverflow ? 'Text still extends outside a film card. ' : '') +
              blocking.message
          )
        if (renderFailures && (!best || best.renderFailures))
          throw new ResearchFilmDraftError(
            'The film still has drawing failures. ' +
              visualIssues
                .filter((issue) => issue.renderFailure)
                .slice(0, 3)
                .map((issue) => issue.message)
                .join(' ')
          )
        if (better || !best) return candidate
        return await restoreBest(best)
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
      boundedRepair = ranked
      repairRound++
      reportRepair()
      if (better && renderFailures === 0 && textDefects > 0 && screenplay)
        await options.repairCheckpoint?.save(options.directory, {
          visualIssues,
          visualRepairs,
          screenplay,
          ...(reviewedSubtitleLanguage && { requestedSubtitleLanguage: reviewedSubtitleLanguage }),
          result: {
            title,
            duration: result.duration,
            preparationMs: result.preparationMs,
            ...(authored.languagePlan && { languagePlan: authored.languagePlan }),
            ...(authored.subtitleFallback && { subtitleFallback: true }),
            scriptScore,
            usedSessionApp
          }
        })
      if (useDrawing) {
        drawSessionApp = true
        visualIssues = []
        reviewedScreenplay = undefined
        reviewedScripts.clear()
        pass = -1
      } else {
        reviewedScreenplay = screenplay
        await rememberScripts(spec, options.directory)
      }

      // These are private staging files. Narration and authoring checkpoints survive rebuilding.
      if (better) {
        if (!ownsBestDirectory) {
          await mkdir(bestDirectory)
          ownsBestDirectory = true
        } else {
          for (const name of draftFiles)
            await rm(join(bestDirectory, name), { recursive: true, force: true })
        }
        await transferFilmDraft(options.directory, bestDirectory)
        best = { renderFailures, textDefects, result: candidate, directory: bestDirectory }
        continue
      }
      for (const name of draftFiles) {
        options.signal.throwIfAborted()
        await rm(join(options.directory, name), { recursive: true, force: true })
      }
    }
  } catch (error) {
    if (
      !best ||
      best.renderFailures ||
      !(error instanceof ResearchFilmDraftError) ||
      options.signal.aborted
    )
      throw error
    return await restoreBest(best)
  } finally {
    if (ownsBestDirectory) await rm(bestDirectory, { recursive: true, force: true })
  }
}
