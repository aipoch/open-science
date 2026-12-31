import { z } from 'zod'
import {
  localSpeechLanguageSchema,
  type LocalSpeechLanguage,
  speechModels,
  validCloudVoice,
  speechLanguageSchema,
  type SpeechVendorId
} from '@aipoch/speech/contracts'
import { getCustomProviderBaseUrlError } from './provider-url-policy'

const token = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}\s]+$/u)
  .refine((value) => !/^data:/i.test(value))
const label = z.string().trim().min(1).max(80)
// Some MiniMax system voice IDs contain spaces, e.g. Chinese (Mandarin)_News_Anchor.
const voiceId = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}]+$/u)
  .refine((value) => !/^data:/i.test(value))
export type { SpeechVendorId }

export {
  localSpeechLanguages,
  localSpeechLanguageSchema,
  localKokoroVoice,
  type LocalSpeechLanguage
} from '@aipoch/speech/contracts'

export function hasDuplicateSpeechChoices(
  choices: readonly { modelId: string; voiceId: string; language: string }[]
): boolean {
  const keys = choices.map(({ modelId, voiceId, language }) =>
    JSON.stringify([modelId.trim(), voiceId.trim(), language])
  )
  return new Set(keys).size !== choices.length
}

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
// Keep newer models and languages in storage so unrelated writes cannot erase credentials.
export const speechServiceRecordSchema = z
  .strictObject({
    id: z.uuid(),
    vendorId: z.enum(['minimax', 'bailian', 'volcengine']).optional(),
    name: label,
    baseUrl: speechBaseUrl,
    choices: z
      .array(
        z.strictObject({
          id: z.uuid(),
          modelId: token,
          voiceId,
          language: z.string().max(64).default('en'),
          label: label.optional()
        })
      )
      .min(1)
      .max(32)
  })
  .refine(({ vendorId, baseUrl, choices }) =>
    vendorId
      ? speechModels(vendorId, baseUrl).length > 0 &&
        choices.every((c) => validCloudVoice(vendorId, c.voiceId))
      : choices.every((c) => token.safeParse(c.voiceId).success)
  )
  .refine(
    ({ choices }) =>
      new Set(choices.map((c) => c.id)).size === choices.length &&
      !hasDuplicateSpeechChoices(choices)
  )
export const speechServiceSchema = speechServiceRecordSchema
  .safeExtend({
    choices: z
      .array(
        speechServiceRecordSchema.shape.choices.element.extend({ language: speechLanguageSchema })
      )
      .min(1)
      .max(32)
  })
  .refine((service) => service.choices.every((c) => supportsSpeechModel(service, c.modelId)))
export function supportsSpeechModel(
  { vendorId, baseUrl }: Pick<SpeechServiceRecord, 'vendorId' | 'baseUrl'>,
  modelId: string
): boolean {
  return !vendorId || speechModels(vendorId, baseUrl).includes(modelId)
}
export type SpeechServiceRecord = z.infer<typeof speechServiceRecordSchema>
export const speechBindingSchema = z.strictObject({ serviceId: z.uuid(), choiceId: z.uuid() })
export const speechBindingTargetSchema = z.enum(['default', 'assistant', 'film'])
export type SpeechBindingTarget = z.infer<typeof speechBindingTargetSchema>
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
    kind: z.literal('set-default-local-language'),
    language: localSpeechLanguageSchema,
    revision: z.string().max(64)
  }),
  z.strictObject({
    kind: z.literal('bind'),
    binding: speechBindingSchema.optional(),
    target: speechBindingTargetSchema.optional(),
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
  defaultLocalLanguage?: LocalSpeechLanguage | 'unavailable'
  availableLocalLanguages?: readonly LocalSpeechLanguage[]
  services: Array<SpeechServiceRecord & { maskedKey?: string; configured: boolean }>
  // Explicit null keeps a local default stable across JSON IPC serialization.
  defaultBinding?: SpeechBinding | null
  assistantBinding?: SpeechBinding
  filmBinding?: SpeechBinding
  /** Legacy alias retained for existing settings consumers. */
  binding?: SpeechBinding
}

type SnapshotBindings = Pick<
  SpeechSnapshot,
  'defaultBinding' | 'assistantBinding' | 'filmBinding' | 'binding'
>

// Only snapshots predating scenario selection use `binding` as an explicit film override.
export const resolveSpeechFilmOverride = (snapshot?: SnapshotBindings): SpeechBinding | undefined =>
  snapshot?.filmBinding ??
  (snapshot && !Object.hasOwn(snapshot, 'defaultBinding') ? snapshot.binding : undefined)

export const speechSnapshotBindings = (snapshot: SnapshotBindings): SpeechBinding[] =>
  [snapshot.defaultBinding, snapshot.assistantBinding, resolveSpeechFilmOverride(snapshot)].filter(
    (binding): binding is SpeechBinding => binding != null
  )

export const speechSnapshotUsesService = (snapshot: SnapshotBindings, serviceId: string): boolean =>
  speechSnapshotBindings(snapshot).some((binding) => binding.serviceId === serviceId)
export type SpeechTestResult =
  | { ok: true; wav: string }
  | {
      ok: false
      code:
        | 'configuration'
        | 'credentials'
        | 'service'
        | 'audio'
        | 'cancelled'
        | 'busy'
        | 'stale'
        | 'quota'
        | 'rate-limit'
        | 'timeout'
    }
export const speechLabel = (
  service: SpeechServiceRecord,
  choice: SpeechServiceRecord['choices'][number]
): string =>
  [service.name, choice.label, choice.modelId, choice.voiceId].filter(Boolean).join(' · ')
