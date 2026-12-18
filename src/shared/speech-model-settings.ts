import { z } from 'zod'
import { speechLanguageSchema } from '@aipoch/speech/contracts'
import { getCustomProviderBaseUrlError } from './provider-url-policy'

const token = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}\s]+$/u)
  .refine((value) => !/^data:/i.test(value))
const label = z.string().trim().min(1).max(80)
export const speechBaseUrl = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (value) =>
      !getCustomProviderBaseUrlError(value) &&
      !/[?#\\]/.test(value) &&
      !/\/audio\/speech\/*$/i.test(value)
  )
  .transform((value) => new URL(value).href.replace(/\/+$/, ''))
// Keep newer language codes in storage so unrelated settings writes cannot erase credentials.
export const speechServiceRecordSchema = z
  .strictObject({
    id: z.uuid(),
    name: label,
    baseUrl: speechBaseUrl,
    choices: z
      .array(
        z.strictObject({
          id: z.uuid(),
          modelId: token,
          voiceId: token,
          language: z.string().max(64).default('en'),
          label: label.optional()
        })
      )
      .min(1)
      .max(32)
  })
  .refine(
    ({ choices }) =>
      new Set(choices.map((c) => c.id)).size === choices.length &&
      new Set(choices.map((c) => JSON.stringify([c.modelId, c.voiceId, c.language]))).size ===
        choices.length
  )
export const speechServiceSchema = speechServiceRecordSchema.safeExtend({
  choices: z
    .array(
      speechServiceRecordSchema.shape.choices.element.extend({ language: speechLanguageSchema })
    )
    .min(1)
    .max(32)
})
export type SpeechServiceRecord = z.infer<typeof speechServiceRecordSchema>
export const speechBindingSchema = z.strictObject({ serviceId: z.uuid(), choiceId: z.uuid() })
const draft = z.strictObject({
  revision: z.string().max(64),
  service: speechServiceSchema,
  key: z.union([
    z.literal('keep'),
    z.literal('clear'),
    z.strictObject({
      replace: z
        .string()
        .trim()
        .min(1)
        .max(4096)
        .regex(/^[\x21-\x7e]+$/)
    })
  ])
})
export const speechMutationSchema = z.discriminatedUnion('kind', [
  draft.extend({ kind: z.literal('save') }),
  z.strictObject({
    kind: z.literal('bind'),
    binding: speechBindingSchema.optional(),
    revision: z.string().max(64)
  }),
  z.strictObject({ kind: z.literal('remove'), id: z.uuid(), revision: z.string().max(64) })
])
export const speechTestSchema = draft.extend({ requestId: z.uuid(), choiceId: z.uuid() })
export type SpeechService = z.infer<typeof speechServiceSchema>
export type SpeechBinding = z.infer<typeof speechBindingSchema>
export type SpeechMutation = z.infer<typeof speechMutationSchema>
export type SpeechTest = z.infer<typeof speechTestSchema>
export type SpeechSnapshot = {
  revision: string
  services: Array<SpeechServiceRecord & { maskedKey?: string; configured: boolean }>
  binding?: SpeechBinding
}
export type SpeechTestResult =
  | { ok: true; wav: string }
  | {
      ok: false
      code: 'configuration' | 'credentials' | 'service' | 'audio' | 'cancelled' | 'busy' | 'stale'
    }
export const speechLabel = (
  service: SpeechServiceRecord,
  choice: SpeechServiceRecord['choices'][number]
): string =>
  [service.name, choice.label, choice.modelId, choice.voiceId].filter(Boolean).join(' · ')
