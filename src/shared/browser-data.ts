import { z } from 'zod'
import { browserAddress } from './browser-navigation'
const app = z.string().regex(/^[a-f0-9]{64}$/)
const type = z.literal('data')
const site = z
  .string()
  .max(2048)
  .refine((value) => browserAddress(value)?.origin === value)
export const dataRequest = z.union([
  z.strictObject({ type, action: z.literal('downloads'), mode: z.enum(['ask', 'save']) }),
  z.strictObject({ type, action: z.literal('cache'), apps: z.array(app).max(2048) }),
  z.strictObject({ type, action: z.enum(['inspect', 'clear', 'cookies']), site }),
  z.strictObject({ type, action: z.enum(['inspect', 'clear']), app })
])
export type BrowserDataRequest = z.infer<typeof dataRequest>
export type BrowserDataResult = {
  tabs: string[]
  bytes?: number
  cookies?: number
  error?: 'busy' | 'failed'
}
