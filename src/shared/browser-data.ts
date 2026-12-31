import { z } from 'zod'
import { browserAddress } from './browser-navigation'
export const cacheBatchSize = 2048
const app = z.string().regex(/^[a-f0-9]{64}$/)
const type = z.literal('data')
const site = z
  .string()
  .max(2048)
  .refine((value) => browserAddress(value)?.origin === value)
export const dataRequest = z.union([
  z.strictObject({ type, action: z.literal('downloads'), mode: z.enum(['ask', 'save']) }),
  z.strictObject({ type, action: z.literal('cache'), apps: z.array(app).max(cacheBatchSize) }),
  z.strictObject({ type, action: z.enum(['inspect', 'clear', 'cookies']), site }),
  z.strictObject({ type, action: z.enum(['inspect', 'clear']), app })
])
export type BrowserDataRequest = z.infer<typeof dataRequest>
export const dataResult = z.strictObject({
  tabs: z.array(z.string()),
  bytes: z.number().nonnegative().optional(),
  cookies: z.number().int().nonnegative().optional(),
  error: z.enum(['busy', 'failed']).optional()
})
export type BrowserDataResult = z.infer<typeof dataResult>
