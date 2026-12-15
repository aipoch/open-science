import { z } from 'zod'

export const MAX_VISUAL_REPAIR_ROUNDS = 3

export const researchVideoProgressSchema = z
  .object({
    phase: z.enum([
      'preparing',
      'writing',
      'loading',
      'voice',
      'alignment',
      'mixing',
      'build',
      'publishing',
      'rendering',
      'encoding',
      'verifying',
      'repairing',
      'completed',
      'cancelled',
      'failed'
    ]),
    completed: z.number().int().nonnegative().optional(),
    total: z.number().int().positive().optional(),
    completedLines: z.number().int().nonnegative().optional(),
    totalLines: z.number().int().positive().optional(),
    repairRound: z.number().int().positive().optional(),
    maxRepairRounds: z.number().int().positive().optional(),
    modelWait: z.enum(['response', 'retry']).optional(),
    startedAt: z.number().finite().nonnegative(),
    endedAt: z.number().finite().nonnegative().optional()
  })
  .strict()
  .refine(
    (value) =>
      value.completed === undefined ||
      (value.total !== undefined && value.completed <= value.total),
    'Invalid progress count'
  )
  .refine(
    (value) =>
      value.completedLines === undefined ||
      (value.totalLines !== undefined && value.completedLines <= value.totalLines),
    'Invalid narration line count'
  )
  .refine(
    (value) =>
      value.maxRepairRounds === undefined ||
      (value.repairRound !== undefined && value.repairRound <= value.maxRepairRounds),
    'Invalid visual repair round'
  )
export type ResearchVideoProgress = z.infer<typeof researchVideoProgressSchema>
export type ResearchVideoStep = Omit<ResearchVideoProgress, 'startedAt' | 'endedAt'>
export type ResearchVideoExportResult = {
  canceled: boolean
  needsInstallation?: { downloadBytes: number }
  /** Present only after the MP4 has been verified and saved to the chosen destination. */
  filePath?: string
  download?: { url: string; filename: string }
}
