import { z } from 'zod'

export const sceneSoundCue = z.object({
  id: z.string().min(1).max(100),
  sound: z.enum(['approach', 'pass', 'lift', 'draw', 'pin', 'points', 'key', 'enter']),
  from: z.number().nonnegative(),
  to: z.number().positive(),
  crest: z.number().optional(),
  pan: z.tuple([z.number().min(-1).max(1), z.number().min(-1).max(1)]),
  peakDb: z.number().min(-80).max(0)
})
type Cue = z.infer<typeof sceneSoundCue>

export function closingKeySounds(ending: {
  brandAt: number
  address: { at: number; enterAt: number; keys: number[] }
}): Cue[] {
  const start = ending.brandAt + ending.address.at
  const keys: Cue[] = ending.address.keys.map((offset, index) => ({
    id: 'address-' + index,
    sound: 'key',
    from: start + offset,
    to: start + offset + 0.042,
    pan: [0, 0],
    peakDb: -29.5 - [0, 2, 1, 3, 0.5][index % 5]!
  }))
  const enter = start + ending.address.enterAt
  keys.push({
    id: 'enter',
    sound: 'enter',
    from: enter,
    to: enter + 0.065,
    pan: [0, 0],
    peakDb: -25
  })
  return keys
}

// A swept noise band for movement, short damped resonances for physical contacts.
// Seed per cue so preview, export and a resumed build reproduce the same sound.
export function mixSceneEffects(mono: Float32Array, cues: Cue[], rate: number): Float32Array {
  const stereo = new Float32Array(2 * mono.length)
  for (let i = 0; i < mono.length; i++) stereo[2 * i] = stereo[2 * i + 1] = mono[i]!
  for (const cue of cues) {
    const offset = Math.round(cue.from * rate)
    const size = Math.min(Math.round(cue.to * rate) - offset, mono.length - offset)
    if (size < 2) continue
    const motion =
      cue.sound === 'approach' ||
      cue.sound === 'pass' ||
      cue.sound === 'lift' ||
      cue.sound === 'draw'
    const frequency = cue.sound === 'enter' ? 540 : cue.sound === 'pin' ? 1040 : 850
    const gain = 10 ** (cue.peakDb / 20)
    const crest = Math.min(
      0.99,
      Math.max(0.01, ((cue.crest ?? (cue.from + cue.to) / 2) - cue.from) / (cue.to - cue.from))
    )
    let seed = 1
    for (const ch of cue.id) seed = Math.imul(31, seed) + ch.charCodeAt(0)
    let low = 0,
      band = 0
    for (let i = 0; i < size; i++) {
      const u = i / (size - 1)
      seed = (Math.imul(1664525, seed) + 1013904223) | 0
      const noise = seed / 2147483648
      const envelope = Math.sin((Math.PI / 2) * Math.min(u / crest, (1 - u) / (1 - crest))) ** 2
      const center = motion ? 640 + envelope * (cue.sound === 'lift' ? 1740 : 1290) : 1900
      const coefficient = 2 * Math.sin((Math.PI * center) / rate)
      low += coefficient * band
      band += coefficient * (noise - low - 0.85 * band)
      const t = i / rate
      const contact =
        (Math.sin(2 * Math.PI * frequency * t) * Math.exp(-t / 0.012) +
          band * Math.exp(-t / 0.005)) *
        Math.min(1, t / 0.002)
      const value = gain * Math.max(-1, Math.min(1, motion ? band * envelope : contact))
      const pan = cue.pan[0] + u * (cue.pan[1] - cue.pan[0])
      const angle = ((pan + 1) * Math.PI) / 4
      stereo[2 * (offset + i)] += value * Math.cos(angle)
      stereo[2 * (offset + i) + 1] += value * Math.sin(angle)
    }
  }
  return stereo
}
