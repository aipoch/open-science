import workletUrl from './pcm-capture.worklet.js?url&no-inline'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../../shared/web-caller-location'

export const supportsBrowserDictation = (): boolean =>
  document.documentElement.getAttribute(WEB_CALLER_LOCATION_ATTRIBUTE) === 'local' &&
  window.isSecureContext &&
  typeof navigator.mediaDevices?.getUserMedia === 'function' &&
  typeof AudioWorkletNode !== 'undefined' &&
  typeof AudioContext !== 'undefined' &&
  typeof Uint8Array.prototype.toBase64 === 'function' &&
  typeof window.api.localModels?.prepareTranscription === 'function' &&
  typeof window.api.localModels?.cancelTranscription === 'function'

export class MicrophoneDisconnected extends Error {}

/** Releases late microphone grants even when the user cancels an OS prompt. */
export async function captureDictation(
  signal: AbortSignal,
  callbacks: {
    onReady: (stop: () => void) => void
    onChunk?: (pcm: Int16Array) => void
    onLevel: (level: number) => void
  }
): Promise<Int16Array> {
  signal.throwIfAborted()
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true },
    video: false
  })
  const stopTracks = (): void => stream.getTracks().forEach((track) => track.stop())
  let context: AudioContext | undefined
  let node: AudioWorkletNode | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  const recording = Promise.withResolvers<Int16Array>()
  const abort = (): void => {
    stopTracks()
    recording.reject(new DOMException('Recording cancelled', 'AbortError'))
  }
  const deviceLost = (): void =>
    recording.reject(new MicrophoneDisconnected('Microphone disconnected'))
  // A cancellation may race worklet loading before the final await.
  void recording.promise.catch(() => undefined)
  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    const track = stream.getAudioTracks()[0]
    if (!track || track.readyState === 'ended')
      throw new MicrophoneDisconnected('Microphone disconnected')
    track.addEventListener('ended', deviceLost, { once: true })
    context = new AudioContext({ sampleRate: 16_000 })
    await Promise.race([context.audioWorklet.addModule(workletUrl), recording.promise])
    signal.throwIfAborted()
    node = new AudioWorkletNode(context, 'composer-dictation-capture', {
      processorOptions: { preview: Boolean(callbacks.onChunk) },
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      channelCountMode: 'explicit'
    })
    const captureFailed = (): void => recording.reject(new Error('Audio capture failed'))
    node.onprocessorerror = captureFailed
    node.port.onmessage = ({
      data
    }: MessageEvent<{ level: number } | { pcm: Int16Array } | { chunk: Int16Array }>) => {
      if ('pcm' in data) recording.resolve(data.pcm)
      else if ('chunk' in data) callbacks.onChunk?.(data.chunk)
      else callbacks.onLevel(data.level)
    }
    context.createMediaStreamSource(stream).connect(node)
    await Promise.race([context.resume(), recording.promise])
    signal.throwIfAborted()
    const stop = (): void => {
      stopTracks()
      node?.port.postMessage('finish')
      clearTimeout(timeout)
      timeout = setTimeout(captureFailed, 2000)
    }
    timeout = setTimeout(stop, 60_000)
    callbacks.onReady(stop)
    return await recording.promise
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', abort)
    stream.getAudioTracks()[0]?.removeEventListener('ended', deviceLost)
    stopTracks()
    node?.port.close()
    node?.disconnect()
    if (context && context.state !== 'closed') await context.close()
  }
}
