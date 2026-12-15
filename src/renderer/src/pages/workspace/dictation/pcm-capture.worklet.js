/* eslint-disable @typescript-eslint/explicit-function-return-type -- Chromium loads this worklet as plain JavaScript. */
// The AudioContext resamples to 16 kHz. Bound raw audio even if the renderer is suspended.
class DictationCapture extends AudioWorkletProcessor {
  constructor(options) {
    super()
    this.pcm = new Int16Array(60 * sampleRate)
    this.preview = options.processorOptions?.preview
    this.sent = 0
    this.written = 0
    this.meterSamples = 0
    this.meterEnergy = 0
    this.audibleSamples = 0
    this.port.onmessage = ({ data }) => {
      if (data === 'finish') this.finish()
    }
  }

  finish() {
    if (!this.pcm) return
    const pcm =
      this.audibleSamples >= sampleRate / 12 ? this.pcm.slice(0, this.written) : new Int16Array()
    this.pcm = null
    this.port.postMessage({ pcm }, [pcm.buffer])
  }

  process(inputs) {
    if (!this.pcm) return false
    const input = inputs[0]?.[0]
    if (!input?.length) return true
    const count = Math.min(input.length, this.pcm.length - this.written)
    let energy = 0
    for (let i = 0; i < count; i++) {
      const value = Math.max(-1, Math.min(1, input[i]))
      energy += value * value
      this.pcm[this.written++] = Math.round(value * (value < 0 ? 32768 : 32767))
    }
    const rms = Math.sqrt(energy / count)
    if (rms > 0.002) this.audibleSamples += count
    this.meterEnergy += energy
    this.meterSamples += count
    if (this.meterSamples >= sampleRate / 12) {
      const level = Math.min(1, 12 * Math.sqrt(this.meterEnergy / this.meterSamples))
      this.port.postMessage({ level })
      this.meterSamples = 0
      this.meterEnergy = 0
    }
    if (this.preview && this.written - this.sent >= sampleRate / 2) {
      const chunk = this.pcm.slice(this.sent, this.written)
      this.port.postMessage({ chunk }, [chunk.buffer])
      this.sent = this.written
    }
    if (this.written === this.pcm.length) this.finish()
    return this.pcm !== null
  }
}
registerProcessor('composer-dictation-capture', DictationCapture)
