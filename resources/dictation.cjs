/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type -- Standalone CommonJS entry loads the native addon. */
// The host supplies verified paths and one bounded 16 kHz mono PCM request at a time.
const { readFileSync } = require('node:fs')

// sherpa-onnx reserves 50 of its 3000 frames for padding. Keep each window below 29.5 s.
function whisperEnd(samples, start) {
  const rate = 16000
  const maxWindow = 29 * rate
  if (samples.length <= maxWindow) return samples.length
  const limit = Math.min(samples.length, start + maxWindow)
  const frame = rate / 50
  let quiet = 0
  for (let i = start + 6 * rate; i + frame <= limit; i += frame) {
    let energy = 0
    for (let j = i; j < i + frame; j++) energy += samples[j] * samples[j]
    quiet = energy / frame < 0.005 ** 2 ? quiet + frame : 0
    if (quiet >= 0.3 * rate) return i + frame - quiet / 2
  }
  return limit
}

function createDecoder() {
  const [, , addonPath, language, tokens, model, decoder] = process.argv
  const addon = require(addonPath)
  const recognizer = addon.createOfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      ...(language === 'auto'
        ? { senseVoice: { model, language, useInverseTextNormalization: 1 } }
        : { whisper: { encoder: model, decoder, language, task: 'transcribe' } }),
      tokens,
      numThreads: 2,
      provider: 'cpu',
      debug: 0
    }
  })
  return async (bytes) => {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length % 2 || bytes.length > 1_920_000)
      throw new Error('Invalid PCM')
    const samples = new Float32Array(bytes.length / 2)
    for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2) / 32768
    const parts = []
    for (let offset = 0; offset < samples.length;) {
      const end = language === 'auto' ? samples.length : whisperEnd(samples, offset)
      const stream = addon.createOfflineStream(recognizer)
      addon.acceptWaveformOffline(stream, {
        sampleRate: 16000,
        samples: samples.subarray(offset, end)
      })
      const { text } = JSON.parse(await addon.decodeOfflineStreamAsync(recognizer, stream))
      if (typeof text !== 'string') throw new Error()
      parts.push(text.trim())
      offset = end
    }
    return parts.filter(Boolean).join(' ')
  }
}

const decode = createDecoder()
if (process.send) {
  process.on('message', async (pcm) => {
    try {
      process.send(await decode(pcm))
    } catch {
      process.exit(1)
    }
  })
} else {
  decode(readFileSync(0)).then(
    (text) => process.stdout.write(text),
    () => {
      process.exitCode = 1
    }
  )
}
