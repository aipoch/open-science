import { z } from 'zod'
import { textLimit } from './browser-command'

const point = { x: z.number(), y: z.number() }
const id = z.uuid()
const entry = z.strictObject({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  method: z.enum(['GET', 'POST', 'unknown']).optional()
})
export const browserEvent = z.discriminatedUnion('type', [
  z
    .strictObject({
      type: z.literal('history'),
      entries: z.array(entry).nonempty(),
      index: z.int().nonnegative(),
      failed: z.boolean()
    })
    .refine(({ entries, index }) => index < entries.length),
  z.strictObject({ type: z.literal('loading') }),
  z.strictObject({ type: z.literal('branch') }),
  z.strictObject({ type: z.literal('child-closed') }),
  z.strictObject({ type: z.literal('clear-failed') }),
  z.strictObject({ type: z.literal('resource-too-large') }),
  z.strictObject({ type: z.literal('directory-failed') }),
  z.strictObject({ type: z.literal('file-drag') }),
  z.strictObject({ type: z.literal('error'), reason: z.enum(['navigation', 'unavailable']) }),
  z.strictObject({ type: z.literal('link-menu'), url: z.string(), ...point }),
  z.strictObject({ type: z.literal('page-menu'), ...point }),
  z.strictObject({
    type: z.literal('new-tab'),
    url: z.string(),
    child: id.optional(),
    background: z.boolean()
  }),
  z.strictObject({ type: z.literal('open-web'), url: z.string() }),
  z.strictObject({
    type: z.literal('chapter'),
    path: z.string().startsWith('/'),
    background: z.boolean()
  }),
  z.strictObject({ type: z.literal('missing-resource'), path: z.string() }),
  z.strictObject({ type: z.literal('attachment'), destination: z.string() }),
  z.strictObject({
    type: z.literal('film-ready'),
    duration: z.number().positive().max(3600).optional()
  }),
  z.strictObject({
    type: z.enum(['package-image-request', 'package-image-release']),
    id: z.string().regex(/^image-[0-9]{1,6}$/),
    requestId: z.int().nonnegative()
  }),
  z.strictObject({
    type: z.literal('package-asset-request'),
    id: z.string().regex(/^asset-[0-9]{1,6}$/),
    requestId: z.int().positive(),
    path: z.string().max(512)
  }),
  z.strictObject({ type: z.literal('found'), found: z.boolean() }),
  z.strictObject({ type: z.literal('selection'), text: z.string().max(textLimit) }),
  z.strictObject({ type: z.literal('choose'), multiple: z.boolean() }),
  z.strictObject({
    type: z.literal('audio'),
    data: z
      .base64()
      .length(2732)
      .regex(/[^=]=$/)
  }),
  z.strictObject({ type: z.literal('download'), id, name: z.string() }),
  z.strictObject({ type: z.literal('chunk'), id, data: z.base64().max(4 * textLimit) }),
  z.strictObject({ type: z.enum(['complete', 'download-failed']), id })
])
export type BrowserEvent = z.infer<typeof browserEvent>
