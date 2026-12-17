import { cuePattern, cueWord, normalizeVideoCue } from './cues.js'
import { videoIllustrationSchema } from './illustration.js'

import { isBrandLine, narrationUnits, type FilmLanguagePlan } from './narration-language.js'
export type VideoLine = { caption: string; captionZh?: string; auxCaption?: string; say?: string }
export type VideoPanel = {
  type: string
  at?: string
  until?: string
  items?: Array<{ at?: string; [key: string]: unknown }>
  rows?: Array<{ at?: string; [key: string]: unknown }>
  marks?: Array<{ at?: string; [key: string]: unknown }>
  elements?: Array<{ at?: string; [key: string]: unknown }>
  left?: { at?: string; [key: string]: unknown }
  right?: { at?: string; [key: string]: unknown }
  band?: { at?: string; [key: string]: unknown }
  [key: string]: unknown
}
export type VideoScene = {
  id: string
  msg: number
  lines: VideoLine[]
  panels: VideoPanel[]
  [key: string]: unknown
}
export type VideoSpec = { scenes: VideoScene[]; languagePlan?: FilmLanguagePlan }
export type WordTime = [word: string, start: number, end: number]
export type ResolvedLine = {
  key: string
  caption: string
  captionZh?: string
  auxCaption?: string
  t0: number
  t1: number
  voiced: boolean
  words: WordTime[]
}
export type ResolvedPanel = VideoPanel & { t_in: number; t_out: number | null; occ_from: number }
export type ResolvedScene = Omit<VideoScene, 'lines' | 'panels'> & {
  id: string
  start: number
  dur: number
  veil: number
  lines: ResolvedLine[]
  panels: ResolvedPanel[]
}
export type VoiceTiming = { duration: number; words: Array<[number, number]> }
const round = (n: number): number => Math.round(n * 1000) / 1000
const punctuation = /[,.?!—:;]$/u
// The stage uses 46 px captions in landscape and 64 px in portrait. Estimate letter
// widths here, then the desktop review measures the actual font in the caption box.
function captionPhrases(
  words: WordTime[],
  maxWords: number,
  maxWidth: number,
  stopAtPunctuation: boolean
): WordTime[][] {
  const phrases: WordTime[][] = []
  let phrase: WordTime[] = []
  let width = 0
  for (const word of words) {
    let wordWidth = 0
    for (const ch of word[0]) {
      if ('MWmw'.includes(ch)) wordWidth += 1.55
      else if (/\p{Lu}/u.test(ch)) wordWidth += 1.3
      else wordWidth += "iljtfrI.,:;'!|() ".includes(ch) ? 0.5 : 1
    }
    if (phrase.length && (phrase.length >= maxWords || width + 0.5 + wordWidth > maxWidth)) {
      phrases.push(phrase)
      phrase = []
      width = 0
    }
    width += (phrase.length ? 0.5 : 0) + wordWidth
    phrase.push(word)
    if (stopAtPunctuation && phrase.length >= 2 && punctuation.test(word[0])) {
      phrases.push(phrase)
      phrase = []
      width = 0
    }
  }
  if (phrase.length) phrases.push(phrase)
  return phrases
}
const itemKeys: Record<string, 'items' | 'rows' | 'marks'> = {
  stats: 'items',
  bars: 'items',
  criteria: 'items',
  checklist: 'items',
  steps: 'items',
  report: 'rows',
  line_chart: 'marks'
}
/** Normalize only presentation cues, before the schema and checkpoint see the draft. */
export function normalizePanelWordCues(scene: unknown): void {
  if (!isRecord(scene) || !Array.isArray(scene.lines) || !scene.lines.length) return
  if (!scene.lines.every((line) => isRecord(line) && typeof line.caption === 'string')) return
  if (!Array.isArray(scene.panels)) return
  const captions = scene.lines.map((line) => line.caption as string)
  const normalizeFields = (fields: unknown, panel = false, defaultInvalid = false): void => {
    if (!isRecord(fields)) return
    for (const key of ['at', 'until', 'note_at', 'badge_at', 'total_at', 'foot_at']) {
      const cue = fields[key]
      if (typeof cue !== 'string') {
        if (defaultInvalid && key === 'at') delete fields[key]
        continue
      }
      let value: string | undefined
      try {
        value = normalizeVideoCue(cue, captions)
      } catch {
        if (defaultInvalid && key === 'at') delete fields[key]
        continue
      }
      if (value !== undefined) fields[key] = value
      else if (panel && key === 'at') fields[key] = '0'
      else delete fields[key]
    }
  }
  for (const panel of scene.panels) {
    if (!isRecord(panel)) continue
    normalizeFields(panel, true)
    for (const items of [panel.items, panel.rows, panel.marks, panel.elements])
      if (Array.isArray(items)) items.forEach((item) => normalizeFields(item))
    for (const part of [panel.left, panel.band]) normalizeFields(part)
    normalizeFields(panel.right, false, panel.type === 'compare')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function resolveVideoCue(cue: string, scene: Pick<ResolvedScene, 'dur' | 'lines'>): number {
  const match = cuePattern.exec(cue)
  if (!match) throw new Error(`Invalid cue: ${cue}`)
  const [, base, tail, word, offset] = match
  const delta = Number(offset ?? 0)
  if (base === 'end') {
    if (tail) throw new Error(`Invalid end cue: ${cue}`)
    return scene.dur + delta
  }
  const line = scene.lines[Number(base)]
  if (!line) throw new Error(`Cue references missing line: ${cue}`)
  if (!tail) return line.t0 + delta
  if (tail === '.end') return line.t1 + delta
  if (!line.words.length) return line.t0 + delta
  const key = cueWord(word)
  if (!key) throw new Error(`Empty cue word: ${cue}`)
  const found = line.words.find(([text]) => cueWord(text).startsWith(key))
  if (!found) throw new Error(`Cue word not found: ${cue}`)
  return found[1] + delta
}

function alignWords(
  caption: string,
  start: number,
  duration: number,
  measured?: VoiceTiming
): WordTime[] {
  const words = caption.trim().split(/\s+/u)
  if (measured) {
    if (measured.words.length !== words.length)
      throw new Error('Caption alignment word count mismatch')
    let previousEnd = 0
    return measured.words.map(([a, b], index) => {
      // The skill may align two caption tokens to the same spoken number or phrase.
      const shared = index > 0 && a === measured.words[index - 1][0] && b === previousEnd
      if (
        ![a, b].every(Number.isFinite) ||
        a < 0 ||
        (a < previousEnd && !shared) ||
        b < a ||
        b > duration + 0.001
      ) {
        throw new Error('Caption alignment is non-monotonic or outside narration')
      }
      previousEnd = b
      return [words[index], start + a, start + b]
    })
  }
  return estimateWordTimings(words, duration).map(([a, b], i) => [words[i], start + a, start + b])
}

export function estimateWordTimings(words: string[], duration: number): VoiceTiming['words'] {
  const weights = words.map((w) => w.length + 2 + (punctuation.test(w) ? 4 : 0))
  const total = weights.reduce((a, b) => a + b, 0)
  let elapsed = 0
  return weights.map((weight) => {
    const a = (duration * elapsed) / total
    elapsed += weight
    return [a, (duration * elapsed) / total]
  })
}

function panelTiming(panel: VideoPanel, scene: ResolvedScene, hook: boolean): ResolvedPanel {
  const cue = (value: unknown, fallback: number): number =>
    value === undefined ? fallback : resolveVideoCue(String(value), scene)
  const latestEntrance = Math.max(0, scene.dur - 0.6)
  const earliestEntrance = hook ? 0 : Math.min(0.5, latestEntrance)
  const t = round(
    Math.max(
      earliestEntrance,
      Math.min(latestEntrance, cue(panel.at, hook ? 0 : scene.lines[0].t0))
    )
  )
  const exit = Math.min(scene.dur, Math.max(cue(panel.until, scene.dur), t + 0.55))
  const out = panel.until === undefined || exit <= t + 0.5 ? null : round(exit)
  const reveal = (time: number, min = t): number =>
    round(Math.min(Math.max(t, (out ?? scene.dur) - 0.2), Math.max(min, time)))
  const result: ResolvedPanel = { ...panel, t_in: t, t_out: out, occ_from: 0 }
  let last = t
  const revealItems = (
    items: NonNullable<VideoPanel['items']>,
    stagger: number
  ): NonNullable<VideoPanel['items']> => {
    let next = t + stagger
    return items.map((item) => {
      last = reveal(cue(item.at, next), last)
      next = last + stagger
      return { ...item, t_in: last }
    })
  }
  if (panel.type === 'illustration') result.elements = revealItems(panel.elements!, 0)
  if (hook && panel.type === 'title') result.fast = true
  const key = itemKeys[panel.type]
  if (key && panel[key]) result[key] = revealItems(panel[key], 0.35)
  if (panel.type === 'compare' && panel.left)
    result.left = { ...panel.left, t_in: reveal(cue(panel.left.at, t + 0.2)) }
  if (panel.type === 'compare' && panel.right)
    result.right = {
      ...panel.right,
      t_in: reveal(cue(panel.right.at, t + 0.6), t + 0.3)
    }
  if (panel.type === 'line_chart' && panel.band)
    result.band = { ...panel.band, t_in: reveal(cue(panel.band.at, t + Number(panel.draw ?? 2.5))) }
  for (const field of ['note', 'badge', 'total', 'foot']) {
    if (panel[field])
      result[`${field}_t`] =
        panel.type === 'title'
          ? reveal(cue(panel[`${field}_at`], 0), t + 0.6)
          : reveal(cue(panel[`${field}_at`], last + 0.6))
  }
  return result
}

/** Use the authored reveal window first. Any unread text continues after narration,
 * including when an explicit exit reserves the middle of the scene for another panel. */
function scheduleVerdictReading(scene: ResolvedScene): void {
  const authoredEnd = scene.dur
  const continuations: ResolvedPanel[] = []
  for (const panel of scene.panels) {
    if (panel.type !== 'verdict' || typeof panel.text !== 'string' || panel.text.length <= 40)
      continue
    // Approximate reading time independently of the actual page breaks in each aspect ratio.
    const units = Array.from(panel.text).reduce(
      (sum, char) =>
        sum +
        (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(char)
          ? 2
          : 1),
      0
    )
    const end = panel.t_out ?? authoredEnd
    const available = end - panel.t_in
    const duration = Math.max(available, units / 18 + 0.8)
    panel.reading = { offset: 0, duration }
    if (duration <= available) continue
    if (end === authoredEnd && scene.dur === authoredEnd) {
      scene.dur = round(authoredEnd + duration - available)
      panel.t_out = scene.dur
    } else {
      const start = scene.dur
      scene.dur = round(start + duration - available)
      continuations.push({
        ...panel,
        t_in: start,
        t_out: scene.dur,
        occ_from: start,
        reading: { offset: available, duration }
      })
      panel.t_out = end
    }
  }
  if (scene.dur > authoredEnd) {
    for (const panel of scene.panels)
      if (panel.type === 'verdict' && panel.t_out === null) panel.t_out = authoredEnd
    scene.panels.push(...continuations)
  }
}

/** Estimated timing is explicitly preview-only. Published narration requires measured durations. */
export type VideoTimeline = {
  fps: number
  duration: number
  frames: number
  scenes: ResolvedScene[]
  captions: Record<'16x9' | '9x16', CaptionChunk[]>
}
type CaptionChunk = {
  words: WordTime[]
  end: number
  captionZh?: string
  auxCaption?: string
  start?: number
  text?: string
}

export function buildVideoTimeline(
  spec: VideoSpec,
  voices: Record<string, VoiceTiming>,
  preview = false
): VideoTimeline {
  if (!Array.isArray(spec.scenes) || !spec.scenes.length || spec.scenes.length > 100)
    throw new Error('Expected 1–100 scenes')
  const ids = new Set<string>()
  const staticText = !!spec.languagePlan && spec.languagePlan.spoken !== 'en'
  let totalLines = 0
  let totalCharacters = 0
  const scenes: ResolvedScene[] = []
  let start = 0
  for (const [index, scene] of spec.scenes.entries()) {
    const veil = scene.veil ?? 0.6
    if (typeof veil !== 'number' || !Number.isFinite(veil) || veil < 0 || veil > 1)
      throw new Error('Scene veil must be a number between 0 and 1')
    if (!/^[a-zA-Z][\w-]{0,63}$/.test(scene.id) || ids.has(scene.id))
      throw new Error('Invalid or duplicate scene ID')
    ids.add(scene.id)
    if (!Array.isArray(scene.lines) || !scene.lines.length || scene.lines.length > 100)
      throw new Error('Expected 1–100 narration lines')
    if (!Array.isArray(scene.panels) || scene.panels.length > 50) throw new Error('Invalid panels')
    totalLines += scene.lines.length
    totalCharacters += scene.lines.reduce(
      (sum, line) => sum + (typeof line.caption === 'string' ? line.caption.length : 0),
      0
    )
    if (totalLines > 120 || totalCharacters > 12000)
      throw new Error(
        'Split this explanation into smaller videos (120 lines / 12000 characters maximum)'
      )
    for (const panel of scene.panels) {
      if (
        ![
          'title',
          'stats',
          'bars',
          'line_chart',
          'criteria',
          'checklist',
          'formula',
          'progress',
          'quote',
          'steps',
          'compare',
          'figure',
          'report',
          'verdict',
          'animation',
          'illustration',
          'end_card'
        ].includes(panel.type)
      )
        throw new Error('Unsupported video panel type')
      if (panel.type === 'illustration') videoIllustrationSchema.parse(panel)
      for (const key of ['items', 'rows', 'marks'] as const)
        if (
          panel[key] !== undefined &&
          (!Array.isArray(panel[key]) ||
            panel[key].length > 100 ||
            panel[key].some((item) => !item || typeof item !== 'object'))
        )
          throw new Error('Invalid panel items')
    }
    let current = index === 0 ? 0.3 : 0.45
    const lines = scene.lines.map((line, n): ResolvedLine => {
      if (typeof line.caption !== 'string' || !line.caption.trim() || line.caption.length > 5000)
        throw new Error('Invalid caption')
      if (
        line.captionZh !== undefined &&
        (typeof line.captionZh !== 'string' || !line.captionZh.trim() || line.captionZh.length > 64)
      )
        throw new Error('Keep each Chinese subtitle between 1 and 64 characters.')
      const key = `${scene.id}_${n}`
      const voice = voices[key]
      if (!voice && !preview) throw new Error(`Missing narration: ${key}`)
      const duration =
        voice?.duration ?? round(narrationUnits(line.say || line.caption) / 2.6 + 0.35)
      if (!Number.isFinite(duration) || duration <= 0 || duration > 300)
        throw new Error(`Invalid narration duration: ${key}`)
      const result = {
        key,
        caption: line.caption,
        ...(line.auxCaption && { auxCaption: line.auxCaption }),
        ...(line.captionZh && !spec.languagePlan ? { captionZh: line.captionZh } : {}),
        ...(spec.languagePlan?.auxiliary === 'zh' &&
          !line.auxCaption &&
          line.captionZh && { auxCaption: line.captionZh }),
        t0: round(current),
        t1: round(current + duration),
        voiced: !!voice,
        words: staticText ? [] : alignWords(line.caption, current, duration, voice)
      }
      current += duration + 0.3
      return result
    })
    const dur = round(lines.at(-1)!.t1 + (index === spec.scenes.length - 1 ? 2 : 0.6))
    const resolved: ResolvedScene = { ...scene, veil, start: round(start), dur, lines, panels: [] }
    resolved.panels = scene.panels.map((p) => panelTiming(p, resolved, index === 0))
    for (const p of resolved.panels)
      p.occ_from = Math.max(
        0,
        ...resolved.panels
          .filter((q) => q !== p && q.t_out !== null && q.t_out <= p.t_in + 1e-6)
          .map((q) => q.t_out!)
      )
    scheduleVerdictReading(resolved)
    const card = resolved.panels.at(-1)
    if (scene.role === 'outro' && index === spec.scenes.length - 1 && card?.type === 'end_card') {
      // The logo, tagline and byline reveal over 4.1 seconds. Reserve their own
      // space and leave a settled frame before the final fade, even with short voice.
      const content = resolved.panels.slice(0, -1)
      if (content.length) {
        const handoff = Math.max(card.t_in, ...content.map((panel) => panel.t_out ?? resolved.dur))
        card.t_in = handoff
        for (const panel of content) panel.t_out ??= handoff
      }
      card.occ_from = card.t_in
      card.t_out = null
      resolved.dur = round(Math.max(resolved.dur, card.t_in + 5))
    }
    scenes.push(resolved)
    start += resolved.dur
  }
  if (start > 3600) throw new Error('Video exceeds one hour')
  const chunks: CaptionChunk[] = []
  for (const [i, scene] of scenes.entries())
    for (const [j, line] of scene.lines.entries()) {
      if (staticText) {
        if (!isBrandLine(spec, i, j))
          chunks.push({
            start: round(scene.start + line.t0),
            end: round(scene.start + line.t1),
            text: line.caption,
            words: [],
            auxCaption: line.auxCaption
          })
        continue
      }
      const timed = line.words.map<WordTime>(([word, a, b]) => [
        word,
        round(scene.start + a),
        round(scene.start + b)
      ])
      for (const words of captionPhrases(timed, 7, 42, true))
        chunks.push({
          words,
          end: round(words.at(-1)![2] + 0.35),
          ...(line.auxCaption && { auxCaption: line.auxCaption }),
          ...(line.captionZh ? { captionZh: line.captionZh } : {})
        })
    }
  chunks.forEach((chunk, i) => {
    if (staticText) return
    const next = chunks[i + 1]?.words[0][1]
    if (next !== undefined && next - chunk.words.at(-1)![2] < 0.6) chunk.end = next
  })
  const tall = chunks.flatMap((chunk) => {
    if (staticText) return [chunk]
    const parts = captionPhrases(chunk.words, 4, 22, false)
    return parts.map((words, i) => ({
      words,
      end: parts[i + 1]?.[0][1] ?? chunk.end,
      ...(chunk.auxCaption && { auxCaption: chunk.auxCaption }),
      ...(chunk.captionZh ? { captionZh: chunk.captionZh } : {})
    }))
  })
  return {
    fps: 30,
    duration: round(start),
    frames: Math.ceil(round(start) * 30),
    scenes,
    captions: { '16x9': chunks, '9x16': tall }
  }
}
