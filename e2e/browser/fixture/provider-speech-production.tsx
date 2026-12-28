import '@/assets/main.css'
import { createRoot } from 'react-dom/client'
import { useAnswerSpeech } from '@/pages/workspace/use-answer-speech'
import type {
  SpeechPcmChunkRequest,
  SpeechPcmChunkResult,
  SpeechSegmentRequest,
  SpeechSegmentResult
} from '../../../src/shared/speech-answer'
import { initI18n } from '@/i18n'

initI18n('en')

const pcm = btoa(
  Array.from({ length: 4_800 }, (_, sample) => {
    const value = Math.round(2048 * Math.sin(sample * ((2 * Math.PI * 440) / 24_000)))
    return String.fromCharCode(value & 255, (value >> 8) & 255)
  }).join('')
)
const nextAudio = Promise.withResolvers<void>()
let reads = 0
let cancellations = 0
const readAnswerPcmChunk = async (
  request: SpeechPcmChunkRequest
): Promise<SpeechPcmChunkResult> => {
  if (request.sequence === 1) await nextAudio.promise
  reads++
  return {
    supported: true,
    requestId: request.requestId,
    messageId: 'message-1',
    sequence: request.sequence,
    pcmBase64: request.sequence < 2 ? pcm : '',
    sampleRate: 24_000,
    channels: 1,
    isLast: request.sequence === 2
  }
}
const readAnswerSegment = async (request: SpeechSegmentRequest): Promise<SpeechSegmentResult> => ({
  requestId: request.requestId,
  messageId: 'message-1',
  sequence: request.sequence,
  audioBase64: 'AQ==',
  isLast: true
})
window.api = {
  speech: {
    readAnswerPcmChunk,
    readAnswerSegment,
    cancelReadAnswer: async (): Promise<void> => {
      cancellations++
    }
  }
} as unknown as typeof window.api

export function App(): React.JSX.Element {
  const speech = useAnswerSpeech('provider-streaming-production', true)
  return (
    <main className="p-8">
      <button onClick={() => void speech.read('message-1', 'Stream this answer.')}>
        Read aloud
      </button>
      <button onClick={speech.stop}>Stop</button>
      <button onClick={() => nextAudio.resolve()}>Release second PCM chunk</button>
      <output data-testid="status">{speech.readingStatus}</output>
      <output data-testid="reads">{reads}</output>
      <output data-testid="cancellations">{cancellations}</output>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
