import type { VideoTimeline } from './timeline.js'

// The Style 01 score follows the appearance of panels. All cues are synthesized
// offline in the generation worker, on the same clock as the HTML player.
export function mixExplanationSound(
  stereo: Float32Array,
  timeline: VideoTimeline,
  rate: number
): void {
  const frames = stereo.length / 2
  const tau = 2 * Math.PI
  const unit = (n: number): number => Math.min(1, Math.max(0, n))
  // Store narration on the left and build the score on the right, then combine.
  for (let i = 1; i < stereo.length; i += 2) stereo[i] = 0
  const put = (at: number, duration: number, sample: (t: number, u: number) => number): void => {
    const start = Math.round(at * rate)
    if (start < 0) return
    const count = Math.min(frames - start, Math.floor(duration * rate))
    for (let i = 0; i < count; i++)
      stereo[(start + i) * 2 + 1] += 0.8 * sample(i / rate, i / (duration * rate))
  }
  let seed = 7
  const noise = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2147483648 - 1
  }
  const sweep = (
    at: number,
    from: number,
    to: number,
    duration: number,
    decay: number,
    gain: number
  ): void =>
    put(
      at,
      duration,
      (t, u) =>
        gain *
        unit(t / 0.002) *
        Math.exp(-t / decay) *
        Math.sin(tau * t * (from + ((to - from) * u) / 2))
    )
  const pop = (at: number, n = 0): void => sweep(at, 480 + n * 90, 760 + n * 90, 0.12, 0.03, 0.16)
  const thunk = (at: number, gain: number): void => sweep(at, 140, 55, 0.25, 0.07, gain)
  const tick = (at: number, f: number, gain: number): void => sweep(at, f, f, 0.04, 0.008, gain)
  const chime = (at: number, f: number, gain: number, duration: number): void => {
    put(at, duration, (t) => {
      const phase = tau * f * t
      return (
        gain *
        unit(t / 0.003) *
        Math.exp(-t / 0.45) *
        (Math.sin(phase) +
          0.35 * Math.sin(2.01 * phase) +
          0.15 * Math.sin(3 * phase) +
          0.3 * Math.sin(1.5 * phase))
      )
    })
  }
  const whoosh = (at: number, duration: number, gain: number): void => {
    let low = 0
    put(at, duration, (_t, u) => {
      low += (0.02 + (0.35 ** 1.5 - 0.02) * u) * (noise() * Math.sqrt(3) - low)
      return gain * 3 * low * Math.sin(Math.PI * u) ** 2
    })
  }
  const stamp = (at: number, gain: number): void => {
    thunk(at, gain)
    put(at, 0.03, (t) => 0.3 * noise() * Math.sqrt(3) * unit(t / 0.0005) * Math.exp(-t / 0.004))
  }
  const first = timeline.scenes[0]
  thunk(0, 0.42)
  whoosh(0, 0.45, 0.12)
  const handoff = Math.max(1.2, first.dur - 0.7)
  whoosh(handoff, 0.6, 0.07)
  tick(first.dur + 0.3, 1900, 0.07)
  for (const scene of timeline.scenes) {
    if (scene.start > 0) whoosh(scene.start - 0.1, 0.55, 0.16)
    for (const panel of scene.panels) {
      const at = scene.start + panel.t_in
      switch (panel.type) {
        case 'title':
          for (let i = 0; i < 3; i++)
            sweep(
              at + (panel.fast ? 0.05 + i * 0.12 : 0.1 + i * 0.25),
              420 + i * 120,
              700 + i * 150,
              0.12,
              0.03,
              0.22
            )
          break
        case 'end_card':
          whoosh(at - 0.3, 0.8, 0.14)
          chime(at + 0.1, 660, 0.16, 2.4)
          chime(at + 0.15, 990, 0.1, 2.4)
          break
        case 'quote':
          sweep(at, 500, 800, 0.12, 0.03, 0.22)
          break
        default:
          whoosh(at - 0.1, 0.7, 0.09)
      }
      const items = panel.items ?? panel.rows ?? panel.marks ?? []
      for (const [n, item] of items.entries()) {
        const t = scene.start + Number(item.t_in)
        if (item.state === 'pass') {
          stamp(t, 0.2)
          chime(t + 0.05, 1175 + n * 110, 0.07, 0.8)
        } else if (item.state === 'fail') thunk(t, 0.28)
        else pop(t, n)
      }
      if (panel.type === 'verdict') {
        stamp(at, 0.3)
        if (panel.tone === 'good') {
          chime(at + 0.02, 880, 0.18, 2)
          chime(at + 0.05, 1320, 0.09, 2)
        } else thunk(at + 0.08, 0.35)
      }
      if (panel.type === 'line_chart' || panel.type === 'progress') {
        const duration = Number(panel.draw ?? (panel.type === 'progress' ? 3 : 2.5))
        for (let i = 0; i < Math.floor(duration / 0.22); i++)
          tick(at + 0.2 + i * 0.22, 1600 + i * 50, 0.05)
        if (panel.type === 'progress' && Number(panel.value) < Number(panel.target))
          thunk(at + 0.2 + duration, 0.4)
        if (panel.band) chime(scene.start + Number(panel.band.t_in), 988, 0.14, 1.6)
      }
      for (const key of ['note_t', 'badge_t', 'total_t', 'foot_t']) {
        if (typeof panel[key] !== 'number' || !panel[key]) continue
        pop(scene.start + Number(panel[key]))
      }
      if (panel.note_t) sweep(scene.start + Number(panel.note_t), 500, 800, 0.12, 0.03, 0.22)
    }
  }

  // Slow Am–F–C–G pad, with a 96 BPM eighth-note pulse. Resample the
  // band-limited pad from 4 kHz to keep the worker's total mixing cost low.
  const chords = [
    [110, 164.81, 220, 261.63],
    [87.31, 130.81, 220, 261.63],
    [130.81, 196, 261.63, 329.63],
    [98, 146.83, 196, 246.94]
  ]
  const padRate = 4000
  const pad = new Float32Array(Math.ceil((frames * padRate) / rate) + 1)
  let padPeak = 0
  for (let i = 0; i < pad.length; i++) {
    const t = i / padRate,
      current = Math.floor(t / 4)
    for (let k = Math.max(0, current - 1); k <= current; k++) {
      const local = t - k * 4
      const envelope = unit(local / 1.2) * unit((5 - local) / 1.2)
      if (!envelope) continue
      for (const f of chords[k % 4]) {
        const phase = tau * f * t
        pad[i] +=
          envelope * (Math.sin(phase) + 0.5 * Math.sin(phase * 1.003) + 0.25 * Math.sin(phase * 2))
      }
    }
    pad[i] *= 0.6 + 0.4 * Math.sin(tau * 0.25 * t) ** 2
    padPeak = Math.max(padPeak, Math.abs(pad[i]))
  }
  const beat = 60 / 96 / 2
  let peak = 0
  // Use 50 ms of voice energy and a 300 ms smoothed duck, centred just as in the skill.
  const active = new Uint8Array(frames)
  const voiceRadius = Math.round(rate * 0.025),
    duckRadius = Math.round(rate * 0.15)
  let energy = 0,
    count = 0
  for (let i = -voiceRadius; i < frames; i++) {
    if (i + voiceRadius < frames) energy += Math.abs(stereo[(i + voiceRadius) * 2])
    if (i - voiceRadius >= 0) energy -= Math.abs(stereo[(i - voiceRadius) * 2])
    if (i >= 0) active[i] = Number(energy / (2 * voiceRadius) > 0.01)
  }
  for (let i = -duckRadius; i < frames; i++) {
    if (i + duckRadius < frames) count += active[i + duckRadius]
    if (i - duckRadius >= 0) count -= active[i - duckRadius]
    if (i < 0) continue
    const t = i / rate,
      position = (i * padRate) / rate,
      index = Math.floor(position),
      fraction = position - index
    const chord =
      (pad[index] * (1 - fraction) + pad[index + 1] * fraction) * (0.09 / (padPeak || 1))
    const beatIndex = Math.floor(t / beat),
      phase = t - beatIndex * beat
    const pulse =
      phase < 0.03
        ? 0.025 *
          (beatIndex % 2 ? 0.5 : 1) *
          unit(phase / 0.001) *
          Math.sin(tau * 1200 * phase) *
          Math.exp(-phase / 0.008)
        : 0
    const music = (chord + pulse) * unit(t / 1.5) * unit((timeline.duration + 0.3 - t) / 2.5)
    const value =
      0.95 * stereo[i * 2] + stereo[i * 2 + 1] + music * (1 - (0.55 * count) / (2 * duckRadius))
    stereo[i * 2] = stereo[i * 2 + 1] = value
    peak = Math.max(peak, Math.abs(value))
  }
  if (peak > 0.89) for (let i = 0; i < stereo.length; i++) stereo[i] *= 0.89 / peak
}
