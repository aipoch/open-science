import { z } from 'zod'
import { browserAddress } from './browser-navigation'
export const backupBytes = 10 * 1024 * 1024
const app = z.string().regex(/^[a-f0-9]{64}$/)
const path = z.union([z.string(), z.array(z.string())])
// z.json strips own __proto__ fields. Reject such input before conversion.
function preservesKeys(value: unknown): boolean {
  return (
    value === null ||
    typeof value !== 'object' ||
    (!Object.hasOwn(value, '__proto__') && Object.values(value).every(preservesKeys))
  )
}
const recordValue = z.unknown().refine(preservesKeys).pipe(z.json())
const store = z
  .strictObject({
    name: z.string(),
    keyPath: path.nullable(),
    autoIncrement: z.boolean(),
    nextKey: z.number().int().positive().optional(),
    indexes: z.array(
      z.strictObject({
        name: z.string(),
        keyPath: path,
        unique: z.boolean(),
        multiEntry: z.boolean()
      })
    ),
    entries: z.array(z.tuple([recordValue, recordValue]))
  })
  .refine((s) => s.autoIncrement === (s.nextKey !== undefined))
export const browserBackup = z.strictObject({
  version: z.literal(1),
  app,
  local: z.array(z.array(z.string()).length(2)),
  databases: z.array(
    z.strictObject({
      name: z.string(),
      version: z.number().int().positive(),
      stores: z.array(store)
    })
  ),
  excluded: z.array(z.string())
})
export type BrowserBackup = z.infer<typeof browserBackup>
const type = z.literal('data')
const site = z
  .string()
  .max(2048)
  .refine((value) => browserAddress(value)?.origin === value)
export const dataRequest = z.union([
  z.strictObject({ type, action: z.literal('downloads'), mode: z.enum(['ask', 'save']) }),
  z.strictObject({ type, action: z.literal('cache'), apps: z.array(app).max(2048) }),
  z.strictObject({ type, action: z.enum(['inspect', 'clear', 'cookies']), site }),
  z.strictObject({ type, action: z.enum(['inspect', 'clear', 'backup']), app }),
  z
    .strictObject({ type, action: z.literal('restore'), app, backup: browserBackup })
    .refine((input) => input.backup.app === input.app && !input.backup.excluded.length)
])
export type BrowserDataRequest = z.infer<typeof dataRequest>
export type BrowserDataResult = {
  tabs: string[]
  bytes?: number
  cookies?: number
  backup?: BrowserBackup
  error?: 'busy' | 'failed' | 'rollback'
}
