import { z } from 'zod'
import { addressLimit, browserAddress } from './browser-navigation'
export const textLimit = 1024 * 1024
export const findLimit = 512
const dimension = z.number().int().min(1).max(4096)
const viewport = { width: dimension, height: dimension }
const address = z
  .string()
  .max(addressLimit)
  .refine((value) => Boolean(browserAddress(value)))
const chapter = z.string().startsWith('/').max(addressLimit)
const point = { x: z.number().min(0).max(4096), y: z.number().min(0).max(4096) }
const bounded = z.number().min(-10000).max(10000)
export const browserCommand = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('attach'),
    id: z.uuid(),
    ...viewport,
    visible: z.boolean().optional(),
    child: z.literal(true).optional(),
    url: address.optional(),
    resourceId: z.uuid().optional(),
    chapter: chapter.optional()
  }),
  z.strictObject({
    type: z.literal('image-chunk'),
    id: z.string().regex(/^(?:image|asset)-[0-9]{1,6}$/),
    requestId: z.number().int().positive(),
    data: z.base64().max(textLimit),
    mime: z.string().max(64),
    last: z.boolean()
  }),
  z.strictObject({ type: z.literal('resize'), ...viewport }),
  z.strictObject({ type: z.literal('visible'), value: z.boolean() }),
  z.strictObject({ type: z.literal('close') }),
  z.strictObject({
    type: z.literal('clear-site'),
    origin: address.refine((value) => browserAddress(value)?.origin === value)
  }),
  z.strictObject({ type: z.literal('stop') }),
  z.strictObject({ type: z.literal('reload') }),
  z.strictObject({ type: z.literal('chapter'), path: chapter }),
  z.strictObject({ type: z.literal('navigate'), url: address }),
  z.strictObject({ type: z.literal('traverse'), offset: z.number().int().min(-1000).max(1000) }),
  z.strictObject({
    type: z.literal('pointer'),
    event: z.enum(['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel']),
    button: z.enum(['left', 'right', 'middle', 'none']),
    buttons: z.number().int().min(0).max(31),
    modifiers: z.number().int().min(0).max(15),
    ...point,
    deltaX: bounded.optional(),
    deltaY: bounded.optional(),
    clickCount: z.number().int().min(0).max(3)
  }),
  z.strictObject({ type: z.literal('key'), key: z.string().min(1).max(40), down: z.boolean() }),
  z.strictObject({ type: z.literal('text'), text: z.string().max(textLimit) }),
  z.strictObject({ type: z.literal('copy') }),
  z.strictObject({
    type: z.literal('find'),
    text: z.string().max(findLimit),
    backwards: z.boolean()
  }),
  z.strictObject({
    type: z.literal('upload'),
    files: z
      .array(
        z.strictObject({
          name: z
            .string()
            .min(1)
            .max(255)
            .regex(/^[^/\\\0]+$/),
          mime: z.string().max(200),
          data: z.base64()
        })
      )
      .max(40)
  })
])
export type BrowserCommand = z.infer<typeof browserCommand>
export type ImageChunk = Extract<BrowserCommand, { type: 'image-chunk' }>
