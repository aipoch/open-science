import { z } from 'zod'

export const RUNTIME_PAYLOAD_CAPABILITY = 'bounded-payload-v1' as const
export const RUNTIME_PAYLOAD_PAGE_BYTES = 1024 * 1024
export const RUNTIME_PAYLOAD_INLINE_BYTES = 8 * 1024 * 1024
// Transport admission is independent of domain codecs; Session projection compatibility is tested.
export const MAX_RUNTIME_PAYLOAD_TRANSFERS = 4
export const MAX_RUNTIME_PAYLOAD_BYTES = 512 * 1024 * 1024
export const RUNTIME_PAYLOAD_CHANNEL_MAX_BYTES = new Map<string, number>([
  ['artifacts:import-environment-lock', 23 * 1024 * 1024]
])
export const RUNTIME_PAYLOAD_UPLOAD_CHANNELS = new Set([
  'artifacts:import-environment-lock',
  'managed-file-versions:save-text-edit',
  'managed-file-versions:save-binary-edit',
  'pdf-translation:generate-pdf',
  'sessions:save-session',
  'sessions:update-configuration'
])
// Bound expensive reads before dispatch. Other commands can still page their completed result.
export const RUNTIME_PAYLOAD_READ_CHANNELS = new Set([
  'projects:list',
  'sessions:list',
  'sessions:load-all',
  'sessions:load-usage',
  'settings:export-skill',
  'specialist:export-save',
  'artifacts:export-environment-lock',
  'artifacts:export-reproducibility-receipt',
  'notebook:export-ipynb',
  'notebook:export-ipynb-all',
  'sessions:export-conversation',
  'sessions:load-one',
  'sessions:load-history-page',
  'notebook:run-evidence',
  'notebook:run-figure',
  'notebook:state'
])
export const RUNTIME_PAYLOAD_CHANNELS = new Set([
  ...RUNTIME_PAYLOAD_READ_CHANNELS,
  ...RUNTIME_PAYLOAD_UPLOAD_CHANNELS,
  'sessions:edit-details',
  'sessions:set-delegation-policy',
  'sessions:update-archive'
])

const snapshotId = z.string().uuid()
const offset = z.number().int().nonnegative().max(MAX_RUNTIME_PAYLOAD_BYTES)
export const runtimePayloadRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('read'), snapshotId, offset }).strict(),
  z.object({ kind: z.literal('release'), snapshotId }).strict(),
  z.object({ kind: z.literal('upload'), byteLength: offset.positive() }).strict(),
  z
    .object({ kind: z.literal('append'), snapshotId, offset, data: z.string().max(1_398_104) })
    .strict(),
  z.object({ kind: z.literal('commit'), snapshotId }).strict()
])
export type RuntimePayloadRequest = z.infer<typeof runtimePayloadRequestSchema>
export type RuntimePayloadOptions = { acceptPayload?: 1; transfer?: RuntimePayloadRequest }
export const runtimePayloadDescriptorSchema = z
  .object({
    $payload: z.object({ snapshotId, byteLength: offset.positive() }).strict()
  })
  .strict()
export type RuntimePayloadDescriptor = z.infer<typeof runtimePayloadDescriptorSchema>
export const isRuntimePayloadDescriptor = (value: unknown): value is RuntimePayloadDescriptor =>
  value !== null &&
  typeof value === 'object' &&
  '$payload' in value &&
  runtimePayloadDescriptorSchema.safeParse(value).success

export const runtimePayloadPageSchema = z
  .object({
    snapshotId,
    offset,
    nextOffset: offset,
    data: z.string().max(1_398_104)
  })
  .strict()
