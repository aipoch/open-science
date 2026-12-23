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

const pcm = btoa(String.fromCharCode(0, 16, 0, 16))
let reads = 0
const readAnswerPcmChunk = async (
  request: SpeechPcmChunkRequest
): Promise<SpeechPcmChunkResult> => {
  await new Promise((resolve) => window.setTimeout(resolve, 30))
  reads++
  return {
    supported: true,
    requestId: request.requestId,
    messageId: 'message-1',
    sequence: request.sequence,
    pcmBase64: request.sequence === 0 ? pcm : '',
    sampleRate: 24_000,
    channels: 1,
    isLast: request.sequence === 1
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
    cancelReadAnswer: async () => undefined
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
      <output data-testid="status">{speech.readingStatus}</output>
      <output data-testid="reads">{reads}</output>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
