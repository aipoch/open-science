import type {
  SpeechPcmChunkRequest,
  SpeechPcmChunkResult,
  SpeechSegmentRequest,
  SpeechSegmentResult
} from '../speech-answer'
import { callable, LOCAL_METHOD, RUNTIME_VALIDATED } from './definition'

export const contracts = {
  'speech.readAnswerPcmChunk': callable<
    (request: SpeechPcmChunkRequest) => Promise<SpeechPcmChunkResult>
  >()('speech', [
    'speech:read-answer-pcm-chunk',
    LOCAL_METHOD,
    undefined,
    undefined,
    RUNTIME_VALIDATED
  ]),
  'speech.readAnswerSegment': callable<
    (request: SpeechSegmentRequest) => Promise<SpeechSegmentResult>
  >()('speech', [
    'speech:read-answer-segment',
    LOCAL_METHOD,
    undefined,
    undefined,
    RUNTIME_VALIDATED
  ]),
  'speech.cancelReadAnswer': callable<(requestId: string) => Promise<void>>()('speech', [
    'speech:cancel-read-answer',
    LOCAL_METHOD,
    undefined,
    undefined,
    RUNTIME_VALIDATED
  ])
} as const
