import { z } from 'zod'

export const MAX_SPEECH_ANSWER_SEGMENTS = 128
export const MAX_SPEECH_SEGMENT_BYTES = 8 * 1024 * 1024

// Only the first request carries text. Continuations are scoped to the caller's lease.
export const speechSegmentRequestSchema = z.union([
  z.strictObject({
    requestId: z.uuid(),
    messageId: z.string().min(1).max(1024),
    content: z.string().max(200_000),
    sequence: z.literal(0)
  }),
  z.strictObject({
    requestId: z.uuid(),
    sequence: z.int().positive().lt(MAX_SPEECH_ANSWER_SEGMENTS)
  })
])

export const speechSegmentResultSchema = z.strictObject({
  requestId: z.uuid(),
  messageId: z.string().min(1).max(1024),
  sequence: z.int().nonnegative().lt(MAX_SPEECH_ANSWER_SEGMENTS),
  audioBase64: z
    .string()
    .min(1)
    .max(4 * Math.ceil(MAX_SPEECH_SEGMENT_BYTES / 3)),
  isLast: z.boolean()
})

export type SpeechSegmentRequest = z.infer<typeof speechSegmentRequestSchema>
export type SpeechSegmentResult = z.infer<typeof speechSegmentResultSchema>

export const MAX_SPEECH_PCM_CHUNKS = 65_536
export const MAX_SPEECH_PCM_CHUNK_BYTES = 9_600 // 200 ms of mono PCM16 at 24 kHz.

export const speechPcmChunkRequestSchema = z.union([
  z.strictObject({
    requestId: z.uuid(),
    messageId: z.string().min(1).max(1024),
    content: z.string().max(200_000),
    sequence: z.literal(0)
  }),
  z.strictObject({
    requestId: z.uuid(),
    sequence: z.int().positive().lt(MAX_SPEECH_PCM_CHUNKS)
  })
])

export const speechPcmChunkResultSchema = z.union([
  z.strictObject({
    supported: z.literal(false),
    requestId: z.uuid(),
    messageId: z.string().min(1).max(1024),
    sequence: z.literal(0)
  }),
  z
    .strictObject({
      supported: z.literal(true),
      requestId: z.uuid(),
      messageId: z.string().min(1).max(1024),
      sequence: z.int().nonnegative().lt(MAX_SPEECH_PCM_CHUNKS),
      pcmBase64: z.string().max(4 * Math.ceil(MAX_SPEECH_PCM_CHUNK_BYTES / 3)),
      sampleRate: z.literal(24_000),
      channels: z.literal(1),
      isLast: z.boolean()
    })
    .refine(({ pcmBase64, isLast }) => {
      if (isLast) return pcmBase64 === ''
      if (
        !pcmBase64 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(pcmBase64)
      )
        return false
      const size =
        (pcmBase64.length / 4) * 3 -
        (pcmBase64.endsWith('==') ? 2 : pcmBase64.endsWith('=') ? 1 : 0)
      return size <= MAX_SPEECH_PCM_CHUNK_BYTES && size % 2 === 0
    })
])

export type SpeechPcmChunkRequest = z.infer<typeof speechPcmChunkRequestSchema>
export type SpeechPcmChunkResult = z.infer<typeof speechPcmChunkResultSchema>
