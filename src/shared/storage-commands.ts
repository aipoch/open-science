import { z } from 'zod'

import { defineApplicationCommandContract } from './application-command-contract'

// Kept out of ./storage: window-controls reaches ./storage, and the command contract module
// reaches settings types, so defining it there closes a type-import cycle.
export const clearNotebookCacheCommandContract = defineApplicationCommandContract(
  z.tuple([]),
  z.discriminatedUnion('ok', [
    z
      .object({
        ok: z.literal(true),
        removedBytes: z.number().int().nonnegative(),
        retainedEntries: z.number().int().nonnegative()
      })
      .strict(),
    z
      .object({
        ok: z.literal(false),
        reason: z.enum(['notebook-active', 'data-root-busy', 'in-progress'])
      })
      .strict()
  ])
)
