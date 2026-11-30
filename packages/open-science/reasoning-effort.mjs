import { z } from 'zod'

// Published independently from the desktop app; accepts the same relative and exact model effort values.
export const reasoningEffortSchema = z.enum([
  'default',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'model:none',
  'model:minimal',
  'model:low',
  'model:medium',
  'model:high',
  'model:xhigh',
  'model:max',
  'model:ultra'
])
