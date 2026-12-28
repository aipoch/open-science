export const MAX_WAV_BYTES = 64 * 1024 * 1024

const readTag = (view: DataView, offset: number): string =>
  String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  )

/** Decode a RIFF/WAVE payload (PCM 16/24/32-bit or IEEE float32, any channel count) to mono. */
export const decodeWav = (bytes: Uint8Array): { samples: Float32Array; sampleRate: number } => {
  if (bytes.byteLength > MAX_WAV_BYTES) throw new Error('Remote speech audio is too large')
  if (bytes.byteLength < 12)
    throw new Error('Remote speech response is not a WAV file: missing RIFF header')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (readTag(view, 0) !== 'RIFF' || readTag(view, 8) !== 'WAVE')
    throw new Error('Remote speech response is not a WAV file')
  let offset = 12
  let format = 0,
    channels = 0,
    sampleRate = 0,
    bits = 0,
    dataOffset = -1,
    dataLength = 0
  while (offset + 8 <= bytes.byteLength) {
    const tag = readTag(view, offset)
    const declaredSize = view.getUint32(offset + 4, true)
    const body = offset + 8
    // Pipe writers cannot seek back to fill in the final data chunk length.
    const size =
      tag === 'data' && declaredSize === 0xffffffff ? bytes.byteLength - body : declaredSize
    if (body + size > bytes.byteLength) throw new Error('Remote speech WAV chunk is truncated')
    if (tag === 'fmt ') {
      if (size < 16) throw new Error('Remote speech WAV format chunk is invalid')
      format = view.getUint16(body, true)
      channels = view.getUint16(body + 2, true)
      sampleRate = view.getUint32(body + 4, true)
      bits = view.getUint16(body + 14, true)
    } else if (tag === 'data') {
      dataOffset = body
      dataLength = size
      break
    }
    offset = body + size + (size & 1)
  }
  if (dataOffset < 0) throw new Error('Remote speech WAV is missing its data chunk')
  if (channels < 1 || sampleRate < 1) throw new Error('Remote speech WAV format is invalid')
  const bytesPerSample = bits / 8
  const frameBytes = channels * bytesPerSample
  if (
    !Number.isInteger(bytesPerSample) ||
    bytesPerSample < 1 ||
    (format !== 1 && format !== 3) ||
    (format === 1 && bits !== 16 && bits !== 24 && bits !== 32) ||
    (format === 3 && bits !== 32)
  )
    throw new Error(
      `Remote speech WAV encoding (format ${format}, ${bits}-bit) is not supported; request wav output`
    )
  const frames = dataLength / frameBytes
  if (!Number.isInteger(frames)) throw new Error('Remote speech WAV contains a partial audio frame')
  if (frames < 1) throw new Error('Remote speech WAV contains no audio frames')
  const sample = (index: number): number => {
    const at = dataOffset + index * bytesPerSample
    if (format === 3) return view.getFloat32(at, true)
    if (bits === 16) return view.getInt16(at, true) / 32768
    if (bits === 32) return view.getInt32(at, true) / 2147483648
    const raw = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16)
    return (raw & 0x800000 ? raw - 0x1000000 : raw) / 8388608
  }
  const samples = new Float32Array(frames)
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0
    for (let channel = 0; channel < channels; channel++) sum += sample(frame * channels + channel)
    samples[frame] = sum / channels
  }
  return { samples, sampleRate }
}

export const pcm16WavBytes = (sampleCount: number): number => 44 + sampleCount * 2

export function encodeWav(samples: Float32Array, sampleRate: number, channels = 1): Buffer {
  if (
    !Number.isInteger(sampleRate) ||
    sampleRate <= 0 ||
    ![1, 2].includes(channels) ||
    samples.length % channels
  )
    throw new Error('Invalid PCM format')
  const buffer = Buffer.alloc(pcm16WavBytes(samples.length))
  buffer.write('RIFF')
  buffer.writeUInt32LE(buffer.length - 8, 4)
  buffer.write('WAVEfmt ', 8)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * channels * 2, 28)
  buffer.writeUInt16LE(channels * 2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(samples.length * 2, 40)
  samples.forEach((value, i) => {
    if (!Number.isFinite(value)) throw new Error('Nonfinite audio sample')
    buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, value)) * 32767), 44 + i * 2)
  })
  return buffer
}
